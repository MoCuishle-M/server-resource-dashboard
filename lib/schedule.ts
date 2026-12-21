import type { Booking, Resource, ResourceTimeBlock, UsageRequest, WeeklyPlan } from "./types";
import { displayBookings, priorityRank } from "./priority";
import { resourceStatusLabels } from "./resource-policy";
import { timeBlockTitle } from "./resource-time-blocks";

export type TimelineRange = { startAt: string; endAt: string };
const hour = 3600000;
const day = 24 * hour;
const offset = 8 * hour;

export function shiftDate(date: string, days: number) {
  return new Date(Date.parse(`${date}T00:00:00+08:00`) + offset + days * day)
    .toISOString().slice(0, 10);
}

export function calendarRange(date: string, mode: "week" | "day"): TimelineRange {
  const weekday = new Date(`${date}T12:00:00+08:00`).getUTCDay();
  const mondayOffset = (weekday + 6) % 7;
  const startDate = mode === "week" ? shiftDate(date, -mondayOffset) : date;
  return {
    startAt: new Date(`${startDate}T00:00:00+08:00`).toISOString(),
    endAt: new Date(`${shiftDate(startDate, mode === "week" ? 7 : 1)}T00:00:00+08:00`).toISOString(),
  };
}

/** Select the ordinary-assignment summary around the Monday handover. */
export function ordinarySummaryRange(range: TimelineRange, now: string, handoverHour = 12): TimelineRange {
  const start = Date.parse(range.startAt), end = Date.parse(range.endAt), current = Date.parse(now);
  if (!(start <= current && current < end)) return range;
  const chinaNow = new Date(current + offset);
  const date = chinaNow.toISOString().slice(0, 10);
  const week = calendarRange(date, "week");
  const monday = Date.parse(week.startAt), handover = monday + handoverHour * hour;
  if (current < handover && handoverHour === 14) return { startAt: range.startAt, endAt: new Date(Math.min(end, handover)).toISOString() };
  if (current < handover) return { startAt: new Date(monday - 7 * day).toISOString(), endAt: new Date(monday).toISOString() };
  return { startAt: new Date(Math.max(start, handover)).toISOString(), endAt: range.endAt };
}

export function customRange(start: string, end: string): TimelineRange {
  const startMs = Date.parse(`${start}+08:00`);
  const endMs = Date.parse(`${end}+08:00`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs))
    throw new Error("请填写完整的开始和结束日期时间");
  if (endMs <= startMs) throw new Error("结束时间必须晚于开始时间");
  return { startAt: new Date(startMs).toISOString(), endAt: new Date(endMs).toISOString() };
}

export function weeklyPlanRange(plan: Pick<WeeklyPlan, "weekStart" | "endAt">): TimelineRange {
  const range = calendarRange(plan.weekStart, "week");
  return { ...range, endAt: plan.endAt ?? range.endAt };
}

export function timelineTicks(range: TimelineRange) {
  const start = Date.parse(range.startAt), end = Date.parse(range.endAt);
  const span = end - start;
  const step = span <= 3 * hour ? hour / 2 : span <= 12 * hour ? hour
    : span <= day ? 3 * hour : span <= 3 * day ? 12 * hour
      : span <= 10 * day ? day : Math.ceil(span / day / 8) * day;
  const times = [start];
  for (let t = Math.floor((start + offset) / step) * step - offset + step; t < end; t += step)
    times.push(t);
  times.push(end);
  return times.map((time) => ({ at: new Date(time).toISOString(), percent: (time - start) / span * 100 }));
}

export function layoutBookings(bookings: Booking[], range: TimelineRange, editing = false) {
  // A temporary overlap during a swap must leave both bookings clickable.
  return layoutRanges(displayBookings(bookings), range, editing ? undefined : booking => priorityRank[booking.priority]);
}

export function layoutTimeBlocks(blocks: ResourceTimeBlock[], range: TimelineRange) {
  return layoutRanges(blocks.filter(b => b.status === "active").map(b => ({ ...b, startAt: b.displayStartAt ?? b.startAt })), range);
}

export const isDedicatedBooking = (booking: Booking) => booking.priority !== "normal" || booking.dedicated === true;

