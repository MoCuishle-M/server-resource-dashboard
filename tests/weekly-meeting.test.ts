import { test } from "node:test";
import assert from "node:assert/strict";
import { Miniflare } from "miniflare";
import { readFile, readdir } from "node:fs/promises";
import { loadState, saveState } from "../lib/repository";
import { demoAdmin, demoContact } from "../lib/demo";
import { activeBookings, approvalConflicts, groupUsage, mutate, serializePublic } from "../lib/domain";
import { routineAssignment } from "../lib/routine-assignment";
import { analyzeUsage, usageRange } from "../lib/npu-usage";
import { routineUsageBooking } from "../lib/npu-usage-scope";
import { bookingAvailability, requestPriorityPreview } from "../lib/priority";
import { serverScheduleProjection } from "../lib/server-schedule-sync";
import { meetingDemo } from "../lib/meeting-demo";
import { fragmentedWeek } from "./fragmented-week";
import { compactRacks } from "../lib/compact-racks";
import { currentWeeklyWindowRules, rackKey } from "../lib/weekly-excel-plan";
import {
  canStartMeeting,
  isCoordinatingWeek,
  meetingMulti,
  meetingRoutine,
  meetingScopeSnapshot,
  meetingBounds,
  meetingSlots,
  meetingStage,
  machineLabel,
  reservedRackIds,
  physicalRackKey,
  priorRoutine,
  duration,
  shiftSlots,
} from "../lib/weekly-meeting";
import { overlaps, chinaStamp } from "../lib/weekly-workspace";
import type { State, Actor, Booking } from "../lib/types";
import { bookingClassifier } from "../lib/priority";

const now = "2026-12-13T01:00:00.000Z";
const current = (s: State) => s.weeklyPlans[0];
const ws = (s: State) => current(s).v2!;
const multi = (s: State) => ws(s).sections.multi;
const act = (s: State, type: string, data: Record<string, unknown> = {}, actor: Actor = demoAdmin) =>
  mutate(s, actor, { type: "weekly.meeting." + type, planId: current(s).id, section: "multi", ...data }, now);
const publish = (s: State, ids: string[]) => act(s, "publish", { ids, reviewedRevision: s.revision });
const day = (s: State) => {
  const ready = ws(s).sections.day.status === "collecting" ? act(s, "negotiate", { section: "day" }) : s;
  return act(ready, "publish", { section: "day", reviewedRevision: ready.revision });
};
const preview = (s: State) => meetingMulti(s, current(s), now);

test("a 16-host draft reunites two full racks and moves both overnight slots atomically", () => {
  const s = fragmentedWeek(now);
  const before = structuredClone(s);
  const moves = compactRacks(s, current(s), now);
  assert.deepEqual(s, before);
  assert.equal(moves.length, 7 + 4 * 2);
  assert.ok(!moves.some(m => m.resourceId === "server-02-7" || m.resourceId.startsWith("server-12-")));
  const result = mutate(s, demoAdmin, { type: "schedule.move", moves, draftRevision: s.revision }, now);
  assert.equal(result.revision, s.revision + 1);
  assert.deepEqual(compactRacks(result, current(result), now), []);
  const slots = multi(result).published!.allocations;
  const overnight = slots.filter(x => x.resourceIds.length === 4);
  assert.equal(overnight.length, 2);
  assert.deepEqual(overnight[0].resourceIds.toSorted(), overnight[1].resourceIds.toSorted());
  assert.ok(overnight[0].resourceIds.every(id => id.startsWith("server-02-")));
  const big = slots.find(x => x.resourceIds.length === 16)!;
  assert.equal(big.resourceIds.filter(id => id.startsWith("server-09-")).length, 8);
  assert.equal(big.resourceIds.filter(id => id.startsWith("server-11-")).length, 8);
  for (const old of s.bookings) {
    const updated = result.bookings.find(b => b.id === old.id)!;
    assert.deepEqual([updated.groupId, updated.startAt, updated.endAt, updated.priority],
      [old.groupId, old.startAt, old.endAt, old.priority]);
  }
});

test("a fault on a source host permits evacuation but never placement on that host", () => {
  const s = fragmentedWeek(now);
  const failed = s.resources.find(r => r.id === "server-02-0")!;
  failed.status = "fault";
  const moves = compactRacks(s, current(s), now);
  assert.equal(moves.length, 15);
  assert.ok(moves.every(m => m.resourceId !== failed.id));
  const result = mutate(s, demoAdmin, { type: "schedule.move", moves, draftRevision: s.revision }, now);
  assert.ok(!result.bookings.some(b => b.resourceId === failed.id && b.status === "scheduled"));
  assert.equal(multi(result).published!.allocations.find(a => a.resourceIds.length === 16)!
    .resourceIds.filter(id => id.startsWith("server-11-")).length, 8);
});

for (const size of [9, 15]) test(`a simultaneous ${size}-host job can move intact to free two racks`, () => {
  const s = meetingDemo(now);
  current(s).resourceIds!.push(...s.resources.filter(r => r.rack === "计算柜01").map(r => r.id));
  // In the 9-host case the only remaining space is 7 + 2, not 8 + 1.
  if (size === 9) for (const r of s.resources) {
    if (/^server-(09-7|11-[2-7])$/.test(r.id)) r.status = "fault";
  }
  const [big, other] = multi(s).demands;
  Object.assign(big, { desired: 16, high: true });
  Object.assign(other, { desired: size, high: false, slotIds: [...big.slotIds], continuous: false });
  multi(s).demands = [big, other];
  const live = publish(s, [big.id, other.id]);
  // Exchange five hosts between the two jobs, leaving both fragmented.
  const swap = live.bookings.filter(b => /^server-(02|09)-[0-4]$/.test(b.resourceId)).map(b => ({
    bookingId: b.id, resourceId: b.resourceId.replace(/-(02|09)-/, tag => tag === "-02-" ? "-09-" : "-02-"),
  }));
  assert.equal(swap.length, 10);
  const split = mutate(live, demoAdmin, { type: "schedule.move", moves: swap, draftRevision: live.revision }, now);
  const moves = compactRacks(split, current(split), now);
  assert.ok(moves.length > 0 && moves.length <= 10);
  const result = mutate(split, demoAdmin, { type: "schedule.move", moves, draftRevision: split.revision }, now);
  const slots = multi(result).published!.allocations;
  assert.deepEqual(slots.map(a => a.resourceIds.length).sort((a, b) => a - b), [size, 16]);
  assert.equal(new Set(slots.flatMap(a => a.resourceIds)).size, size + 16);
  const hosts = slots.find(a => a.resourceIds.length === 16)!.resourceIds;
  assert.equal(new Set(hosts.map(id => id.split("-")[1])).size, 2);
});

test("compacting a 16-host job can leave the linked 15-host job on 6 + 5 + 4", () => {
  const s = meetingDemo(now);
  current(s).resourceIds!.push(...s.resources.filter(r => r.rack === "计算柜01").map(r => r.id));
  for (const r of s.resources) {
    if (r.rack === "计算柜09" && /-[67]$/.test(r.id)) r.status = "fault";
    if (r.rack === "计算柜11" && /-[567]$/.test(r.id)) r.status = "fault";
  }
  for (let i = 0; i < 4; i++) {
    const id = "extra-" + i;
    s.resources.push({ ...s.resources[i], id, rack: "计算柜13", name: "13柜CPU" + i, ip: "192.0.2." + (80 + i) });
    current(s).resourceIds!.push(id);
  }
  const [big, other] = multi(s).demands;
  Object.assign(big, { desired: 16, high: true });
  Object.assign(other, { desired: 15, high: false, slotIds: [...big.slotIds], continuous: false });
  multi(s).demands = [big, other];
  const live = publish(s, [big.id, other.id]);
  const swap = ["server-02-0", "extra-0"].map((id, i, ids) => ({
    bookingId: live.bookings.find(b => b.resourceId === id)!.id, resourceId: ids[1 - i],
  }));
  const split = mutate(live, demoAdmin, { type: "schedule.move", moves: swap, draftRevision: live.revision }, now);
  const moves = compactRacks(split, current(split), now);
  assert.equal(moves.length, 2);
  const result = mutate(split, demoAdmin, { type: "schedule.move", moves, draftRevision: split.revision }, now);
  const assignments = (state: State) => multi(state).published!.allocations.map(a => a.resourceIds.toSorted());
  assert.deepEqual(assignments(result), assignments(live));
});

test("a cross-room 16-host publication reunites in one room after a failed node recovers", () => {
  const s = meetingDemo(now);
  const [big] = multi(s).demands;
  big.desired = 16;
  multi(s).demands = [big];
  for (const r of s.resources) {
    if (r.rack === "计算柜11") r.location = "另一机房";
    if (r.id === "server-09-7" || r.id === "server-02-7") r.status = "fault";
  }
  const distribution = (state: State) => ["02", "09", "11"].map(rack =>
    multi(state).published!.allocations[0].resourceIds.filter(id => id.startsWith("server-" + rack + "-")).length);
  const split = publish(s, [big.id]);
  assert.deepEqual(distribution(split), [7, 1, 8]);
  split.resources.find(r => r.id === "server-09-7")!.status = "available";
  split.resources.find(r => r.id === "server-02-7")!.status = "available";
  const moves = compactRacks(split, current(split), now);
  assert.equal(moves.length, 8);
  const result = mutate(split, demoAdmin, { type: "schedule.move", moves, draftRevision: split.revision }, now);
  assert.deepEqual(distribution(result), [8, 8, 0]);
});

test("a partial cabinet in another room does not inflate the capacity of a full cabinet with the same number", () => {
  const s = meetingDemo(now);
  const [big] = multi(s).demands;
  big.desired = 16;
  multi(s).demands = [big];
  for (const r of s.resources) {
    if (r.rack === "计算柜02") {
      r.rack = "09柜";
      r.location = "另一机房";
      if (r.id.endsWith("-7")) r.status = "fault";
    }
    if (r.id === "server-09-0") r.rack = "柜9";
  }
  const ids = preview(s).assignments.get(big.id)!;
  assert.equal(ids.length, 16);
  assert.ok(ids.every(id => /^server-(09|11)-/.test(id)));
  // Once both rooms have a full 09, only the original room has a second full rack.
  s.resources.find(r => r.id === "server-02-7")!.status = "available";
  assert.deepEqual(preview(s).assignments.get(big.id), ids);
});

test("rack suggestions skip blocked targets, incomplete tasks and started runs", () => {
  const s = fragmentedWeek(now);
  const propose = (x: State, clock = now) => compactRacks(x, current(x), clock);
  const blocked = structuredClone(s);
  blocked.resources.find(r => r.id === "server-11-6")!.status = "fault";
  assert.deepEqual(propose(blocked), []);
  const partial = structuredClone(s);
  partial.bookings.find(b => b.resourceId === "server-09-0")!.status = "cancelled";
  assert.deepEqual(propose(partial), []);
  assert.deepEqual(propose(s, s.bookings[0].startAt), []);
});

test("site rack scope blocks manual and suggested moves into disabled cabinets", () => {
  const s = fragmentedWeek(now);
  const moves = compactRacks(s, current(s), now);
  assert.equal(moves.length, 15);
  const limited = mutate(s, demoAdmin, {
    type: "site.racks", changes: [{ key: "blue:A5:11", visible: false }],
  }, now);
  const intoDisabled = moves.find(m => m.resourceId.startsWith("server-11-"))!;
  assert.throws(() => mutate(limited, demoAdmin, {
    type: "schedule.move", moves: [intoDisabled], draftRevision: limited.revision,
  }, now), /目标机柜未启用/);
  const visible = limited.resources.filter(r => !r.rack?.endsWith("11"));
  const ids = new Set(visible.map(r => r.id));
  assert.deepEqual(compactRacks({
    resources: visible, bookings: limited.bookings.filter(b => ids.has(b.resourceId)), requests: limited.requests,
  }, current(limited), now), []);
  assert.deepEqual(limited.bookings, s.bookings);
});
const move = (s: State, bookingId: string, resourceId: string) =>
  mutate(s, demoAdmin, { type: "schedule.move", moves: [{ bookingId, resourceId }], draftRevision: s.revision }, now);
const reassign = (s: State, requestId: string, groupId: string) =>
  mutate(
    s,
    demoAdmin,
    {
      type: "request.reassign",
      id: requestId,
      groupId,
      purpose: "调整后",
      resourceIds: s.requests.find((x) => x.id === requestId)!.resourceIds,
    },
    now,
  );

test("site scope constrains weekly capacity, manual choices, publication and published machine-hours", () => {
  const s = meetingDemo(now);
  const toggle = (state: State, rack: number, visible: boolean) =>
    mutate(state,demoAdmin,{type:"site.racks",changes:[{key:"blue:A5:"+String(rack).padStart(2,"0"),visible}]},now);
  const limited = toggle(s,2,false);
  const dayPlan = meetingRoutine(limited,current(limited),now);
  assert.equal(dayPlan.flex.length,16);
  assert.equal(dayPlan.protectedPool.length,8);
  assert.ok(dayPlan.flex.every(r => r.rack !== "计算柜02"));
  assert.equal(preview(limited).slots[0].capacity,16);
  assert.throws(() => act(limited,"config",{resourceIds:current(s).resourceIds,
    groups:ws(s).participantGroupIds,reservedRacks:["12"]}),/有效的蓝区/);
  const unreserved = toggle(limited,12,false);
  assert.equal(meetingRoutine(unreserved,current(unreserved),now).noGuarantee,false);
  const [id,ids] = [...preview(limited).assignments][0];
  assert.ok(ids.length && ids.every(x => !x.startsWith("server-02-")));
  const committed = publish(limited,[id]);
  const before = preview(committed);
  const rack = Number(ids[0].split("-")[1]);
  const reduced = toggle(committed,rack,false);
  const after = preview(reduced);
  assert.ok(after.outsideScope.has(id));
  const published = (data: typeof before) => [...data.totals.values()].reduce((sum,g) => sum + g.published,0);
  assert.ok(published(after) < published(before));
  assert.deepEqual(reduced.bookings,committed.bookings);
  assert.equal(published(preview(toggle(reduced,rack,true))),published(before));
});

