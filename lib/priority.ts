import type { Booking, Priority, Resource, ResourceTimeBlock, UsageRequest } from "./types";
import { PLATFORM_GROUP_ID } from "./lingshu";
import { overlappingTimeBlocks, timeBlockLabels } from "./resource-time-blocks";

export const priorityRank = { normal: 0, high: 1, urgent: 2 };
export const priorityLabel = { normal: "普通", high: "高优", urgent: "紧急" };
type Range = { startAt: string; endAt: string };
export type AvailabilitySegment = Range & { blockedBy: Booking[]; blockedByTimeBlocks: ResourceTimeBlock[]; sharedWith: Booking[] };
const intersects = (a: Range, b: Range) => Date.parse(a.startAt) < Date.parse(b.endAt) && Date.parse(b.startAt) < Date.parse(a.endAt);
// The stored weeklyUse marker describes usage independently of priority.
export const isRoutineBooking = (booking: Booking) =>
  booking.weeklyUse === "regular" && booking.priority === "normal";
export const isExclusiveBooking = (booking: Booking) =>
  booking.weeklyUse === "multi" || booking.dedicated === true || booking.priority !== "normal";

// Project existing records using their source request. Old weekly table allocations
// predate weeklySection; independent ordinary requests are temporary bookings.
// Older imported regular allocations were entered as ordinary requests, before
// the weekly workflow stored the classification on each request.
const legacyRoutineTitles = [
  /^\d{1,2}\s*柜\s*\S+\s*本周常态分配$/,
  /^\d{1,2}[./]\d{1,2}周排期\s*[｜|]\s*常态\s*[｜|]/,
  /^蓝区\s*A5\s*(?:\d{1,2}\s*柜\s*(?:白天按需用机|常态用机)|白天常态分配)(?:[（(].*[）)])?$/,
  /^专家组常态用机[（(].*[）)]$/,
  /^(?:白天)?常态(?:分配|用机)$/,
];

// These long-running A3 assignments predate the weekly use marker.
function isGreenA3Routine(booking: Booking, resource?: Resource) {
  if (booking.priority !== "normal" || resource?.zone !== "green" || resource.family !== "A3") return false;
  const purpose = booking.purpose.trim();
  if (resource.accessMode === "bare") return /^绿区910C月度续排[｜|]/.test(purpose);
  return resource.accessMode === "lingshu" && booking.groupId === PLATFORM_GROUP_ID &&
    purpose === "灵枢占用。请通过灵枢平台使用。";
}

export function bookingClassifier(requests: readonly UsageRequest[], resources: readonly Resource[] = []) {
  const byId = new Map(requests.map(q => [q.id, q]));
  const machines = new Map(resources.map(r => [r.id, r]));
  return (booking: Booking): Booking => {
    if (booking.weeklyUse) return booking;
    let request = byId.get(booking.requestId);
    const seen = new Set<string>();
    while (request?.sourceRequestId && !request.weeklySection && !request.weeklyPlanId && !seen.has(request.id)) {
      seen.add(request.id);
      request = byId.get(request.sourceRequestId);
    }
    if (request?.weeklySection === "day") return { ...booking, weeklyUse: "regular" };
    if (request?.weeklySection === "multi" || request?.exclusiveUse || booking.dedicated ||
      /^多机\s*[｜|]|[｜|]\s*多机\s*[｜|]/.test(booking.purpose.trim()))
      return { ...booking, weeklyUse: "multi" };
    if (request?.weeklyPlanId || isGreenA3Routine(booking, machines.get(booking.resourceId)) ||
      legacyRoutineTitles.some(pattern => pattern.test(booking.purpose.trim())))
      return { ...booking, weeklyUse: "regular" };
    return booking;
  };
}
export function classifyBookings(bookings: Booking[], requests: UsageRequest[], resources: readonly Resource[] = []): Booking[] {
  return bookings.map(bookingClassifier(requests, resources));
}

export const weeklyMultiOverrides = (booking: Booking, routine: Booking) =>
  !isRoutineBooking(booking) && isRoutineBooking(routine);
export const bookingOutranks = (other: Booking, booking: Booking, shared: boolean) =>
  weeklyMultiOverrides(other, booking) || ((shared || booking.sharedRoutine ||
    other.weeklyUse === "multi" || booking.weeklyUse === "multi") && !weeklyMultiOverrides(booking, other)
    && priorityRank[other.priority] > priorityRank[booking.priority]);

