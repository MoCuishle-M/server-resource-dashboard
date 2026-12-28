import type { Actor, Booking, State, WeeklyPlan } from "./types";
import type { TimelineRange } from "./schedule";
import { classifyBookings, isRoutineBooking } from "./priority";
import { overlaps, routineRanges, workspaceRange } from "./weekly-workspace";
import { rackEnabled } from "./resource-policy";

type RoutineState = Pick<State, "resources" | "settings" | "requests" | "bookings" | "weeklyPlans">;

export type RoutineAssignment = TimelineRange & {
  resourceId: string;
  plan?: WeeklyPlan;
  groupIds: string[];
};

export function routinePlanRange(plan: WeeklyPlan, resourceId: string, range: TimelineRange, now: string): TimelineRange | undefined {
  const bounds = plan.v2?.sections.day.published && plan.resourceIds?.includes(resourceId)
    ? workspaceRange(plan)
    : plan.routineEdits?.filter(edit => edit.resourceId === resourceId && edit.endAt > now && overlaps(edit, range))
      .sort((a, b) => b.startAt.localeCompare(a.startAt))[0];
  return bounds && bounds.endAt > now && overlaps(bounds, range) ? bounds : undefined;
}

/** The selected published week supplies the end boundary; the server clock supplies the handover. */
export function routineAssignment(s: RoutineState, resourceId: string, range: TimelineRange, now: string): RoutineAssignment | undefined {
  const resource = s.resources.find(r => r.id === resourceId);
  if (!resource || resource.deleted || resource.status !== "available" ||
      !rackEnabled(resource, s.settings) || range.endAt <= now || range.startAt >= range.endAt) return;
  const bookings = classifyBookings(s.bookings, s.requests, s.resources)
    .filter(b => b.resourceId === resourceId && b.status === "scheduled" && isRoutineBooking(b));
  const requests = new Map(s.requests.map(q => [q.id, q]));
  const plans = s.weeklyPlans.flatMap(plan => {
    const bounds = routinePlanRange(plan, resourceId, range, now);
    return bounds ? [{ plan, bounds }] : [];
  });
  // If the selected day contains a handover, prefer its current week, otherwise its newest week.
  const selected = plans.find(({ bounds }) => bounds.startAt <= now && now < bounds.endAt && range.startAt <= now)
    ?? plans.sort((a, b) => b.bounds.startAt.localeCompare(a.bounds.startAt))[0];

  let bounds: TimelineRange;
  let selectedPlan: WeeklyPlan | undefined = selected?.plan;
  if (selected) {
    bounds = selected.bounds;
  } else {
    // Imported routine assignments may have no weekly plan. Continue within their existing period.
    const candidates = bookings.filter(b => b.endAt > now && overlaps(b, range));
    const seed = candidates.find(b => b.startAt <= now && now < b.endAt)
      ?? candidates.sort((a, b) => a.startAt.localeCompare(b.startAt))[0];
    if (!seed) return;
    const request = requests.get(seed.requestId);
    selectedPlan = s.weeklyPlans.find(p => p.id === request?.weeklyPlanId);
    bounds = {
      startAt: request?.startAt ?? seed.startAt,
      endAt: selectedPlan?.endAt ?? request?.endAt ?? seed.endAt,
    };
  }
  const startAt = bounds.startAt > now ? bounds.startAt : now;
  const endAt = bounds.endAt;
  if (endAt <= startAt) return;
  const groupIds = new Set(bookings
    .filter(b => b.startAt <= startAt && b.endAt > startAt)
    .map(b => b.groupId));
  // Legacy published schedules may have gaps while a multi-machine task is running.
  const row = selectedPlan?.v2?.sections.day.published?.rows.find(r => r.resourceId === resourceId);
  if (selectedPlan?.v2 && row) {
    for (const piece of routineRanges(selectedPlan, row, { startAt, endAt }, s.requests)) {
      if (piece.startAt <= startAt && piece.endAt > startAt) groupIds.add(piece.groupId);
    }
  }
  return { resourceId, plan: selectedPlan, startAt, endAt, groupIds: [...groupIds] };
}

/** Store the new baseline as effective booking intervals, preserving elapsed ownership and independent tasks. */
export function applyRoutineAssignment(s: State, assignment: RoutineAssignment, groupIds: string[], actor: Actor, now: string) {
  const { resourceId, startAt, endAt, plan } = assignment;
  const affected = s.bookings.filter(b => b.resourceId === resourceId && b.status === "scheduled" &&
    isRoutineBooking(b) && overlaps(b, assignment));
  const originals = affected.map(b => ({ ...b }));
  const affectedRequests = new Set(affected.map(b => b.requestId));

  for (const booking of affected) {
    const old = { ...booking };
    if (old.startAt < startAt) {
      booking.endAt = startAt;
      if (startAt <= now) booking.status = "released";
    } else booking.status = "cancelled";
    booking.updatedAt = now;
    if (old.endAt > endAt) {
      s.bookings.push({ ...old, id: crypto.randomUUID(), startAt: endAt,
        parentId: old.id, createdAt: now, updatedAt: now });
    }
  }

  for (const groupId of groupIds) {
    // A retained group can keep its originating application; a new group gets a
    // directly approved routine record, never a new resource-application workflow.
    const previous = originals.find(b => b.groupId === groupId);
    let request = previous && s.requests.find(q => q.id === previous.requestId && q.status === "approved" &&
      q.weeklyPlanId === plan?.id && (!plan || q.weeklySection === "day") && q.startAt <= startAt && q.endAt >= endAt);
    if (!request) {
      request = {
        id: crypto.randomUUID(), groupId, resourceIds: [resourceId], startAt, endAt,
        purpose: previous?.purpose ?? "常态分配", priority: "normal", status: "approved",
        weeklySection: "day", ...(plan ? { weeklyPlanId: plan.id } : {}),
        applicantId: actor.userId, applicantName: actor.displayName, createdAt: now,
        reviewedAt: now, reviewer: actor.displayName, reviewNote: "管理员调整常态使用组",
      };
      s.requests.push(request);
    }
    s.bookings.push({
      id: crypto.randomUUID(), requestId: request.id, resourceId, groupId, startAt, endAt,
      purpose: request.purpose, priority: "normal", weeklyUse: "regular", status: "scheduled",
      ...(groupIds.length > 1 ? { sharedRoutine: true as const } : {}),
      parentId: "", createdAt: now, updatedAt: now,
    });
  }

  for (const id of affectedRequests) {
    const request = s.requests.find(q => q.id === id);
    if (request?.status === "approved" && !s.bookings.some(b => b.requestId === id && b.status === "scheduled" && b.endAt > now)) {
      request.status = "cancelled";
      delete request.pendingExtension;
    }
  }
  if (plan) {
    // The initial weekly snapshot remains historical. Legacy restoration must
    // not recreate ownership superseded by this explicit timeline edit.
    const edits = plan.routineEdits ??= [];
    const previous = edits.find(edit => edit.resourceId === resourceId && overlaps(edit, assignment));
    if (previous) {
      if (startAt < previous.startAt) previous.startAt = startAt;
      if (endAt > previous.endAt) previous.endAt = endAt;
    } else edits.push({ resourceId, startAt, endAt });
    if (groupIds.length) plan.clearedResourceIds = plan.clearedResourceIds?.filter(id => id !== resourceId);
    plan.updatedAt = now;
  }
  return originals;
}
