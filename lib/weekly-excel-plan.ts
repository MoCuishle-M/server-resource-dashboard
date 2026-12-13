import { shiftDate } from "./schedule";
import { overlappingTimeBlocks } from "./resource-time-blocks";
import { chinaStamp, makeWeeklySlots, overlaps, subtractRanges } from "./weekly-workspace";
import type {
  Resource, State, WeeklyExcelDemand, WeeklyExcelPool, WeeklyExcelRow, WeeklyPeriod, WeeklyPlan, WeeklyPoolId,
} from "./types";

export const weeklyPools: Record<WeeklyPoolId, string> = {
  "blue-a5": "蓝区 A5",
  "green-a5": "绿区 A5",
  "green-a3-bare": "绿区 A3 裸机",
  "green-a3-lingshu": "绿区 A3 灵枢",
};
export const weeklyPoolIds = Object.keys(weeklyPools) as WeeklyPoolId[];
export const weeklyRowLabels = { regular: "常态", day: "白天", multi: "多机" } as const;
export const currentWeeklyWindowRules = 3;

const weeklyTime = (week: string, day: number, hour: number) =>
  new Date(`${shiftDate(week, day)}T${String(hour).padStart(2, "0")}:00:00+08:00`).toISOString();

export function weeklyExcelRange(week: string) {
  return { collectionAt: weeklyTime(week, 0, 9), startAt: weeklyTime(week, 0, 14), endAt: weeklyTime(week, 7, 14) };
}

export function weeklyPoolOf(r: Resource): WeeklyPoolId | undefined {
  if (r.deleted || r.hidden || !r.rack?.trim()) return;
  if (r.zone === "blue" && r.family === "A5") return "blue-a5";
  if (r.zone === "green" && r.family === "A5") return "green-a5";
  if (r.zone === "green" && r.family === "A3") return r.accessMode === "bare" ? "green-a3-bare" : "green-a3-lingshu";
}

export const rackKey = (r: Resource) => JSON.stringify([r.location.trim(), r.rack?.trim()]);
export const rackName = (r: Resource) => [r.location.trim(), r.rack?.trim()].filter(Boolean).join(" · ");
export const inferredWeeklyCards = (r: Resource) => Number(r.type.match(/(?:^|[^0-9])([0-9]{1,3})\s*卡/)?.[1] ?? 0);

export function weeklyMachinePool(s: Pick<State, "resources">, id: WeeklyPoolId, pool: WeeklyExcelPool, kind?: WeeklyExcelRow["kind"]) {
  const racks = kind === "regular" ? [pool.regularRack] : kind ? pool.flexibleRacks : [pool.regularRack, ...pool.flexibleRacks];
  return s.resources.filter(r => weeklyPoolOf(r) === id && racks.includes(rackKey(r)));
}

export function previousRegularBookings(s: Pick<State, "bookings" | "requests">, p: WeeklyPlan) {
  const prior = weeklyExcelRange(shiftDate(p.weekStart, -7));
  const requests = new Set(s.requests.filter(q => q.status === "approved" && q.priority === "normal" && q.weeklySection !== "multi"
    && q.startAt <= prior.startAt && q.endAt >= prior.endAt).map(q => q.id));
  return s.bookings.filter(b => requests.has(b.requestId)
    && (b.status === "scheduled" || b.status === "released")
    && b.priority === "normal" && b.startAt <= prior.startAt && b.endAt >= prior.endAt);
}