function emptyExcelWeek() {
  const s = meetingDemo(now);
  s.weeklyPlans = [];
  return mutate(s, demoAdmin, { type: "weekly.v3.create", weekStart: "2026-12-14" }, now);
}

test("an admin can open an empty Excel week in place, with the same three stages as a new meeting", () => {
  const s = emptyExcelWeek();
  const p = current(s);
  const config = {
    editRevision: s.revision,
    weekStart: p.weekStart,
    groups: ["g1"],
    resourceIds: ["server-02-0", "server-12-0"],
    reservedRacks: ["12"],
  };
  assert.ok(isCoordinatingWeek(p, now) && canStartMeeting(s, p, now));
  assert.throws(() => mutate(s, demoAdmin, { type: "weekly.meeting.create", ...config }, now), { status: 409 });
  assert.throws(() => act(s, "start", config, demoContact), { status: 403 });
  assert.throws(() => act(s, "start", { ...config, editRevision: s.revision - 1 }), { status: 409 });
  assert.throws(() => act(s, "start", { ...config, planId: "different" }), { status: 409 });
  const opened = act(s, "start", config);
  assert.equal(opened.weeklyPlans.length, 1);
  assert.equal(current(opened).id, p.id);
  assert.equal(current(opened).createdAt, p.createdAt);
  assert.equal(current(opened).v3, undefined);
  assert.ok(ws(opened).meeting);
  assert.equal(ws(opened).startAt, meetingBounds(p.weekStart).startAt);
  assert.equal(current(opened).endAt, meetingBounds(p.weekStart).endAt);
  assert.equal(ws(opened).slots.length, 23);
  assert.equal(meetingStage(multi(opened), "multi"), "collecting");
  assert.equal(opened.bookings.length, 0);
  const submitted = act(opened, "save", { section: "day", items: [{ groupId: "g1", title: "验证", desired: 1 }] }, demoContact);
  assert.equal(ws(submitted).sections.day.demands.length, 1);
  assert.throws(() => act(submitted, "start", { ...config, editRevision: submitted.revision }), { status: 409 });
});

test("an unsubmitted Excel scope requires confirmation, and a different group's entry keeps the old flow", () => {
  const s = emptyExcelWeek();
  const p = current(s);
  p.v3!.workflow = "intake";
  p.v3!.pools["blue-a5"] = {
    regularRack: "", flexibleRacks: [], extraWindows: [], cards: {}, regularResourceIds: ["server-02-0"],
  };
  const config = { editRevision: s.revision, weekStart: p.weekStart, groups: ["g1", "g2"],
    resourceIds: ["server-02-0"], reservedRacks: [] };
  assert.ok(canStartMeeting(s, p, now));
  assert.throws(() => act(s, "start", config), /确认/);
  const opened = act(s, "start", { ...config, confirmScope: true });
  assert.equal(current(opened).id, p.id);
  assert.equal(current(opened).v3, undefined);
  const filed = mutate(s, demoContact, { type: "weekly.v3.demand", planId: p.id,
    demand: { poolId: "blue-a5", kind: "day", quantity: 1, purpose: "已填报" } }, now);
  const other = serializePublic(filed, { ...demoContact, groupId: "g2" }, now, true);
  assert.equal(current(other).v3!.demands.length, 0);
  assert.ok(!canStartMeeting(other, current(other), now));
  assert.throws(() => act(filed, "start", { ...config, confirmScope: true, editRevision: filed.revision }), { status: 409 });
});

test("a configured, filled, drafted, published or expired week cannot be replaced", () => {
  const s = emptyExcelWeek();
  const p = current(s);
  for (const patch of [
    { pools: { "blue-a5": { regularRack: "12", flexibleRacks: [], cards: {}, extraWindows: [] } } },
    { demands: [{ id: "other", poolId: "blue-a5", groupId: "g2", kind: "day", quantity: 2, purpose: "验证", user: "", timing: "" }] },
    { draft: { id: "draft", inputVersion: 1, rows: [], decisions: {} } },
    { published: { draftId: "draft", publishedAt: now, hosts: [] } },
  ] as const) {
    const copy = structuredClone(s);
    Object.assign(current(copy).v3!, patch);
    assert.throws(() => act(copy, "start", { weekStart: p.weekStart, editRevision: s.revision }), { status: 409 });
    assert.deepEqual(current(copy).v3, { ...p.v3, ...patch });
  }
  assert.equal(isCoordinatingWeek(p, p.endAt!), false);
  assert.equal(canStartMeeting(s, p, meetingBounds(p.weekStart).endAt), false);
});

test("only fully published meetings leave the picker, without losing bookings or prior routine owners", () => {
  const s = meetingDemo(now);
  const [one, two] = multi(s).demands;
  multi(s).demands = [one, two];
  const routine = day(s);
  const partial = publish(routine, [one.id]);
  const done = publish(partial, [two.id]);
  for (const state of [s, routine, partial, publish(s, [one.id, two.id])]) {
    assert.equal(isCoordinatingWeek(current(state), now), true);
  }
  assert.equal(isCoordinatingWeek(current(done), now), false);
  assert.ok(done.bookings.some((b) => b.status === "scheduled"));
  assert.ok(priorRoutine(done, "2026-12-21").length > 0);
});

test("Beijing week contains seven lunches, Sunday morning stays continuous with no overlap", () => {
  const slots = meetingSlots("2026-12-14"),
    range = meetingBounds("2026-12-14");
  assert.equal(chinaStamp(range.startAt), "2026-12-14 12:00");
  assert.equal(chinaStamp(range.endAt), "2026-12-21 12:00");
  assert.equal(slots.length, 23);
  const lunches = slots.filter((x) => x.id.endsWith("午间"));
  assert.deepEqual(
    lunches.map((t) => chinaStamp(t.startAt)),
    Array.from({ length: 7 }, (_, i) => "2026-12-" + (14 + i) + " 12:00"),
  );
  assert.ok(lunches.every((t) => chinaStamp(t.endAt).endsWith("14:00")));
  assert.ok(
    slots.every((t, i) => t.startAt >= range.startAt && t.endAt <= range.endAt && (!i || slots[i - 1].endAt <= t.startAt)),
  );
  assert.equal(duration(slots, ["6-上午", "6-午间"]), 5);
  assert.equal(
    duration(
      slots,
      slots.map((t) => t.id),
    ),
    114,
  );
  assert.equal(slots[0].startAt, range.startAt);
  assert.equal(chinaStamp(slots.at(-1)!.endAt), "2026-12-21 09:00");
  assert.equal(range.endAt, meetingBounds("2026-12-21").startAt);
  assert.equal(meetingSlots("2026-12-21")[0].startAt, range.endAt);
  assert.deepEqual(
    slots.filter((x) => x.id.endsWith("晚上")).map((x) => chinaStamp(x.startAt).slice(-5)),
    ["21:00", "21:00", "19:00", "21:00", "19:00", "19:00", "19:00"],
  );
  assert.deepEqual(shiftSlots(slots, ["0-晚上", "0-凌晨"], "0-凌晨", "3-凌晨"), ["3-晚上", "3-凌晨"]);
  assert.deepEqual(shiftSlots(slots, ["0-晚上", "0-凌晨"], "0-晚上", "1-凌晨"), []);
});
test("independent stages lock contact writes through negotiation, partial publication and completion", () => {
  const s = meetingDemo(now);
  const stage = (x: State) => meetingStage(multi(x), "multi");
  assert.equal(meetingStage(ws(s).sections.day, "day"), "collecting");
  assert.equal(stage(s), "negotiating");
  assert.throws(() => act(s, "negotiate", { section: "day" }, demoContact), { status: 403 });
  const item = { groupId: "g1", title: "补充任务", operator: { name: "甲" }, slotIds: ["0-午间"], desired: 1 };
  const assertClosed = (x: State) => {
    const id = multi(x).demands.find((d) => d.groupId === "g1" && !d.publishedAt)?.id;
    assert.throws(() => act(x, "save", { items: [item] }, demoContact), { status: 403 });
    assert.throws(() => act(x, "save", { items: [{ ...item, id }] }, demoContact), { status: 403 });
    assert.throws(() => act(x, "remove", { id }, demoContact), { status: 403 });
  };
  assertClosed(s);
  const d = ws(s).sections.day.demands[0];
  const update = { section: "day", items: [{ ...d, title: "常态修改" }] };
  const edited = act(s, "save", update, demoContact);
  assert.equal(ws(edited).sections.day.demands[0].title, "常态修改");
  assert.throws(() => act(s, "publish", { section: "day", reviewedRevision: s.revision }), /先开始协商/);
  assert.throws(() => act(s, "adjust", { section: "day", items: [{ id: d.id, quantity: 2 }] }), /先开始协商/);
  const n = act(edited, "negotiate", { section: "day" });
  assert.throws(() => act(n, "save", update, demoContact), { status: 403 });
  assert.throws(() => act(n, "remove", { section: "day", id: d.id }, demoContact), { status: 403 });
  assert.equal(meetingStage(ws(n).sections.day, "day"), "negotiating");
  assert.equal(n.bookings.length, 0);
  const base = day(n);
  assert.equal(meetingStage(ws(base).sections.day, "day"), "complete");
  const first = publish(base, [multi(base).demands[0].id]);
  assert.equal(stage(first), "partial");
  assertClosed(first);
  const rest = publish(first, [...preview(first).assignments.keys()]);
  assert.equal(stage(rest), "partial");
  const done = act(rest, "remove", { id: multi(rest).demands.find((d) => !d.publishedAt)!.id });
  assert.equal(stage(done), "complete");
  assert.throws(() => act(done, "save", { items: [item] }, demoContact), { status: 409 });
  assert.throws(() => act(done, "save", { items: [item] }), { status: 409 });
  assert.equal(meetingStage(ws(done).sections.day, "day"), "complete");
});
test("Monday lunch starts the new week, restores the routine at 14:00 and does not carry into the next week", () => {
  const s = meetingDemo(now, true);
  const request = { groupId: "g1", title: "周一午间", operator: { name: "甲" }, desired: 2, slotIds: ["0-午间"] };
  const saved = act(s, "save", { items: [request] }, demoContact);
  const ready = act(saved, "negotiate");
  const task = multi(ready).demands.at(-1)!;
  for (const out of [day(publish(ready, [task.id])), publish(day(ready), [task.id])]) {
    assert.equal(preview(out).totals.get("g1")?.published, 4);
    for (const b of preview(out).live.get(task.id)!) {
      assert.equal(chinaStamp(b.startAt), "2026-12-14 12:00");
      assert.equal(chinaStamp(b.endAt), "2026-12-14 14:00");
      const rows = out.bookings.filter((x) => x.resourceId === b.resourceId && x.status === "scheduled");
      assert.equal(rows.length, 2);
      const routine = rows.find((x) => x.id !== b.id)!;
      assert.equal(routine.startAt, b.startAt);
      assert.equal(activeBookings(out, b.startAt).find(x => x.resourceId === b.resourceId)?.requestId, b.requestId);
      assert.equal(activeBookings(out, b.endAt).find(x => x.resourceId === b.resourceId)?.requestId, routine.requestId);
      assert.equal(chinaStamp(routine.endAt), "2026-12-21 12:00");
      const restored = mutate(out, demoAdmin, { type: "request.cancel", id: b.requestId }, now);
      assert.equal(activeBookings(restored, b.startAt).find(x => x.resourceId === b.resourceId)?.requestId, routine.requestId);
    }
  }
});
test("a lunch replaces only the two scheduled routine hours and restores the original group", () => {
  const s = day(meetingDemo(now));
  const move = act(s, "adjust", { items: [{ id: multi(s).demands[2].id, slotIds: ["3-午间"] }] });
  const task = multi(move).demands[2];
  const out = publish(move, [task.id]);
  const active = preview(out).live.get(task.id)!;
  assert.equal(active.length, 8);
  assert.equal(preview(out).totals.get(task.groupId)?.published, 16);
  for (const b of active) {
    assert.equal(chinaStamp(b.startAt), "2026-12-17 12:00");
    assert.equal(chinaStamp(b.endAt), "2026-12-17 14:00");
    const owner = s.bookings.find((x) => x.resourceId === b.resourceId)!;
    const rows = out.bookings.filter((x) => x.resourceId === b.resourceId && x.status === "scheduled");
    assert.equal(rows.filter((x) => overlaps(b, x)).length, 2);
    assert.deepEqual(rows.find(x => x.id === owner.id), owner);
    assert.deepEqual(ownersAt(out, b.resourceId, b.startAt), [b.groupId]);
    assert.deepEqual(ownersAt(out, b.resourceId, b.endAt), [owner.groupId]);
  }
});
test("bulk submission needs only operator names, respects group ownership and hides names across groups", () => {
  const s = meetingDemo(now, true);
  const item = {
    groupId: "g1",
    desired: 2,
    title: "任务",
    slotIds: ["2-晚上"],
    operator: { name: "演示甲" },
    taskTags: ["开箱", "过点"],
    high: true,
  };
  const legacy = { ...item, operator: { ...item.operator, employeeId: "PRIVATE-123" } };
  const next = act(s, "save", { items: [item, legacy] }, demoContact);
  assert.equal(multi(next).demands.length, multi(s).demands.length + 2);
  const d = multi(next).demands.at(-1)!;
  assert.deepEqual(d.operator, { name: "演示甲" });
  assert.equal(d.high, false);
  assert.throws(() => act(s, "save", { items: [item, { ...item, groupId: "g2" }] }, demoContact), /本组/);
  assert.throws(() => act(s, "save", { items: [{ ...item, slotIds: ["5-上午"] }] }), /时段/);
  assert.throws(() => act(s, "save", { items: [{ ...item, operator: null }] }), /使用人/);
  for (const type of ["adjust", "publish", "config"]) assert.throws(() => act(next, type, {}, demoContact), { status: 403 });
  const out = publish(act(next, "negotiate"), [d.id]);
  for (const actor of [
    { ...demoContact, groupId: "g2" },
    { ...demoContact, userId: "", role: "visitor" as const },
  ])
    assert.ok(!JSON.stringify(serializePublic(out, actor, now, true)).includes("演示甲"));
  assert.ok(JSON.stringify(serializePublic(out, demoContact, now, true)).includes("演示甲"));
});
test("high priority and continuous slots, overage vs unfulfilled machine hours, re-slot preserves original demand", () => {
  const s = meetingDemo(now),
    m = preview(s),
    [first, high, wait] = multi(s).demands;
  assert.equal(m.slots[0].capacity, 24);
  assert.equal(m.slots.find((x) => x.slot.id === "0-晚上")!.requested, 28);
  assert.equal(m.assignments.get(high.id)?.length, 12);
  assert.ok(!m.assignments.has(wait.id));
  assert.ok(m.assignments.has(first.id));
  assert.equal(m.totals.get("g2")!.requested - m.totals.get("g2")!.allocated, 24);
  const moved = act(s, "adjust", { items: [{ id: wait.id, slotIds: ["1-晚上"] }] });
  assert.equal(preview(moved).totals.get("g2")!.allocated, 96);
  const longer = act(s, "adjust", { items: [{ id: wait.id, slotIds: ["2-晚上"] }] });
  assert.equal(preview(longer).totals.get("g2")!.requested, 96);
  assert.equal(preview(longer).totals.get("g2")!.allocated, 112);
  const out = publish(s, [high.id]);
  const bySlot = multi(out).published!.allocations;
  assert.deepEqual(bySlot[0].resourceIds, bySlot[1].resourceIds);
  assert.equal(out.bookings.length, 24);
  assert.ok(out.bookings.every((b) => b.priority === "high" && !b.resourceId.startsWith("server-12")));
});
test("same-slot order decides who fits across both overnight slots, including when all are high", () => {
  const slotIds = ["1-晚上", "1-凌晨"];
  const saved = act(meetingDemo(now, true), "save", {
    items: ["RL1", "VLLM", "生态"].map((title, i) => ({
      groupId: ["g2", "g6", "g8"][i], title, desired: i === 1 ? 16 : 8, operator: { name: "甲" }, slotIds,
    })),
  });
  const ready = act(saved, "negotiate");
  const [rl, vllm, eco] = multi(ready).demands.slice(-3);
  // Remove the existing demo task in the early-morning slot.
  const base = act(ready, "remove", { id: multi(ready).demands.find((d) => d.title === "图文对齐")!.id });
  const high = act(base, "adjust", { items: [rl, vllm, eco].map(({ id }) => ({ id, high: true })) });
  for (const s of [base, high]) {
    const reorder = (x: State, slotId: string) =>
      act(x, "reorder", { id: eco.id, targetId: vllm.id, slotId, editRevision: x.revision });
    assert.equal(preview(s).assignments.has(eco.id), false);
    const out = reorder(s, slotIds[1]);
    const { assignments, slots, totals } = preview(out);
    for (const slot of slots.filter((t) => slotIds.includes(t.slot.id))) {
      assert.deepEqual(slot.pending.map((d) => d.id), [rl.id, eco.id, vllm.id]);
      assert.equal(slot.requested, 32);
      assert.equal(slot.capacity, 24);
    }
    assert.equal(assignments.get(rl.id)?.length, 8);
    assert.equal(assignments.get(eco.id)?.length, 8);
    assert.equal(assignments.has(vllm.id), false);
    assert.deepEqual(totals.get("g8"), { requested: 96, allocated: 96, published: 0 });
    assert.deepEqual(multi(reorder(out, slotIds[0])).demands, multi(s).demands);
    assert.throws(() => publish(out, [vllm.id]), { status: 409 });
    const published = publish(out, [rl.id, eco.id]);
    const live = preview(published).live.get(eco.id)!;
    assert.equal(live.length, 16);
    assert.equal(new Set(live.map((b) => b.resourceId)).size, 8);
    assert.ok(live.every((b) => b.priority === "high"));
    assert.throws(() => reorder(published, slotIds[0]), { status: 409 });
  }
});
test("ranking is restricted to administrators negotiating two editable peers in the same future slot", () => {
  const s = meetingDemo(now);
  const [first, high, wait, other] = multi(s).demands;
  const move = { id: wait.id, targetId: first.id, slotId: "0-晚上", editRevision: s.revision };
  assert.throws(() => act(s, "reorder", move, demoContact), { status: 403 });
  assert.throws(() => act(s, "reorder", { ...move, targetId: high.id }), /高优/);
  assert.throws(() => act(s, "reorder", { ...move, targetId: other.id }), /同一时段/);
  assert.throws(() => act(s, "reorder", { ...move, editRevision: s.revision - 1 }), { status: 409 });
  assert.throws(() => act(meetingDemo(now, true), "reorder", { ...move, editRevision: undefined }), /请先开始协商/);
  assert.throws(() => mutate(s, demoAdmin, {
    type: "weekly.meeting.reorder", section: "multi", planId: current(s).id, ...move,
  }, "2026-12-14T14:00:00.000Z"), /时段已开始/);
});
test("partial publication is additive, stale, repeated and mixed-invalid batches cannot write", () => {
  const s = meetingDemo(now),
    [a, b, c] = multi(s).demands;
  assert.throws(() => publish(s, [a.id, c.id]), { status: 409 });
  assert.equal(s.bookings.length, 0);
  const one = publish(s, [a.id]);
  assert.throws(() => publish(one, [a.id]), { status: 409 });
  assert.throws(() => act(one, "publish", { ids: [b.id], reviewedRevision: s.revision }), { status: 409 });
  assert.throws(() => act(one, "remove", { id: a.id }), { status: 409 });
  assert.throws(() => mutate(one, demoAdmin, { type: "weekly.v2.reopen", section: "multi", planId: current(one).id }, now), {
    status: 409,
  });
  const two = publish(one, [b.id]);
  assert.equal(two.bookings.length, 32);
  assert.deepEqual(two.bookings.slice(0, 8), one.bookings);
  assert.equal(preview(two).totals.get("g1")!.published, 24);
});
const selectedMachines = ["server-09-0", "server-09-1", "server-09-2"];
function selection(s: State, ids = selectedMachines, index = 0) {
  return {
    section: "day", editRevision: s.revision, items: [ws(s).sections.day.demands[index]], manualResourceIds: ids,
  };
}
const routine = (s: State) => meetingRoutine(s, current(s), now);

