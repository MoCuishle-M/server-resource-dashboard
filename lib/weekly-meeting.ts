import type {
  Booking,
  MeetingPool,
  Resource,
  RoutineShare,
  State,
  WeeklyExcelPlan,
  WeeklyPlan,
  WeeklyServerRow,
  WeeklySlot,
  WeeklySectionName,
  WorkspaceSection,
} from "./types";
import { blueA5, makeWeeklySlots, overlaps, subtractRanges, workspaceRange } from "./weekly-workspace";
import { isRoutineBooking } from "./priority";
import { overlappingTimeBlocks } from "./resource-time-blocks";
import { shiftDate } from "./schedule";
import { PLATFORM_GROUP_ID } from "./lingshu";
import { weeklyExcelRange } from "./weekly-excel-plan";
import { intakePoolOf, intakeSlots } from "./weekly-intake";
import { normalizeRackId, resourceRackId, excludedResourceIds, rackEnabled, rackInfo, physicalRackKey } from "./resource-policy";

export const rackOf = (r: Resource) => resourceRackId(r) || "未分柜";
export { physicalRackKey } from "./resource-policy";
const nodeNumber = (r: Resource) => r.name.match(/(?:CPU|节点|主机|柜)\s*[-_·]?\s*0*(\d+)\s*机?\s*$/i)?.[1];

export function machineLabel(r: Resource) {
  const rack = rackOf(r);
  const node = nodeNumber(r);
  if (node && /^\d+$/.test(rack)) return rack + "柜" + node.padStart(2, "0") + "机";
  return (
    r.name.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "").trim() ||
    (/^\d+$/.test(rack) ? rack + "柜 · 节点未登记" : "节点未登记")
  );
}
export function meetingSlots(week: string): WeeklySlot[] {
  const slots = makeWeeklySlots(week).filter((x) => x.enabled);
  const weekdays = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
  // Monday lunch belongs to the week that begins at noon.
  for (let day = 0; day < 7; day++) {
    const date = shiftDate(week, day);
    const at = (hour: number) => new Date(date + "T" + hour + ":00:00+08:00").toISOString();
    const lunch = {
      id: day + "-午间",
      label: weekdays[day] + " " + date + " 午间 12:00–14:00",
      startAt: at(12),
      endAt: at(14),
      enabled: true,
      saturdayDay: day === 5,
    };
    // Keep the full Sunday morning selectable without counting its last two hours twice.
    const morning = slots.find((x) => x.id === day + "-上午");
    if (morning) {
      morning.endAt = lunch.startAt;
      morning.label = weekdays[day] + " " + date + " 上午 09:00–12:00";
    }
    slots.push(lunch);
  }
  return slots.sort((a, b) => a.startAt.localeCompare(b.startAt));
}

export function meetingPools(p: WeeklyPlan): MeetingPool[] {
  const ids = new Set<MeetingPool>();
  if (p.resourceIds?.length) ids.add("blue-a5");
  for (const machine of p.v2?.meeting?.green ?? []) ids.add(machine.poolId);
  return [...ids];
}

export function poolSlots(p: WeeklyPlan, poolId: MeetingPool = "blue-a5"): WeeklySlot[] {
  if (poolId === "blue-a5") return p.v2!.slots;
  return intakeSlots(p.weekStart, false).map(t => ({
    id: poolId + "/" + t.id, label: t.label, startAt: t.startAt, endAt: t.endAt,
    enabled: true, saturdayDay: false,
  }));
}

export function meetingStage(section: WorkspaceSection, part: WeeklySectionName) {
  if (section.published) {
    return part === "multi" && section.demands.some((d) => !d.publishedAt) ? "partial" : "complete";
  }
  return section.status === "draft" ? "negotiating" : "collecting";
}
export const meetingBounds = (week: string) => {
  const at = (day: number) => new Date(shiftDate(week, day) + "T12:00:00+08:00").toISOString();
  return { startAt: at(0), endAt: at(7) };
};

