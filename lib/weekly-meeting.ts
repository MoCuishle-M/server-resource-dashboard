import type {
  Booking,
  Resource,
  State,
  WeeklyPlan,
  WeeklyServerRow,
  WeeklySlot,
  WeeklySectionName,
  WorkspaceSection,
} from "./types";
import { blueA5, makeWeeklySlots, overlaps, subtractRanges, workspaceRange } from "./weekly-workspace";
import { overlappingTimeBlocks } from "./resource-time-blocks";
import { shiftDate } from "./schedule";
import { PLATFORM_GROUP_ID } from "./lingshu";

export const rackOf = (r: Resource) =>
  (r.rack?.trim() || "未分柜").replace(/^(?:计算柜|机柜|柜)?\s*0*(\d+)柜?$/, (_, n: string) => n.padStart(2, "0"));
export function machineLabel(r: Resource) {
  const rack = rackOf(r);
  const node = r.name.match(/(?:CPU|节点|主机|柜)\s*[-_·]?\s*0*(\d+)\s*机?\s*$/i)?.[1];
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
  return meetingStage(day, "day") !== "complete" || meetingStage(multi, "multi") !== "complete";
}

// Reuse only an empty, unconfigured week. Never infer emptiness from a
// particular group's demand list when writing the plan.
export function canStartMeeting(s: State, p: WeeklyPlan, now: string) {
  const w = p.v3;
  return !!w && !w.workflow && !p.v2 && p.status === "collecting" && !p.publishedAt && isCoordinatingWeek(p, now) &&
    meetingBounds(p.weekStart).endAt > now && !Object.keys(w.pools).length &&
    !w.demands.length && !w.regular.length && !w.draft &&
    !p.allocations.length && !p.confirmations.length && !p.deferred.length &&
    !p.rows?.length && !p.resourceIds?.length &&
    !s.weeklyDemands.some((d) => d.planId === p.id) && !s.requests.some((q) => q.weeklyPlanId === p.id);
}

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
    .filter((r) => blueA5(r) && p.resourceIds?.includes(r.id) && r.status === "available")
    .sort(
      (a, b) =>
        rackOf(a).localeCompare(rackOf(b), "en", { numeric: true }) || a.ip.localeCompare(b.ip, "en", { numeric: true }),
    );
}
export const isReserved = (p: WeeklyPlan, r: Resource) => !!p.v2?.meeting?.reservedRacks.includes(rackOf(r));