for (const mode of ["shared", "exclusive"] as const) {
  test("cancelling a third group's approved preemption restores both routine owners on " + mode, () => {
    const s = act(meetingDemo(now), "negotiate", { section: "day" });
    const id = "server-02-0";
    s.resources.find(r => r.id === id)!.sharingMode = mode;
    const ids = [id, ...routine(s).groups[1].assigned.slice(1)];
    const shared = day(act(s, "save", { ...selection(s, ids, 1), sharedResourceIds: [id] }));
    const { startAt, endAt } = ws(s).slots[1];
    const pending = mutate(shared, demoAdmin, { type: "request.create", resourceIds: [id], groupId: "g3",
      purpose: "临时高优", priority: "high", startAt, endAt }, now);
    const requestId = pending.requests.at(-1)!.id;
    const approved = mutate(pending, demoAdmin, { type: "request.review", id: requestId,
      approve: true, preempt: true, note: "临时抢占" }, now);
    const owners = (state: State, at: string) =>
      activeBookings(state, at).filter(b => b.resourceId === id).map(b => b.groupId).sort();
    assert.deepEqual(owners(approved, startAt), ["g3"]);
    assert.deepEqual(owners(approved, endAt), ["g1", "g2"]);
    const cancelled = mutate(approved, demoAdmin, { type: "request.cancel", id: requestId }, now);
    assert.deepEqual(owners(cancelled, startAt), ["g1", "g2"]);
    assert.deepEqual(cancelled.bookings.filter(b => b.resourceId === id && b.status === "scheduled"),
      shared.bookings.filter(b => b.resourceId === id));
  });
}

function sharedLunch(high: boolean) {
  const id = "server-02-0";
  let s = act(meetingDemo(now), "negotiate", { section: "day" });
  s = act(s, "save", { ...selection(s, [id, ...routine(s).groups[1].assigned.slice(1)], 1), sharedResourceIds: [id] });
  s = act(s, "save", { items: [
    { groupId: "g3", title: "午间多机", desired: 2, slotIds: ["1-午间"], operator: { name: "测试" } },
  ] });
  const task = multi(s).demands.at(-1)!;
  if (high) s = act(s, "adjust", { items: [{ id: task.id, high }] });
  return { s, id, task };
}

const ownersAt = (s: State, id: string, at: string) =>
  activeBookings(s, at).filter(b => b.resourceId === id).map(b => b.groupId).sort();

for (const dayFirst of [true, false]) {
  for (const release of ["cancel", "move"]) test(`restored lunch stays cancellable with the original shared routine, ${release}, dayFirst=${dayFirst}`, () => {
    const { s, id, task } = sharedLunch(true);
    const live = dayFirst ? publish(day(s), [task.id]) : day(publish(s, [task.id]));
    const b = preview(live).live.get(task.id)!.find(b => b.resourceId === id)!;
    const original = live.requests.find(q => q.weeklySection === "day" && q.groupId === "g1" && q.resourceIds.includes(id))!;
    const restored = release === "move" ? move(live, b.id, "server-02-2")
      : mutate(live, demoAdmin, { type: "request.cancel", id: b.requestId }, now);
    const at = (minutes: number) => new Date(Date.parse(b.startAt) + minutes * 60000).toISOString();
    assert.equal(restored.requests.length, live.requests.length);
    assert.equal(activeBookings(restored, at(30)).find(x => x.resourceId === id && x.groupId === "g1")?.requestId, original.id);
    const partial = mutate(restored, demoContact, { type: "request.cancelPartial", id: original.id,
      resourceIds: [id], startAt: at(-30), endAt: at(150), note: "上午至下午" }, now);
    for (const m of [-30, 0, 60, 120, 149]) assert.deepEqual(ownersAt(partial, id, at(m)), ["g2"]);
    for (const m of [-31, 150]) assert.deepEqual(ownersAt(partial, id, at(m)), ["g1", "g2"]);
    const all = mutate(restored, demoContact, { type: "request.cancel", id: original.id }, now);
    assert.deepEqual(ownersAt(all, id, b.startAt), ["g2"]);
    assert.deepEqual(ownersAt(all, id, b.endAt), ["g2"]);
    if (release === "move") {
      assert.deepEqual(ownersAt(all, "server-02-2", b.startAt), ["g3"]);
      const back = move(partial, b.id, id);
      const again = move(back, b.id, "server-02-2");
      assert.deepEqual(ownersAt(again, id, at(60)), ["g2"]);
      assert.equal(again.requests.length, live.requests.length);
    }
  });

  test("online multi cancellation restores both owners and leaves other hosts alone, dayFirst=" + dayFirst, () => {
    const { s, id, task } = sharedLunch(true);
    const live = dayFirst ? publish(day(s), [task.id]) : day(publish(s, [task.id]));
    const b = preview(live).live.get(task.id)!.find(b => b.resourceId === id)!;
    assert.deepEqual(ownersAt(live, id, b.startAt), ["g3"]);
    const out = mutate(live, demoAdmin, { type: "request.cancel", id: b.requestId }, now);
    assert.deepEqual(ownersAt(out, id, b.startAt), ["g1", "g2"]);
    assert.deepEqual(ownersAt(out, id, b.endAt), ["g1", "g2"]);
    assert.deepEqual(ownersAt(out, "server-02-1", b.startAt), ["g3"]);
    assert.ok(activeBookings(out, b.startAt).filter(x => x.resourceId === id).every(x => x.sharedRoutine));
    assert.equal(preview(out).live.get(task.id)?.length, 1);
  });
}

test("partial cancellation and early release restore only the released interval for current owners", () => {
  const { s, id, task } = sharedLunch(false);
  let live = publish(day(s), [task.id]);
  const b = preview(live).live.get(task.id)!.find(b => b.resourceId === id)!;
  const routineId = (group: string) => live.requests.find(q =>
    q.weeklySection === "day" && q.resourceIds.includes(id) && q.groupId === group)!.id;
  live = reassign(live, routineId("g1"), "g4");
  live = mutate(live, demoAdmin, { type: "request.cancel", id: routineId("g2") }, now);
  const at = (minute: number) => new Date(Date.parse(b.startAt) + 60000 * minute).toISOString();
  const cut = mutate(live, demoAdmin, { type: "request.cancelPartial", id: b.requestId,
    resourceIds: [id], startAt: at(20), endAt: at(40), note: "部分取消" }, now);
  assert.deepEqual(ownersAt(cut, id, at(19)), ["g3"]);
  assert.deepEqual(ownersAt(cut, id, at(20)), ["g4"]);
  assert.deepEqual(ownersAt(cut, id, at(40)), ["g3"]);
  const out = mutate(cut, demoAdmin, { type: "request.cancel", id: b.requestId }, at(60));
  assert.deepEqual(ownersAt(out, id, at(60)), ["g4"]);
  assert.ok(out.bookings.some(x => x.requestId === b.requestId && x.status === "released" && x.endAt === at(60)));
  assert.ok(!out.bookings.some(x => x.requestId === b.requestId && x.status === "scheduled" && x.startAt < at(60) && x.endAt > at(40)));
  assert.equal(out.bookings.filter(x => x.resourceId === id && x.status === "scheduled" && x.weeklyUse === "regular").length, 1);
});

test("restored single-owner time can be republished and cancelled again without duplicate bookings", () => {
  const id = "server-02-0";
  const s = act(day(meetingDemo(now)), "save", { items: [
    { title: "测试", groupId: "g3", desired: 1, slotIds: ["1-午间"], operator: { name: "测试" } },
  ] });
  const task = multi(s).demands.at(-1)!;
  const live = publish(s, [task.id]);
  const b = preview(live).live.get(task.id)![0];
  assert.equal(b.resourceId, id);
  const cancelled = mutate(live, demoAdmin, { type: "request.cancel", id: b.requestId }, now);
  assert.deepEqual(ownersAt(cancelled, id, b.startAt), ["g1"]);
  const next = act(cancelled, "save", { items: [
    { title: "替补", groupId: "g2", desired: 1, slotIds: task.slotIds, operator: { name: "测试" } },
  ] });
  const replacement = multi(next).demands.at(-1)!;
  const again = publish(next, [replacement.id]);
  assert.deepEqual(ownersAt(again, id, b.startAt), ["g2"]);
  const requestId = preview(again).live.get(replacement.id)![0].requestId;
  const out = mutate(again, demoAdmin, { type: "request.cancel", id: requestId }, now);
  assert.deepEqual(ownersAt(out, id, b.startAt), ["g1"]);
});

