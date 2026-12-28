import { bookingAvailability } from "./priority";
import { shiftDate } from "./schedule";
import type { Booking, Resource, State, WeeklyExcelDemand, WeeklyExcelRow, WeeklyPeriod, WeeklyPlan, WeeklyPoolId } from "./types";
import {
  mergeWeeklyPeriods, parseWeeklyExcelTime, previousRegularBookings,
  weeklyBlockers, weeklyExcelRange, weeklyFlexibleRange, type WeeklyExcelValidation,
} from "./weekly-excel-plan";
import { chinaStamp, overlaps, subtractRanges } from "./weekly-workspace";

export const intakePools = ["blue-a5", "green-a3-bare", "green-a3-lingshu"] as const;
export const intakePool = (id: WeeklyPoolId) => intakePools.some(pool => pool === id);
export function intakePoolOf(r: Resource): typeof intakePools[number] | undefined {
  if (r.deleted || r.hidden) return;
  if (r.zone === "blue" && r.family === "A5") return "blue-a5";
  if (r.zone === "green" && r.family === "A3") return r.accessMode === "bare" ? "green-a3-bare" : "green-a3-lingshu";
}
export const intakeRackName = (r: Resource) => [r.location.trim(), r.rack?.trim() || "未登记机柜"].filter(Boolean).join(" · ");
export const weekdays = ["一", "二", "三", "四", "五", "六", "日"];

/** Each slot is displayed under the day the shift starts, including its following early morning. */
export function intakeSlots(week: string, blue: boolean) {
  const at = (day: number, hour: number) =>
    new Date(`${shiftDate(week, day)}T${String(hour).padStart(2, "0")}:00:00+08:00`).toISOString();
  const clock = (hour: number) => `${String(hour).padStart(2, "0")}:00`;
  return weekdays.flatMap((weekday, day) => {
    const slots: { label: string; from: number; to: number }[] = [];
    if (blue && day < 5) slots.push({ label: "中午", from: 12, to: 14 });
    if (day === 6 || (blue && day === 5)) {
      slots.push({ label: "上午", from: 9, to: 14 }, { label: "下午", from: 14, to: day === 6 ? 18 : 19 });
    }
    const evening = day === 6 ? 18 : [2, 4, 5].includes(day) ? 19 : 21;
    slots.push({ label: "晚上", from: evening, to: 24 }, { label: "凌晨", from: 24, to: 33 });
    return slots.map(({ label, from, to }) => ({
      id: `${day}-${from}`, day, date: shiftDate(week, day), weekday: `周${weekday}`,
      label: `${label} ${clock(from)}–${clock(to > 24 ? to - 24 : to)}`,
      startAt: at(day + Math.floor(from / 24), from % 24),
      endAt: at(day + Math.floor(to / 24), to % 24),
    }));
  });
}

export function intakeMachines(s: Pick<State, "resources">, p: WeeklyPlan, id: WeeklyPoolId, kind: "regular" | "multi" | "all-day") {
  const pool = p.v3?.pools[id];
  const ids = new Set(kind === "regular" ? pool?.regularResourceIds : kind === "multi" ? pool?.multiResourceIds : pool?.allDayResourceIds);
  return s.resources.filter(r => ids.has(r.id) && intakePoolOf(r) === id);
}

export function intakePriorRoutine(s: Pick<State, "resources" | "bookings" | "requests">, p: WeeklyPlan) {
  const range = weeklyExcelRange(shiftDate(p.weekStart, -7));
  const legacy = new Set(previousRegularBookings(s, p).map(b => b.id));
  const owners = new Map(s.requests.map(q => [q.id, q]));
  return s.bookings.filter(b => {
    if (b.status !== "scheduled" && b.status !== "released") return false;
    const owner = owners.get(b.requestId);
    return overlaps(b, range) && (b.weeklyUse === "regular" || legacy.has(b.id)
      || (owner?.weeklyPlanId && owner.weeklySection === "day" && Date.parse(owner.endAt) - Date.parse(owner.startAt) >= 6 * 86400000));
  });
}

