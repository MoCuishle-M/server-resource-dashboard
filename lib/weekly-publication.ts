import type { Actor, State, UsageRequest, WeeklyPlan, WeeklyServerRow, WorkspaceDemand } from "./types";
import type { TimelineRange } from "./schedule";
import { overlaps, routineRanges, subtractRanges, workspaceRange } from "./weekly-workspace";
import { overlappingTimeBlocks } from "./resource-time-blocks";
import { isReserved, meetingMulti, meetingPools, meetingRoutine, routineIntervals } from "./weekly-meeting";

type Fail = (msg: string, status?: number) => never;

function add(
  s: State,
  p: WeeklyPlan,
  actor: Actor,
  now: string,
  entry: Pick<UsageRequest, "groupId" | "purpose" | "weeklyDemandId" | "priority" | "weeklySection">,
  resourceId: string,
  ranges: TimelineRange[],
  sharedRoutine = false,
  original?: UsageRequest,
) {
  if (!ranges.length) return;
  const requestId = original?.id ?? crypto.randomUUID();
  // A multi task may already cover the start of the week. Only the initial
  // routine application spans the week. A fallback fragment keeps its own bounds.
  const initialDay = entry.weeklySection === "day" && !p.v2!.sections.day.published;
  const dayStart = initialDay && p.v2!.startAt > now ? p.v2!.startAt : now;
  if (!original) s.requests.push({
    id: requestId,
    weeklyPlanId: p.id,
    ...entry,
    resourceIds: [resourceId],
    startAt: initialDay ? dayStart : ranges[0].startAt,
    endAt: initialDay ? p.endAt! : ranges[ranges.length - 1].endAt,
    status: "approved",
    applicantId: actor.userId,
    applicantName: actor.displayName,
    createdAt: now,
    reviewedAt: now,
    reviewer: actor.displayName,
    reviewNote: p.weekStart + " 周排期",
  });
  for (const { startAt, endAt } of ranges)
    s.bookings.push({
      id: crypto.randomUUID(),
      requestId,
      resourceId,
      groupId: entry.groupId,
      purpose: entry.purpose,
      startAt,
      endAt,
      priority: original?.priority ?? entry.priority,
      ...(sharedRoutine ? { sharedRoutine: true } : {}),
      status: "scheduled",
      parentId: "",
      createdAt: now,
      updatedAt: now,
    });
}

export function publishRoutine(s: State, p: WeeklyPlan, actor: Actor, now: string, fail: Fail) {
  const w = p.v2!,
    day = w.sections.day;
  if (day.published) fail("常态分配已生效，请到使用排期调整", 409);
  const { groups, shortage, noGuarantee, invalidManual, releaseAll } = meetingRoutine(s, p, now);
  if (invalidManual) fail("手选机器已不可用，请重新选机或恢复自动分配", 409);
  if (noGuarantee) fail("常占柜本周没有可全时使用的机器", 409);
  if (shortage) fail("协商数超出可分配台数，请先调整", 409);
  const rows: WeeklyServerRow[] = [];
  for (const { groupId, d, assigned, reserved, count } of groups) {
    if (d) {
      d.negotiated = count;
      d.publishedAt = now;
    }
    for (const id of [...assigned, ...reserved]) {
      let row = rows.find((x) => x.resourceId === id);
      if (!row) {
        row = { resourceId: id, assignments: [], specialNote: "" };
        rows.push(row);
      }
      row.assignments.push({ groupId, purpose: d?.title || "常态分配", demandId: d?.id });
    }
  }
  if (!rows.length && !releaseAll) fail("尚无常态分配");
  for (const row of rows) {
    const r = s.resources.find((x) => x.id === row.resourceId)!;
    const pieces = routineIntervals(s, p, r, now);
    for (const a of row.assignments)
      add(
        s,
        p,
        actor,
        now,
        { groupId: a.groupId, purpose: a.purpose, weeklyDemandId: a.demandId, priority: "normal", weeklySection: "day" },
        r.id,
        pieces,
        row.assignments.length > 1,
      );
  }
  p.rows = structuredClone(rows);
  day.rows = rows;
  day.status = "published";
  day.published = {
    publishedAt: now,
    demands: structuredClone(day.demands),
    rows: structuredClone(rows),
    allocations: [],
    slots: [],
  };
}

