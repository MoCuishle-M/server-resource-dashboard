import type { Booking, Resource, State, WeeklyPlan } from "./types";
import { compatibleMoveTarget, movableBooking, type ScheduleMove } from "./schedule-move";
import { overlappingTimeBlocks } from "./resource-time-blocks";
import { isReserved, physicalRackKey } from "./weekly-meeting";
import { blueA5, overlaps } from "./weekly-workspace";

type Schedule = Pick<State, "resources" | "requests" | "bookings">;
type Job = { rows: Booking[]; hosts: Set<string>; slots: Set<string> };
const intersect = (a: Set<string>, b: Set<string>) => [...a].some(x => b.has(x));
type Cost = { crossRoom: number; extraRacks: number; moves: number };
const compareCost = (a: Cost, b: Cost) =>
  a.crossRoom - b.crossRoom || a.extraRacks - b.extraRacks || a.moves - b.moves;

// Only 16-host jobs require two full racks. For a linked job, try to retain
// every unblocked host and fill the gap from as few other racks as possible.
function placements(racks: string[][], hosts: Set<string>, taken: Set<string>) {
  const count = hosts.size;
  const free = racks.map(ids => ids.filter(id => !taken.has(id))).filter(ids => ids.length);
  if (count === 16) {
    const full = free.filter(ids => ids.length >= 8).map(ids => ids.slice(0, 8));
    return full.flatMap((a, i) => full.slice(i + 1).map(b => [...a, ...b]));
  }
  const kept = free.flat().filter(id => hosts.has(id));
  const fill = free.sort((a, b) => Number(b.some(id => hosts.has(id))) - Number(a.some(id => hosts.has(id)))
    || b.length - a.length).flat().filter(id => !hosts.has(id));
  if (kept.length + fill.length < count) return [];
  const preferred = kept.concat(fill.slice(0, count - kept.length));
  const options: string[][] = [preferred];
  // Keep compact alternatives for cases where another linked job needs these hosts.
  for (const [i, first] of free.entries()) {
    if (first.length >= count) options.push(first.slice(0, count));
    if (count <= 8) continue;
    for (const second of free.slice(i + 1)) {
      for (let n = Math.min(first.length, count - 1); n >= Math.max(1, count - second.length); n--) {
        options.push([...first.slice(0, n), ...second.slice(0, count - n)]);
      }
    }
  }
  return options.filter((ids, i) => i === 0 || ids.some(id => !preferred.includes(id)));
}