// The first publication marks the plan as published, even if the other section
// or some tasks are still under negotiation.
export function isCoordinatingWeek(p: WeeklyPlan, now: string) {
  if (!p.endAt || p.endAt <= now) return false;
  if (p.v3) return !p.v3.published && p.status !== "published";
  if (!p.v2) return false;
  const { day, multi } = p.v2.sections;
  if (!p.v2.meeting) return day.status !== "published" || multi.status !== "published";
  return (!!p.resourceIds?.length && meetingStage(day, "day") !== "complete") || meetingStage(multi, "multi") !== "complete";
}

export function hasExcelEntries(w: WeeklyExcelPlan) {
  return !!(w.hasEntries || w.demands.length || w.regular.length || w.draft || w.published);
}

export function canImportSchedule(p: WeeklyPlan, now: string) {
  return p.v3?.workflow === "intake" && p.status === "draft" && !p.v3.published &&
    !!p.endAt && p.endAt > now && hasExcelEntries(p.v3);
}

// A preselected machine list alone does not mean any team has filed a request.
export function canStartMeeting(s: State, p: WeeklyPlan, now: string) {
  const w = p.v3;
  return !!w && !p.v2 && (p.status === "collecting" || p.status === "draft") && !p.publishedAt &&
    isCoordinatingWeek(p, now) && meetingBounds(p.weekStart).endAt > now && !hasExcelEntries(w) &&
    !p.allocations.length && !p.confirmations.length && !p.deferred.length &&
    !p.rows?.length && !p.resourceIds?.length &&
    !s.weeklyDemands.some((d) => d.planId === p.id) && !s.requests.some((q) => q.weeklyPlanId === p.id);
}

// The tags a multi-machine task can carry. The form and the server share this list.
export const taskTags = ["开箱", "过点", "客户"] as const;
export const meetingGroups = (s: State) => s.groups.filter((g) => g.id !== PLATFORM_GROUP_ID);
export const hours = (slot: { startAt: string; endAt: string }) =>
  (Date.parse(slot.endAt) - Date.parse(slot.startAt)) / 3600000;
export const duration = (slots: WeeklySlot[], ids: string[]) =>
  slots.reduce((n, t) => n + (ids.includes(t.id) ? hours(t) : 0), 0);
export function consecutive(slots: WeeklySlot[], ids: string[]) {
  const selected = slots.filter((x) => ids.includes(x.id));
  return (
    selected.length > 0 &&
    selected.length === ids.length &&
    selected.every((x, i) => !i || x.startAt === selected[i - 1].endAt)
  );
}
export function shiftSlots(slots: WeeklySlot[], ids: string[], from: string, to: string) {
  const offset = slots.findIndex((x) => x.id === to) - slots.findIndex((x) => x.id === from);
  const next = ids.map((id) => slots[slots.findIndex((x) => x.id === id) + offset]?.id);
  return consecutive(slots, next) ? next : [];
}

export function meetingPool(s: State, p: WeeklyPlan) {
  return s.resources
    .filter((r) => blueA5(r) && rackEnabled(r, s.settings) && p.resourceIds?.includes(r.id) && r.status === "available")
    .sort(
      (a, b) =>
        rackOf(a).localeCompare(rackOf(b), "en", { numeric: true }) || a.ip.localeCompare(b.ip, "en", { numeric: true }),
    );
}
export const reservedRackIds = (p: WeeklyPlan) =>
  [...new Set((p.v2?.meeting?.reservedRacks ?? []).map(rack => normalizeRackId(rack)))];

// Compare only the fields edited by the scope form, independent of list order.
export function meetingScopeSnapshot(p: WeeklyPlan) {
  const green = (p.v2?.meeting?.green ?? []).map(m => [m.resourceId, m.poolId, m.cards]);
  return JSON.stringify({
    planId: p.id,
    resourceIds: [...(p.resourceIds ?? [])].sort(),
    groups: [...(p.v2?.participantGroupIds ?? [])].sort(),
    reservedRacks: reservedRackIds(p).sort(),
    green: green.sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  });
}