test("cancelled multi does not suppress a later routine publication for the same group", () => {
  const s = act(meetingDemo(now), "save", { items: [
    { title: "本组午间多机", groupId: "g1", desired: 1, slotIds: ["1-午间"], operator: { name: "测试" } },
  ] });
  const task = multi(s).demands.at(-1)!;
  const published = publish(s, [task.id]);
  const b = preview(published).live.get(task.id)!.find(x => routine(s).owners.get(x.resourceId)?.includes(task.groupId))!;
  const out = day(mutate(published, demoAdmin, { type: "request.cancel", id: b.requestId }, now));
  assert.deepEqual(ownersAt(out, b.resourceId, b.startAt), [task.groupId]);
});

function smallWeek(s: State, weekStart: string, resourceId: string) {
  return mutate(s, demoAdmin, { type: "weekly.meeting.create", weekStart, resourceIds: [resourceId], groups: ["g1", "g2"], reservedRacks: [] }, now);
}

function publishSmallWeek(s: State, counts: number[]) {
  const opts = { planId: s.weeklyPlans.at(-1)!.id, section: "day" };
  const filled = act(s, "save", { ...opts, items: counts.map((desired, i) => ({
    groupId: "g" + (i + 1), desired, title: "常态",
  })) });
  const ready = act(filled, "negotiate", opts);
  return act(ready, "publish", { ...opts, reviewedRevision: ready.revision });
}

test("all groups explicitly releasing a week publishes an empty baseline without reviving previous owners", () => {
  const base = day(meetingDemo(now));
  const week = smallWeek(base, "2026-12-21", "server-02-0");
  const released = publishSmallWeek(week, [0, 0]);
  const p = released.weeklyPlans.at(-1)!;
  assert.deepEqual(p.v2!.sections.day.published?.rows, []);
  assert.equal(meetingStage(p.v2!.sections.day, "day"), "complete");
  assert.deepEqual(released.bookings, base.bookings);
  const next = smallWeek(released, "2026-12-28", "server-02-0");
  const inherited = meetingRoutine(next, next.weeklyPlans.at(-1)!, now);
  assert.equal(inherited.sourceWeek, "2026-12-21");
  assert.equal(inherited.required, 0);
  assert.equal(inherited.releaseAll, false);
  assert.throws(() => publishSmallWeek(next, [0]), /尚无常态分配/);
});

test("hiding the last blue host cannot revive an older week, including in the contact view", () => {
  const base = meetingDemo(now);
  base.weeklyPlans = [];
  const first = publishSmallWeek(smallWeek(base, "2026-12-14", "server-02-0"), [1, 0]);
  const second = publishSmallWeek(smallWeek(first, "2026-12-21", "server-02-1"), [0, 1]);
  const hidden = mutate(second, demoAdmin, { type: "resource.bulkUpdate", ids: ["server-02-1"], changes: { hidden: true } }, now);
  const next = smallWeek(hidden, "2026-12-28", "server-02-0");
  for (const state of [next, serializePublic(next, demoContact, now, true)]) {
    const inherited = meetingRoutine(state, state.weeklyPlans.at(-1)!, now);
    assert.equal(inherited.sourceWeek, "2026-12-21");
    assert.equal(inherited.groups[0].count, 0);
  }
  assert.deepEqual(meetingRoutine(next, next.weeklyPlans.at(-1)!, now).owners.get("server-02-0"), ["g2"]);
});

function publishExcelRack(s: State, weekStart: string, poolId: "blue-a5" | "green-a3-bare") {
  const rack = s.resources.filter(r => r.id.startsWith(poolId === "blue-a5" ? "server-12-" : "server-01-"));
  if (poolId === "green-a3-bare") for (const r of rack) Object.assign(r, { zone: "green", family: "A3" });
  const run = (type: string, data = {}) => {
    s = mutate(s, demoAdmin, { type: "weekly.v3." + type, planId: s.weeklyPlans.at(-1)?.id, ...data }, now);
  };
  run("create", { weekStart });
  run("setup", { setup: { poolId, regularRack: rackKey(rack[0]), flexibleRacks: [], cards: {}, windows: [],
    inherit: false, assignments: rack.map((r, i) => ({ resourceId: r.id, groupId: "g" + (i + 1) })) } });
  run("close");
  const p = s.weeklyPlans.at(-1)!;
  run("import", { workbook: { planId: p.id, inputVersion: p.v3!.inputVersion, windowRulesVersion: currentWeeklyWindowRules,
    rows: p.v3!.regular, decisions: [] } });
  run("publish", { draftId: s.weeklyPlans.at(-1)!.v3!.draft!.id });
  return s;
}

test("an entirely hidden Excel blue rack still sets the contact's baseline without exposing hosts", () => {
  const first = day(meetingDemo(now));
  const second = publishExcelRack(first, "2026-12-21", "blue-a5");
  const ids = second.resources.filter(r => r.id.startsWith("server-12-")).map(r => r.id);
  const hidden = mutate(second, demoAdmin, { type: "resource.bulkUpdate", ids, changes: { hidden: true } }, now);
  const next = smallWeek(hidden, "2026-12-28", "server-02-0");
  const contact = serializePublic(next, demoContact, now, true);
  assert.ok(!contact.resources.some(r => ids.includes(r.id)));
  assert.ok(!contact.requests.some(q => q.resourceIds.some(id => ids.includes(id))));
  for (const state of [next, contact]) {
    const inherited = meetingRoutine(state, state.weeklyPlans.at(-1)!, now);
    assert.equal(inherited.sourceWeek, "2026-12-21");
    assert.equal(inherited.groups[0].count, 0);
  }
});

test("green-only Excel publication does not replace the latest blue routine baseline", () => {
  const published = day(meetingDemo(now));
  const green = publishExcelRack(published, "2026-12-21", "green-a3-bare");
  const next = act(green, "create", { weekStart: "2026-12-28", groups: ws(green).participantGroupIds,
    resourceIds: current(green).resourceIds, reservedRacks: ["12"] });
  const inherited = meetingRoutine(next, next.weeklyPlans.at(-1)!, now);
  assert.equal(inherited.required, 24);
  assert.equal(inherited.sourceWeek, "2026-12-14");
  assert.deepEqual(inherited.groups.map(g => g.assigned), routine(meetingDemo(now)).groups.map(g => g.assigned));
});

test("Excel handover keeps prior owners until 14:00 and permits advance publication of the same protected rack", () => {
  const base = meetingDemo(now);
  const config = { groups: ws(base).participantGroupIds, resourceIds: current(base).resourceIds, reservedRacks: ["12"] };
  base.weeklyPlans = [];
  const old = publishExcelRack(base, "2026-12-14", "blue-a5");
  let s = mutate(old, demoAdmin, { type: "weekly.meeting.create", ...config, weekStart: "2026-12-21" }, now);
  const p = s.weeklyPlans.at(-1)!;
  const start = p.v2!.startAt, handover = current(old).endAt!;
  assert.equal(meetingRoutine(s, p, now).protectedPool.length, 8);
  const interrupted = structuredClone(s);
  interrupted.resources.find(r => r.id === "server-12-0")!.timeBlocks = [{
    id: "upgrade", kind: "upgrade", startAt: start, endAt: handover, status: "active", label: "升级",
    createdAt: now, updatedAt: now,
  }];
  assert.equal(meetingRoutine(interrupted, interrupted.weeklyPlans.at(-1)!, now).protectedPool.length, 7);
  s = act(s, "negotiate", { planId: p.id, section: "day" });
  s = act(s, "publish", { planId: p.id, section: "day", reviewedRevision: s.revision });
  const entries = (at: string) => activeBookings(s, at).filter(b => b.resourceId.startsWith("server-12-"));
  assert.equal(entries(start).length, 8);
  assert.ok(entries(start).every(b => b.endAt === handover));
  assert.equal(entries(handover).length, 10);
  assert.ok(entries(handover).every(b => b.startAt === handover));
});
const nextDayPlan = (s: State) => act(s, "create", {
  weekStart: chinaStamp(current(s).endAt!).slice(0, 10),
  groups: ws(s).participantGroupIds,
  resourceIds: current(s).resourceIds,
  reservedRacks: ["12"],
});

function withGreen(blue = true) {
  const s = meetingDemo(now);
  multi(s).status = "collecting";
  multi(s).demands = [];
  if (!blue) ws(s).sections.day.demands = [];
  const green = ["bare1", "bare2", "small", "cloud"].map((resourceId, i) => {
    const cloud = resourceId === "cloud";
    s.resources.push({ ...s.resources[0], id: resourceId, name: resourceId, rack: "A3",
      ip: "192.0.2." + (90 + i), zone: "green", family: "A3", accessMode: cloud ? "lingshu" : "bare" });
    return { resourceId, poolId: cloud ? "green-a3-lingshu" : "green-a3-bare", cards: i === 2 ? 2 : 8 };
  });
  return act(s, "config", { groups: ws(s).participantGroupIds, resourceIds: blue ? current(s).resourceIds : [],
    reservedRacks: blue ? ["12"] : [], green });
}

const greenTask = (poolId: string, desired: number) => ({
  poolId, title: "训练验证", groupId: "g1", desired, operator: { name: "测试" },
  slotIds: [poolId + "/0-21", poolId + "/0-24"],
});

test("Lingshu assigns consecutive hosts in both overnight slots, independent of inventory order", () => {
  const pool = "green-a3-lingshu";
  const s = meetingDemo(now, true, true);
  multi(s).demands = [];
  for (const m of ws(s).meeting!.green!) m.cards = 16;
  s.resources.reverse();
  const draft = act(s, "save", { items: [64, 64, 128].map((n, i) => ({
    ...greenTask(pool, n), title: "任务" + i,
  })) });
  const ready = act(draft, "negotiate");
  const tasks = multi(ready).demands;
  const board = meetingMulti(ready, current(ready), now, pool);
  const expected = [4, 4, 8].map((size, i) =>
    Array.from({ length: size }, (_, j) => "green-demo-" + (16 + i * 4 + j)));
  assert.deepEqual(tasks.map(d => board.assignments.get(d.id)), expected);
  const out = publish(ready, tasks.map(d => d.id));
  for (const [i, task] of tasks.entries()) {
    const slots = multi(out).published!.allocations.filter(a => a.demandId === task.id);
    assert.equal(slots.length, 2);
    for (const slot of slots) assert.deepEqual(slot.resourceIds, expected[i]);
  }
});

test("automatic placement skips gaps and uses the fewest runs when a single run cannot fit", () => {
  const pool = "green-a3-lingshu";
  const s = meetingDemo(now, true, true);
  multi(s).demands = [];
  for (const m of ws(s).meeting!.green!) m.cards = 16;
  for (const r of s.resources) {
    if (["green-demo-17", "green-demo-21", "green-demo-28"].includes(r.id)) r.status = "fault";
  }
  const choose = (cards: number) => {
    const draft = act(s, "save", { items: [greenTask(pool, cards)] });
    const board = meetingMulti(draft, current(draft), now, pool);
    return board.assignments.get(multi(draft).demands[0].id);
  };
  assert.deepEqual(choose(64), ["green-demo-22", "green-demo-23", "green-demo-24", "green-demo-25"]);
  assert.deepEqual(choose(128), [22, 23, 24, 25, 26, 27, 18, 19].map(n => "green-demo-" + n));
});

test("blue multi tasks prefer a complete CPU run over a smaller fragmented rack", () => {
  const s = meetingDemo(now);
  const task = multi(s).demands[0];
  task.desired = 4;
  multi(s).demands = [task];
  for (const r of s.resources) {
    if (r.rack === "计算柜02" && /-[1357]$/.test(r.id)) r.status = "fault";
  }
  assert.deepEqual(preview(s).assignments.get(task.id), [0, 1, 2, 3].map(n => "server-09-" + n));
});

test("green A3 renewals and platform bookings yield to multi tasks and resume at the end", () => {
  const s = meetingDemo(now, true, true);
  multi(s).demands = [];
  const machines = ws(s).meeting!.green!;
  const pools = ["green-a3-bare", "green-a3-lingshu"] as const;
  const reserve = (resourceId: string, groupId: string, purpose: string) => {
    const id = resourceId + groupId;
    const booking: Booking = {
      id, resourceId, groupId, purpose, requestId: id, priority: "normal", status: "scheduled",
      startAt: now, endAt: current(s).endAt!, parentId: "", createdAt: now, updatedAt: now,
    };
    s.bookings.push(booking);
  };
  const monthly = "绿区910C月度续排｜RL1｜沿用上周分配与同级共享关系";
  for (const m of machines) {
    m.cards = 16;
    if (m.poolId === "green-a3-bare") reserve(m.resourceId, "g5", monthly);
    else reserve(m.resourceId, "g11", "灵枢占用。请通过灵枢平台使用。");
  }
  const shared = machines.find(m => m.poolId === "green-a3-bare")!.resourceId;
  reserve(shared, "g6", monthly.replace("RL1", "RL2"));
  const classify = bookingClassifier([], s.resources);
  const first = s.bookings[0];
  assert.equal(classify({ ...first, purpose: "普通临时申请" }).weeklyUse, undefined);
  assert.equal(classify({ ...first, resourceId: "demo-fleet-11-1" }).weeklyUse, undefined);
  assert.equal(classify({ ...first, priority: "high" }).weeklyUse, undefined);
  assert.equal(classify({ ...first, weeklyUse: "multi" }).weeklyUse, "multi");

  const draft = act(s, "save", { items: pools.map(pool => greenTask(pool, 256)) });
  const ready = act(draft, "negotiate");
  const view = serializePublic(ready, demoAdmin, now, true);
  for (const pool of pools) {
    const board = meetingMulti(view, current(view), now, pool);
    assert.equal(board.slots.length, 16);
    assert.ok(board.slots.every(slot => slot.capacity === 256));
  }
  const out = publish(ready, multi(ready).demands.map(d => d.id));
  const slots = meetingMulti(out, current(out), now, pools[0]).times;
  for (const m of machines) {
    const original = m.poolId === "green-a3-lingshu" ? ["g11"] : m.resourceId === shared ? ["g5", "g6"] : ["g5"];
    assert.deepEqual(ownersAt(out, m.resourceId, now), original);
    assert.deepEqual(ownersAt(out, m.resourceId, slots[0].startAt), ["g1"]);
    assert.deepEqual(ownersAt(out, m.resourceId, slots[1].endAt), original);
  }
  assert.deepEqual(out.bookings.slice(0, ready.bookings.length), ready.bookings);
});

