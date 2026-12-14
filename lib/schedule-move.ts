import type { Actor, Booking, Resource, State, UsageRequest, WeeklyPlan, WeeklyServerAssignment, WeeklyServerRow, WeeklySlot, WeeklyWorkspace, WorkspaceAllocation } from "./types";
import type { TimelineRange } from "./schedule";
import { overlappingTimeBlocks, timeBlockTitle } from "./resource-time-blocks";
import { blueA5, meetsRackRequirement, overlaps, subtractRanges, workspaceRange } from "./weekly-workspace";
import { intakePoolOf } from "./weekly-intake";
import { weeklyMultiOverrides } from "./priority";
import { isReserved } from "./weekly-meeting";

export type ScheduleMove = { bookingId: string; resourceId: string };
type AffectedInterval = Pick<Booking, "resourceId" | "groupId" | "purpose" | "startAt" | "endAt">;
type RoutineChange = AffectedInterval & { kind: "pause" | "restore" };
type PriorityReplacement = AffectedInterval & { priority: "high" | "urgent" };
type Schedule = Pick<State, "bookings" | "requests" | "resources" | "weeklyPlans">;

export const availableMoveTarget = (r: Resource) => !r.deleted && !r.hidden && r.status === "available";
export const compatibleMoveTarget = (source: Resource, target: Resource) =>
  target.zone === source.zone && target.type === source.type && target.accessMode === source.accessMode;

export function movableBooking(booking: Booking, request: UsageRequest | undefined, now: string) {
  return booking.status === "scheduled" && booking.startAt > now && request?.status === "approved"
    && !request.pendingExtension && (!request.weeklyPlanId || request.weeklySection === "multi")
    && booking.startAt === request.startAt && booking.endAt === request.endAt && !booking.parentId;
}

type WeeklyMove = { plan: WeeklyPlan; slot: WeeklySlot; allocation: WorkspaceAllocation; from: string; to: string };
type MoveCheck = { message: string; status: number };
const rejected = (message: string, status = 409): never => { throw Object.assign(new Error(message), { status }); };

function routineRanges(workspace: WeeklyWorkspace, row: WeeklyServerRow, range: TimelineRange) {
  const reassignments = (workspace.routineReassignments ?? [])
    .filter(change => change.resourceId === row.resourceId && overlaps(change, range));
  const suppressions = workspace.suppressions.filter(change => change.resourceId === row.resourceId);
  const ranges: (WeeklyServerAssignment & TimelineRange)[] = [];
  for (const assignment of row.assignments) {
    let pieces = [{ ...assignment, ...range }];
    for (const change of reassignments) {
      pieces = pieces.flatMap(piece => {
        if (piece.groupId !== change.fromGroupId || !overlaps(piece, change)) return [piece];
        const reassigned = { ...piece, groupId: change.groupId, purpose: change.purpose,
          startAt: piece.startAt > change.startAt ? piece.startAt : change.startAt,
          endAt: piece.endAt < change.endAt ? piece.endAt : change.endAt };
        return [...subtractRanges(piece, [change]).map(remaining => ({ ...piece, ...remaining })), reassigned];
      });
    }
    for (const piece of pieces) {
      const excluded = suppressions.filter(change => !change.groupId || change.groupId === piece.groupId);
      const covered = ranges.filter(existing => existing.groupId === piece.groupId);
      for (const interval of subtractRanges({ startAt: piece.startAt, endAt: piece.endAt }, [...excluded, ...covered]))
        ranges.push({ ...piece, ...interval });
    }
  }
  return ranges;
}