// Only subtract the new window from normal routine bookings. Never recreate the rest of the week.
function pauseRoutine(s: State, p: WeeklyPlan, id: string, slot: TimelineRange, now: string, fail: Fail) {
  const affected = s.bookings.filter((b) => b.resourceId === id && b.status === "scheduled" && overlaps(b, slot));
  for (const b of affected) {
    const q = s.requests.find((x) => x.id === b.requestId);
    if (!q || q.weeklyPlanId !== p.id || q.weeklySection !== "day" || b.priority !== "normal" || q.pendingExtension)
      fail("目标时段已有排期，请刷新后核对", 409);
    const [first, ...tails] = subtractRanges(b, [slot]);
    if (first) Object.assign(b, first);
    else b.status = "cancelled";
    b.updatedAt = now;
    for (const t of tails) s.bookings.push({ ...b, ...t, id: crypto.randomUUID(), parentId: b.id, createdAt: now });
    if (!s.bookings.some((x) => x.requestId === b.requestId && x.status === "scheduled" && x.endAt > now))
      q.status = "cancelled";
  }
}

// Only undo the part of a published multi slot that was actually released.
export function restoreRoutineAfterCancellation(
  s: State, p: WeeklyPlan, q: UsageRequest, resourceId: string, released: TimelineRange, actor: Actor, now: string,
) {
  const w = p.v2!;
  const row = w.sections.day.published?.rows.find(r => r.resourceId === resourceId);
  const resource = s.resources.find(r => r.id === resourceId);
  if (!row || !resource || resource.deleted || p.clearedResourceIds?.includes(resourceId)) return;
  const snapshot = w.sections.multi.published;
  const slot = snapshot?.slots.find(t => t.startAt === q.startAt && snapshot.allocations.some(a =>
    a.demandId === q.weeklyDemandId && a.slotId === t.id && a.resourceIds.includes(resourceId)));
  if (!slot) return;
  const startAt = released.startAt < now ? now : released.startAt;
  const endAt = released.endAt > slot.endAt ? slot.endAt : released.endAt;
  if (startAt >= endAt) return;
  const range = { startAt, endAt };
  const free = subtractRanges(range, [
    ...s.bookings.filter(b => b.resourceId === resourceId && b.status === "scheduled" && overlaps(b, range)),
    ...overlappingTimeBlocks(resource, range),
  ]);
  for (const window of free) {
    for (const { groupId, purpose, demandId, startAt, endAt } of routineRanges(w, row, window)) {
      // The multi booking interrupted this application. Keep its cancellation and
      // reassignment boundary, including when the multi slot was published first.
      const original = s.requests.find(r => r.weeklyPlanId === p.id && r.weeklySection === "day" &&
        r.weeklyDemandId === demandId && r.groupId === groupId && r.resourceIds.includes(resourceId) &&
        r.status === "approved" && r.startAt <= startAt && r.endAt >= endAt);
      add(s, p, actor, now, { groupId, purpose: purpose || "常态分配", weeklyDemandId: demandId,
        priority: "normal", weeklySection: "day" }, resourceId, [{ startAt, endAt }], row.assignments.length > 1, original);
    }
  }
}