test("scope edits preserve newer demands and reject concurrent scope changes", () => {
  const s = withGreen();
  const edit = {
    scopeSnapshot: meetingScopeSnapshot(current(s)),
    editRevision: s.revision,
    groups: ws(s).participantGroupIds,
    resourceIds: current(s).resourceIds,
    reservedRacks: ["12"],
    green: ws(s).meeting!.green!.map(m => ({ ...m, cards: 16 })),
  };
  const latest = act(s, "save", { items: [greenTask("green-a3-bare", 6)] }, demoContact);
  const saved = act(latest, "config", edit);
  assert.deepEqual(multi(saved).demands, multi(latest).demands);
  assert.deepEqual(ws(saved).meeting!.green, edit.green);
  assert.throws(() => act(saved, "config", edit), { status: 409 });
  assert.throws(() => act(latest, "config", { ...edit, green: [] }), /资源池/);
  assert.throws(() => act(latest, "config", { ...edit, scopeSnapshot: undefined }), { status: 409 });
  assert.throws(() => act(latest, "config", edit, demoContact), { status: 403 });
  const reordered = structuredClone(current(s));
  reordered.resourceIds!.reverse();
  reordered.v2!.participantGroupIds.reverse();
  reordered.v2!.meeting!.green!.reverse();
  assert.equal(meetingScopeSnapshot(reordered), edit.scopeSnapshot);
});

function mixedRack() {
  let s = withGreen();
  const bare = "green-a3-bare" as const;
  for (const [id, cards] of [["bare3", 8], ["small2", 2], ["small3", 2]] as const) {
    s.resources.push({ ...s.resources.find(r => r.id === "bare1")!, id, name: id, ip: "192.0.2." + s.resources.length });
    ws(s).meeting!.green!.push({ resourceId: id, poolId: bare, cards });
  }
  s = act(s, "save", { items: [greenTask(bare, 6), greenTask(bare, 24)] }, demoContact);
  s = act(s, "negotiate");
  const [first, second] = multi(s).demands;
  s = act(s, "adjust", { items: [{ id: first.id, high: true }] });
  return { s, bare, first, second, small: ["small", "small2", "small3"] };
}

test("mixed card hosts in one rack fit high-priority 6 and 24 cards in both slots", () => {
  const { s, first, second, small, bare } = mixedRack();
  const preview = meetingMulti(s, current(s), now, bare);
  assert.deepEqual(new Set(preview.assignments.get(first.id)), new Set(small));
  assert.deepEqual(new Set(preview.assignments.get(second.id)), new Set(["bare1", "bare2", "bare3"]));
  const out = publish(s, [first.id, second.id]);
  assert.equal(out.bookings.filter(b => b.status === "scheduled").length, 12);
  assert.ok(out.bookings.every(b => b.priority === "high" && b.weeklyUse === "multi"));
});

test("green manual hosts survive partial publication, reject conflicts and can revert to automatic", () => {
  const { s, first, second, small, bare } = mixedRack();
  const pick = (state: State, manualResourceIds: string[], actor = demoAdmin, editRevision = state.revision) =>
    act(state, "adjust", { editRevision, items: [{ id: first.id, manualResourceIds }] }, actor);
  assert.throws(() => pick(s, small, demoContact));
  assert.throws(() => pick(s, small, demoAdmin, s.revision - 1));
  for (const ids of [["small"], ["cloud"], ["bare1", "bare1"], ["bare1", "small"], ["server-02-0"]])
    assert.throws(() => pick(s, ids));
  const pinned = pick(s, ["bare2"]);
  const result = (state: State) => meetingMulti(state, current(state), now, bare);
  assert.deepEqual(result(pinned).assignments.get(first.id), ["bare2"]);
  assert.equal(result(pinned).assignments.has(second.id), false);
  assert.equal(result(pick(pinned, [])).assignments.has(second.id), true);
  const fixed = pick(pinned, small);
  const both = act(fixed, "adjust", { editRevision: fixed.revision,
    items: [{ id: second.id, manualResourceIds: ["bare1", "bare2", "bare3"] }] });
  assert.throws(() => pick(both, ["bare1"]), /手选机器不可用/);
  const partial = publish(fixed, [second.id]);
  assert.deepEqual(result(partial).assignments.get(first.id), small);
  assert.throws(() => pick(partial, ["bare2"]));
  const stale = structuredClone(partial);
  stale.resources.find(r => r.id === "small")!.hidden = true;
  assert.throws(() => publish(stale, [first.id]));
  const redacted = serializePublic(stale, demoContact, now, true);
  assert.deepEqual(multi(redacted).demands[0].manualResourceIds, []);
  assert.equal(result(redacted).assignments.has(first.id), false);
  const out = publish(partial, [first.id]);
  assert.equal(out.bookings.filter(b => b.priority === "high").length, 12);
});

test("an unpublished green task stops locking its manual hosts when its first slot has started", () => {
  const bare = "green-a3-bare";
  const task = greenTask(bare, 8);
  const saved = act(withGreen(), "save", { items: [task, { ...task, groupId: "g2", slotIds: task.slotIds.slice(1) }] });
  const ready = act(saved, "negotiate");
  const [first, second] = multi(ready).demands;
  const selectHost = (state: State, demandId: string, at: string) => mutate(state, demoAdmin, {
    type: "weekly.meeting.adjust", planId: current(state).id, section: "multi", editRevision: state.revision,
    items: [{ id: demandId, manualResourceIds: ["bare1"] }],
  }, at);
  const pinned = selectHost(ready, first.id, now);
  const initial = meetingMulti(pinned, current(pinned), now, bare);
  const firstStart = initial.times.find(slot => slot.id === first.slotIds[0])!.startAt;
  const afterStart = new Date(Date.parse(firstStart) + 60000).toISOString();
  assert.equal(initial.manualOptions(second.id, second.slotIds, false).some(r => r.id === "bare1"), false);
  assert.throws(() => selectHost(pinned, second.id, firstStart), /手选机器不可用/);

  const running = meetingMulti(pinned, current(pinned), afterStart, bare);
  assert.equal(running.assignments.has(first.id), false);
  assert.ok(running.manualOptions(second.id, second.slotIds, false).some(r => r.id === "bare1"));
  const picked = selectHost(pinned, second.id, afterStart);
  const published = mutate(picked, demoAdmin, { type: "weekly.meeting.publish", planId: current(picked).id,
    section: "multi", ids: [second.id], reviewedRevision: picked.revision }, afterStart);
  assert.deepEqual(published.bookings.map(b => b.resourceId), ["bare1"]);

  const reserved = publish(pinned, [first.id]);
  assert.throws(() => selectHost(reserved, second.id, afterStart), /手选机器不可用/);
});

test("a named green rack switch affects both green pools, without changing blue or the saved scope", () => {
  const s = withGreen();
  const change = (state: State, visible: boolean) => mutate(state, demoAdmin, {
    type: "site.racks", changes: [{ key: "green:A3:A3", visible }],
  }, now);
  const off = change(s, false);
  const capacity = (state: State, pool: "green-a3-bare" | "green-a3-lingshu") =>
    meetingMulti(state, current(state), now, pool).slots[0].capacity;
  assert.equal(capacity(off, "green-a3-bare"), 0);
  assert.equal(capacity(off, "green-a3-lingshu"), 0);
  assert.equal(preview(off).slots[0].capacity, 24);
  assert.deepEqual(off.weeklyPlans, s.weeklyPlans);
  assert.throws(() => act(off, "config", { groups: ws(s).participantGroupIds, resourceIds: current(s).resourceIds,
    reservedRacks: ["12"], green: ws(s).meeting!.green }), /绿区 A3/);
  assert.equal(capacity(change(off, true), "green-a3-bare"), 18);
});

test("green A3 bare and Lingshu schedule whole hosts independently of blue, through partial publication", () => {
  let s = withGreen();
  const bare = "green-a3-bare", cloud = "green-a3-lingshu";
  const green = () => meetingMulti(s, current(s), now, bare);
  const other = () => meetingMulti(s, current(s), now, cloud);
  assert.equal(green().slots.length, 16);
  assert.equal(green().slots[0].capacity, 18);
  assert.equal(other().slots[0].capacity, 8);
  assert.equal(preview(s).slots[0].capacity, 24);
  assert.equal(meetingRoutine(s, current(s), now).flex.length, 24);
  assert.throws(() => act(s, "save", { items: [{ ...greenTask(bare, 8), slotIds: ["0-午间"] }] }, demoContact));
  assert.throws(() => act(s, "save", { items: [greenTask("green-a5", 8)] }, demoContact));
  s = act(s, "save", { items: [greenTask(bare, 12), greenTask(cloud, 8), greenTask(bare, 8),
    { ...greenTask("blue-a5", 8), slotIds: [ws(s).slots[1].id] }] }, demoContact);
  const [a, b, c, blue] = multi(s).demands;
  assert.deepEqual(new Set(green().assignments.get(a.id)), new Set(["bare1", "bare2"]));
  assert.equal(green().assignments.has(c.id), false);
  assert.deepEqual(other().assignments.get(b.id), ["cloud"]);
  assert.equal(preview(s).assignments.get(blue.id)?.length, 8);
  assert.deepEqual(green().totals.get("g1"), { requested: 240, allocated: 192, published: 0 });
  s = act(s, "negotiate");
  assert.throws(() => act(s, "adjust", { items: [{ id: a.id, slotIds: b.slotIds }] }));
  assert.throws(() => publish(s, [a.id, c.id]));
  s = publish(s, [a.id]);
  assert.equal(multi(s).demands[0].negotiated, 12);
  assert.equal(green().totals.get("g1")?.published, 192);
  assert.equal(other().totals.get("g1")?.published, 0);
  assert.equal(green().slots[0].capacity, 18);
  assert.equal(green().slots[0].requested, 24);
  const booked = s.bookings.find(x => x.resourceId === "bare1")!;
  assert.throws(() => move(s, booked.id, "small"), /卡数/);
  assert.throws(() => move(s, booked.id, "cloud"));
  const changed = reassign(s, booked.requestId, "g2");
  const segment = multi(changed).published!.demands.find(d => d.originalDemandId === a.id)!;
  assert.equal(segment.negotiated, 8);
  assert.equal(meetingMulti(changed, current(changed), now, bare).totals.get("g2")?.published, 24);
  s = publish(s, [b.id, blue.id]);
  assert.equal(other().totals.get("g1")?.published, 96);
  assert.equal(preview(s).totals.get("g1")?.published, 24);
  assert.equal(s.bookings.filter(b => b.resourceId === "cloud").length, 2);
  assert.equal(meetingStage(multi(s), "multi"), "partial");
  assert.ok(isCoordinatingWeek(current(s), now));
});

test("green-only online pool needs no day plan, respects inventory and leaves the picker after release", () => {
  let s = withGreen(false);
  const config = { groups: ["g1"], resourceIds: [], reservedRacks: [] };
  const machines = ws(s).meeting!.green!;
  for (const green of [[machines[0], machines[0]], [{ ...machines[0], cards: 0 }],
    [{ ...machines[0], poolId: "green-a3-lingshu" }], [{ ...machines[0], resourceId: "server-02-0" }]]) {
    assert.throws(() => act(s, "config", { ...config, green }));
  }
  assert.throws(() => act(s, "negotiate", { section: "day" }));
  s = act(s, "save", { items: [greenTask("green-a3-lingshu", 8)] }, demoContact);
  assert.throws(() => act(s, "config", { ...config, green: machines.slice(0, 1) }));
  s = act(s, "negotiate");
  const id = multi(s).demands[0].id;
  const stale = structuredClone(s);
  stale.resources.find(r => r.id === "cloud")!.hidden = true;
  assert.throws(() => publish(stale, [id]));
  s = publish(s, [id]);
  assert.ok(!isCoordinatingWeek(current(s), now));
  assert.equal(s.bookings.length, 2);
  assert.ok(s.bookings.every(b => b.resourceId === "cloud" && b.status === "scheduled"));
});