function prepareScheduleMoves(s: Schedule, moves: ScheduleMove[], now: string, actor: Pick<Actor, "userId" | "displayName">) {
  const bookings = new Map(s.bookings.map(b => [b.id, b]));
  const requests = new Map(s.requests.map(r => [r.id, r]));
  const resources = new Map(s.resources.map(r => [r.id, r]));
  const byRequest = new Map<string, Map<string, string>>();
  const weekly: WeeklyMove[] = [];
  const destinations = new Map<string, string>();
  for (const move of moves) {
    const booking = bookings.get(move.bookingId);
    const request = booking && requests.get(booking.requestId);
    const source = booking && resources.get(booking.resourceId);
    const target = resources.get(move.resourceId);
    if (!booking || !request || !source || !movableBooking(booking, request, now))
      return rejected("排期已变化，或不属于尚未开始的完整预约，请重新选择。");
    if (!target || !availableMoveTarget(target))
      return rejected("目标机器不可用，请重新选择。");
    if (!compatibleMoveTarget(source, target))
      return rejected(`${target.ip} 与原机器的区域、硬件规格或使用方式不同。`);
    if (target.id === source.id || destinations.has(booking.id))
      return rejected("同一条排期只能指定一个不同的目标机器。", 400);
    if (!request.resourceIds.includes(source.id) || s.bookings.some(b => b.id !== booking.id
      && b.requestId === request.id && b.resourceId === source.id))
      return rejected("该机器的预约已有部分取消、抢占或续期，请先通过原申请处理。");
    const blocks = overlappingTimeBlocks(target, booking);
    if (blocks.length) return rejected(`${target.ip} 在该时段有 ${blocks.map(timeBlockTitle).join("、")}。`);
    const assigned = byRequest.get(request.id) ?? new Map<string, string>();
    assigned.set(source.id, target.id);
    byRequest.set(request.id, assigned);
    destinations.set(booking.id, target.id);
    if (request.weeklyPlanId) {
      const plan = s.weeklyPlans.find(p => p.id === request.weeklyPlanId);
      if (plan?.v3?.workflow === "intake" && booking.weeklyUse === "multi") {
        const id = intakePoolOf(source), pool = id && plan.v3.pools[id];
        if (!pool || intakePoolOf(target) !== id || !pool.multiResourceIds?.includes(target.id)
          || pool.cards[target.id] < pool.cards[source.id])
          return rejected(`${target.ip} 须在本周参与的同一多机资源池内，且可用卡数不能减少。`);
        continue;
      }
      const section = plan?.v2?.sections.multi;
      const snapshot = section?.published;
      const demand = snapshot?.demands.find(d => d.id === request.weeklyDemandId);
      const slot = snapshot?.slots.find(slot => demand?.slotIds.includes(slot.id) &&
        slot.startAt === booking.startAt && slot.endAt === booking.endAt);
      const allocation = snapshot?.allocations.find(a => a.slotId === slot?.id && a.demandId === request.weeklyDemandId
        && a.resourceIds.includes(source.id));
      if (!plan || section?.status !== "published" || !slot || !allocation || !demand)
        return rejected("周多机排期正在重新编排，或已拆分为部分时段。请核对周计划后重试。");
      if (demand.poolId && demand.poolId !== "blue-a5") {
        const machines = plan.v2?.meeting?.green?.filter(m => m.poolId === demand.poolId);
        const from = machines?.find(m => m.resourceId === source.id), to = machines?.find(m => m.resourceId === target.id);
        if (!from || !to || intakePoolOf(target) !== demand.poolId || to.cards < from.cards)
          return rejected("请换到本周同资源池、可用卡数不少于原机的机器。");
      } else if (!blueA5(target) || !plan.resourceIds?.includes(target.id) || isReserved(plan, target))
        return rejected(`${target.ip} 不在此周计划的资源池内。`);
      // Rebuilding uses one published group for every machine and slot of this demand.
      if (booking.groupId !== demand.groupId || request.groupId !== demand.groupId)
        return rejected(`「${booking.purpose}」的使用组与已发布周计划不一致，请先核对并统一使用组再换机。`);
      if (plan.v2!.suppressions.some(x => x.resourceId === target.id && (!x.groupId || x.groupId === demand.groupId) && overlaps(x, slot)))
        return rejected(`${target.ip} 的目标时段已从此组周计划取消。`);
      weekly.push({ plan, slot, allocation, from: source.id, to: target.id });
    }
  }

  for (const [id, assigned] of byRequest) {
    const request = requests.get(id)!;
    const resourceIds = request.resourceIds.map(resourceId => assigned.get(resourceId) ?? resourceId);
    if (new Set(resourceIds).size !== resourceIds.length) return rejected(`「${request.purpose}」的目标机器重复。`);
    requests.set(id, { ...request, resourceIds });
  }

  const touchedPlans = new Map<string, WeeklyPlan>();
  const changedSlots = new Map<string, { before: Set<string>; after: Set<string>; slot: WeeklySlot; plan: WeeklyPlan }>();
  for (const { plan, slot } of weekly) {
    if (changedSlots.has(`${plan.id}/${slot.id}`)) continue;
    const copy = touchedPlans.get(plan.id) ?? structuredClone(plan);
    touchedPlans.set(plan.id, copy);
    const snap = copy.v2!.sections.multi.published!;
    const allocations = snap.allocations.filter(a => a.slotId === slot.id);
    // A meeting slot can reuse a machine after cancellation while retaining its published history.
    const live = copy.v2!.meeting ? s.bookings.filter(booking => {
      const owner = requests.get(booking.requestId);
      return booking.status === "scheduled" && owner?.weeklyPlanId === plan.id
        && owner.weeklySection === "multi" && overlaps(booking, slot);
    }) : undefined;
    const before = new Set(live ? live.map(booking => booking.resourceId) : allocations.flatMap(a => a.resourceIds));
    for (const a of allocations) {
      const mapping = new Map(weekly.filter(m => m.plan.id === plan.id && m.slot.id === slot.id && m.allocation.demandId === a.demandId)
        .map(({ from, to }) => [from, to]));
      a.resourceIds = a.resourceIds.map(id => mapping.get(id) ?? id);
    }
    const ids = allocations.flatMap(a => a.resourceIds);
    const after = new Set(live ? live.map(booking => destinations.get(booking.id) ?? booking.resourceId) : ids);
    if (!live && after.size !== ids.length) return rejected(`周计划「${slot.label}」有多机任务占用同一机器。`);
    changedSlots.set(`${plan.id}/${slot.id}`, { before, after, slot, plan: copy });
  }
  for (const plan of touchedPlans.values()) {
    const section = plan.v2!.sections.multi;
    const snapshot = section.published!;
    for (const demand of snapshot.demands) {
      if (!weekly.some(m => m.plan.id === plan.id && m.allocation.demandId === demand.id)) continue;
      const allocations = snapshot.allocations.filter(a => a.demandId === demand.id);
      if (demand.continuous && new Set(allocations.map(a => JSON.stringify([...a.resourceIds].sort()))).size > 1)
        return rejected(`「${demand.title}」是连续任务，请对所有关联时段安排相同的一组机器。`);
      if (allocations.some(a => !meetsRackRequirement(demand, a.resourceIds, resources)))
        return rejected(`「${demand.title}」的同柜机器数不足。`);
    }
    section.allocations = structuredClone(snapshot.allocations);
    plan.updatedAt = now;
  }

  // Audit every modified record, including both retained fragments of a split routine booking.
  const affectedBookingIds = new Set<string>();
  function saveBooking(booking: Booking) {
    bookings.set(booking.id, booking);
    affectedBookingIds.add(booking.id);
  }
  for (const [id, resourceId] of destinations) saveBooking({ ...bookings.get(id)!, resourceId, updatedAt: now });
  const conflictChecks = new Set(destinations.keys());
  const routineChanges: RoutineChange[] = [];
  const priorityReplacements: PriorityReplacement[] = [];
  const affectedDayRequests = new Set<string>();
  for (const { slot, before, after, plan } of changedSlots.values()) {
    // Capture the exact overlaps before splitting. Elevated bookings need separate approval at commit.
    for (const booking of bookings.values()) {
      if (booking.status !== "scheduled" || before.has(booking.resourceId) || !after.has(booking.resourceId) || !overlaps(booking, slot)) continue;
      const owner = requests.get(booking.requestId);
      if (owner?.weeklyPlanId !== plan.id || owner.weeklySection !== "day") continue;
      if (owner.pendingExtension) return rejected("目标机器存在待审批续期，请先处理续期。");
      affectedDayRequests.add(owner.id);
      const interval = { resourceId: booking.resourceId, groupId: booking.groupId, purpose: booking.purpose,
        startAt: booking.startAt > slot.startAt ? booking.startAt : slot.startAt,
        endAt: booking.endAt < slot.endAt ? booking.endAt : slot.endAt };
      if (booking.priority === "normal") routineChanges.push({ kind: "pause", ...interval });
      else priorityReplacements.push({ priority: booking.priority, ...interval });
      const [first, ...rest] = subtractRanges(booking, [slot]);
      saveBooking(first ? { ...booking, ...first, updatedAt: now } : { ...booking, status: "cancelled", updatedAt: now });
      for (const range of rest) {
        saveBooking({ ...booking, ...range, id: crypto.randomUUID(), parentId: booking.id, createdAt: now, updatedAt: now });
      }
    }
    const workspace = plan.v2!;
    const bounds = workspaceRange(plan);
    const restore = { startAt: slot.startAt > bounds.startAt ? slot.startAt : bounds.startAt,
      endAt: slot.endAt < bounds.endAt ? slot.endAt : bounds.endAt };
    if (restore.startAt >= restore.endAt) continue;
    for (const row of workspace.sections.day.published?.rows ?? []) {
      if (!before.has(row.resourceId) || after.has(row.resourceId)) continue;
      for (const { groupId, purpose, demandId, startAt, endAt } of routineRanges(workspace, row, restore)) {
        const range = { startAt, endAt };
        const requestId = crypto.randomUUID();
        const booking: Booking = { ...range, id: crypto.randomUUID(), requestId, resourceId: row.resourceId, groupId,
          ...(workspace.meeting && row.assignments.length > 1 ? { sharedRoutine: true } : {}),
          purpose: purpose || "常态分配", priority: "normal", status: "scheduled", parentId: "", createdAt: now, updatedAt: now };
        requests.set(requestId, { ...range, id: requestId, weeklyPlanId: plan.id, weeklyDemandId: demandId, weeklySection: "day",
          resourceIds: [row.resourceId], groupId, purpose: booking.purpose, priority: "normal", status: "approved",
          applicantId: actor.userId, applicantName: actor.displayName, createdAt: now, reviewedAt: now, reviewer: actor.displayName,
          reviewNote: "批量换机后恢复周计划常态分配" });
        saveBooking(booking);
        conflictChecks.add(booking.id);
        routineChanges.push({ kind: "restore", resourceId: booking.resourceId, groupId, purpose: booking.purpose, ...range });
      }
    }
  }

  const scheduled = [...bookings.values()].filter(b => b.status === "scheduled");
  for (const id of affectedDayRequests) {
    if (!scheduled.some(b => b.requestId === id && b.endAt > now))
      requests.set(id, { ...requests.get(id)!, status: "cancelled" });
  }
  const conflicts: string[] = [];
  for (const id of conflictChecks) {
    const b = bookings.get(id)!;
    const resource = resources.get(b.resourceId)!;
    const overlapsBooking = scheduled.find(other => {
      if (other.id === id || other.resourceId !== b.resourceId || !overlaps(b, other)) return false;
      if (weeklyMultiOverrides(b, other)) return false;
      const left = requests.get(b.requestId), right = requests.get(other.requestId);
      if (other.priority !== b.priority || left?.weeklySection === "multi" || right?.weeklySection === "multi") return true;
      if (b.sharedRoutine || other.sharedRoutine)
        return !(b.sharedRoutine && other.sharedRoutine && left?.weeklyPlanId && left.weeklyPlanId === right?.weeklyPlanId);
      return resource.sharingMode !== "shared";
    });
    if (overlapsBooking) conflicts.push(`${resource.ip}：「${b.purpose}」与「${overlapsBooking.purpose}」重叠。`);
  }
  return { bookings: [...bookings.values()], requests: [...requests.values()], affectedBookingIds, routineChanges, priorityReplacements,
    weeklyPlans: s.weeklyPlans.map(plan => touchedPlans.get(plan.id) ?? plan), conflicts };
}

export function previewScheduleMoves(s: Schedule, moves: ScheduleMove[], now: string, actor: Pick<Actor, "userId" | "displayName">):
  { schedule: ReturnType<typeof prepareScheduleMoves>; error: null } | { schedule: null; error: MoveCheck } {
  try { return { schedule: prepareScheduleMoves(s, moves, now, actor), error: null }; }
  catch (error) {
    if (error instanceof Error && "status" in error) return { schedule: null, error: error as MoveCheck };
    throw error;
  }
}