export function dedicatedBooking(requests: UsageRequest[]) {
  const byId = new Map(requests.map(request => [request.id, request]));
  return (booking: Booking) => {
    if (isDedicatedBooking(booking)) return true;
    let id: string | undefined = booking.requestId;
    const seen = new Set<string>();
    while (id && !seen.has(id)) {
      seen.add(id);
      const request = byId.get(id);
      if (request?.weeklySection) return request.weeklySection === "multi";
      id = request?.sourceRequestId;
    }
    return false;
  };
}

/** Show ordinary access for one group, retaining blockers from every group. */
export function layoutGroupAvailability(resource: Resource, bookings: Booking[], groupId: string, range: TimelineRange,
  isDedicated: (booking: Booking) => boolean = isDedicatedBooking) {
  const start = Date.parse(range.startAt), end = Date.parse(range.endAt);
  if (!(end > start)) return [];
  const overlaps = (item: TimelineRange) => Date.parse(item.startAt) < end && Date.parse(item.endAt) > start;
  const relevant = bookings.filter(b => b.resourceId === resource.id &&
    (b.status === "scheduled" || b.status === "released") &&
    (isDedicated(b) || b.groupId === groupId) && overlaps(b));
  const blocks = (resource.timeBlocks ?? []).filter(b => b.status === "active" && overlaps(b));
  const boundaries = [...new Set([start, end, ...[...relevant, ...blocks].flatMap(b => [
    Math.max(start, Date.parse(b.startAt)), Math.min(end, Date.parse(b.endAt)),
  ])])].sort((a, b) => a - b);
  const segments: { startAt: string; endAt: string; available: boolean; reason: string; left: number; width: number }[] = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const from = boundaries[i], to = boundaries[i + 1];
    const active = relevant.filter(b => Date.parse(b.startAt) <= from && Date.parse(b.endAt) > from);
    const activeBlocks = blocks.filter(b => Date.parse(b.startAt) <= from && Date.parse(b.endAt) > from);
    const reason = resource.status !== "available" ? resourceStatusLabels[resource.status]
      : activeBlocks.length ? [...new Set(activeBlocks.map(timeBlockTitle))].join("、")
        : active.some(isDedicated) ? "多机任务占用"
          : !active.some(b => !isDedicated(b) && b.groupId === groupId) ? "无该组普通时段安排" : "";
    const previous = segments.at(-1);
    if (previous && previous.reason === reason) {
      previous.endAt = new Date(to).toISOString();
      previous.width = (to - Date.parse(previous.startAt)) / (end - start) * 100;
    } else segments.push({ startAt: new Date(from).toISOString(), endAt: new Date(to).toISOString(),
      available: !reason, reason, left: (from - start) / (end - start) * 100, width: (to - from) / (end - start) * 100 });
  }
  return segments;
}

function layoutRanges<T extends { id: string; startAt: string; endAt: string }>(
  items: T[], range: TimelineRange, layerOf: (item: T) => number = () => 0,
) {
  const start = Date.parse(range.startAt), end = Date.parse(range.endAt);
  const visible = items.filter(b =>
    Date.parse(b.startAt) < end && Date.parse(b.endAt) > start,
  ).sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt) ||
    Date.parse(a.endAt) - Date.parse(b.endAt) || a.id.localeCompare(b.id));
  // Pack each priority independently so different layers reuse the same vertical space.
  const layers = new Map<number, number[]>();
  let lanes = 1;
  const bars = visible.map(booking => {
    const clippedStart = Math.max(start, Date.parse(booking.startAt));
    const clippedEnd = Math.min(end, Date.parse(booking.endAt));
    const layer = layerOf(booking);
    const laneEnds = layers.get(layer) ?? [];
    layers.set(layer, laneEnds);
    let lane = laneEnds.findIndex(t => t <= clippedStart);
    if (lane < 0) lane = laneEnds.length;
    laneEnds[lane] = clippedEnd;
    lanes = Math.max(lanes, laneEnds.length);
    return { booking, lane, left: (clippedStart - start) / (end - start) * 100,
      width: (clippedEnd - clippedStart) / (end - start) * 100,
      continuesBefore: Date.parse(booking.startAt) < start,
      continuesAfter: Date.parse(booking.endAt) > end };
  });
  return { bars, lanes };
}