export const isReserved = (p: WeeklyPlan, r: Resource) =>
  !!p.resourceIds?.includes(r.id) && reservedRackIds(p).some(key => key === physicalRackKey(r) || key === rackOf(r));
export const enabledReservedRacks = (s: State, p: WeeklyPlan) =>
  [...new Set(s.resources.filter(r => isReserved(p, r) && rackEnabled(r, s.settings)).map(physicalRackKey))];

export function meetingRackLabel(key: string, resources: Resource[]) {
  const resource = resources.find(r => physicalRackKey(r) === key);
  if (!resource) return key;
  const info = rackInfo(resource);
  const duplicate = resources.some(r => physicalRackKey(r) !== key && rackOf(r) === rackOf(resource));
  return duplicate ? (info?.title ?? resource.location + " · " + rackOf(resource)) : (info?.label ?? rackOf(resource));
}

export function blueRoutinePlanIds(s: State) {
  // A cancelled blue allocation is still a baseline. Do not revive an earlier owner.
  // A meeting day snapshot is always blue, even when every group released its allocation.
  // Older mixed-pool plans need a resource check, independent of current visibility.
  const blue = new Set(s.resources.filter(r => r.zone === "blue" && r.family === "A5" && r.accessMode === "bare").map(r => r.id));
  const dayPlans = new Set(s.requests.filter(q => q.weeklySection === "day"
    && q.resourceIds.some(id => blue.has(id))).map(q => q.weeklyPlanId));
  const published = s.weeklyPlans.filter(p => {
    if (p.v2 ? !p.v2.sections.day.published : p.status !== "published") return false;
    if (p.hasBlueRoutine !== undefined) return p.hasBlueRoutine;
    if (p.v2?.meeting || dayPlans.has(p.id)) return true;
    const rows = p.v2?.sections.day.published?.rows ?? p.rows;
    return !p.v3 && rows?.some(row => blue.has(row.resourceId) && row.assignments.length);
  });
  return new Set(published.map(p => p.id));
}

function priorDayPlan(s: State, week: string) {
  const baselines = blueRoutinePlanIds(s);
  return s.weeklyPlans
    .filter(p => p.weekStart < week && baselines.has(p.id))
    .sort((a, b) => b.weekStart.localeCompare(a.weekStart))[0];
}

/** The last effective routine owners survive an overnight task. Never inherit an ad hoc booking. */
export function priorRoutine(s: State, week: string, prior = priorDayPlan(s, week)): WeeklyServerRow[] {
  if (!prior) return structuredClone(s.settings.weeklyDefaults ?? []);
  const owner = new Map(
    s.requests
      .filter((q) => q.weeklyPlanId === prior.id && (q.weeklySection === "day" || (!prior.v2 && !q.weeklySection)))
      .map((q) => [q.id, q]),
  );
  const rows = new Map<string, WeeklyServerRow>();
  const end = new Map<string, string>();
  for (const b of s.bookings) {
    if (!owner.has(b.requestId) || b.status !== "scheduled" || prior.clearedResourceIds?.includes(b.resourceId)) continue;
    const edited = prior.routineEdits?.filter(edit => edit.resourceId === b.resourceId).sort((a, b) => b.endAt.localeCompare(a.endAt))[0];
    if (edited && (b.endAt < edited.endAt || b.weeklyUse !== "regular")) continue;
    if (
      !edited && prior.v2?.suppressions.some(
        (x) =>
          x.resourceId === b.resourceId &&
          (!x.groupId || x.groupId === b.groupId) &&
          x.startAt <= b.endAt &&
          x.endAt >= prior.endAt!,
      )
    )
      continue;
    const last = end.get(b.resourceId);
    if (last && b.endAt < last) continue;
    if (!last || b.endAt > last) rows.set(b.resourceId, { resourceId: b.resourceId, specialNote: "", assignments: [] });
    end.set(b.resourceId, b.endAt);
    const row = rows.get(b.resourceId)!;
    if (!row.assignments.some((x) => x.groupId === b.groupId))
      row.assignments.push({ groupId: b.groupId, purpose: b.purpose });
  }
  return [...rows.values()];
}