export function publishMulti(s: State, p: WeeklyPlan, actor: Actor, now: string, selected: string[], fail: Fail) {
  const w = p.v2!,
    multi = w.sections.multi;
  const pools = new Map(meetingPools(p).map(id => [id, meetingMulti(s, p, now, id)]));
  const assignments = new Map([...pools.values()].flatMap(r => [...r.assignments]));
  if (!selected.length || selected.some((id) => !assignments.has(id)))
    fail("所选任务已发布、时段已开始或机器不足，请重新核对", 409);
  const snapshot = (multi.published ??= {
    publishedAt: now,
    slots: structuredClone([...pools.values()].flatMap(r => r.times)),
    demands: [],
    allocations: [],
    rows: [],
  });
  for (const d of multi.demands.filter((d) => selected.includes(d.id))) {
    const ids = assignments.get(d.id)!;
    d.publishedAt = now;
    d.negotiated ??= d.desired;
    snapshot.demands.push(structuredClone(d));
    for (const slot of snapshot.slots.filter((t) => d.slotIds.includes(t.id))) {
      snapshot.allocations.push({ demandId: d.id, slotId: slot.id, resourceIds: ids.slice(), locked: true });
      for (const id of ids) {
        if (!d.poolId || d.poolId === "blue-a5") pauseRoutine(s, p, id, slot, now, fail);
        add(
          s,
          p,
          actor,
          now,
          {
            groupId: d.groupId,
            purpose: d.title,
            priority: d.high ? "high" : "normal",
            weeklySection: "multi",
            weeklyDemandId: d.id,
          },
          id,
          [slot],
        );
      }
    }
  }
  multi.allocations = structuredClone(snapshot.allocations);
  multi.status = "published";
  snapshot.publishedAt = now;
}

// Keep the published index used by timeline moves aligned with reassignments.
// A reassignment of only one machine must not change the rest of a multi-machine task.
export function reflectReassignment(s: State, q: UsageRequest, oldGroup: string) {
  if (!q.weeklyPlanId) return;
  const w = s.weeklyPlans.find((p) => p.id === q.weeklyPlanId)?.v2;
  if (!w?.meeting) return;
  if (q.weeklySection === "day") {
    // A restored routine request can cover just one slot of the published week.
    const changes = w.routineReassignments ??= [];
    for (const resourceId of q.resourceIds)
      changes.push({ resourceId, fromGroupId: oldGroup, groupId: q.groupId, purpose: q.purpose,
        startAt: q.startAt, endAt: q.endAt });
    return;
  }
  const multi = w.sections.multi,
    snap = multi.published;
  const source = snap?.demands.find((d) => d.id === q.weeklyDemandId);
  if (!snap || !source) return;
  const active = s.requests.filter(
    (r) => r.weeklyPlanId === q.weeklyPlanId && r.weeklyDemandId === source.id && r.status === "approved",
  );
  if (active.every((r) => r.groupId === q.groupId && r.purpose === q.purpose)) {
    source.groupId = q.groupId;
    source.title = q.purpose;
    return;
  }
  const slot = snap.slots.find((t) => source.slotIds.includes(t.id) && t.startAt === q.startAt && t.endAt === q.endAt);
  const allocation = snap.allocations.find((a) => a.slotId === slot?.id && a.demandId === source.id);
  if (!slot || !allocation) return;
  const ids = allocation.resourceIds.filter((id) => q.resourceIds.includes(id));
  if (!ids.length) return;
  allocation.resourceIds = allocation.resourceIds.filter((id) => !ids.includes(id));
  const segment: WorkspaceDemand = {
    ...source,
    id: crypto.randomUUID(),
    originalDemandId: source.originalDemandId ?? source.id,
    groupId: q.groupId,
    title: q.purpose,
    continuous: false,
    slotIds: [slot.id],
    negotiated: source.poolId && source.poolId !== "blue-a5"
      ? (w.meeting.green ?? []).filter(m => ids.includes(m.resourceId)).reduce((n, m) => n + m.cards, 0)
      : ids.length,
  };
  q.weeklyDemandId = segment.id;
  snap.demands.push(segment);
  snap.allocations.push({ ...allocation, demandId: segment.id, resourceIds: ids });
  multi.allocations = structuredClone(snap.allocations);
}

export function protectedRange(s: State, id: string, range: TimelineRange) {
  const r = s.resources.find((x) => x.id === id);
  return (
    !!r &&
    s.weeklyPlans.some(
      (p) => p.v2?.meeting && p.resourceIds?.includes(id) && isReserved(p, r) && overlaps(range, workspaceRange(p)),
    )
  );
}
