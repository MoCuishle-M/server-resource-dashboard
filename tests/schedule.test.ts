import test from "node:test";
import assert from "node:assert/strict";
import { calendarRange, customRange, layoutBookings, layoutGroupAvailability, ordinarySummaryRange, shiftDate, timelineTicks } from "../lib/schedule";
import type { Booking } from "../lib/types";
import { bookingAvailability, displayBookings, requestPriorityPreview } from "../lib/priority";
import type { Resource } from "../lib/types";
import type { WeeklyPlan } from "../lib/types";
import { scheduleNoteDisplay, scheduleNotes } from "../lib/schedule-notes";

test("special-purpose notes follow published weeks, excluding drafts and adjacent weeks", () => {
  const plan = (weekStart: string, note: string, status: WeeklyPlan["status"] = "published"): WeeklyPlan => ({ id: weekStart, weekStart, layout: "table", status, rows: [{ resourceId: "r1", assignments: [], specialNote: note }], allocations: [], deferred: [], confirmations: [], createdAt: "", updatedAt: "", publishedAt: "" });
  const plans = [plan("2026-10-19", "旧周说明"), plan("2026-10-26", "23:00–次日09:00\n只用空闲卡"), plan("2026-11-02", "未发布", "draft"), plan("2026-11-09", "新周说明")];
  assert.deepEqual(scheduleNotes(plans, "r1", calendarRange("2026-10-26", "week")), [{ weekStart: "2026-10-26", note: "23:00–次日09:00\n只用空闲卡" }]);
  assert.deepEqual(scheduleNotes(plans, "other", calendarRange("2026-10-26", "week")), []);
  assert.deepEqual(scheduleNotes(plans, "r1", calendarRange("2026-11-02", "week")), []);
  assert.equal(scheduleNotes(plans, "r1", customRange("2026-10-20T00:00", "2026-11-10T00:00")).length, 3);
});

test("the schedule grid hides Canada notes and moves smoke to the IP without hiding other notes", () => {
  const weekStart = "2026-11-02";
  const original = { weekStart, note: "23:00 ~ 第二天9:00\r\n加研同事使用空闲卡\r\n不占卡、不动已有进程与容器\r\n冒烟\r\n保留此备注" };
  assert.deepEqual(scheduleNoteDisplay([original, { weekStart, note: "加拿大研究所仅使用空闲卡" }]), {
    smoke: ["冒烟"],
    other: [{ weekStart, note: "保留此备注" }],
  });
  assert.match(original.note, /加研同事/);
});

const booking = (id: string, startAt: string, endAt: string, status: Booking["status"] = "scheduled") => ({ id, startAt, endAt, status, priority: "normal" } as Booking);

test("selected-group ordinary access covers the range and accounts for other groups' multi-machine tasks", () => {
  const at = (h: number) => `2026-11-15T${String(h).padStart(2, "0")}:00:00.000Z`;
  const resource = { id: "r", status: "available", sharingMode: "shared" } as Resource;
  const normal = { ...booking("normal", at(1), at(11)), resourceId: "r", groupId: "g1" };
  const high = { ...normal, id: "other-group", groupId: "g2", priority: "high" as const, startAt: at(4), endAt: at(6) };
  const peer = { ...normal, id: "peer", groupId: "g2", startAt: at(2), endAt: at(9) };
  const range = { startAt: at(0), endAt: at(12) };
  const result = layoutGroupAvailability(resource, [normal, peer, high, { ...high, id: "cancelled", startAt: at(7), endAt: at(9), status: "cancelled" }], "g1", range);
  assert.deepEqual(result.map(s => [s.startAt, s.endAt, s.available]), [
    [at(0), at(1), false], [at(1), at(4), true], [at(4), at(6), false], [at(6), at(11), true], [at(11), at(12), false],
  ]);
  assert.equal(result[2].reason, "独占任务占用");
  assert(Math.abs(result.reduce((sum, s) => sum + s.width, 0) - 100) < 1e-9);
  assert.equal(result[0].left, 0);
  assert.deepEqual(layoutGroupAvailability({ ...resource, sharingMode: "exclusive" }, [normal, high], "g1", range),
    layoutGroupAvailability(resource, [normal, high], "g1", range));
  assert(layoutGroupAvailability(resource, [high], "g2", range).every(s => !s.available));
});