// For equal rack counts, prefer a placement entirely inside one room.
function packBlueRacks(racks: Resource[][], count: number) {
  const sorted = racks.toSorted((a, b) => b.length - a.length);
  let capacity = 0, needed = 0;
  const rooms = new Map<string, Resource[][]>();
  for (const rack of sorted) {
    if (capacity < count) {
      capacity += rack.length;
      needed++;
    }
    const room = rack[0].location.trim();
    if (!rooms.has(room)) rooms.set(room, []);
    rooms.get(room)!.push(rack);
  }
  for (const room of rooms.values()) {
    const selected = room.slice(0, needed);
    if (selected.reduce((n, rack) => n + rack.length, 0) >= count) return selected;
  }
  return sorted.slice(0, needed);
}

export function meetingMulti(s: State, p: WeeklyPlan, now: string, poolId: MeetingPool = "blue-a5") {
  const w = p.v2!,
    section = w.sections.multi;
  const demands = section.demands.filter(d => (d.poolId ?? "blue-a5") === poolId);
  const demandIds = new Set(demands.map(d => d.id));
  const times = poolSlots(p, poolId);
  const green = poolId !== "blue-a5";
  const cards = new Map(w.meeting?.green?.filter(m => m.poolId === poolId).map(m => [m.resourceId, m.cards]));
  const units = (id: string) => green ? cards.get(id) ?? 0 : 1;
  const capacityOf = (ids: Iterable<string>) => Array.from(ids).reduce((n, id) => n + units(id), 0);
  const pool = green
    ? s.resources.filter(r => cards.has(r.id) && rackEnabled(r, s.settings) && intakePoolOf(r) === poolId && r.status === "available")
    : meetingPool(s, p).filter((r) => !isReserved(p, r));
  const requests = new Map(s.requests.map((q) => [q.id, q]));
  const byMachine = new Map<string, Booking[]>();
  const live = new Map<string, Booking[]>();
  const original = new Map(section.published?.demands.map((d) => [d.id, d.originalDemandId ?? d.id]));
  const excluded = excludedResourceIds(s);
  const outsideScope = new Set<string>();
  for (const b of s.bookings) {
    const q = requests.get(b.requestId);
    if (
      q?.weeklyPlanId === p.id &&
      q.weeklySection === "multi" &&
      q.weeklyDemandId &&
      ["scheduled", "released"].includes(b.status)
    ) {
      const key = original.get(q.weeklyDemandId) ?? q.weeklyDemandId;
      if (demandIds.has(key)) {
        if (excluded.has(b.resourceId)) {
          outsideScope.add(key);
          continue;
        }
        if (!live.has(key)) live.set(key, []);
        live.get(key)!.push(b);
      }
    }
    if (
      b.status !== "scheduled" ||
      (q?.weeklyPlanId === p.id && q.weeklySection === "day" && !q.pendingExtension && b.priority === "normal") ||
      isRoutineBooking(b)
    )
      continue;
    if (!byMachine.has(b.resourceId)) byMachine.set(b.resourceId, []);
    byMachine.get(b.resourceId)!.push(b);
  }
  // Manual hosts are reserved ahead of automatic tasks in the same priority tier.
  const drafts = demands.filter((d) => !d.publishedAt).sort((a, b) =>
    Number(!!b.high) - Number(!!a.high) || Number(!!b.manualResourceIds) - Number(!!a.manualResourceIds));
  // Once the first slot has started, an unpublished task cannot reserve a later slot.
  const upcomingDrafts = drafts.filter(d => {
    const firstSlot = times.find(slot => d.slotIds.includes(slot.id));
    return firstSlot && firstSlot.startAt >= now;
  });
  const slots = times.map((slot) => {
    const free = pool.filter(
      (r) =>
        !overlappingTimeBlocks(r, slot).length &&
        !byMachine.get(r.id)?.some((b) => overlaps(b, slot)) &&
        !w.suppressions.some((x) => !x.groupId && x.resourceId === r.id && overlaps(x, slot)),
    );
    const pending = drafts.filter((d) => d.slotIds.includes(slot.id));
    const committed = capacityOf(new Set(
      [...live.values()]
        .flat()
        .filter((b) => b.status === "scheduled" && overlaps(b, slot))
        .map((b) => b.resourceId),
    ));
    const requested = pending.reduce((n, d) => n + (d.negotiated ?? d.desired), committed);
    const freeIds = new Set(free.map(r => r.id));
    return { slot, free: freeIds, eligible: new Set(freeIds), capacity: capacityOf(freeIds) + committed, requested, pending };
  });
  const assignments = new Map<string, string[]>();
  const manualOptions = (taskId: string, slotIds: string[], high: boolean) => {
    const selected = slots.filter(x => slotIds.includes(x.slot.id));
    const group = demands.find(d => d.id === taskId)?.groupId;
    const locked = new Set(upcomingDrafts.flatMap(d => {
      if (d.id === taskId || !d.slotIds.some(id => slotIds.includes(id))) return [];
      return d.manualResourceIds ?? (!high && d.high ? assignments.get(d.id) ?? [] : []);
    }));
    return pool.filter(r => !locked.has(r.id) && selected.every(x => x.eligible.has(r.id) &&
      !w.suppressions.some(y => y.resourceId === r.id && y.groupId === group && overlaps(y, x.slot))));
  };
  for (const d of upcomingDrafts) {
    const count = d.negotiated ?? d.desired;
    if (!count) continue;
    const selected = slots.filter((x) => d.slotIds.includes(x.slot.id));
    const available = pool.filter((r) =>
      selected.every(
        (x) =>
          x.free.has(r.id) &&
          !w.suppressions.some((y) => y.resourceId === r.id && y.groupId === d.groupId && overlaps(y, x.slot)),
      ),
    );
    if (capacityOf(available.map(r => r.id)) < count) continue;
    if (green && d.manualResourceIds) {
      const ids = d.manualResourceIds;
      const total = capacityOf(ids);
      if (total < count || ids.some(id => !available.some(r => r.id === id) || total - units(id) >= count)) continue;
      assignments.set(d.id, ids);
      for (const x of selected) for (const id of ids) x.free.delete(id);
      continue;
    }
    // Use the smallest sufficient rack for small jobs. Take full racks first for larger ones.
    const racks = new Map<string, Resource[]>();
    for (const r of available) {
      const key = physicalRackKey(r);
      if (!racks.has(key)) racks.set(key, []);
      racks.get(key)!.push(r);
    }
    const batches = [...racks.values()];
    if (!green) batches.sort((a, b) => a.length - b.length);
    const ids = selectHosts(batches, units, capacityOf, count, green);
    assignments.set(d.id, ids);
    for (const x of selected) for (const id of ids) x.free.delete(id);
  }
  const totals = new Map<string, { requested: number; allocated: number; published: number }>();
  const total = (group: string) => {
    if (!totals.has(group)) totals.set(group, { requested: 0, allocated: 0, published: 0 });
    return totals.get(group)!;
  };
  for (const d of demands) {
    total(d.groupId).requested += duration(times, d.requestedSlotIds ?? d.slotIds) * d.desired;
    total(d.groupId).allocated += duration(times, d.slotIds) * capacityOf(assignments.get(d.id) ?? []);
  }
  for (const bookings of live.values())
    for (const b of bookings) {
      total(b.groupId).allocated += hours(b) * units(b.resourceId);
      total(b.groupId).published += hours(b) * units(b.resourceId);
    }
  return { slots, assignments, live, outsideScope, totals, drafts, capacityOf, demands, times, manualOptions };
}