export function previousWeeklyRegular(s: Pick<State, "weeklyPlans" | "bookings" | "requests">, p: WeeklyPlan, poolId: WeeklyPoolId, resources: Resource[]) {
  const plans = s.weeklyPlans;
  const ids = new Set(resources.filter(r => weeklyPoolOf(r) === poolId).map(r => r.id));
  const previous = plans.filter(q => q.weekStart < p.weekStart && q.v3?.published && q.v3.pools[poolId])
    .sort((a, b) => b.weekStart.localeCompare(a.weekStart))[0];
  const assigned = previous?.v3?.draft?.rows.filter(row => row.kind === "regular" && ids.has(row.resourceId)) ?? [];
  if (assigned.length) return assigned;
  const legacy = plans.filter(q => q.weekStart < p.weekStart && q.status === "published")
    .sort((a, b) => b.weekStart.localeCompare(a.weekStart))
    .map(q => q.v2?.sections.day.published?.rows ?? q.rows ?? [])
    .find(rows => rows.some(row => row.assignments.length && ids.has(row.resourceId)));
  const regularRow = (resourceId: string, groupId: string): WeeklyExcelRow => ({ kind: "regular", resourceId, groupId, demandId: "", startAt: "", endAt: "" });
  if (legacy) return legacy.filter(row => ids.has(row.resourceId)).flatMap(row => row.assignments.map(a => regularRow(row.resourceId, a.groupId)));
  const baseline = previousRegularBookings(s, p).filter(b => ids.has(b.resourceId));
  return [...new Map(baseline.map(b => [`${b.resourceId}/${b.groupId}`, regularRow(b.resourceId, b.groupId)])).values()];
}

export function mergeWeeklyPeriods(periods: WeeklyPeriod[]): WeeklyPeriod[] {
  const result: WeeklyPeriod[] = [];
  for (const range of periods.slice().sort((a, b) => a.startAt.localeCompare(b.startAt))) {
    const last = result.at(-1);
    if (last && last.endAt >= range.startAt) last.endAt = last.endAt >= range.endAt ? last.endAt : range.endAt;
    else result.push({ startAt: range.startAt, endAt: range.endAt });
  }
  return result;
}

export function weeklyNightWindows(week: string) {
  return mergeWeeklyPeriods(makeWeeklySlots(week).filter(slot => slot.id.endsWith("-晚上") || slot.id.endsWith("-凌晨")));
}

export function weeklyWindowRules(p: WeeklyPlan) {
  return p.v3?.published ? p.v3.published.windowRulesVersion ?? 1 : currentWeeklyWindowRules;
}

export function weeklyFlexibleRange(p: WeeklyPlan): WeeklyPeriod {
  const { startAt, endAt } = weeklyExcelRange(p.weekStart);
  return weeklyWindowRules(p) >= 3
    ? { startAt: weeklyTime(p.weekStart, 0, 12), endAt: weeklyTime(p.weekStart, 7, 12) }
    : { startAt, endAt };
}

export function weeklyWindows(p: WeeklyPlan, pool: Pick<WeeklyExcelPool, "extraWindows" | "multiWindows">, kind: WeeklyExcelRow["kind"]) {
  const week = p.weekStart;
  const { startAt, endAt } = weeklyExcelRange(week);
  const full = { startAt, endAt };
  if (kind === "regular") return [full];
  const flexible = weeklyFlexibleRange(p), rules = weeklyWindowRules(p);
  const extraWindows = pool.extraWindows.filter(win => win.startAt < flexible.endAt)
    .map(win => ({ startAt: win.startAt, endAt: win.endAt < flexible.endAt ? win.endAt : flexible.endAt }));
  const periods = pool.multiWindows ?? [...weeklyNightWindows(week), ...extraWindows];
  const sundayStart = weeklyTime(week, 6, 9);
  const opensWeekdaysAndSunday = rules >= 2;
  if (opensWeekdaysAndSunday && pool.multiWindows === undefined) {
    const lunchDays = rules === 2 ? [1, 2, 3, 4, 7] : [0, 1, 2, 3, 4];
    for (const day of lunchDays) periods.push({ startAt: weeklyTime(week, day, 12), endAt: weeklyTime(week, day, 14) });
    periods.push({ startAt: sundayStart, endAt: weeklyTime(week, 7, 9) });
  }
  const multi = mergeWeeklyPeriods(periods);
  // Keep next Monday lunch free for the incoming week. Regular cabinets still hand over at 14:00.
  if (kind === "day") return subtractRanges({ startAt, endAt: flexible.endAt }, multi);
  // Display Sunday separately from Saturday night. Both remain open across 09:00.
  return opensWeekdaysAndSunday ? multi.flatMap(win => win.startAt < sundayStart && sundayStart < win.endAt
    ? [{ startAt: win.startAt, endAt: sundayStart }, { startAt: sundayStart, endAt: win.endAt }] : [win]) : multi;
}