test("ordinary access clips released history, excludes preempted gaps and suspends access at actual block start", () => {
  const at = (h: number) => `2026-11-15T${String(h).padStart(2, "0")}:00:00.000Z`;
  const resource = { id: "r", status: "available", sharingMode: "exclusive", timeBlocks: [{
    id: "upgrade", kind: "upgrade", label: "", displayStartAt: at(3), startAt: at(5), endAt: at(6), status: "active", createdAt: "", updatedAt: "",
  }] } as Resource;
  const normal = { ...booking("old", at(0), at(10), "preempted"), resourceId: "r", groupId: "g1", parentId: "" };
  const result = layoutGroupAvailability(resource, [normal,
    { ...normal, id: "retained", status: "released", startAt: at(2), endAt: at(7), parentId: normal.id },
    { ...normal, id: "tail", status: "scheduled", startAt: at(9), endAt: at(10), parentId: normal.id },
  ], "g1", { startAt: at(3), endAt: at(9) });
  assert.deepEqual(result.map(s => [s.startAt, s.endAt, s.available]), [
    [at(3), at(5), true], [at(5), at(6), false], [at(6), at(7), true], [at(7), at(9), false],
  ]);
  assert.equal(result[1].reason, "正在升级");
  const unavailable = layoutGroupAvailability({ ...resource, status: "fault" }, [normal], "g1", { startAt: at(3), endAt: at(9) });
  assert.equal(unavailable.length, 1);
  assert.equal(unavailable[0].reason, "故障中");
  assert.equal(unavailable[0].width, 100);
});

test("Beijing weeks run Monday midnight to the following Monday across year and month boundaries", () => {
  assert.deepEqual(calendarRange("2026-10-21", "week"), {
    startAt: "2026-10-18T16:00:00.000Z", endAt: "2026-10-25T16:00:00.000Z",
  });
  assert.deepEqual(calendarRange("2026-10-25", "week"), calendarRange("2026-10-19", "week"));
  assert.deepEqual(calendarRange("2027-01-01", "week"), {
    startAt: "2026-12-27T16:00:00.000Z", endAt: "2027-01-03T16:00:00.000Z",
  });
  assert.equal(shiftDate("2028-02-28", 1), "2028-02-29");
  assert.equal(shiftDate("2028-03-01", -1), "2028-02-29");
});

test("single-day view covers the entire 24 hours and custom input always uses Beijing time", () => {
  assert.deepEqual(calendarRange("2026-10-21", "day"), {
    startAt: "2026-10-20T16:00:00.000Z", endAt: "2026-10-21T16:00:00.000Z",
  });
  assert.deepEqual(customRange("2026-10-21T23:15", "2026-10-22T01:45"), {
    startAt: "2026-10-21T15:15:00.000Z", endAt: "2026-10-21T17:45:00.000Z",
  });
  assert.throws(() => customRange("", ""), /填写完整/);
  assert.throws(() => customRange("2026-10-22T00:00", "2026-10-22T00:00"), /晚于/);
  assert.throws(() => customRange("2026-10-23T00:00", "2026-10-22T00:00"), /晚于/);
});

test("timeline ticks include exact range endpoints with ordered and bounded density", () => {
  const week = calendarRange("2026-10-21", "week");
  assert.equal(timelineTicks(week).length, 8);
  for (const range of [week, calendarRange("2026-10-21", "day"), customRange("2026-10-21T23:15", "2026-10-22T01:45"), customRange("2026-01-01T00:00", "2027-01-01T00:00")]) {
    const ticks = timelineTicks(range);
    assert.equal(ticks[0].at, range.startAt);
    assert.equal(ticks.at(-1)!.at, range.endAt);
    assert.equal(ticks[0].percent, 0);
    assert.equal(ticks.at(-1)!.percent, 100);
    assert(ticks.length <= 11);
    assert(ticks.every((t, i) => !i || t.percent > ticks[i - 1].percent));
  }
});

test("continuous bookings are clipped once and touching boundaries are excluded", () => {
  const range = customRange("2026-10-21T00:00", "2026-10-23T00:00");
  const spanning = booking("long", "2026-10-20T21:00:00+08:00", "2026-10-24T09:00:00+08:00");
  const layout = layoutBookings([spanning,
    booking("before", "2026-10-20T00:00:00+08:00", range.startAt),
    booking("after", range.endAt, "2026-10-24T00:00:00+08:00"),
  ], range);
  assert.equal(layout.bars.length, 1);
  assert.equal(layout.bars[0].left, 0);
  assert.equal(layout.bars[0].width, 100);
  assert.equal(layout.bars[0].continuesBefore, true);
  assert.equal(layout.bars[0].continuesAfter, true);
  assert.equal(spanning.startAt, "2026-10-20T21:00:00+08:00");
});