// Split at missing hosts and cabinet boundaries. Use the inventory node number
// first, then the final IPv4 octet within a subnet for older unnamed records.
function consecutiveRuns(rack: Resource[]) {
  const nodes = rack.map(r => {
    const node = nodeNumber(r) ?? r.name.match(/A3[-_·\s]+(\d+)$/i)?.[1];
    const ip = r.ip.match(/^(\d+\.\d+\.\d+)\.(\d+)$/);
    return { id: r.id, prefix: node ? "" : ip?.[1] ?? r.id, number: Number(node ?? ip?.[2]) };
  }).sort((a, b) => a.prefix.localeCompare(b.prefix) || a.number - b.number || a.id.localeCompare(b.id));
  const runs: string[][] = [];
  for (const [i, node] of nodes.entries()) {
    const previous = nodes[i - 1];
    if (!previous || previous.prefix !== node.prefix || previous.number + 1 !== node.number) runs.push([]);
    runs.at(-1)!.push(node.id);
  }
  return runs;
}

function selectHosts(racks: Resource[][], units: (id: string) => number, capacity: (ids: string[]) => number,
  count: number, green: boolean) {
  const fitting = racks.filter(rack => capacity(rack.map(r => r.id)) >= count);
  const rack = fitting[0];
  const selected = rack ? [rack] : green ? racks : packBlueRacks(racks, count);
  const batch = selected.flat();
  const size = units(batch[0].id);
  if (racks.every(items => items.every(r => units(r.id) === size))) {
    const needed = Math.ceil(count / size);
    const runs = fitting.flatMap(consecutiveRuns);
    const complete = runs.find(run => run.length >= needed);
    if (complete) return complete.slice(0, needed);
    // Keep blue multi-rack placements within the selected cabinets and room.
    const partial = selected.flatMap(consecutiveRuns);
    if (green || rack) partial.sort((a, b) => b.length - a.length);
    return partial.flat().slice(0, needed);
  }
  const fallback = selectCardHosts(batch, units, count, !!rack);
  // A contiguous group must not consume extra cards or displace an exact mixed-card fit.
  let limit = capacity(fallback);
  let best: string[] | undefined;
  for (const candidate of fitting) {
    for (const run of consecutiveRuns(candidate)) {
      let start = 0, total = 0;
      for (const [end, id] of run.entries()) {
        total += units(id);
        while (total - units(run[start]) >= count) total -= units(run[start++]);
        if (total === count) return run.slice(start, end + 1);
        if (total >= count && total <= limit && (!best || total < limit)) {
          best = run.slice(start, end + 1);
          limit = total;
        }
      }
    }
  }
  return best ?? fallback;
}