export function effectiveWeeklyIntervals(resource: Resource, booking: Booking, peers: Booking[]) {
  return bookingAvailability(booking, peers, resource.sharingMode === "shared", resource.timeBlocks)
    .filter(piece => !piece.blockedBy.length && !piece.blockedByTimeBlocks.length);
}

export function intakePreviousGroups(s: Pick<State, "resources" | "bookings" | "requests">, p: WeeklyPlan, candidates = [
  ...intakeMachines(s, p, "blue-a5", "regular"), ...intakeMachines(s, p, "blue-a5", "all-day"),
]) {
  const range = weeklyExcelRange(shiftDate(p.weekStart, -7));
  const resources = new Map(candidates.map(r => [r.id, r]));
  const previous = new Map<string, Set<string>>();
  for (const booking of intakePriorRoutine(s, p)) {
    const resource = resources.get(booking.resourceId);
    if (!resource || !effectiveWeeklyIntervals(resource, booking, s.bookings).some(interval => overlaps(interval, range))) continue;
    const groups = previous.get(resource.id) ?? new Set<string>();
    groups.add(booking.groupId);
    previous.set(resource.id, groups);
  }
  return previous;
}

export function validateIntakeWorkbook(
  s: Pick<State, "resources" | "bookings" | "requests" | "groups" | "weeklyPlans">, p: WeeklyPlan, rows: WeeklyExcelRow[], now: string,
): WeeklyExcelValidation {
  const w = p.v3!;
  const issues = new Set<string>(), gaps: WeeklyExcelValidation["gaps"] = [], segments: WeeklyExcelValidation["segments"] = [];
  const range = weeklyExcelRange(p.weekStart);
  const selected = new Map(intakePools.map(pool => [pool, new Set(intakeMachines(s, p, pool, "multi").map(r => r.id))]));
  const regularIds = new Set(intakeMachines(s, p, "blue-a5", "regular").map(r => r.id));
  const allDayIds = new Set(w.pools["blue-a5"]?.allDayResourceIds);
  const hasModes = w.pools["blue-a5"]?.allDayResourceIds !== undefined;
  const dayPeriods = hasModes ? subtractRanges({ startAt: range.startAt, endAt: weeklyFlexibleRange(p).endAt }, intakeSlots(p.weekStart, true)) : [range];
  const key = (row: Pick<WeeklyExcelRow, "resourceId" | "groupId">) => JSON.stringify([row.resourceId, row.groupId]);
  const fixedRows = w.regular.filter(row => allDayIds.has(row.resourceId));
  const fixedKeys = new Set(fixedRows.map(key)), missingFixed = new Set(fixedKeys);
  const resources = new Map(s.resources.map(r => [r.id, r]));
  const demands = new Map(w.demands.map(d => [d.id, d]));
  const groupNames = new Map(s.groups.map(g => [g.id, g.name]));
  const priorAllDay = new Map(s.weeklyPlans.filter(plan => plan.weekStart < p.weekStart && plan.v3?.pools["blue-a5"]?.allDayResourceIds)
    .map(plan => [plan.id, new Set(plan.v3!.pools["blue-a5"]!.allDayResourceIds)]));
  const ownerPlan = new Map(s.requests.map(q => [q.id, q.weeklyPlanId]));
  const prior = intakePriorRoutine(s, p).filter(b => b.status === "scheduled" && b.priority === "normal"
    && b.startAt < range.startAt && b.endAt <= range.startAt && !priorAllDay.get(ownerPlan.get(b.requestId) ?? "")?.has(b.resourceId));
  const priorIds = new Set(prior.map(b => b.id));
  const perDemand = new Map<string, typeof segments>();
  const perMachine = new Map<string, typeof segments>();
  for (const [index, row] of rows.entries()) {
    const label = `分配明细第 ${index + 1} 条`;
    const resource = resources.get(row.resourceId), poolId = resource && intakePoolOf(resource);
    const demand = demands.get(row.demandId);
    const regular = row.kind === "regular";
    const fixed = allDayIds.has(row.resourceId);
    if (!resource || !poolId || !(regular ? fixed && poolId === "blue-a5" || regularIds.has(resource.id)
      : !fixed && row.kind === "multi" && selected.get(poolId)?.has(resource.id))) {
      issues.add(`${label}：服务器未参与该类排期`);
      continue;
    }
    if (fixed ? !!row.demandId || !fixedKeys.has(key(row)) || !groupNames.has(row.groupId)
      : !demand || demand.poolId !== poolId || demand.groupId !== row.groupId || !groupNames.has(row.groupId) || demand.kind !== (regular ? "day" : "multi")) {
      issues.add(`${label}：需求编号、服务器、分配类型或使用组不匹配`);
      continue;
    }
    let period: WeeklyPeriod = range;
    if (regular) {
      if (row.startAt || row.endAt) {
        issues.add(`${label}：常态分配的起止时间留空，由周计划确定`);
        continue;
      }
    } else {
      const allowed = mergeWeeklyPeriods(intakeSlots(p.weekStart, poolId === "blue-a5").filter(slot => demand?.slotIds?.includes(slot.id)));
      const startAt = parseWeeklyExcelTime(row.startAt), endAt = parseWeeklyExcelTime(row.endAt);
      if (!startAt || startAt >= endAt || !allowed.some(slot => slot.startAt <= startAt && endAt <= slot.endAt)) {
        issues.add(`${label}：多机起止时间须在该需求选择的时段内`);
        continue;
      }
      if (endAt <= now) {
        issues.add(`${label}：多机排期时段已结束，请安排剩余可用时段或填写处置说明`);
        continue;
      }
      if (!w.pools[poolId]?.cards[resource.id]) {
        issues.add(`${label}：服务器尚未确认可用卡数`);
        continue;
      }
      period = { startAt, endAt };
    }
    const coverage = regular && !fixed ? dayPeriods : [period];
    if (coverage.some(span => weeklyBlockers(s, resource, span, now, regular ? undefined : priorIds).length)) {
      issues.add(`${label}：${resource.name} 在排期内已有预约、维护或不可用`);
    }
    const segment = { ...row, ...period, demand };
    const peers = perMachine.get(resource.id) ?? [];
    const invalid = peers.some(other => overlaps(segment, other) && (
      segment.kind === "multi" && other.kind === "multi" ||
      regular && other.kind === "regular" && other.groupId === segment.groupId
    ));
    if (invalid || (regular && peers.filter(other => other.kind === "regular").length >= 2)) {
      issues.add(`${label}：${resource.name} 多机时段重叠，或常态分配重复及超过两组`);
    }
    peers.push(segment);
    perMachine.set(resource.id, peers);
    if (demand) {
      const allocations = perDemand.get(demand.id) ?? [];
      allocations.push(segment);
      perDemand.set(demand.id, allocations);
    } else {
      missingFixed.delete(key(row));
    }
    segments.push(segment);
  }
  for (const row of fixedRows) {
    if (missingFixed.has(key(row))) issues.add(`${resources.get(row.resourceId)?.name ?? row.resourceId}：缺少已配置的全天常态分配`);
  }
  for (const d of w.demands) {
    const label = `${groupNames.get(d.groupId) ?? d.groupId} · ${d.purpose}`;
    const assigned = perDemand.get(d.id) ?? [];
    if (d.kind === "day") {
      const count = new Set(assigned.map(row => row.resourceId)).size;
      if (d.actual === undefined || count > d.actual) issues.add(`${label}：请核对实际台数与协商结果`);
      else if (count < d.actual) gaps.push({ id: d.id, label, message: `已排 ${count}/${d.actual} 台` });
      continue;
    }
    if (!assigned.length) gaps.push({ id: d.id, label, message: d.priority ? "优先需求未排入" : "多机需求未排入" });
    for (const period of mergeWeeklyPeriods(assigned)) {
      const points = [...new Set(assigned.filter(a => overlaps(a, period)).flatMap(a => [a.startAt, a.endAt]))].sort();
      for (const start of points.slice(0, -1)) {
        const ids = new Set(assigned.filter(a => a.startAt <= start && start < a.endAt).map(a => a.resourceId));
        const cards = [...ids].reduce((sum, id) => sum + (w.pools[d.poolId]?.cards[id] ?? 0), 0);
        if (cards < d.quantity) issues.add(`${label}：${chinaStamp(start)} 仅安排 ${cards} 卡，需求为 ${d.quantity} 卡`);
      }
    }
  }
  return { issues: [...issues], gaps, segments: segments.flatMap(row => {
    if (row.kind !== "regular") return [row];
    const groupCount = perMachine.get(row.resourceId)!.filter(peer => peer.kind === "regular").length;
    const coverage = allDayIds.has(row.resourceId) ? [range] : dayPeriods;
    return coverage.map(span => ({ ...row, ...span, sharedRoutine: groupCount === 2, weeklyExclusive: groupCount === 1 }));
  }) };
}