// Propose moves only. The normal preview, revision check and server validation still apply.
export function compactRacks(s: Schedule, plan: WeeklyPlan, now: string): ScheduleMove[] {
  const w = plan.v2, snap = w?.sections.multi.published;
  if (!w?.meeting || !snap) return [];
  // A failure after publication must not prevent moving a booking off its original host.
  const members = s.resources.filter(r => blueA5(r) && r.rack && plan.resourceIds?.includes(r.id) && !isReserved(plan, r));
  const resources = new Map(members.map(r => [r.id, r]));
  const room = (id: string) => resources.get(id)!.location.trim();
  const rackCount = (ids: Iterable<string>) => new Set([...ids].map(id => physicalRackKey(resources.get(id)!))).size;
  const targets = members.filter(r => r.status === "available");
  const requests = new Map(s.requests.map(r => [r.id, r]));
  const active = s.bookings.filter(b => b.status === "scheduled" && b.endAt > now);
  const jobs: Job[] = [];
  const byDemand = new Map<string, Booking[]>();
  for (const b of active) {
    const q = requests.get(b.requestId);
    if (q?.weeklyPlanId !== plan.id || q.weeklySection !== "multi" || !q.weeklyDemandId) continue;
    const rows = byDemand.get(q.weeklyDemandId) ?? [];
    rows.push(b);
    byDemand.set(q.weeklyDemandId, rows);
  }
  for (const d of snap.demands) {
    if ((d.poolId && d.poolId !== "blue-a5") || d.manualResourceIds?.length) continue;
    const rows = byDemand.get(d.id) ?? [];
    const hosts = new Set(rows.map(b => b.resourceId));
    if (!hosts.size || hosts.size !== (d.negotiated ?? d.desired) || hosts.size > 16
      || rows.length !== hosts.size * d.slotIds.length
      || rows.some(b => b.groupId !== d.groupId || !resources.has(b.resourceId) || !movableBooking(b, requests.get(b.requestId), now))
      || !d.slotIds.every(id => {
        const slot = snap.slots.find(x => x.id === id);
        return slot && new Set(rows.filter(b => b.startAt === slot.startAt && b.endAt === slot.endAt)
          .map(b => b.resourceId)).size === hosts.size;
      })) continue;
    jobs.push({ rows, hosts, slots: new Set(d.slotIds) });
  }
  const changes: ScheduleMove[] = [];
  const remaining = new Set(jobs);
  for (const seed of jobs) {
    if (!remaining.has(seed) || seed.hosts.size !== 16 || rackCount(seed.hosts) <= 2) continue;
    // Connect both sides of midnight, including smaller jobs sharing either slot.
    const component = [seed];
    remaining.delete(seed);
    for (const job of component) {
      for (const other of remaining) if (intersect(job.slots, other.slots)) {
        remaining.delete(other);
        component.push(other);
      }
    }
    const moving = new Set(component.flatMap(j => j.rows));
    const fixed = active.filter(b => {
      const q = requests.get(b.requestId);
      return !moving.has(b) && !(q?.weeklyPlanId === plan.id && q.weeklySection === "day"
        && b.priority === "normal" && !q.pendingExtension);
    });
    const ordered = component.sort((a, b) => b.hosts.size - a.hosts.size || b.slots.size - a.slots.size);
    const choices = ordered.map(job => {
      const source = resources.get(job.rows[0].resourceId)!;
      const racks = new Map<string, string[]>();
      const rooms = new Set([...job.hosts].map(room));
      if ([...job.hosts].some(id => !compatibleMoveTarget(source, resources.get(id)!))) return [];
      const times = [...new Map(job.rows.map(b => [b.startAt, b])).values()];
      for (const r of targets) {
        if (!rooms.has(room(r.id)) || !compatibleMoveTarget(source, r) ||
          times.some(t => overlappingTimeBlocks(r, t).length ||
            fixed.some(b => b.resourceId === r.id && overlaps(b, t)) ||
            w.suppressions.some(x => x.resourceId === r.id && (!x.groupId || x.groupId === t.groupId) && overlaps(x, t)))) continue;
        const key = physicalRackKey(r);
        if (!racks.has(key)) racks.set(key, []);
        racks.get(key)!.push(r.id);
      }
      for (const ids of racks.values()) ids.sort((a, b) => Number(job.hosts.has(b)) - Number(job.hosts.has(a)));
      return [...racks.values()];
    });
    const placed: Set<string>[] = [];
    let best: ScheduleMove[] | undefined;
    let bestCost: Cost | undefined;
    // Bound interactive work per connected group of slots. Only return complete placements.
    let budget = 5000;
    function search(i: number, moves: ScheduleMove[], cost: Cost) {
      if (--budget < 0 || changes.length + moves.length > 200 || (bestCost && compareCost(cost, bestCost) >= 0)) return;
      if (i === ordered.length) { best = moves; bestCost = cost; return; }
      const job = ordered[i];
      const taken = new Set(placed.flatMap((ids, k) => intersect(ordered[k].slots, job.slots) ? [...ids] : []));
      const originalRacks = rackCount(job.hosts);
      const options = placements(choices[i], job.hosts, taken).map(ids => {
        const targets = ids.filter(id => !job.hosts.has(id));
        const next = {
          crossRoom: cost.crossRoom + Number(job.hosts.size === 16 && new Set(ids.map(room)).size > 1),
          extraRacks: cost.extraRacks + Math.max(0, rackCount(ids) - originalRacks),
          moves: cost.moves + targets.length * job.slots.size,
        };
        return { ids, targets, next };
      }).sort((a, b) => compareCost(a.next, b.next));
      for (const { ids, targets, next } of options) {
        if (budget <= 0) break;
        const replacements = new Map([...job.hosts].filter(id => !ids.includes(id)).map((id, k) => [id, targets[k]]));
        placed.push(new Set(ids));
        search(i + 1, moves.concat(job.rows.filter(b => replacements.has(b.resourceId))
          .map(b => ({ bookingId: b.id, resourceId: replacements.get(b.resourceId)! }))), next);
        placed.pop();
      }
    }
    search(0, [], { crossRoom: 0, extraRacks: 0, moves: 0 });
    if (best) changes.push(...best);
  }
  return changes;
}
