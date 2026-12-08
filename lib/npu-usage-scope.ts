import { priorityRank } from "./priority";
import { overlappingTimeBlocks } from "./resource-time-blocks";
import type { Booking, Resource, UsageRequest } from "./types";

export type UsageScope = "exclusive" | "shared-workday" | "shared-all";
export type UsageSpan = { start: number; end: number; groups: string[] };

export function isUsageScope(value: string): value is UsageScope {
  return value === "exclusive" || value === "shared-workday" || value === "shared-all";
}

// Older imported regular allocations were entered as ordinary requests, before
// the weekly workflow stored the classification on each request.
const legacyRoutineTitles = [
  /^\d{1,2}[./]\d{1,2}周排期\s*[｜|]\s*常态\s*[｜|]/,
  /^蓝区\s*A5\s*(?:\d{1,2}\s*柜\s*(?:白天按需用机|常态用机)|白天常态分配)(?:[（(].*[）)])?$/,
  /^专家组常态用机[（(].*[）)]$/,
];

export function routineUsageBooking(requests: readonly UsageRequest[]) {
  const byId = new Map(requests.map(request => [request.id, request]));
  return (booking: Booking) => {
    if (booking.dedicated) return false;
    let id: string | undefined = booking.requestId;
    const seen = new Set<string>();
    let legacyWeekly = false;
    while (id && !seen.has(id)) {
      seen.add(id);
      const request = byId.get(id);
      if (request?.weeklySection) return request.weeklySection === "day";
      legacyWeekly ||= !!request?.weeklyPlanId;
      id = request?.sourceRequestId;
    }
    const title = booking.purpose.trim();
    if (/^多机\s*[｜|]|[｜|]\s*多机\s*[｜|]/.test(title)) return false;
    return legacyWeekly || legacyRoutineTitles.some(pattern => pattern.test(title));
  };
}

/** Classify complete machine intervals before intersecting with telemetry. */
export function scopedUsageSpans(
  bookings: readonly Booking[], resource: Resource, start: number, end: number,
  options: { scope: UsageScope; routineBookingIds: ReadonlySet<string> },
): UsageSpan[] {
  const entries = bookings.flatMap(booking => {
    if (booking.resourceId !== resource.id || (booking.status !== "scheduled" && booking.status !== "released")) return [];
    const from = Math.max(start, Date.parse(booking.startAt));
    const to = Math.min(end, Date.parse(booking.endAt));
    return from < to ? [{ booking, from, to, routine: options.routineBookingIds.has(booking.id) }] : [];
  });
  if (!entries.length) return [];
  const blocks = overlappingTimeBlocks(resource, { startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString() })
    .map(block => ({ from: Math.max(start, Date.parse(block.startAt)), to: Math.min(end, Date.parse(block.endAt)) }));
  const boundaries = [...new Set([...entries, ...blocks].flatMap(item => [item.from, item.to]))].sort((a, b) => a - b);
  const spans: UsageSpan[] = [];
  for (let index = 0; index + 1 < boundaries.length; index++) {
    const from = boundaries[index];
    if (blocks.some(block => block.from <= from && from < block.to)) continue;
    const active = entries.filter(item => item.from <= from && from < item.to);
    const exclusive = active.filter(item => !item.routine);
    const candidates = options.scope === "exclusive" ? exclusive : exclusive.length ? [] : active;
    if (!candidates.length) continue;
    const highest = Math.max(...candidates.map(item => priorityRank[item.booking.priority]));
    const groups = [...new Set(candidates.filter(item => priorityRank[item.booking.priority] === highest).map(item => item.booking.groupId))];
    spans.push({ start: from, end: boundaries[index + 1], groups });
  }
  return spans;
}