export function intakeScheduleSummary(s: Pick<State, "resources" | "bookings" | "requests">, p: WeeklyPlan) {
  const regular = new Map<string, Set<string>>();
  const multi = new Map<string, { demand: WeeklyExcelDemand; rack: string; groupId: string; purpose: string; periods: WeeklyPeriod[] }>();
  const w = p.v3!, resources = new Map(s.resources.map(r => [r.id, r]));
  const demands = new Map(w.demands.map(d => [d.id, d]));
  const related = new Map(s.requests.filter(q => q.weeklyPlanId === p.id).map(q => [q.id, q.weeklyDemandId]));
  const bounds = weeklyExcelRange(p.weekStart);
  const open = intakeSlots(p.weekStart, true)[0].startAt;
  const peers = new Map<string, Booking[]>();
  for (const booking of s.bookings) {
    if ((booking.status !== "scheduled" && booking.status !== "released") || booking.endAt <= open || booking.startAt >= bounds.endAt) continue;
    const list = peers.get(booking.resourceId) ?? [];
    list.push(booking);
    peers.set(booking.resourceId, list);
  }
  for (const booking of [...peers.values()].flat()) {
    const resource = resources.get(booking.resourceId);
    if (!related.has(booking.requestId) || !resource || resource.deleted || (booking.status !== "scheduled" && booking.status !== "released")) continue;
    const effective = effectiveWeeklyIntervals(resource, booking, peers.get(resource.id)!)
      .map(piece => ({ startAt: piece.startAt > open ? piece.startAt : open, endAt: piece.endAt < bounds.endAt ? piece.endAt : bounds.endAt }))
      .filter(piece => piece.startAt < piece.endAt);
    if (!effective.length) continue;
    if (booking.weeklyUse === "regular") {
      const groups = regular.get(resource.id) ?? new Set<string>();
      groups.add(booking.groupId);
      regular.set(resource.id, groups);
    } else if (booking.weeklyUse === "multi") {
      const demand = demands.get(related.get(booking.requestId) ?? "");
      if (!demand) continue;
      const rack = demand.poolId === "blue-a5" ? intakeRackName(resource) : "";
      const key = JSON.stringify([demand.id, rack, booking.groupId, booking.purpose]);
      const match = multi.get(key);
      if (match) match.periods.push(...effective);
      else multi.set(key, { rack, groupId: booking.groupId, purpose: booking.purpose, demand, periods: effective });
    }
  }
  return {
    regular: [...regular].map(([resourceId, groupIds]) => ({ resourceId, groupIds: [...groupIds] })),
    multi: [...multi.values()].flatMap(({ demand, rack, groupId, purpose, periods }) => mergeWeeklyPeriods(periods).map(period => ({
      ...period, demandId: demand.id, poolId: demand.poolId, rack, groupId, purpose,
      user: demand.user, quantity: demand.quantity, priority: !!demand.priority,
    }))),
  };
}