export function parseWeeklyExcelTime(value: string) {
  const stamp = value.trim().replace("T", " ");
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(stamp)) return "";
  const date = new Date(`${stamp.replace(" ", "T")}:00+08:00`);
  return Number.isFinite(date.getTime()) && chinaStamp(date.toISOString()) === stamp ? date.toISOString() : "";
}

export function weeklyBlockers(s: Pick<State, "bookings">, r: Resource, range: WeeklyPeriod, now: string, continuing?: ReadonlySet<string>): WeeklyPeriod[] {
  const future = { startAt: range.startAt < now ? now : range.startAt, endAt: range.endAt };
  if (future.startAt >= future.endAt) return [];
  if (r.status !== "available") return [future];
  return mergeWeeklyPeriods([
    ...overlappingTimeBlocks(r, future),
    ...s.bookings.filter(b => b.resourceId === r.id && b.status === "scheduled" && !continuing?.has(b.id) && overlaps(b, future)),
  ].map(b => ({
    startAt: b.startAt > future.startAt ? b.startAt : future.startAt,
    endAt: b.endAt < future.endAt ? b.endAt : future.endAt,
  })));
}

export function weeklyDayShareCount(demand: WeeklyExcelDemand) {
  return demand.shareCount ?? (demand.share ? demand.actual ?? 0 : 0);
}

export function weeklyDayCapacity(s: Pick<State, "resources" | "bookings">, p: WeeklyPlan, id: WeeklyPoolId, now: string) {
  const pool = p.v3!.pools[id]!;
  const machines = weeklyMachinePool(s, id, pool, "day");
  const windows = weeklyWindows(p, pool, "day").filter(win => win.endAt > now);
  const available = windows.length
    ? machines.filter(r => windows.every(win => !weeklyBlockers(s, r, win, now).length)).length
    : 0;
  const demands = p.v3!.demands.filter(d => d.kind === "day" && d.poolId === id);
  const requested = demands.reduce((total, d) => total + d.quantity, 0);
  const negotiated = demands.reduce((total, d) => total + (d.actual ?? 0), 0);
  return {
    machines: machines.length, available, requested, negotiated,
    requestedOver: Math.max(0, requested - available),
    negotiatedOver: Math.max(0, negotiated - available),
    pending: demands.filter(d => d.actual === undefined).length,
  };
}

type Segment = WeeklyExcelRow & { demand?: WeeklyExcelDemand; weeklyExclusive?: boolean; sharedRoutine?: boolean };
export type WeeklyExcelValidation = {
  issues: string[];
  gaps: { id: string; label: string; message: string }[];
  segments: Segment[];
};

