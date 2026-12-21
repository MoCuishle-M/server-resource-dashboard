import type { Booking, Resource, State, WeeklyPlan } from "./types";
import { compatibleMoveTarget, movableBooking, type ScheduleMove } from "./schedule-move";
import { overlappingTimeBlocks } from "./resource-time-blocks";
import { isReserved, rackOf } from "./weekly-meeting";
import { blueA5, overlaps } from "./weekly-workspace";

type Schedule = Pick<State, "resources" | "requests" | "bookings">;
type Job = { rows: Booking[]; hosts: Set<string>; slots: Set<string> };
const intersect = (a: Set<string>, b: Set<string>) => [...a].some(x => b.has(x));
const cabinet = (r: Resource) => JSON.stringify([r.location.trim(), rackOf(r)]);

// Propose moves only. The normal preview, revision check and server validation still apply.
export function compactRacks(s: Schedule, plan: WeeklyPlan, now: string): ScheduleMove[] {
  const w = plan.v2, snap = w?.sections.multi.published;
  if (!w?.meeting || !snap) return [];
  const pool = s.resources.filter(r => blueA5(r) && r.rack && plan.resourceIds?.includes(r.id)
    && r.status === "available" && !isReserved(plan, r));
  const resources = new Map(pool.map(r => [r.id, r]));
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
    if (!hosts.size || hosts.size !== (d.negotiated ?? d.desired) || (hosts.size > 8 && hosts.size !== 16)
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
    if (!remaining.has(seed) || seed.hosts.size !== 16 ||
      new Set([...seed.hosts].map(id => cabinet(resources.get(id)!))).size <= 2) continue;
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
      if (job.rows.some(b => {
        const r = resources.get(b.resourceId)!;
        return r.location.trim() !== source.location.trim() || !compatibleMoveTarget(source, r);
      })) return [];
      const times = [...new Map(job.rows.map(b => [b.startAt, b])).values()];
      for (const r of pool) {
        if (r.location.trim() !== source.location.trim() || !compatibleMoveTarget(source, r) ||
          times.some(t => overlappingTimeBlocks(r, t).length ||
            fixed.some(b => b.resourceId === r.id && overlaps(b, t)) ||
            w.suppressions.some(x => x.resourceId === r.id && (!x.groupId || x.groupId === t.groupId) && overlaps(x, t)))) continue;
        const key = cabinet(r);
        if (!racks.has(key)) racks.set(key, []);
        racks.get(key)!.push(r.id);
      }
      const single = [...racks.values()].filter(ids => ids.length >= Math.min(job.hosts.size, 8));
      for (const ids of single) ids.sort((a, b) => Number(job.hosts.has(b)) - Number(job.hosts.has(a)));
      return job.hosts.size === 16
        ? single.flatMap((a, i) => single.slice(i + 1).map(b => [a, b]))
        : single.map(a => [a]);
    });
    const placed: Set<string>[] = [];
    let best: ScheduleMove[] | undefined;
    // Bound interactive work per connected group of slots. Only return complete placements.
    let budget = 5000;
    function search(i: number, moves: ScheduleMove[]) {
      if (--budget < 0 || moves.length >= (best?.length ?? 201)) return;
      if (i === ordered.length) { best = moves; return; }
      const job = ordered[i];
      const taken = new Set(placed.flatMap((ids, k) => intersect(ordered[k].slots, job.slots) ? [...ids] : []));
      const perRack = Math.min(8, job.hosts.size);
      const options = choices[i].map(racks => racks.flatMap(ids => ids.filter(id => !taken.has(id)).slice(0, perRack)))
        .filter(ids => ids.length === job.hosts.size)
        .sort((a, b) => a.filter(id => !job.hosts.has(id)).length - b.filter(id => !job.hosts.has(id)).length);
      for (const ids of options) {
        if (budget <= 0) break;
        const targets = ids.filter(id => !job.hosts.has(id));
        const replacements = new Map([...job.hosts].filter(id => !ids.includes(id)).map((id, k) => [id, targets[k]]));
        placed.push(new Set(ids));
        search(i + 1, moves.concat(job.rows.filter(b => replacements.has(b.resourceId))
          .map(b => ({ bookingId: b.id, resourceId: replacements.get(b.resourceId)! }))));
        placed.pop();
      }
    }
    search(0, []);
    if (best && changes.length + best.length <= 200) changes.push(...best);
  }
  return changes;
}