test("an explicit day share counts once, pauses both owners for a multi task and carries both into the next week", () => {
  const s = act(meetingDemo(now), "negotiate", { section: "day" });
  const id = "server-02-3";
  const ids = [...routine(s).groups[0].assigned, id];
  const shared = act(s, "save", { ...selection(s, ids), quantity: 4, sharedResourceIds: [id] });
  const plan = routine(shared);
  assert.equal(plan.required, 24);
  assert.equal(plan.sharedCount, 1);
  assert.equal(plan.shortage, 0);
  assert.deepEqual(plan.owners.get(id), ["g1", "g2"]);
  assert.deepEqual(plan.groups[1].assigned, routine(s).groups[1].assigned);
  assert.deepEqual(routine(serializePublic(shared, demoContact, now, true)).owners.get(id), ["g1", "g2"]);
  const released = act(shared, "save", selection(shared, []));
  assert.equal(routine(released).sharedCount, 0);
  assert.equal(routine(released).shortage, 1);
  assert.throws(() => day(released), /超出/);
  const published = day(shared);
  assert.deepEqual(published.resources, s.resources);
  const task = multi(published).demands[1];
  const out = publish(published, [task.id]);
  const slots = ws(out).slots.filter((x) => task.slotIds.includes(x.id));
  const bookings = out.bookings.filter((b) => b.resourceId === id && b.status === "scheduled");
  for (const t of slots) assert.deepEqual(ownersAt(out, id, t.startAt), [task.groupId]);
  assert.deepEqual(ownersAt(out, id, slots.at(-1)!.endAt), ["g1", "g2"]);
  assert.deepEqual(bookings.filter(b => b.weeklyUse === "regular"), published.bookings.filter(b => b.resourceId === id));
  const next = nextDayPlan(out);
  const p = next.weeklyPlans[1];
  const inherited = meetingRoutine(next, p, now);
  assert.equal(inherited.required, 24);
  assert.equal(inherited.sharedCount, 1);
  assert.deepEqual(inherited.groups.map((g) => g.assigned), plan.groups.map((g) => g.assigned));
  assert.deepEqual(inherited.groups.map((g) => g.reserved), plan.groups.map((g) => g.reserved));
  assert.equal(p.v2!.sections.multi.demands.length, 0);
  assert.equal(p.v2!.sections.day.demands.length, 0);
  const ready = act(next, "negotiate", { planId: p.id, section: "day" });
  const copied = act(ready, "publish", { planId: p.id, section: "day", reviewedRevision: ready.revision });
  const secondWeek = copied.weeklyPlans[1];
  assert.equal(meetingRoutine(copied, secondWeek, now).groups[0].count, 4);
  assert.deepEqual(secondWeek.v2!.sections.day.rows.find((r) => r.resourceId === id)?.assignments.map((a) => a.groupId), ["g1", "g2"]);
  const changed = meetingRoutine(next, p, now, { g1: 2, g3: 5 });
  assert.equal(changed.sharedCount, 1);
  assert.equal(changed.shortage, 0);
  const zero = act(next, "save", { planId: p.id, section: "day", items: [{ groupId: "g1", title: "本周无需额外机器", desired: 0 }] });
  const freed = meetingRoutine(zero, zero.weeklyPlans[1], now);
  assert.equal(freed.groups[0].assigned.length, 0);
  assert.deepEqual(freed.owners.get(id), ["g2"]);
  assert.equal(freed.sharedCount, 0);
});

test("a week-only share survives multi relocation without opening the resource to unrelated bookings", () => {
  const s = act(meetingDemo(now), "negotiate", { section: "day" });
  const id = "server-02-0";
  s.resources.find(r => r.id === id)!.sharingMode = "exclusive";
  const ids = [id, ...routine(s).groups[1].assigned.slice(1)];
  const shared = day(act(s, "save", { ...selection(s, ids, 1), sharedResourceIds: [id] }));
  assert.equal(shared.resources.find(r => r.id === id)!.sharingMode, "exclusive");
  const queued = act(shared, "save", { items: [
    { title: "临时多机", groupId: "g3", desired: 1, slotIds: ["1-午间"], operator: { name: "演示" } },
  ] });
  const task = multi(queued).demands.at(-1)!;
  const published = publish(queued, [task.id]);
  const [moving] = preview(published).live.get(task.id)!;
  assert.equal(moving.resourceId, id);
  const restored = move(published, moving.id, "server-02-1");
  const peers = activeBookings(restored, moving.startAt).filter(b => b.resourceId === id);
  assert.deepEqual(peers.map(b => b.groupId).sort(), ["g1", "g2"]);
  assert.equal(bookingAvailability(peers[0], peers, false)[0].sharedWith.length, 1);
  const resource = restored.resources.find(r => r.id === id)!;
  // Even a globally shareable machine cannot admit a third group into a negotiated pair.
  resource.sharingMode = "shared";
  const extra = { ...restored.requests[0], resourceIds: [id], groupId: "g4", weeklyPlanId: undefined,
    weeklySection: undefined, startAt: moving.startAt, endAt: moving.endAt };
  assert.equal(approvalConflicts(restored, extra).length, 2);
  assert.equal(requestPriorityPreview(resource, peers, extra, "normal")!.blocking.length, 2);
  resource.sharingMode = "exclusive";
  const promoted = mutate(restored, demoAdmin, {
    type: "request.changePriority",
    id: peers[0].requestId,
    resourceIds: [id],
    priority: "high",
    note: "验证按周共用的高优排期",
    confirm: true,
  }, moving.startAt);
  assert.deepEqual(activeBookings(promoted, moving.startAt).filter(b => b.resourceId === id).map(b => b.groupId), [peers[0].groupId]);
  const bridge = serverScheduleProjection(promoted, [id], moving.startAt);
  assert.equal(bridge.resources[0].sharingMode, "exclusive");
  const overlap = bridge.bookings.filter(b => b.startAt <= moving.startAt && b.endAt > moving.startAt);
  assert.deepEqual(overlap.map(b => [b.groupId, b.priority, b.sharedRoutine]).sort(), [
    [peers[0].groupId, "high", true],
    [peers[1].groupId, "normal", true],
  ].sort());
});

test("a group can opt into sharing another manual pick without stealing it or adding a third owner", () => {
  const s = act(meetingDemo(now), "negotiate", { section: "day" });
  const manual = act(s, "save", selection(s));
  const id = selectedMachines[0];
  const other = selection(manual, [id, ...routine(manual).groups[1].assigned.slice(1)], 1);
  assert.throws(() => act(manual, "save", other), /其他组手选/);
  assert.throws(() => act(manual, "save", { ...other, sharedResourceIds: ["server-11-4"] }), /本组选中/);
  assert.throws(() => act(manual, "save", { ...selection(manual), sharedResourceIds: [id] }), /原分配/);
  const next = act(manual, "save", { ...other, sharedResourceIds: [id] });
  assert.deepEqual(routine(next).owners.get(id), ["g1", "g2"]);
  assert.equal(routine(next).required, 23);
  assert.throws(() => act(next, "save", { ...selection(next, [id], 2), quantity: 1, sharedResourceIds: [id] }), /两个组/);
  const reset = act(next, "save", selection(next, [], 1));
  assert.deepEqual(routine(reset).owners.get(id), ["g1"]);
  assert.deepEqual(routine(reset).groups[0].assigned, selectedMachines);
  next.resources.find((r) => r.id === id)!.status = "maintenance";
  assert.throws(() => day(next), /手选机器已不可用/);
});

test("no submissions start from actual day owners; only vacated or unavailable machines are replaced", () => {
  const before = meetingDemo(now);
  const published = day(before);
  const next = nextDayPlan(published);
  const p = next.weeklyPlans[1];
  const prior = routine(before);
  const auto = meetingRoutine(next, p, now);
  assert.deepEqual(auto.groups.map((g) => g.assigned), prior.groups.map((g) => g.assigned));
  const balanced = meetingRoutine(next, p, now, { g1: 4, g2: 2 });
  assert.deepEqual(balanced.groups[0].assigned, [...prior.groups[0].assigned, prior.groups[1].assigned[2]]);
  assert.deepEqual(balanced.groups.slice(2).map((g) => g.assigned), prior.groups.slice(2).map((g) => g.assigned));
  next.resources.find((r) => r.id === "server-02-0")!.status = "maintenance";
  const reduced = meetingRoutine(next, p, now, { g2: 2 });
  assert.deepEqual(reduced.groups[0].assigned, ["server-02-1", "server-02-2", "server-02-5"]);
  assert.equal(reduced.shortage, 0);
  const draft = act(next, "negotiate", { planId: p.id, section: "day" });
  assert.throws(() => act(draft, "publish", { planId: p.id, section: "day", reviewedRevision: draft.revision }), /超出/);
});

test("manual day picks move only displaced automatic machines and reach the published timeline", () => {
  const s = act(meetingDemo(now), "negotiate", { section: "day" });
  const next = act(s, "save", selection(s));
  const groups = routine(next).groups;
  assert.deepEqual(groups[0].assigned, selectedMachines);
  assert.deepEqual(groups.map((g) => g.reserved), routine(s).groups.map((g) => g.reserved));
  assert.equal(new Set(groups.flatMap((g) => g.assigned)).size, 24);
  for (const g of routine(s).groups.slice(1)) {
    for (const id of g.assigned.filter((id) => !selectedMachines.includes(id)))
      assert.ok(groups.find((x) => x.groupId === g.groupId)!.assigned.includes(id));
  }
  assert.deepEqual(preview(next).assignments, preview(s).assignments);
  const contact = serializePublic(next, demoContact, now, true);
  assert.deepEqual(routine(contact).groups[0].assigned, selectedMachines);
  const out = day(next);
  for (const id of selectedMachines) {
    assert.deepEqual(ws(out).sections.day.rows.find((r) => r.resourceId === id)?.assignments.map((a) => a.groupId), ["g1"]);
    assert.ok(out.bookings.some((b) => b.resourceId === id && b.groupId === "g1" && b.status === "scheduled"));
  }
  assert.throws(() => act(out, "save", selection(out)), /已完成/);
});

test("only administrators negotiating the current draft may pick available, non-reserved machines once", () => {
  const collecting = meetingDemo(now);
  assert.throws(() => act(collecting, "save", selection(collecting), demoContact), { status: 403 });
  assert.throws(() => act(collecting, "save", selection(collecting)), /先开始协商/);
  const s = act(collecting, "negotiate", { section: "day" });
  assert.throws(() => act(s, "save", selection(s), demoContact), { status: 403 });
  assert.throws(() => act(s, "save", { ...selection(s), section: "multi" }), /白天常态/);
  assert.throws(() => act(s, "save", selection(collecting)), { status: 409 });
  assert.throws(() => act(s, "save", { ...selection(s), editRevision: undefined }), { status: 409 });
  assert.throws(() => act(s, "save", selection(s, selectedMachines.slice(1))), /拟定台数/);
  assert.throws(() => act(s, "save", selection(s, Array(3).fill(selectedMachines[0]))), /清单无效/);
  for (const id of ["server-01-0", "server-12-0", "unknown"])
    assert.throws(() => act(s, "save", selection(s, [id, ...selectedMachines.slice(1)])), /其他柜/);
  const next = act(s, "save", selection(s));
  assert.throws(() => act(next, "save", selection(next, selectedMachines, 1)), /其他组手选/);
  const d = ws(next).sections.day.demands[0];
  assert.throws(() => act(next, "adjust", { section: "day", items: [{ id: d.id, quantity: 2 }] }), /手选/);
  const reduced = act(next, "save", { ...selection(next, selectedMachines.slice(1)), quantity: 2 });
  assert.equal(routine(reduced).groups[0].count, 2);
  assert.equal(routine(reduced).groups[0].d!.desired, 3);
  assert.deepEqual(routine(reduced).groups[0].assigned, selectedMachines.slice(1));
  const reset = act(next, "save", selection(next, []));
  assert.deepEqual(routine(reset).groups[0].assigned, routine(s).groups[0].assigned);
  assert.equal(ws(reset).sections.day.allocations.length, 0);
  assert.equal(ws(act(next, "remove", { section: "day", id: d.id })).sections.day.allocations.length, 0);
});

test("a lost manual machine blocks publication even with spare capacity until reselected or released", () => {
  const s = act(meetingDemo(now), "negotiate", { section: "day" });
  const next = act(s, "save", { ...selection(s, selectedMachines.slice(1)), quantity: 2 });
  next.resources.find((r) => r.id === selectedMachines[1])!.status = "maintenance";
  assert.equal(routine(next).shortage, 0);
  assert.equal(routine(next).groups[0].invalidManual, true);
  assert.throws(() => act(next, "save", selection(next, selectedMachines.slice(1))), /其他柜/);
  assert.throws(() => day(next), /手选机器已不可用/);
  assert.ok(ws(day(act(next, "save", selection(next, [])))).sections.day.published);
});

test("routine protection shares eight servers among ten groups separately; a configurable different cabinet is excluded", () => {
  const s = meetingDemo(now),
    m = meetingRoutine(s, current(s), now);
  const sample = s.resources.find((x) => x.id === "server-02-0")!;
  assert.equal(machineLabel(sample), "02柜01机");
  assert.equal(machineLabel({ ...sample, name: "蓝区02柜节点08" }), "02柜08机");
  assert.ok(!machineLabel({ ...sample, name: sample.ip }).includes(sample.ip));
  assert.equal(new Set(m.groups.flatMap((g) => g.reserved)).size, 8);
  assert.equal(new Set(m.groups.flatMap((g) => g.assigned)).size, 24);
  assert.ok(m.groups.every((g) => g.reserved.length === 1));
  const alt = act(s, "config", {
    resourceIds: current(s).resourceIds,
    reservedRacks: ["09"],
    groups: ws(s).participantGroupIds,
  });
  assert.ok([...preview(alt).assignments.values()].flat().every((id) => !id.startsWith("server-09")));
  // Plans saved before cabinet normalization used the raw inventory label.
  ws(s).meeting!.reservedRacks = ["A12"];
  for (const [i, host] of s.resources.filter(r => r.id.startsWith("server-12-")).entries())
    host.rack = ["A12", "计算柜12", "12柜", "机柜12"][i % 4];
  assert.deepEqual(reservedRackIds(current(s)), ["12"]);
  assert.equal(meetingRoutine(s, current(s), now).protectedPool.length, 8);
  assert.ok([...preview(s).assignments.values()].flat().every(id => !id.startsWith("server-12")));
  const config = act(s, "config", { resourceIds: current(s).resourceIds,
    groups: ws(s).participantGroupIds, reservedRacks: ["A12", "计算柜12"] });
  assert.deepEqual(ws(config).meeting!.reservedRacks, [physicalRackKey(s.resources.find(r => r.id.startsWith("server-12-"))!)]);
  const out = day(s);
  const target = out.requests.find((r) => r.resourceIds[0].startsWith("server-12"))!;
  const created = mutate(
    out,
    demoAdmin,
    {
      type: "request.create",
      resourceIds: target.resourceIds,
      groupId: "g3",
      purpose: "临时",
      priority: "high",
      startAt: ws(s).slots[0].startAt,
      endAt: ws(s).slots[0].endAt,
    },
    now,
  );
  const requestId = created.requests.at(-1)!.id;
  const approved = mutate(created, demoAdmin,
    { type: "request.review", id: requestId, approve: true, preempt: true, note: "管理员临时调配" }, now);
  assert.equal(approved.requests.find(r => r.id === requestId)?.status, "approved");
  const restored = mutate(approved, demoAdmin, { type: "request.cancel", id: requestId }, now);
  const slot = ws(s).slots[0];
  const owners = (state: State) => [...new Set(activeBookings(state, slot.startAt)
    .filter(b => b.resourceId === target.resourceIds[0]).map(b => b.groupId))].sort();
  assert.deepEqual(owners(restored), owners(out));
});
test("a deliberate administrator move can temporarily use the reserved cabinet", () => {
  const s = meetingDemo(now);
  ws(s).meeting!.reservedRacks = ["A12"];
  const demand = multi(s).demands[0];
  const live = publish(day(s), [demand.id]);
  const request = live.requests.find(r => r.weeklySection === "multi" && r.weeklyDemandId === demand.id)!;
  const booking = live.bookings.find(b => b.requestId === request.id)!;
  const target = "server-12-0";
  assert.ok(request.resourceIds.every(id => !id.startsWith("server-12")));
  const changed = mutate(live, demoAdmin, {
    type: "schedule.move", draftRevision: live.revision, moves: [{ bookingId: booking.id, resourceId: target }],
  }, now);
  assert.equal(changed.bookings.find(b => b.id === booking.id)?.resourceId, target);
  assert.equal(changed.bookings.find(b => b.id === booking.id)?.startAt, booking.startAt);
});