/** Keep legacy preempted gaps visible without drawing their retained child intervals twice. */
export function displayBookings(bookings: Booking[]) {
  return bookings.flatMap(b => {
    if (b.status === "scheduled" || b.status === "released") return [b];
    if (b.status !== "preempted") return [];
    let ranges: Range[] = [b];
    const descendants = new Set([b.id]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const child of bookings) if (descendants.has(child.parentId) && !descendants.has(child.id)) {
        descendants.add(child.id); changed = true;
      }
    }
    for (const child of bookings.filter(c => c.id !== b.id && descendants.has(c.id))) {
      ranges = ranges.flatMap(r => !intersects(r, child) ? [r] : [
        ...(r.startAt < child.startAt ? [{ startAt: r.startAt, endAt: child.startAt }] : []),
        ...(r.endAt > child.endAt ? [{ startAt: child.endAt, endAt: r.endAt }] : []),
      ]);
    }
    return ranges.map((r, i) => ({ ...b, ...r, id: `${b.id}:gap${i}` }));
  });
}

/** Each half-open interval independently selects the highest priority; equal ranks share. */
export function bookingAvailability(booking: Booking, bookings: Booking[], shared = true, timeBlocks: ResourceTimeBlock[] = []): AvailabilitySegment[] {
  const peers = bookings.filter(b => b.id !== booking.id && b.resourceId === booking.resourceId
    && (b.status === "scheduled" || b.status === "released") && intersects(b, booking)
    && (shared || booking.sharedRoutine || weeklyMultiOverrides(b, booking) ||
      b.weeklyUse === "multi" || booking.weeklyUse === "multi"));
  const start = Date.parse(booking.startAt), end = Date.parse(booking.endAt);
  const blocks = overlappingTimeBlocks({ timeBlocks }, booking);
  const boundaries = [...new Set([start, end, ...[...peers, ...blocks].flatMap(b => [
    Math.max(start, Date.parse(b.startAt)), Math.min(end, Date.parse(b.endAt)),
  ])])].sort((a, b) => a - b);
  return boundaries.slice(0, -1).map((time, i) => {
    const active = peers.filter(b => Date.parse(b.startAt) <= time && Date.parse(b.endAt) > time);
    return { startAt: new Date(time).toISOString(), endAt: new Date(boundaries[i + 1]).toISOString(),
      blockedBy: active.filter(b => bookingOutranks(b, booking, shared)),
      blockedByTimeBlocks: blocks.filter(b => Date.parse(b.startAt) <= time && Date.parse(b.endAt) > time),
      sharedWith: active.filter(b => b.priority === booking.priority && !weeklyMultiOverrides(b, booking) && !weeklyMultiOverrides(booking, b)) };
  });
}

export function requestPriorityPreview(resource: Resource, bookings: Booking[], range: Range, priority: Priority, exclusive = false) {
  if (!Number.isFinite(Date.parse(range.startAt)) || !Number.isFinite(Date.parse(range.endAt)) || range.endAt <= range.startAt) return null;
  const booking = { ...range, id: "preview", resourceId: resource.id, priority, ...(exclusive ? { weeklyUse: "multi" } : {}) } as Booking;
  const existing = bookings.filter(b => b.resourceId === resource.id && b.status === "scheduled" && intersects(b, range));
  const shared = !exclusive && resource.sharingMode === "shared" && !existing.some(b => b.sharedRoutine || b.weeklyUse);
  const segments = bookingAvailability(booking, existing, shared, resource.timeBlocks);
  const timeBlocks = overlappingTimeBlocks(resource, range);
  const affected = existing.filter(b => !(isRoutineBooking(b) && (exclusive || priority !== "normal")) && priorityRank[b.priority] < priorityRank[priority] &&
    (!shared || displacesBooking(b, bookings, range)));
  const blocking = existing.filter(b => !(isRoutineBooking(b) && (exclusive || priority !== "normal")) && (shared ? priorityRank[b.priority] > priorityRank[priority] : priorityRank[b.priority] >= priorityRank[priority]));
  const equals = shared ? existing.filter(b => b.priority === priority) : [];
  return { segments, affected, blocking, equals, shared, timeBlocks,
    label: timeBlocks.length ? `${[...new Set(timeBlocks.map(b => timeBlockLabels[b.kind]))].join(" / ")} · 时段不可申请` : blocking.length ? (shared ? "已排期 · 重叠时段不可用" : "独占冲突 · 无法批准")
      : affected.length ? "可抢占低优 · 待审批" : equals.length ? "同级可共享" : "所选时段可用" };
}

/** A new peer needs no second preemption approval for a window already displaced. */
export function displacesBooking(booking: Booking, bookings: Booking[], range: Range) {
  return bookingAvailability(booking, bookings).some(segment => !segment.blockedBy.length && intersects(segment, range));
}