/** The last effective routine owners survive an overnight task. Never inherit an ad hoc booking. */
export function priorRoutine(s: State, week: string): WeeklyServerRow[] {
  const prior = s.weeklyPlans
    .filter((p) => p.weekStart < week && (p.v2 ? p.v2.sections.day.published : p.status === "published"))
    .sort((a, b) => b.weekStart.localeCompare(a.weekStart))[0];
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
    if (
      prior.v2?.suppressions.some(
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

export function meetingMulti(s: State, p: WeeklyPlan, now: string) {
  const w = p.v2!,
    section = w.sections.multi;
  const pool = meetingPool(s, p).filter((r) => !isReserved(p, r));
  const requests = new Map(s.requests.map((q) => [q.id, q]));
  const byMachine = new Map<string, Booking[]>();
  const live = new Map<string, Booking[]>();
  const original = new Map(section.published?.demands.map((d) => [d.id, d.originalDemandId ?? d.id]));
  for (const b of s.bookings) {
    const q = requests.get(b.requestId);
    if (
      q?.weeklyPlanId === p.id &&
      q.weeklySection === "multi" &&
      q.weeklyDemandId &&
      ["scheduled", "released"].includes(b.status)
    ) {
      const key = original.get(q.weeklyDemandId) ?? q.weeklyDemandId;
      if (!live.has(key)) live.set(key, []);
      live.get(key)!.push(b);
    }
    if (
      b.status !== "scheduled" ||
      (q?.weeklyPlanId === p.id && q.weeklySection === "day" && !q.pendingExtension && b.priority === "normal")
    )
      continue;
    if (!byMachine.has(b.resourceId)) byMachine.set(b.resourceId, []);
    byMachine.get(b.resourceId)!.push(b);
  }
  const drafts = section.demands.filter((d) => !d.publishedAt).sort((a, b) => Number(!!b.high) - Number(!!a.high));
  const slots = w.slots.map((slot) => {
    const free = pool.filter(
      (r) =>
        !overlappingTimeBlocks(r, slot).length &&
        !byMachine.get(r.id)?.some((b) => overlaps(b, slot)) &&
        !w.suppressions.some((x) => !x.groupId && x.resourceId === r.id && overlaps(x, slot)),
    );
    const pending = drafts.filter((d) => d.slotIds.includes(slot.id));
    const committed = new Set(
      [...live.values()]
        .flat()
        .filter((b) => b.status === "scheduled" && overlaps(b, slot))
        .map((b) => b.resourceId),
    ).size;
    const requested = pending.reduce((n, d) => n + (d.negotiated ?? d.desired), committed);
    return { slot, free: new Set(free.map((r) => r.id)), capacity: free.length + committed, requested, pending };
  });
  const assignments = new Map<string, string[]>();
  for (const d of drafts) {
    const selected = slots.filter((x) => d.slotIds.includes(x.slot.id));
    const count = d.negotiated ?? d.desired;
    if (!selected.length || selected[0].slot.startAt < now || !count) continue;
    const available = pool.filter((r) =>
      selected.every(
        (x) =>
          x.free.has(r.id) &&
          !w.suppressions.some((y) => y.resourceId === r.id && y.groupId === d.groupId && overlaps(y, x.slot)),
      ),
    );
    if (available.length < count) continue;
    // Prefer a single cabinet, then pack across cabinets in node order.
    const racks = new Map<string, Resource[]>();
    for (const r of available) {
      const key = rackOf(r);
      if (!racks.has(key)) racks.set(key, []);
      racks.get(key)!.push(r);
    }
    const batch = [...racks.values()].find((items) => items.length >= count) ?? available;
    const ids = batch.slice(0, count).map((r) => r.id);
    assignments.set(d.id, ids);
    for (const x of selected) for (const id of ids) x.free.delete(id);
  }
  const totals = new Map<string, { requested: number; allocated: number; published: number }>();
  const total = (group: string) => {
    if (!totals.has(group)) totals.set(group, { requested: 0, allocated: 0, published: 0 });
    return totals.get(group)!;
  };
  for (const d of section.demands) {
    total(d.groupId).requested += duration(w.slots, d.requestedSlotIds ?? d.slotIds) * d.desired;
    total(d.groupId).allocated += duration(w.slots, d.slotIds) * (assignments.get(d.id)?.length ?? 0);
  }
  for (const bookings of live.values())
    for (const b of bookings) {
      total(b.groupId).allocated += hours(b);
      total(b.groupId).published += hours(b);
    }
  return { slots, assignments, live, totals, drafts };
}

export function routineIntervals(s: State, p: WeeklyPlan, r: Resource, now: string) {
  const range = workspaceRange(p);
  if (now > range.startAt) range.startAt = now;
  if (range.startAt >= range.endAt) return [];
  const cuts = s.bookings.filter((b) => b.resourceId === r.id && b.status === "scheduled" && overlaps(b, range));
  return subtractRanges(range, [
    ...cuts,
    ...overlappingTimeBlocks(r, range),
    ...p.v2!.suppressions.filter((x) => x.resourceId === r.id),
  ]);
}

export function meetingRoutine(s: State, p: WeeklyPlan, now: string, quantities: Record<string, number> = {}) {
  const w = p.v2!,
    section = w.sections.day;
  const previous = priorRoutine(s, p.weekStart);
  const owned = (group: string, id: string) =>
    previous.some((row) => row.resourceId === id && row.assignments.some((a) => a.groupId === group));
  const pool = meetingPool(s, p);
  const protectedPool = pool.filter(
    (r) =>
      isReserved(p, r) &&
      routineIntervals(s, p, r, now).some((t) => t.startAt === (now > w.startAt ? now : w.startAt) && t.endAt === p.endAt),
  );
  const flex = pool.filter((r) => !isReserved(p, r) && routineIntervals(s, p, r, now).length);
  const actual = section.published
    ? s.requests
        .filter((r) => r.weeklyPlanId === p.id && r.weeklySection === "day" && r.status === "approved")
        .map((r) => r.groupId)
    : [];
  const groups = [...new Set([...w.participantGroupIds, ...actual])].map((groupId) => {
    const d = section.demands.find((item) => item.groupId === groupId);
    const count = quantities[groupId] ?? d?.negotiated ?? d?.desired ?? 0;
    const inherited = pool.filter((r) => !isReserved(p, r) && owned(groupId, r.id)).length;
    return { groupId, d, count, inherited, reserved: [] as string[], assigned: [] as string[] };
  });
  const used = new Set<string>();
  // Reserve returning groups' machines before giving spare machines to growing groups.
  for (const g of groups) {
    const existing = protectedPool.filter((r) => owned(g.groupId, r.id)).map((r) => r.id);
    g.reserved.push(...existing);
    for (const r of flex)
      if (g.assigned.length < g.count && !used.has(r.id) && owned(g.groupId, r.id)) {
        g.assigned.push(r.id);
        used.add(r.id);
      }
  }
  for (const g of groups) {
    if (!g.reserved.length && protectedPool.length) {
      const load = (r: Resource) => groups.filter((o) => o.reserved.includes(r.id)).length;
      const choice = [...protectedPool].sort((a, b) => load(a) - load(b))[0];
      g.reserved.push(choice.id);
    }
    for (const r of flex)
      if (g.assigned.length < g.count && !used.has(r.id)) {
        g.assigned.push(r.id);
        used.add(r.id);
      }
  }
  const shortage = groups.reduce((n, g) => n + g.count - g.assigned.length, 0);
  const noGuarantee = !!w.meeting!.reservedRacks.length && !protectedPool.length;
  return { groups, flex, protectedPool, shortage, noGuarantee };
}