test("either publication order retains the complete routine and gives exclusive task the slot", () => {
  const s = meetingDemo(now),
    id = multi(s).demands[0].id;
  for (const out of [day(publish(s, [id])), publish(day(s), [id])]) {
    const bookings = out.bookings
      .filter(
        (b) =>
          b.resourceId === out.requests.find((q) => q.weeklySection === "multi")!.resourceIds[0] && b.status === "scheduled",
      )
      .sort((a, b) => a.startAt.localeCompare(b.startAt));
    assert.equal(bookings.length, 2);
    const routine = bookings.find(b => b.weeklyUse === "regular")!;
    const task = bookings.find(b => b.weeklyUse === "multi")!;
    assert.equal(routine.startAt, ws(s).startAt);
    assert.equal(routine.endAt, current(s).endAt);
    assert.deepEqual(ownersAt(out, routine.resourceId, routine.startAt), [routine.groupId]);
    assert.deepEqual(ownersAt(out, task.resourceId, task.startAt), [task.groupId]);
    assert.deepEqual(ownersAt(out, task.resourceId, task.endAt), [routine.groupId]);
  }
});
test("timeline reassignment, cancellation and original machine carry-over survive further publication", () => {
  const s = meetingDemo(now),
    [a, b] = multi(s).demands;
  let t = publish(s, [a.id]);
  const [r0, r1] = t.requests;
  t = reassign(t, r0.id, "g5");
  t = mutate(t, demoAdmin, { type: "request.cancel", id: r1.id, note: "取消" }, now);
  const after = publish(day(t), [b.id]);
  const q = after.requests.find((r) => r.id === r0.id)!;
  assert.equal(q.groupId, "g5");
  assert.equal(multi(after).published?.demands.find((d) => d.id === q.weeklyDemandId)?.groupId, "g5");
  assert.equal(after.bookings.find((b) => b.requestId === r1.id)?.status, "cancelled");
  const direct = after.requests.find((r) => r.weeklySection === "day" && r.resourceIds[0] === "server-11-7")!;
  const changed = reassign(after, direct.id, "g1");
  const nextWeek = chinaStamp(current(changed).endAt!).slice(0, 10);
  assert.deepEqual(
    priorRoutine(changed, nextWeek)
      .find((r) => r.resourceId === direct.resourceIds[0])
      ?.assignments.map((a) => a.groupId),
    ["g1"],
  );
  const created = act(changed, "create", {
    weekStart: nextWeek,
    groups: ws(changed).participantGroupIds,
    resourceIds: current(s).resourceIds,
    reservedRacks: ["12"],
  });
  assert.equal(created.weeklyPlans[1].v2!.sections.multi.demands.length, 0);
  assert.ok(
    meetingRoutine(created, created.weeklyPlans[1], now).groups[0].assigned.includes(direct.resourceIds[0]),
  );
});
test("late maintenance and under-capacity never yield a partial task or oversubscribed day allocation", () => {
  const s = meetingDemo(now);
  for (const r of s.resources.filter((x) => x.rack === "计算柜02")) r.status = "maintenance";
  assert.equal(preview(s).slots[0].capacity, 16);
  assert.throws(() => day(s), /超出/);
  const high = multi(s).demands[1];
  const slot = ws(s).slots.find((t) => t.id === "0-凌晨")!;
  for (const r of s.resources.filter((r) => r.rack === "计算柜11" || r.rack === "计算柜01"))
    r.timeBlocks = [{ ...slot, kind: "upgrade", status: "active", updatedAt: now, createdAt: now }];
  assert.throws(() => publish(s, [high.id]), { status: 409 });
});
test("five racks: 01 independent, 32 routine servers, only 24 can be overlaid, day owners restored at 09:00", () => {
  const base = day(meetingDemo(now));
  const pool = new Set(base.bookings.map((b) => b.resourceId));
  assert.equal(pool.size, 32);
  assert.ok([...pool].every((id) => !id.startsWith("server-01")));
  const high = multi(base).demands[1];
  const out = publish(base, [high.id]);
  const [during, next] = ws(out).slots.filter((x) => high.slotIds.includes(x.id));
  const ids = preview(out)
    .live.get(high.id)!
    .map((b) => b.resourceId);
  assert.ok(ids.every((id) => /^server-(02|09|11)-/.test(id)));
  for (const id of new Set(ids)) {
    const owner = base.bookings.find((b) => b.resourceId === id)!;
    const bookings = out.bookings.filter((b) => b.resourceId === id && b.status === "scheduled");
    for (const slot of [during, next]) {
      assert.deepEqual(ownersAt(out, id, slot.startAt), [high.groupId]);
    }
    assert.deepEqual(ownersAt(out, id, next.endAt), [owner.groupId]);
    assert.deepEqual(bookings.find(b => b.id === owner.id), owner);
  }
  const guaranteed = (s: State) => s.bookings.filter((b) => b.resourceId.startsWith("server-12"));
  assert.deepEqual(guaranteed(out), guaranteed(base));
});
for (const legacyFragment of [false, true]) test(
  legacyFragment ? "reassigning a legacy standalone restoration affects only its interval"
    : "reassigning the original routine applies to both restored slots after moves", () => {
  let s = act(day(meetingDemo(now)), "save", { items: [
    { title: "第一项", groupId: "g2", desired: 1, slotIds: ["1-午间"], operator: { name: "演示甲" } },
    { title: "第二项", groupId: "g3", desired: 1, slotIds: ["2-午间"], operator: { name: "演示乙" } },
  ] });
  const [first, second] = multi(s).demands.slice(-2);
  s = publish(s, [first.id, second.id]);
  const [a] = preview(s).live.get(first.id)!;
  const [b] = preview(s).live.get(second.id)!;
  assert.equal(a.resourceId, b.resourceId);
  const source = a.resourceId, target = "server-02-1", newGroup = "g7";
  const owner = ws(s).sections.day.published!.rows.find(row => row.resourceId === source)!.assignments[0].groupId;
  assert.notEqual(owner, newGroup);
  const restoreFor = (state: State, slot: { startAt: string; endAt: string }) =>
    state.bookings.find(booking => booking.resourceId === source && booking.status === "scheduled"
      && booking.weeklyUse === "regular" && booking.startAt <= slot.startAt && booking.endAt >= slot.endAt);

  s = move(s, a.id, target);
  const fragment = restoreFor(s, a)!;
  assert.equal(fragment.groupId, owner);
  const original = s.requests.find(r => r.id === fragment.requestId)!;
  assert.equal(original.startAt, ws(s).startAt);
  assert.equal(original.endAt, current(s).endAt);
  if (legacyFragment) {
    // Recreate the split form retained from an earlier installation.
    const full = { ...fragment };
    fragment.startAt = a.startAt;
    fragment.endAt = a.endAt;
    fragment.requestId = "legacy-lunch";
    s.bookings.push({ ...full, id: crypto.randomUUID(), endAt: a.startAt },
      { ...full, id: crypto.randomUUID(), startAt: a.endAt });
    s.requests.push({ ...original, id: fragment.requestId, startAt: a.startAt, endAt: a.endAt });
  }
  s = reassign(s, fragment.requestId, newGroup);
  assert.equal(restoreFor(s, a)?.groupId, newGroup);
  s = move(s, b.id, target);
  assert.equal(restoreFor(s, b)?.requestId, original.id);
  assert.equal(restoreFor(s, b)?.groupId, legacyFragment ? owner : newGroup);

  // Cover and uncover the edited interval again. Its own reassignment still applies.
  s = move(s, a.id, source);
  s = move(s, a.id, target);
  assert.equal(restoreFor(s, a)?.groupId, newGroup);
  assert.equal(restoreFor(s, a)?.purpose, "调整后");
  assert.equal(restoreFor(s, b)?.groupId, legacyFragment ? owner : newGroup);
});

test("a canceled allocation reused by a later batch does not block moving another machine", () => {
  let s = act(meetingDemo(now), "save", { items: [
    { title: "旧任务", groupId: "g1", desired: 1, slotIds: ["1-午间"], operator: { name: "演示甲" } },
    { title: "补发任务", groupId: "g2", desired: 2, slotIds: ["1-午间"], operator: { name: "演示乙" } },
  ] });
  const [first, second] = multi(s).demands.slice(-2);
  s = publish(s, [first.id]);
  const [canceled] = preview(s).live.get(first.id)!;
  s = mutate(s, demoAdmin, { type: "request.cancel", id: canceled.requestId, note: "取消旧任务" }, now);
  s = publish(s, [second.id]);
  const live = preview(s).live.get(second.id)!;
  const reused = live.find(booking => booking.resourceId === canceled.resourceId)!;
  const moving = live.find(booking => booking.resourceId !== reused.resourceId)!;
  assert.throws(() => move(s, moving.id, reused.resourceId), { status: 409 });
  const destination = "server-02-2";
  const out = move(s, moving.id, destination);
  assert.deepEqual(preview(out).live.get(second.id)?.map(booking => booking.resourceId).sort(),
    [reused.resourceId, destination].sort());
  assert.equal(out.bookings.find(booking => booking.id === canceled.id)?.status, "cancelled");
});

test("D1 reload keeps routine, draft order and partial multi requests and rejects a stale publish", async () => {
  const mf = new Miniflare({
    modules: true,
    script: 'export default {fetch(){return new Response("ok")}}',
    compatibilityDate: "2026-05-15",
    d1Databases: ["DB"],
  });
  try {
    const db = (await mf.getD1Database("DB")) as unknown as D1Database;
    for (const name of (await readdir("drizzle")).filter((n) => n.endsWith(".sql")).sort())
      await db.batch(
        (await readFile("drizzle/" + name, "utf8"))
          .split("--> statement-breakpoint")
          .filter((x) => x.trim())
          .map((sql) => db.prepare(sql)),
      );
    const s = meetingDemo(now);
    const [first, high, wait] = multi(s).demands;
    const before = await loadState(db);
    const ordered = act(s, "reorder", {
      id: wait.id, targetId: first.id, slotId: "0-晚上", editRevision: s.revision,
    });
    const draft = act(ordered, "negotiate", { section: "day" });
    const picked = act(draft, "save", { ...selection(draft), sharedResourceIds: [selectedMachines[0]] });
    await saveState(db, before, picked);
    const persisted = await loadState(db);
    assert.deepEqual(routine(persisted).groups[0].assigned, selectedMachines);
    assert.deepEqual(routine(persisted).owners.get(selectedMachines[0]), ["g1", "g3"]);
    const init = day(persisted);
    await saveState(db, persisted, init);
    const reloaded = await loadState(db);
    assert.equal(reloaded.bookings.filter((b) => b.resourceId === selectedMachines[0]).length, 2);
    assert.ok(preview(reloaded).assignments.has(wait.id));
    assert.ok(!preview(reloaded).assignments.has(first.id));
    const out = publish(reloaded, [high.id]);
    await saveState(db, reloaded, out);
    assert.equal(preview(await loadState(db)).totals.get("g3")?.published, 144);
    await assert.rejects(saveState(db, reloaded, out), /数据刚刚/);
  } finally {
    await mf.dispose();
  }
});


test("a single routine owner survives exclusive high and urgent tasks without new routine applications", () => {
  const base = day(meetingDemo(now));
  const id = "server-02-0";
  const original = base.bookings.find(b => b.resourceId === id && b.weeklyUse === "regular")!;
  assert.ok(original && !original.sharedRoutine);
  const slot = ws(base).slots.find(t => t.id === "1-午间")!;
  const at = (minutes: number) => new Date(Date.parse(slot.startAt) + minutes * 60000).toISOString();
  const create = (state: State, groupId: string, priority: "normal" | "high" | "urgent", startAt: string, endAt: string) =>
    mutate(state, demoAdmin, { type: "request.create", resourceIds: [id],
      groupId, purpose: "独占测试", priority, startAt, endAt }, now);
  const approve = (state: State, preempt = false) => mutate(state, demoAdmin, {
    type: "request.review", id: state.requests.at(-1)!.id, approve: true, preempt, note: preempt ? "紧急协调" : "",
  }, now);
  assert.throws(() => create(base, "g3", "normal", slot.startAt, slot.endAt), /优先级/);
  const high = approve(create(base, "g3", "high", slot.startAt, slot.endAt));
  const highId = high.requests.at(-1)!.id;
  assert.deepEqual(ownersAt(high, id, slot.startAt), ["g3"]);
  assert.deepEqual(ownersAt(high, id, slot.endAt), [original.groupId]);
  // An inventory machine is shareable only for its baseline groups; overlapping tasks are exclusive.
  const shared = structuredClone(high);
  shared.resources.find(r => r.id === id)!.sharingMode = "shared";
  assert.throws(() => approve(create(shared, "g4", "high", at(20), at(40)), true), /只能抢占/);
  const pending = create(high, "g4", "urgent", at(20), at(40));
  assert.throws(() => approve(pending), /确认抢占/);
  const urgent = approve(pending, true);
  assert.deepEqual(ownersAt(urgent, id, at(20)), ["g4"]);
  assert.deepEqual(ownersAt(urgent, id, at(40)), ["g3"]);
  const cancelledUrgent = mutate(urgent, demoAdmin, { type: "request.cancel", id: urgent.requests.at(-1)!.id }, now);
  assert.deepEqual(ownersAt(cancelledUrgent, id, at(20)), ["g3"]);
  const released = mutate(cancelledUrgent, demoAdmin, { type: "request.cancel", id: highId }, at(30));
  assert.deepEqual(ownersAt(released, id, at(30)), [original.groupId]);
  assert.deepEqual(released.bookings.find(b => b.id === original.id), original);
  assert.equal(released.requests.filter(q => q.weeklySection === "day").length, base.requests.filter(q => q.weeklySection === "day").length);
});