// Whole hosts stay exclusive across all selected slots. Prefer the smallest
// sufficient host for the last part of a request.
function selectCardHosts(batch: Resource[], units: (id: string) => number, count: number, singleRack: boolean) {
  let remaining = count;
  const available = batch.map(r => r.id).sort((a, b) => units(a) - units(b));
  const ids: string[] = [];
  while (remaining > 0 && available.length) {
    const index = available.findIndex(id => units(id) >= remaining);
    // If no single host suffices, take the largest available one first.
    const [id] = available.splice(index === -1 ? available.length - 1 : index, 1);
    ids.push(id);
    remaining -= units(id);
  }
  if (!singleRack || remaining === 0) return ids;
  // Avoid stranding cards on mixed racks, e.g. use 2+2+2 for 6 and keep 8-card hosts free.
  const last = new Map<number, string>();
  for (const { id } of batch) {
    for (const sum of [0, ...last.keys()]) {
      const next = sum + units(id);
      if (next > count || last.has(next)) continue;
      last.set(next, id);
      if (next === count) {
        const exact: string[] = [];
        let n = count;
        while (n > 0) {
          const host = last.get(n)!;
          exact.push(host);
          n -= units(host);
        }
        return exact;
      }
    }
  }
  return ids;
}

// An outgoing Excel week may own the first two hours. Only its normal, published
// routine bookings can fill that gap. Keep every other booking and block in force.
function excelHandover(s: State, p: WeeklyPlan) {
  const prev = s.weeklyPlans.find(q => q.weekStart === shiftDate(p.weekStart, -7) && q.v3?.published);
  if (!prev) return;
  const endAt = weeklyExcelRange(prev.weekStart).endAt;
  if (endAt !== prev.endAt || p.v2!.startAt >= endAt) return;
  const requests = new Set(s.requests.filter(q => q.weeklyPlanId === prev.id && q.weeklySection === "day"
    && q.status === "approved" && !q.pendingExtension).map(q => q.id));
  return { endAt, requests };
}