test("overlapping shared bookings get separate lanes, adjacent bookings reuse a lane, and released history remains", () => {
  const range = customRange("2026-10-21T00:00", "2026-10-22T00:00");
  const at = (h: string) => `2026-10-21T${h}:00+08:00`;
  const layout = layoutBookings([
    booking("a", at("01:00"), at("04:00")),
    booking("b", at("02:00"), at("05:00")),
    booking("c", at("04:00"), at("06:00"), "released"),
    booking("cancel", at("01:00"), at("07:00"), "cancelled"),
    booking("preempted", at("01:00"), at("07:00"), "preempted"),
  ], range);
  assert.equal(layout.lanes, 3);
  assert.deepEqual(layout.bars.map(b => [b.booking.id, b.lane]), [["a", 0], ["preempted:gap0", 1], ["b", 2], ["c", 0]]);
  assert.equal(layout.bars[0].width, 12.5);
});

test("priority layers share lanes and only simultaneous peers add height", () => {
  const at = (h: number) => `2026-10-21T${String(h).padStart(2, "0")}:00:00.000Z`;
  const layout = layoutBookings([
    booking("baseline", at(1), at(15)),
    { ...booking("high", at(4), at(8)), priority: "high" },
    { ...booking("high-peer", at(6), at(9)), priority: "high" },
    { ...booking("urgent", at(6), at(7)), priority: "urgent" },
    { ...booking("adjacent", at(9), at(11)), priority: "high" },
  ], { startAt: at(0), endAt: at(12) });
  assert.equal(layout.lanes, 2);
  assert.deepEqual(Object.fromEntries(layout.bars.map(bar => [bar.booking.id, bar.lane])),
    { baseline: 0, high: 0, "high-peer": 1, urgent: 0, adjacent: 0 });
});

test("priority preview splits partial overlaps and distinguishes shared peers and exclusive conflicts", () => {
  const at = (hour: number) => `2026-10-21T${String(hour).padStart(2, "0")}:00:00.000Z`;
  const low = { ...booking("low", at(1), at(10)), priority: "normal", resourceId: "r" } as Booking;
  const high = { ...low, id: "high", startAt: at(4), endAt: at(6), priority: "high" } as Booking;
  const peer = { ...high, id: "peer" };
  const resource = { id: "r", sharingMode: "shared" } as Resource;
  const segments = bookingAvailability(low, [low, high, peer]);
  assert.deepEqual(segments.map(s => [s.startAt, s.endAt, s.blockedBy.length]), [[at(1), at(4), 0], [at(4), at(6), 2], [at(6), at(10), 0]]);
  const preview = requestPriorityPreview(resource, [high], high, "high")!;
  assert.equal(preview.equals.length, 1);
  assert.equal(preview.blocking.length, 0);
  assert.equal(requestPriorityPreview({ ...resource, sharingMode: "exclusive" }, [high], high, "high")!.blocking.length, 1);
  assert.equal(requestPriorityPreview(resource, [high], { startAt: at(6), endAt: at(8) }, "normal")!.blocking.length, 0);
  assert.equal(requestPriorityPreview(resource, [low], high, "high")!.affected.length, 1);
  assert.equal(requestPriorityPreview(resource, [high], { startAt: "", endAt: "" }, "high"), null);
});

test("legacy preempted intervals display only lost gaps, including nested preemptions", () => {
  const at = (h: number) => `2026-10-21T${String(h).padStart(2, "0")}:00:00.000Z`;
  const original = { ...booking("original", at(1), at(10), "preempted"), parentId: "" };
  const before = { ...booking("before", at(1), at(4)), parentId: original.id };
  const after = { ...booking("after", at(6), at(10), "preempted"), parentId: original.id };
  const tail = { ...booking("tail", at(8), at(10)), parentId: after.id };
  assert.deepEqual(displayBookings([original, before, after, tail]).filter(b => b.status === "preempted").map(b => [b.startAt, b.endAt]), [[at(4), at(6)], [at(6), at(8)]]);
});

test("current ordinary summary switches weeks at Monday noon Beijing time", () => {
  const week = calendarRange("2026-11-16", "week");
  assert.deepEqual(ordinarySummaryRange(week, "2026-11-16T03:59:59Z"), calendarRange("2026-11-09", "week"));
  assert.deepEqual(ordinarySummaryRange(week, "2026-11-16T04:00:00Z"), { startAt: "2026-11-16T04:00:00.000Z", endAt: week.endAt });
  const historical = calendarRange("2026-11-09", "day");
  assert.deepEqual(ordinarySummaryRange(historical, "2026-11-16T04:00:00Z"), historical);
});