test("legacy imported routine and independent ordinary tasks are classified consistently for visitors", () => {
  const base = day(meetingDemo(now));
  const regular = base.bookings.find(b => b.weeklyUse === "regular")!;
  const old = { ...regular, id: "old-routine", requestId: "legacy-routine", weeklyUse: undefined,
    purpose: "12.14周排期｜常态｜蓝区A5" };
  const task = { ...old, id: "old-task", requestId: "legacy-task", groupId: "g9", purpose: "负载均衡测试" };
  base.bookings.push(old, task);
  const visitor = serializePublic(base, { ...demoContact, role: "visitor", groupId: "" }, now, true);
  assert.equal(visitor.bookings.find(b => b.id === old.id)?.weeklyUse, "regular");
  assert.equal(visitor.bookings.find(b => b.id === old.id)?.dedicated, undefined);
  assert.equal(visitor.bookings.find(b => b.id === task.id)?.dedicated, true);
  assert.deepEqual(ownersAt(base, regular.resourceId, regular.startAt), ["g9"]);
});

test("a newly registered room with the same cabinet number is independent in the weekly scope", () => {
  const s = meetingDemo(now);
  const prior = s.resources.find(r => r.id === "server-12-0")!;
  const newRack = { ...prior, id: "other-room-12", ip: "198.51.100.12", rack: "B12", location: "新机房" };
  s.resources.push(newRack);
  const configured = act(s, "config", { resourceIds: [...current(s).resourceIds!, newRack.id],
    groups: ws(s).participantGroupIds, reservedRacks: [physicalRackKey(prior)] });
  assert.equal(meetingRoutine(configured, current(configured), now).protectedPool.some(r => r.id === newRack.id), false);
  assert.equal(meetingRoutine(configured, current(configured), now).flex.some(r => r.id === newRack.id), true);
});

test("routine handover preserves elapsed owner, task overlays, shared usage and next-week inheritance", () => {
  const base = day(meetingDemo(now));
  const resourceId = "server-02-0";
  const original = base.bookings.find(b => b.resourceId === resourceId && b.weeklyUse === "regular")!;
  const handover = "2026-12-15T06:30:00.000Z";
  const taskStart = "2026-12-15T13:00:00.000Z", taskEnd = "2026-12-15T14:00:00.000Z";
  const range = { startAt: "2026-12-14T16:00:00.000Z", endAt: "2026-12-15T16:00:00.000Z" };
  const pending = mutate(base, demoAdmin, { type: "request.create", resourceIds: [resourceId], groupId: "g3",
    startAt: taskStart, endAt: taskEnd, priority: "high", purpose: "独占任务" }, now);
  const taskId = pending.requests.at(-1)!.id;
  const approved = mutate(pending, demoAdmin, { type: "request.review", id: taskId, approve: true }, now);
  const action = { type: "routine.assign", resourceId, planId: current(base).id, range, groupIds: ["g4", "g5"] };
  assert.throws(() => mutate(approved, demoContact, action, handover), /管理员/);
  const changed = mutate(approved, demoAdmin, action, handover);
  const past = changed.bookings.find(b => b.id === original.id)!;
  assert.equal(past.groupId, original.groupId);
  assert.equal(past.startAt, original.startAt);
  assert.equal(past.endAt, handover);
  assert.equal(past.status, "released");
  assert.deepEqual(changed.bookings.find(b => b.requestId === taskId), approved.bookings.find(b => b.requestId === taskId));
  assert.deepEqual(ownersAt(changed, resourceId, handover), ["g4", "g5"]);
  assert.deepEqual(ownersAt(changed, resourceId, taskStart), ["g3"]);
  assert.deepEqual(ownersAt(changed, resourceId, taskEnd), ["g4", "g5"]);
  assert.deepEqual(priorRoutine(changed, "2026-12-21").find(row => row.resourceId === resourceId)?.assignments.map(a => a.groupId).sort(), ["g4", "g5"]);
  const next = nextDayPlan(changed);
  assert.deepEqual(meetingRoutine(next, next.weeklyPlans[1], now).owners.get(resourceId)?.sort(), ["g4", "g5"]);

  const isolated = { ...changed, resources: changed.resources.filter(r => r.id === resourceId),
    bookings: changed.bookings.filter(b => b.resourceId === resourceId) };
  assert.equal(groupUsage(isolated, original.groupId, taskEnd).hours,
    (Date.parse(handover) - Date.parse(original.startAt)) / 3600000);
  const telemetry = [{ resourceId, day: "2026-12-15", expected: 8,
    samples: { 869: [8, 2, 8, 160], 870: [8, 4, 8, 320], 1260: [8, 8, 8, 640], 1320: [8, 6, 8, 480] } }] as Parameters<typeof analyzeUsage>[1];
  const usageWindow = usageRange("2026-12-15", "2026-12-15", Date.parse("2026-12-16T00:00:00.000Z"));
  const routineBookingIds = new Set(isolated.bookings.filter(routineUsageBooking(isolated.requests)).map(b => b.id));
  const usage = (scope: "shared-all" | "exclusive") => analyzeUsage(isolated, telemetry, [], usageWindow, "", "", undefined,
    { scope, routineBookingIds });
  const regular = usage("shared-all");
  assert.equal(regular.groups.find(g => g.id === original.groupId)?.occupied, 2);
  assert.equal(regular.groups.find(g => g.id === "g4")?.occupied, 10);
  assert.equal(regular.groups.find(g => g.id === "g5")?.occupied, 10);
  assert.equal(regular.fleet.occupied, 12);
  assert.equal(usage("exclusive").groups.find(g => g.id === "g3")?.occupied, 8);

  const cleared = mutate(changed, demoAdmin, { ...action, groupIds: [] }, taskEnd);
  assert.deepEqual(ownersAt(cleared, resourceId, taskEnd), []);
  assert.equal(priorRoutine(cleared, "2026-12-21").find(row => row.resourceId === resourceId), undefined);
  const restored = mutate(cleared, demoAdmin, { ...action, groupIds: [original.groupId] },
    "2026-12-15T14:01:00.000Z");
  assert.deepEqual(priorRoutine(restored, "2026-12-21").find(row => row.resourceId === resourceId)?.assignments.map(a => a.groupId), [original.groupId]);
  assert.throws(() => mutate(changed, demoAdmin, { ...action, planId: "stale" }, handover), /常态分配已变化/);
});

test("future routine edit is effective at week start and preserves legacy task restoration rules", () => {
  const s = day(meetingDemo(now));
  const id = "server-02-0";
  const original = s.bookings.find(b => b.resourceId === id && b.weeklyUse === "regular")!;
  const task = multi(s).demands[1];
  const published = publish(s, [task.id]);
  const action = { type: "routine.assign", resourceId: id, planId: current(s).id,
    range: { startAt: ws(s).startAt, endAt: current(s).endAt! }, groupIds: ["g4"] };
  const changed = mutate(published, demoAdmin, action, now);
  assert.equal(changed.bookings.find(b => b.id === original.id)?.status, "cancelled");
  const replacement = changed.bookings.find(b => b.resourceId === id && b.groupId === "g4" && b.weeklyUse === "regular")!;
  assert.equal(replacement.startAt, ws(s).startAt);
  assert.equal(replacement.endAt, current(s).endAt);
  const multiBooking = changed.bookings.find(b => b.resourceId === id && b.weeklyUse === "multi");
  assert.ok(multiBooking);
  const released = mutate(changed, demoAdmin, { type: "request.cancel", id: multiBooking.requestId }, now);
  assert.deepEqual(ownersAt(released, id, multiBooking.startAt), ["g4"]);
  assert.equal(released.bookings.filter(b => b.resourceId === id && b.groupId === original.groupId && b.status === "scheduled").length, 0);
  assert.deepEqual(routineAssignment(released, id, action.range, now)?.groupIds, ["g4"]);
});

test("legacy routine imported without a weekly plan also preserves historical group", () => {
  const s = day(meetingDemo(now));
  const id = "server-12-2";
  const original = s.bookings.find(b => b.resourceId === id && b.weeklyUse === "regular")!;
  const request = s.requests.find(r => r.id === original.requestId)!;
  original.weeklyUse = undefined;
  original.purpose = request.purpose = "12.14周排期｜常态｜蓝区A5";
  delete request.weeklyPlanId;
  delete request.weeklySection;
  s.weeklyPlans = [];
  s.bookings = [original];
  s.requests = [request];
  const at = "2026-12-15T06:30:00.000Z";
  const action = { type: "routine.assign", resourceId: id, range: { startAt: original.startAt, endAt: original.endAt }, groupIds: ["g6"] };
  const changed = mutate(s, demoAdmin, action, at);
  assert.equal(changed.bookings.find(b => b.id === original.id)?.groupId, original.groupId);
  assert.equal(changed.bookings.find(b => b.id === original.id)?.endAt, at);
  assert.deepEqual(ownersAt(changed, id, at), ["g6"]);
  assert.throws(() => mutate(s, demoAdmin, { type: "request.reassign", id: request.id, resourceIds: [id],
    groupId: "g6", purpose: "常态分配" }, at), /保留历史/);
});


test("three manually co-assigned routine groups inherit one physical machine next week", () => {
  const s = day(meetingDemo(now));
  const id = "server-02-0";
  const changed = mutate(s, demoAdmin, { type: "routine.assign", resourceId: id,
    planId: current(s).id, range: { startAt: ws(s).startAt, endAt: current(s).endAt! },
    groupIds: ["g4", "g5", "g6"] }, "2026-12-15T06:30:00.000Z");
  const next = nextDayPlan(changed);
  const draft = meetingRoutine(next, next.weeklyPlans[1], now);
  assert.deepEqual(draft.owners.get(id)?.sort(), ["g4", "g5", "g6"]);
  assert.equal(draft.required, 24);
  assert.equal(draft.shortage, 0);
});

test("a group ranks its own tasks, the numbers close up on every change and stop at publication", () => {
  const s = meetingDemo(now, true);
  const mine = (x: State) => multi(x).demands.filter((d) => d.groupId === "g1" && !d.publishedAt);
  assert.deepEqual(mine(s).map((d) => d.groupRank), [1, 2]);
  assert.deepEqual(
    multi(s).demands.filter((d) => d.groupId === "g2").map((d) => d.groupRank),
    [1, 2],
  );

  const item = { groupId: "g1", title: "新任务", operator: { name: "甲" }, desired: 2, slotIds: ["2-午间"] };
  const added = act(s, "save", { items: [item] }, demoContact);
  assert.deepEqual(mine(added).map((d) => d.groupRank), [1, 2, 3]);

  const ids = mine(added).map((d) => d.id);
  const order = preview(added).drafts.map((d) => d.id);
  const moved = act(added, "rank", { id: ids[2], targetId: ids[0] }, demoContact);
  assert.deepEqual(mine(moved).map((d) => d.groupRank), [2, 3, 1]);
  // Advisory only: the allocation order is untouched by the group's own ranking.
  assert.deepEqual(preview(moved).drafts.map((d) => d.id), order);
  assert.deepEqual(
    multi(moved).demands.filter((d) => d.groupId === "g2").map((d) => d.groupRank),
    [1, 2],
  );

  const edited = act(moved, "save", { items: [{ ...mine(moved)[0], title: "改名" }] }, demoContact);
  assert.deepEqual(mine(edited).map((d) => d.groupRank), [2, 3, 1]);

  const dropped = act(edited, "remove", { id: mine(edited).find((d) => d.groupRank === 1)!.id }, demoContact);
  assert.deepEqual(mine(dropped).map((d) => d.groupRank).toSorted(), [1, 2]);

  const [first, second] = mine(dropped);
  assert.throws(() => act(dropped, "rank", { id: first.id, targetId: second.id }), { status: 403 });
  assert.throws(() => act(dropped, "rank", { id: first.id, targetId: first.id }, demoContact), /不同/);
  const foreign = multi(dropped).demands.find((d) => d.groupId === "g2")!;
  assert.throws(() => act(dropped, "rank", { id: first.id, targetId: foreign.id }, demoContact), { status: 403 });
  assert.throws(
    () => act(dropped, "rank", { section: "day", id: first.id, targetId: second.id }, demoContact),
    /多机任务/,
  );

  const split = structuredClone(dropped);
  multi(split).demands.find((d) => d.groupId === "g1")!.poolId = "green-a3-bare";
  const pair = multi(split).demands.filter((d) => d.groupId === "g1");
  assert.throws(() => act(split, "rank", { id: pair[0].id, targetId: pair[1].id }, demoContact), /资源池/);

  const ready = act(dropped, "negotiate");
  assert.throws(() => act(ready, "rank", { id: first.id, targetId: second.id }, demoContact), { status: 403 });
  const live = [...preview(ready).assignments.keys()].find(
    (id) => multi(ready).demands.find((d) => d.id === id)?.groupId === "g1",
  )!;
  const out = publish(ready, [live]);
  assert.equal(multi(out).demands.find((d) => d.id === live)!.groupRank, undefined);
  assert.ok(multi(out).published!.demands.every((d) => d.groupRank === undefined));
});