export function routineIntervals(s: State, p: WeeklyPlan, r: Resource, now: string, handover?: ReturnType<typeof excelHandover>) {
  const range = workspaceRange(p);
  if (now > range.startAt) range.startAt = now;
  if (range.startAt >= range.endAt) return [];
  const cuts = s.bookings.filter((b) => b.resourceId === r.id && b.status === "scheduled" && overlaps(b, range)
    && isRoutineBooking(b));
  return subtractRanges(range, [
    ...cuts.filter(b => !(handover && b.priority === "normal" && b.startAt <= p.v2!.startAt
      && b.endAt === handover.endAt && handover.requests.has(b.requestId))),
    ...overlappingTimeBlocks(r, range),
    ...p.v2!.suppressions.filter((x) => x.resourceId === r.id),
  ]);
}

// A deliberate share keeps the original group on this machine even when its other machines are rebalanced.
export function editRoutineShares(
  p: WeeklyPlan,
  owners: Map<string, string[]>,
  groupId: string,
  sharedIds: string[],
): RoutineShare[] {
  const shares = (p.v2!.meeting!.dayShares ?? []).filter((x) => !x.groupIds.includes(groupId));
  for (const resourceId of sharedIds) {
    const peers = (owners.get(resourceId) ?? []).filter((id) => id !== groupId);
    if (peers.length === 1) shares.push({ resourceId, groupIds: [groupId, peers[0]] });
  }
  return shares;
}