export function validateWeeklyExcel(s: Pick<State, "resources" | "groups" | "bookings" | "requests">, p: WeeklyPlan, rows: WeeklyExcelRow[], now: string): WeeklyExcelValidation {
  const w = p.v3!;
  const issues = new Set<string>(), gaps: WeeklyExcelValidation["gaps"] = [], segments: Segment[] = [];
  const groups = new Set(s.groups.map(g => g.id)), resources = new Map(s.resources.map(r => [r.id, r]));
  const demandById = new Map(w.demands.map(d => [d.id, d]));
  const { startAt, endAt } = weeklyExcelRange(p.weekStart);
  const regularAssignments = new Set(rows.filter(row => row.kind === "regular").map(row => `${row.resourceId}/${row.groupId}`));
  const continuing = new Set(previousRegularBookings(s, p)
    .filter(b => regularAssignments.has(`${b.resourceId}/${b.groupId}`)).map(b => b.id));
  for (const [n, row] of rows.entries()) {
    const label = `分配明细第 ${n + 1} 条`;
    const r = resources.get(row.resourceId), poolId = r && weeklyPoolOf(r);
    const pool = poolId && w.pools[poolId];
    const demand = demandById.get(row.demandId);
    if (!r || !pool || !(row.kind === "regular" ? pool.regularRack === rackKey(r) : pool.flexibleRacks.includes(rackKey(r)))) {
      issues.add(`${label}：服务器不在该类型的参与机柜内`);
      continue;
    }
    if (row.kind === "regular" ? !groups.has(row.groupId) || !!row.demandId : !demand || demand.kind !== row.kind || demand.poolId !== poolId || demand.groupId !== row.groupId) {
      issues.add(`${label}：需求编号、使用组、资源池或分配类型不匹配`);
      continue;
    }
    if (row.kind === "multi" && !pool.cards[row.resourceId]) {
      issues.add(`${label}：服务器尚未确认卡数`);
      continue;
    }
    const windows = weeklyWindows(p, pool, row.kind);
    let ranges = windows;
    if (row.startAt || row.endAt || row.kind === "multi") {
      const from = parseWeeklyExcelTime(row.startAt), to = parseWeeklyExcelTime(row.endAt);
      const allowed = row.kind === "multi" ? mergeWeeklyPeriods(windows) : windows;
      if (!from || !to || from >= to || !allowed.some(win => win.startAt <= from && to <= win.endAt)) {
        issues.add(`${label}：日期时间无效，或超出该资源池开放时段`);
        continue;
      }
      ranges = [{ startAt: from, endAt: to }];
    }
    for (const range of ranges) {
      if (weeklyBlockers(s, r, range, now, row.kind === "regular" ? continuing : undefined).length) issues.add(`${label}：${r.name} 在 ${chinaStamp(range.startAt)} 至 ${chinaStamp(range.endAt)} 有预约、维护或不可用`);
      segments.push({ ...row, ...range, demand });
    }
  }
  const perMachine = new Map<string, Segment[]>();
  const perDemand = new Map<string, Segment[]>();
  const sharedRanges = new Map<Segment, WeeklyPeriod[]>();
  const shareableRanges = new Map<Segment, WeeklyPeriod[]>();
  function recordRange(bySegment: Map<Segment, WeeklyPeriod[]>, segment: Segment, range: WeeklyPeriod) {
    const ranges = bySegment.get(segment);
    if (ranges) ranges.push(range);
    else bySegment.set(segment, [range]);
  }
  for (const segment of segments) {
    const sameMachine = perMachine.get(segment.resourceId) ?? [];
    const r = resources.get(segment.resourceId)!;
    for (const other of sameMachine) {
      if (!overlaps(segment, other)) continue;
      if (segment.groupId === other.groupId || segment.kind === "multi" || other.kind === "multi" || segment.kind !== other.kind
        || r.sharingMode !== "shared" || (segment.kind === "day" && (!weeklyDayShareCount(segment.demand!) || !weeklyDayShareCount(other.demand!)))) {
        issues.add(`${r.name}：同一时段重复占用或未获准共用`);
      } else if (segment.kind === "day") {
        const range = {
          startAt: segment.startAt > other.startAt ? segment.startAt : other.startAt,
          endAt: segment.endAt < other.endAt ? segment.endAt : other.endAt,
        };
        recordRange(sharedRanges, segment, range);
        recordRange(sharedRanges, other, range);
      }
    }
    sameMachine.push(segment);
    perMachine.set(segment.resourceId, sameMachine);
    if (segment.demandId) {
      const sameDemand = perDemand.get(segment.demandId) ?? [];
      sameDemand.push(segment);
      perDemand.set(segment.demandId, sameDemand);
    }
  }
  for (const d of w.demands) {
    const pool = w.pools[d.poolId];
    const label = `${s.groups.find(g => g.id === d.groupId)?.name ?? d.groupId} · ${d.purpose}`;
    if (!pool) { issues.add(`${label}：资源池已失效`); continue; }
    if (d.kind === "day" && d.actual === undefined) { issues.add(`${label}：请填写白天协商台数`); continue; }
    const assigned = perDemand.get(d.id) ?? [];
    const unit = d.kind === "day" ? "台" : "卡";
    const required = d.kind === "day" ? d.actual! : d.quantity;
    const windows = d.kind === "day" ? weeklyWindows(p, pool, "day") : mergeWeeklyPeriods(assigned);
    const shareLimit = d.kind === "day" ? weeklyDayShareCount(d) : 0;
    const shareRanges = assigned.flatMap(a => sharedRanges.get(a) ?? []);
    const boundaries = [...new Set([...windows, ...assigned, ...shareRanges].flatMap(range => [range.startAt, range.endAt]))].sort();
    let minimum = required;
    for (let i = 0; i < boundaries.length - 1; i++) {
      const from = boundaries[i], to = boundaries[i + 1];
      if (!windows.some(win => win.startAt <= from && to <= win.endAt)) continue;
      const active = assigned.filter(a => a.startAt <= from && to <= a.endAt);
      const ids = new Set(active.map(a => a.resourceId));
      const capacity = d.kind === "day" ? ids.size : [...ids].reduce((total, id) => total + (pool.cards[id] ?? 0), 0);
      minimum = Math.min(minimum, capacity);
      if (d.kind === "day" && capacity > required) issues.add(`${label}：${chinaStamp(from)} 的分配超过协商台数`);
      if (d.kind === "day" && shareLimit > 0 && shareLimit < required) {
        const shared = new Set(active.filter(a => sharedRanges.get(a)?.some(range => range.startAt <= from && to <= range.endAt)).map(a => a.resourceId));
        if (shared.size > shareLimit) {
          issues.add(`${label}：${chinaStamp(from)} 共用 ${shared.size} 台，超过协商上限 ${shareLimit} 台`);
        } else {
          // Allocate the quota to actual overlaps first, then to other share-capable machines.
          const eligible = [...ids].sort().filter(id => !shared.has(id) && resources.get(id)?.sharingMode === "shared");
          for (const id of eligible.slice(0, shareLimit - shared.size)) shared.add(id);
          for (const a of active) {
            if (shared.has(a.resourceId)) recordRange(shareableRanges, a, { startAt: from, endAt: to });
          }
        }
      }
      if (d.kind === "multi" && capacity < required) issues.add(`${label}：${chinaStamp(from)} 只有 ${capacity} 卡，需 ${required} 卡`);
    }
    if (!assigned.length) minimum = 0;
    if (minimum < required || (d.kind === "day" && required === 0)) {
      gaps.push({ id: d.id, label, message: required === 0 ? "协商结果为不分配" : `最低已安排 ${minimum} ${unit}，本次需 ${required} ${unit}` });
    }
  }
  for (const entry of Object.entries(w.pools)) {
    const [id, pool] = entry as [WeeklyPoolId, WeeklyExcelPool];
    const regular = weeklyMachinePool(s, id, pool, "regular");
    if (!regular.length) issues.add(`${weeklyPools[id]}：常态机柜已失效`);
    for (const r of regular) {
      if (w.regular.some(row => row.resourceId === r.id)
        && !segments.some(row => row.kind === "regular" && row.resourceId === r.id && row.startAt === startAt && row.endAt === endAt)) {
        issues.add(`${r.name}：已配置的常态机须覆盖完整交接周期`);
      }
    }
  }
  const publicationSegments = segments.flatMap(segment => {
    if (segment.kind !== "day") return [segment];
    const demand = segment.demand!;
    const shareLimit = weeklyDayShareCount(demand);
    if (!shareLimit) return [{ ...segment, weeklyExclusive: true }];
    if (shareLimit >= (demand.actual ?? 0)) return [segment];
    const shared = mergeWeeklyPeriods(shareableRanges.get(segment) ?? []);
    return [
      ...shared.map(range => ({ ...segment, ...range })),
      ...subtractRanges(segment, shared).map(range => ({ ...segment, ...range, weeklyExclusive: true })),
    ];
  });
  return { issues: [...issues], gaps, segments: publicationSegments };
}