export function meetingRoutine(
  s: State,
  p: WeeklyPlan,
  now: string,
  quantities: Record<string, number> = {},
  preview?: { groupId: string; ids?: string[]; shares?: RoutineShare[] },
) {
  const w = p.v2!,
    section = w.sections.day;
  const source = priorDayPlan(s, p.weekStart);
  const sourceWeek = source?.weekStart;
  const previous = new Map(priorRoutine(s, p.weekStart, source).map((row) =>
    [row.resourceId, new Set(row.assignments.map((a) => a.groupId))]));
  const owned = (group: string, id: string) => previous.get(id)?.has(group);
  const pool = meetingPool(s, p);
  const handover = excelHandover(s, p);
  const protectedPool = pool.filter(
    (r) =>
      isReserved(p, r) &&
      routineIntervals(s, p, r, now, handover).some((t) => t.startAt === (now > w.startAt ? now : w.startAt) && t.endAt === p.endAt),
  );
  const flex = pool.filter((r) => !isReserved(p, r) && routineIntervals(s, p, r, now).length);
  // A lost machine still represents a seat to replace. Never convert last week's protected seats into demand.
  const priorScope = source?.v2?.meeting ? source : p;
  const scope = s.resources.filter((r) => rackEnabled(r, s.settings) && priorScope.resourceIds?.includes(r.id) && !isReserved(priorScope, r));
  const shares = section.published ? [] : preview?.shares ?? w.meeting!.dayShares ?? [];
  const actual = section.published
    ? s.requests
        .filter((r) => r.weeklyPlanId === p.id && r.weeklySection === "day" && r.status === "approved")
        .map((r) => r.groupId)
    : [];
  const groups = [...new Set([...w.participantGroupIds, ...actual])].map((groupId) => {
    const d = section.demands.find((item) => item.groupId === groupId);
    const inherited = sourceWeek ? scope.filter((r) => owned(groupId, r.id)).length : 0;
    const publishedCount = section.published?.rows.filter((row) =>
      row.assignments.some((a) => a.groupId === groupId) &&
      s.resources.some((r) => r.id === row.resourceId && rackEnabled(r, s.settings) && !isReserved(p, r))).length;
    const count = quantities[groupId] ?? d?.negotiated ?? d?.desired ?? publishedCount ?? inherited;
    const manual = preview?.groupId === groupId
      ? preview.ids
      : !section.published && d
        ? section.allocations.find((a) => a.locked && a.demandId === d.id)?.resourceIds
        : undefined;
    const paired = shares.filter((x) => x.groupIds.includes(groupId)).map((x) => x.resourceId);
    return { groupId, d, count, inherited, manual, paired, invalidManual: false, reserved: [] as string[], assigned: [] as string[] };
  });
  for (const g of groups) {
    const existing = protectedPool.filter((r) => owned(g.groupId, r.id)).map((r) => r.id);
    g.reserved.push(...existing);
  }
  for (const g of groups) {
    if (!g.reserved.length && protectedPool.length) {
      const load = (r: Resource) => groups.filter((o) => o.reserved.includes(r.id)).length;
      const choice = [...protectedPool].sort((a, b) => load(a) - load(b))[0];
      g.reserved.push(choice.id);
    }
  }
  const ids = flex.map((r) => r.id);
  const owners = new Map<string, string[]>();
  type Group = (typeof groups)[number];
  function assign(g: Group, id: string) {
    g.assigned.push(id);
    owners.set(id, [...(owners.get(id) ?? []), g.groupId]);
  }
  function fill(g: Group, candidates: string[]) {
    for (const id of candidates)
      if (g.assigned.length < g.count && !owners.has(id)) assign(g, id);
  }
  // Retain returning pairs before individual seats so shrinking one group can free a whole machine.
  function retain(returning: Group[]) {
    for (const paired of [true, false]) {
      for (const id of ids) {
        if (owners.has(id)) continue;
        const prior = returning.filter((g) => g.assigned.length < g.count && owned(g.groupId, id));
        if ((prior.length > 1) === paired) for (const g of prior) assign(g, id);
      }
    }
  }
  retain(groups);
  for (const g of groups) fill(g, ids);
  if (groups.some((g) => g.manual || g.paired.length)) {
    const baseline = groups.map((g) => g.assigned);
    owners.clear();
    for (const g of groups) g.assigned = [];
    for (const pair of shares) {
      const peers = groups.filter((g) => pair.groupIds.includes(g.groupId));
      if (peers.length !== 2 || !ids.includes(pair.resourceId) || owners.has(pair.resourceId) ||
          peers.some((g) => g.assigned.length >= g.count || (g.manual && !g.manual.includes(pair.resourceId)))) {
        for (const g of peers) g.invalidManual = true;
        continue;
      }
      for (const g of peers) assign(g, pair.resourceId);
    }
    for (const g of groups) {
      if (!g.manual) continue;
      for (const id of ids) if (g.manual.includes(id) && !owners.has(id)) assign(g, id);
      if (g.assigned.length !== g.manual.length || g.manual.length !== g.count) g.invalidManual = true;
    }
    // Prior owners first, then keep unaffected automatic placements before filling remaining holes.
    const automatic = groups.filter((g) => !g.manual);
    retain(automatic);
    groups.forEach((g, i) => { if (!g.manual) fill(g, baseline[i]); });
    for (const g of automatic) fill(g, ids);
  }
  for (const g of groups) g.assigned.sort((a, b) => ids.indexOf(a) - ids.indexOf(b));
  const invalidManual = groups.some((g) => g.invalidManual);
  const sharedCount = [...owners.values()].filter((x) => x.length > 1).length;
  const sharedSeats = [...owners.values()].reduce((n, groupIds) => n + Math.max(0, groupIds.length - 1), 0);
  const required = groups.reduce((n, g) => n + g.count, 0) - sharedSeats;
  const shortage = Math.max(0, required - flex.length);
  const reservedRacks = enabledReservedRacks(s, p);
  const noGuarantee = !!reservedRacks.length && !protectedPool.length;
  const releaseAll = !reservedRacks.length && groups.length > 0 && groups.every(g => g.d && g.count === 0);
  return { groups, flex, protectedPool, owners, sourceWeek, required, sharedCount, shortage, noGuarantee, invalidManual, releaseAll };
}
