import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { Miniflare } from "miniflare";
import { activeBookings, emptyState, mutate, serializePublic } from "../lib/domain";
import { loadState, saveState } from "../lib/repository";
import { ordinarySummaryRange } from "../lib/schedule";
import { authorizeServerSchedule, saveServerScheduleReceipts, serverScheduleProjection, weeklyHostStatus } from "../lib/server-schedule-sync";
import { makeWeeklyDemandWorkbook, makeWeeklyExcelWorkbook, readWeeklyExcelWorkbook } from "../lib/weekly-excel-file";
import { currentWeeklyWindowRules, parseWeeklyExcelTime, rackKey, validateWeeklyExcel, weeklyDayCapacity, weeklyDayShareCount, weeklyExcelRange, weeklyPoolOf, weeklyWindows } from "../lib/weekly-excel-plan";
import type { Actor, Booking, Resource, UsageRequest, WeeklyExcelRow, WeeklyPoolId } from "../lib/types";
import { intakeSlots, validateIntakeWorkbook } from "../lib/weekly-intake";
import { routineAssignment, routinePlanRange } from "../lib/routine-assignment";

const now = "2030-01-01T02:00:00.000Z", week = "2030-01-07";
const admin: Actor = { role: "admin", userId: "admin", groupId: "", displayName: "管理员", email: "admin@example.test", employeeId: "" };
const contact = (groupId: string): Actor => ({ ...admin, role: "contact", userId: groupId, groupId });
const pools = ["blue-a5", "green-a5", "green-a3-bare", "green-a3-lingshu"] as const;

test("intake uses the reference Beijing windows with Thursday night and Sunday early morning assigned to the correct day", () => {
  const blue = intakeSlots(week, true), green = intakeSlots(week, false);
  assert.equal(blue.length, 23);
  assert.equal(green.length, 16);
  assert.equal(blue.find(s => s.id === "2-19")?.startAt, "2030-01-09T11:00:00.000Z");
  assert.equal(blue.find(s => s.id === "3-21")?.startAt, "2030-01-10T13:00:00.000Z");
  assert.equal(blue.find(s => s.id === "5-14")?.endAt, "2030-01-12T11:00:00.000Z");
  assert.equal(green.find(s => s.id === "5-14"), undefined);
  assert.equal(green.at(-1)?.id, "6-24");
  assert.equal(green.at(-1)?.endAt, "2030-01-14T01:00:00.000Z");
});

test("intake keeps concurrent demands separate and publishes official multi-machine overrides without cutting two-group routine use", async () => {
  let s = fixture().state();
  s.weeklyPlans = [];
  const run = (type: string, fields = {}, actor = admin, at = now) => {
    s = mutate(s, actor, { type: `weekly.v3.${type}`, planId: s.weeklyPlans[0]?.id, ...fields }, at);
  };
  run("create", { weekStart: week, workflow: "intake" });
  for (const setup of [
    { poolId: "blue-a5", kind: "day", resources: ["r-0-0"] },
    { poolId: "blue-a5", kind: "multi", resources: ["r-0-0", "r-0-2"], cards: { "r-0-0": 8, "r-0-2": 16 } },
    { poolId: "green-a3-bare", kind: "multi", resources: ["r-2-0"], cards: { "r-2-0": 8 } },
    { poolId: "green-a3-lingshu", kind: "multi", resources: ["r-3-0"], cards: { "r-3-0": 8 } },
  ]) run("intakeSetup", { setup });
  assert.throws(() => run("intakeSetup", { setup: { poolId: "green-a5", kind: "multi", resources: [] } }), /排期类别/);
  for (const groupId of ["g1", "g2"]) {
    run("demand", { demand: { kind: "day", poolId: "blue-a5", quantity: 2, purpose: "常态开发" } }, contact(groupId));
    const demandId = s.weeklyPlans[0].v3!.demands.at(-1)?.id;
    assert.throws(() => run("review", { demandId, actual: 1 }, contact(groupId)), /管理员/);
    run("review", { demandId, actual: 1 });
  }
  const demand = (poolId: string, purpose: string, slotIds: string[]) => ({
    demand: { kind: "multi", poolId, user: "测试用户", purpose, quantity: 8, slotIds, timing: "可选连续两个时段" },
  });
  assert.throws(() => run("demand", demand("green-a3-bare", "午间非法诉求", ["0-12"]), contact("g3")), /有效的多机时段/);
  run("demand", demand("blue-a5", "优先任务", ["0-21", "0-24"]), contact("g3"));
  run("demand", demand("blue-a5", "第二任务", ["0-21"]), contact("g3"));
  run("demand", demand("green-a3-bare", "裸机任务", ["0-24"]), contact("g2"));
  run("demand", demand("green-a3-lingshu", "灵枢任务", ["6-24"]), contact("g2"));
  const [a, b, prioritized, other, bare, platform] = s.weeklyPlans[0].v3!.demands;
  run("review", { demandId: prioritized.id, priority: true });
  assert.throws(() => run("syncSummary"), /使用排期/);
  run("close");
  const p = s.weeklyPlans[0];
  const book = await makeWeeklyExcelWorkbook(s, p, now);
  const sheet = book.getWorksheet("蓝区A5多机排期诉求")!;
  assert.match(sheet.getCell("C4").text, /优先任务/);
  assert.doesNotMatch(sheet.getCell("C4").text, /第二任务/);
  assert.match(sheet.getCell("C5").text, /第二任务/);
  const highlight = sheet.getCell("C4").fill;
  assert.equal(highlight.type === "pattern" && highlight.fgColor?.argb, "FFFFE2AA");
  function row(d: typeof a, resourceId: string, startAt = "", endAt = ""): WeeklyExcelRow {
    return { kind: d.kind === "day" ? "regular" : "multi", demandId: d.id, resourceId, groupId: d.groupId, startAt, endAt };
  }
  const rows = [
    row(a, "r-0-0"), row(b, "r-0-0"),
    row(prioritized, "r-0-0", "2030-01-07 23:00", "2030-01-08 01:00"),
    row(other, "r-0-2", "2030-01-07 21:00", "2030-01-07 23:00"),
    row(bare, "r-2-0", "2030-01-08 00:00", "2030-01-08 02:00"),
    row(platform, "r-3-0", "2030-01-14 00:00", "2030-01-14 02:00"),
  ];
  const collision = row(other, "r-0-0", "2030-01-07 23:00", "2030-01-08 00:00");
  assert.match(validateIntakeWorkbook(s, p, [...rows, collision], now).issues.join(), /多机时段重叠/);
  const details = book.getWorksheet("分配明细")!;
  for (const row of rows) details.addRow([row.kind === "regular" ? "常态" : "多机", row.resourceId, row.groupId, row.demandId, row.startAt, row.endAt]);
  const workbook = await readWeeklyExcelWorkbook(await book.xlsx.writeBuffer());
  run("import", { workbook });
  assert.equal(s.bookings.length, 0);
  run("publish", { draftId: s.weeklyPlans[0].v3!.draft!.id });
  const groups = (at: string) => activeBookings(s, at).filter(b => b.resourceId === "r-0-0").map(b => b.groupId).sort();
  assert.deepEqual(groups("2030-01-07T14:59:59.999Z"), ["g1", "g2"]);
  assert.deepEqual(groups("2030-01-07T15:00:00.000Z"), ["g3"]);
  assert.deepEqual(groups("2030-01-07T17:00:00.000Z"), ["g1", "g2"]);
  assert.equal(serializePublic(s, admin, now, true).weeklyPlans[0].v3?.summary, undefined);
  run("syncSummary");
  assert.equal(serializePublic(s, contact("g1"), now, true).weeklyPlans[0].v3?.summary?.multi.length, 4);
  assert.equal(serializePublic(s, { ...admin, role: "visitor" }, now, true).weeklyPlans[0].v3?.summary, undefined);
  const booking = s.bookings.find(b => b.weeklyUse === "multi" && b.resourceId === "r-0-0")!;
  assert.equal(serverScheduleProjection(s, [booking.resourceId], now).bookings.find(b => b.id === booking.id)?.weeklyUse, "multi");
  s = mutate(s, admin, { type: "request.cancel", id: booking.requestId }, "2030-01-07T14:00:00.000Z");
  assert.deepEqual(groups("2030-01-07T15:00:00.000Z"), ["g1", "g2"]);
  assert.equal(serializePublic(s, contact("g1"), now, true).weeklyPlans[0].v3?.summary?.multi.length, 3);
});

test("Blue A5 intake keeps all-day machines out of day quantities and multi bookings", async () => {
  let s = fixture().state();
  s.weeklyPlans = [];
  const allDay = "r-0-0", flexible = "r-0-1";
  s.resources.find(r => r.id === flexible)!.rack = s.resources.find(r => r.id === allDay)!.rack;
  const run = (type: string, fields = {}, actor = admin) => {
    s = mutate(s, actor, { type: `weekly.v3.${type}`, planId: s.weeklyPlans[0]?.id, ...fields }, now);
  };
  run("create", { weekStart: week, workflow: "intake" });
  const setup = { allDay: [allDay], flexible: [flexible], cards: { [flexible]: 8 }, assignments: [{ resourceId: allDay, groupId: "g1" }] };
  assert.throws(() => run("intakeBlueSetup", { setup: { ...setup, flexible: [allDay] } }), /只能设置一种/);
  assert.throws(() => run("intakeBlueSetup", { setup: { ...setup, assignments: [] } }), /全天常态使用组/);
  run("intakeBlueSetup", { setup });
  run("demand", { demand: { kind: "day", poolId: "blue-a5", quantity: 1, purpose: "白天开发" } }, contact("g2"));
  run("demand", { demand: { kind: "multi", poolId: "blue-a5", quantity: 8, user: "测试人", purpose: "夜间任务", slotIds: ["0-21"] } }, contact("g3"));
  const [day, multi] = s.weeklyPlans[0].v3!.demands;
  run("review", { demandId: day.id, actual: 1 });
  run("close");
  const p = s.weeklyPlans[0];
  const book = await makeWeeklyExcelWorkbook(s, p, now);
  assert.equal(book.getWorksheet("分配明细")!.getCell("B2").value, allDay);
  const dayRow: WeeklyExcelRow = { kind: "regular", resourceId: flexible, groupId: day.groupId, demandId: day.id, startAt: "", endAt: "" };
  const multiRow: WeeklyExcelRow = { kind: "multi", resourceId: flexible, groupId: multi.groupId, demandId: multi.id,
    startAt: "2030-01-07 21:00", endAt: "2030-01-07 23:00" };
  const fixed = p.v3!.regular;
  assert.match(validateIntakeWorkbook(s, p, [dayRow, multiRow], now).issues.join(), /缺少已配置的全天常态分配/);
  assert.match(validateIntakeWorkbook(s, p, [...fixed, dayRow, { ...multiRow, resourceId: allDay }], now).issues.join(), /未参与该类排期/);
  assert.deepEqual(validateIntakeWorkbook(s, p, [...fixed, multiRow], now).gaps.map(g => g.id), [day.id]);
  const rows = [...fixed, dayRow, multiRow];
  assert.deepEqual(validateIntakeWorkbook(s, p, rows, now).issues, []);
  run("import", { workbook: { planId: p.id, inputVersion: p.v3!.inputVersion, windowRulesVersion: currentWeeklyWindowRules, rows, decisions: [] } });
  run("publish", { draftId: s.weeklyPlans[0].v3!.draft!.id });
  const { startAt, endAt } = weeklyExcelRange(week);
  assert.deepEqual(s.bookings.filter(b => b.resourceId === allDay).map(b => [b.startAt, b.endAt]), [[startAt, endAt]]);
  assert.deepEqual(activeBookings(s, "2030-01-07T13:00:00.000Z").filter(b => b.resourceId === flexible).map(b => b.groupId), ["g3"]);
});

test("new Monday lunch can override the preceding Excel week's routine without changing its 14:00 handover", () => {
  const legacy = fixture();
  legacy.run("close");
  const previous = legacy.plan();
  legacy.run("import", { workbook: {
    planId: previous.id, inputVersion: previous.v3!.inputVersion, windowRulesVersion: currentWeeklyWindowRules,
    decisions: [], rows: previous.v3!.regular,
  } });
  legacy.run("publish", { draftId: legacy.plan().v3!.draft!.id });
  let s = legacy.state();
  const at = "2030-01-13T12:00:00.000Z", nextWeek = "2030-01-14";
  const run = (type: string, fields = {}, actor = admin) => {
    const planId = s.weeklyPlans.find(p => p.weekStart === nextWeek)?.id;
    s = mutate(s, actor, { type: `weekly.v3.${type}`, planId, ...fields }, at);
  };
  run("create", { weekStart: nextWeek, workflow: "intake" });
  run("intakeSetup", { setup: { poolId: "blue-a5", kind: "day", resources: ["r-0-0"] } });
  run("intakeSetup", { setup: { poolId: "blue-a5", kind: "multi", resources: ["r-0-0"], cards: { "r-0-0": 8 } } });
  run("demand", { demand: { kind: "day", poolId: "blue-a5", quantity: 1, purpose: "本周常态" } }, contact("g2"));
  run("demand", { demand: {
    kind: "multi", poolId: "blue-a5", user: "使用人", quantity: 8, purpose: "周一午间", slotIds: ["0-12"],
  } }, contact("g3"));
  const p = s.weeklyPlans.find(p => p.weekStart === nextWeek)!;
  const [routine, task] = p.v3!.demands;
  run("review", { demandId: routine.id, actual: 1 });
  run("close");
  run("import", { workbook: {
    planId: p.id, inputVersion: s.weeklyPlans.find(row => row.id === p.id)!.v3!.inputVersion,
    windowRulesVersion: currentWeeklyWindowRules, decisions: [], rows: [
      { kind: "regular", resourceId: "r-0-0", groupId: routine.groupId, demandId: routine.id, startAt: "", endAt: "" },
      { kind: "multi", resourceId: "r-0-0", groupId: task.groupId, demandId: task.id, startAt: "2030-01-14 12:00", endAt: "2030-01-14 13:00" },
    ],
  } });
  run("publish", { draftId: s.weeklyPlans.find(row => row.id === p.id)!.v3!.draft!.id });
  const use = (clock: string) => activeBookings(s, `2030-01-14T${clock}:00.000Z`).filter(b => b.resourceId === "r-0-0").map(b => b.groupId);
  assert.deepEqual(use("03:59"), ["g1"]);
  assert.deepEqual(use("04:00"), ["g3"]);
  assert.deepEqual(use("05:00"), ["g1"]);
  assert.deepEqual(use("06:00"), ["g2"]);
});

function fixture() {
  let state = emptyState();
  const specs = [
    ["blue", "A5", "bare"], ["green", "A5", "bare"], ["green", "A3", "bare"], ["green", "A3", "lingshu"], ["blue", "A3", "bare"],
  ] as const;
  const machines = specs.map(([zone, family, accessMode], index) => ["常态", "研发", "多机"].map((rack, n): Resource => ({
    id: `r-${index}-${n}`, name: `${zone} ${family} ${accessMode} ${rack}`, ip: `192.0.2.${index * 3 + n + 1}`,
    type: n === 2 ? "16卡" : "8卡", zone, family, accessMode, rack, location: "示例机房",
    status: "available", sharingMode: n === 1 ? "shared" : "exclusive", note: "", deleted: false, createdAt: now, updatedAt: now,
  })));
  state.resources = machines.flat();
  const run = (type: string, fields = {}, actor = admin, play = now) => {
    state = mutate(state, actor, { type: `weekly.v3.${type}`, planId: state.weeklyPlans[0]?.id, ...fields }, play);
  };
  const plan = () => state.weeklyPlans[0];
  const w = () => plan().v3!;
  function config(id: WeeklyPoolId, index: number, inherit = false) {
    const [regular, ...flexible] = machines[index];
    return { poolId: id, regularRack: rackKey(regular), flexibleRacks: flexible.map(rackKey), cards: { [flexible[0].id]: 8, [flexible[1].id]: 16 },
      inherit, assignments: [{ resourceId: regular.id, groupId: "g1" }], windows: [{ startAt: "2030-01-09 12:00", endAt: "2030-01-09 14:00" }] };
  }
  run("create", { weekStart: week });
  for (const [i, id] of pools.entries()) run("setup", { setup: config(id, i) });
  return { state: () => state, run, plan, w, config, machines };
}

function submitRequests(f: ReturnType<typeof fixture>) {
  for (const [groupId, purpose] of [["g1", "开发一组"], ["g2", "开发二组"]]) {
    f.run("demand", { demand: { poolId: "blue-a5", kind: "day", groupId: "g9", quantity: 2, purpose } }, contact(groupId));
  }
  f.run("demand", { demand: { poolId: "green-a3-lingshu", kind: "multi", quantity: 24, purpose: "夜间训练", user: "测试人", timing: "周一晚到周二早，连续跑完" } }, contact("g2"));
  const [day, other, multi] = f.w().demands;
  for (const demand of [day, other]) f.run("review", { demandId: demand.id, actual: 1, share: true });
  f.run("review", { demandId: multi.id, priority: true });
  f.run("close");
  return { day, other, multi };
}

test("a cleared published Excel routine can be assigned again from the timeline", () => {
  const f = fixture();
  f.run("close");
  f.run("import", { workbook: {
    planId: f.plan().id, inputVersion: f.w().inputVersion, windowRulesVersion: currentWeeklyWindowRules,
    decisions: [], rows: f.w().regular,
  } });
  f.run("publish", { draftId: f.w().draft!.id });
  const resourceId = f.machines[0][0].id;
  const range = weeklyExcelRange(week);
  const handover = "2030-01-07T08:00:00.000Z", reassignedAt = "2030-01-07T09:00:00.000Z";
  const action = { type: "routine.assign", resourceId, planId: f.plan().id, range };
  const cleared = mutate(f.state(), admin, { ...action, groupIds: [] }, handover);
  const plan = cleared.weeklyPlans[0];
  assert.ok(routinePlanRange(plan, resourceId, range, reassignedAt));
  assert.deepEqual(routineAssignment(cleared, resourceId, range, reassignedAt)?.groupIds, []);
  const changed = mutate(cleared, admin, { ...action, groupIds: ["g2"] }, reassignedAt);
  const owners = (at: string) => changed.bookings.filter(b => b.resourceId === resourceId &&
    ["released", "scheduled"].includes(b.status) && b.startAt <= at && at < b.endAt).map(b => b.groupId);
  assert.deepEqual(owners("2030-01-07T07:00:00.000Z"), ["g1"]);
  assert.deepEqual(owners(handover), []);
  assert.deepEqual(owners(reassignedAt), ["g2"]);
  assert.deepEqual(owners(range.endAt), []);
});

test("four pools and Monday 14:00 handoff; v3 setup and requests are permission-scoped", () => {
  const f = fixture(), r = weeklyExcelRange(week);
  assert.equal(r.collectionAt, "2030-01-07T01:00:00.000Z");
  assert.equal(r.startAt, "2030-01-07T06:00:00.000Z");
  assert.equal(r.endAt, "2030-01-14T06:00:00.000Z");
  assert.deepEqual(ordinarySummaryRange({ startAt: r.collectionAt, endAt: r.endAt }, "2030-01-07T05:59:59Z", 14), { startAt: r.collectionAt, endAt: r.startAt });
  assert.equal(ordinarySummaryRange({ startAt: r.collectionAt, endAt: r.endAt }, r.startAt, 14).startAt, r.startAt);
  assert.deepEqual(f.machines.map(([m]) => weeklyPoolOf(m)), [...pools, undefined]);
  assert.throws(() => f.run("setup", { setup: f.config("green-a3-lingshu", 2) }), /不属于/);
  assert.throws(() => f.run("setup", { setup: f.config("blue-a5", 4) }), /不属于/);
  assert.throws(() => f.run("setup", { setup: f.config("blue-a5", 0) }, contact("g1")), /管理员/);
  assert.ok(weeklyWindows(f.plan(), f.w().pools["blue-a5"]!, "multi").some(win => win.startAt === "2030-01-09T04:00:00.000Z"));
  const { day } = submitRequests(f);
  assert.equal(day.groupId, "g1");
  const view = serializePublic(f.state(), contact("g1"), now, true);
  assert.deepEqual(view.weeklyPlans[0].v3?.demands.map(d => d.id), [day.id]);
  assert.equal(serializePublic(f.state(), { ...admin, role: "visitor" }, now, true).weeklyPlans.length, 0);
});

test("approved contacts can edit only their own weekly demands while collecting", () => {
  const f = fixture(), own = contact("g1");
  const demand = { poolId: "green-a5", kind: "day", quantity: 2, purpose: "本组诉求" };
  const member: Actor = { ...own, role: "member", groupId: "" };
  assert.throws(() => f.run("demand", { demand }, member), /只有组接口人/);
  f.run("demand", { demand }, own);
  const id = f.w().demands[0].id;
  const edited = { ...demand, id, quantity: 3 };
  assert.throws(() => f.run("demand", { demand: edited }, contact("g2")), /不能修改其他组/);
  f.run("demand", { demand: edited }, own);
  assert.equal(serializePublic(f.state(), own, now, true).weeklyPlans[0].v3?.demands[0].quantity, 3);
  assert.equal(serializePublic(f.state(), member, now, true).weeklyPlans.length, 0);
  assert.throws(() => f.run("close", {}, own), /只有管理员/);
  f.run("review", { demandId: id, actual: 2, share: false });
  f.run("close");
  assert.throws(() => f.run("demand", { demand: edited }, own), /重新开放需求收集/);
});

test("daytime negotiation caps concurrent sharing and publishes mixed exclusive and shared bookings", async () => {
  const f = fixture();
  const [first, second] = f.machines[0].slice(1);
  f.state().resources.find(r => r.id === second.id)!.sharingMode = "shared";
  for (const groupId of ["g1", "g2", "g3"]) {
    f.run("demand", { demand: { poolId: "blue-a5", kind: "day", groupId, quantity: 3, purpose: groupId } });
  }
  const [a, b, c] = f.w().demands;
  const review = (demandId: string, actual: number, shareCount: number) => f.run("review", { demandId, actual, shareCount });
  assert.throws(() => review(a.id, 2, 3), /共用台数/);
  assert.throws(() => review(a.id, 2, 0.5), /共用台数/);
  review(a.id, 2, 1);
  review(b.id, 1, 1);
  assert.deepEqual(weeklyDayCapacity(f.state(), f.plan(), "blue-a5", now), {
    machines: 2, available: 2, requested: 9, negotiated: 3, requestedOver: 7, negotiatedOver: 1, pending: 1,
  });
  const external: Booking = { id: "day-blocker", requestId: "outside", groupId: "g4", resourceId: second.id,
    startAt: "2030-01-07T06:00:00.000Z", endAt: "2030-01-07T07:00:00.000Z", purpose: "外部预约",
    priority: "normal", status: "scheduled", parentId: "", createdAt: now, updatedAt: now };
  f.state().bookings.push(external);
  assert.equal(weeklyDayCapacity(f.state(), f.plan(), "blue-a5", now).available, 1);
  f.state().bookings.pop();
  review(c.id, 1, 1);
  f.run("close");
  assert.equal(weeklyDayShareCount({ ...a, actual: 2, share: true }), 2);
  const wb = await makeWeeklyExcelWorkbook(f.state(), f.plan(), now);
  assert.equal(wb.getWorksheet("白天排期")!.getCell("N4").value, 1);
  const row = (demand: typeof a, resourceId: string, startAt = "", endAt = ""): WeeklyExcelRow => ({
    kind: "day", resourceId, demandId: demand.id, groupId: demand.groupId, startAt, endAt,
  });
  const fullA = [row(a, first.id), row(a, second.id)];
  const start = "2030-01-07 14:00", split = "2030-01-07 16:00", end = "2030-01-07 18:00";
  const common = [...f.w().regular, ...fullA, row(b, first.id, start, split)];
  const invalid = [...common, row(c, second.id, start, end)];
  assert.match(validateWeeklyExcel(f.state(), f.plan(), invalid, now).issues.join(), /共用 2 台，超过协商上限 1 台/);
  const valid = [...common, row(c, second.id, split, end)];
  const result = validateWeeklyExcel(f.state(), f.plan(), valid, now);
  assert.deepEqual(result.issues, []);
  const workbook = { planId: f.plan().id, inputVersion: f.w().inputVersion, windowRulesVersion: currentWeeklyWindowRules,
    rows: valid, decisions: result.gaps.map(g => ({ demandId: g.id, reason: "部分时段可安排" })) };
  f.run("import", { workbook });
  f.run("publish", { draftId: f.w().draft!.id });
  const at = parseWeeklyExcelTime(start), midpoint = parseWeeklyExcelTime(split), finish = parseWeeklyExcelTime(end);
  const published = f.state().requests.filter(r => r.weeklyDemandId === a.id);
  const owner = (machine: string, time: string) => published.find(r => r.resourceIds.includes(machine) && r.startAt <= time && time < r.endAt);
  assert.equal(owner(first.id, at)!.weeklyExclusive, undefined);
  assert.equal(owner(second.id, at)?.weeklyExclusive, true);
  assert.equal(owner(first.id, midpoint)?.weeklyExclusive, true);
  assert.equal(owner(second.id, midpoint)!.weeklyExclusive, undefined);
  assert.equal(owner(first.id, finish)!.weeklyExclusive, undefined);
  assert.equal(owner(second.id, finish)?.weeklyExclusive, true);
});

test("the demand export separates resource pools and groups multi-machine details by requested start date", async () => {
  const f = fixture();
  const { multi } = submitRequests(f);
  const base = f.plan();
  const p = { ...base, v3: { ...f.w(), demands: [
    ...f.w().demands,
    { ...multi, id: "same-day", quantity: 8, priority: false, purpose: "回归", timing: "2030-01-07 12:00" },
    { ...multi, id: "other-day", groupId: "g1", purpose: "推理", timing: "1月9日 19:00" },
    { ...multi, id: "flexible", purpose: "兼容测试", timing: "周四或周五晚上均可" },
    { ...multi, id: "next-monday", purpose: "跨周验证", timing: "下周一早上" },
    { ...multi, id: "blue-multi", poolId: "blue-a5" as const, quantity: 16, purpose: "蓝区多机", timing: "周一晚上" },
  ] } };
  const book = await makeWeeklyDemandWorkbook(f.state(), p);
  assert.deepEqual(book.worksheets.map(sh => sh.name), [
    "白天需求", "多机需求-蓝区 A5", "多机需求-绿区 A5", "多机需求-绿区 A3 裸机", "多机需求-绿区 A3 灵枢",
  ]);
  assert.equal(book.getWorksheet("白天需求")!.getCell("C3").value, 2);
  const blue = book.getWorksheet("多机需求-蓝区 A5")!;
  assert.match(blue.getCell("B3").text, /16 卡.*\n周一晚上\n蓝区多机/);
  assert.doesNotMatch(blue.getCell("B3").text, /夜间训练/);
  assert.equal(blue.getRow(2).getCell(9).value, "时间待定 / 灵活");
  assert.equal(book.getWorksheet("多机需求-绿区 A5")!.getCell("A3").value, "暂无多机需求");
  const matrix = book.getWorksheet("多机需求-绿区 A3 灵枢")!;
  const heading = matrix.getRow(2);
  assert.equal(heading.getCell(2).value, "01-07 周一");
  assert.equal(heading.getCell(9).value, "01-14 周一");
  const g1 = f.state().groups.find(g => g.id === "g1")!.name;
  const g2 = f.state().groups.find(g => g.id === "g2")!.name;
  const first = matrix.getColumn(1).values.findIndex(value => value === g1);
  const second = matrix.getColumn(1).values.findIndex(value => value === g2);
  assert.equal(matrix.actualRowCount, 4);
  assert.match(matrix.getCell(first, 4).text, /24 卡.*\n1月9日 19:00\n推理/);
  assert.match(matrix.getCell(second, 2).text, /【优先满足】24 卡.*\n周一晚到周二早，连续跑完\n夜间训练\n\n【普通】8 卡.*\n2030-01-07 12:00\n回归/);
  assert.doesNotMatch(matrix.getCell(second, 2).text, /蓝区多机/);
  assert.match(matrix.getCell(second, 9).text, /跨周验证/);
  assert.match(matrix.getCell(second, 10).text, /周四或周五晚上均可/);
});

test("Monday lunch belongs to the incoming week while regular assignments hand over at 14:00", () => {
  const f = fixture(), p = f.plan(), pool = { extraWindows: [] };
  const time = parseWeeklyExcelTime;
  const open = weeklyWindows(p, pool, "multi");
  const contains = (start: string, end: string) => open.some(w => w.startAt === time(start) && w.endAt === time(end));
  for (const day of ["07", "08", "09", "10", "11"]) assert.ok(contains(`2030-01-${day} 12:00`, `2030-01-${day} 14:00`));
  assert.ok(!contains("2030-01-14 12:00", "2030-01-14 14:00"));
  assert.ok(!contains("2030-01-12 12:00", "2030-01-12 14:00"));
  assert.ok(contains("2030-01-12 19:00", "2030-01-13 09:00"));
  assert.ok(contains("2030-01-13 09:00", "2030-01-14 09:00"));
  assert.ok(!weeklyWindows(p, pool, "day").some(w => w.startAt <= time("2030-01-13 12:00") && w.endAt > time("2030-01-13 12:00")));
  assert.equal(weeklyWindows(p, pool, "day").at(-1)?.endAt, time("2030-01-14 12:00"));
  assert.equal(weeklyWindows(p, pool, "regular")[0].endAt, time("2030-01-14 14:00"));
  const oldExtra = { extraWindows: [{ startAt: time("2030-01-14 12:00"), endAt: time("2030-01-14 14:00") }] };
  assert.deepEqual(weeklyWindows(p, oldExtra, "multi"), open);
  const old = structuredClone(p);
  old.v3!.published = { draftId: "old", publishedAt: now, hosts: [] };
  assert.equal(weeklyWindows(old, pool, "multi").length, 7);
  assert.ok(weeklyWindows(old, pool, "multi").some(w => w.startAt === time("2030-01-13 19:00")));
  old.v3!.published.windowRulesVersion = 2;
  assert.ok(weeklyWindows(old, pool, "multi").some(w => w.startAt === time("2030-01-14 12:00")));
  assert.ok(!weeklyWindows(old, pool, "multi").some(w => w.startAt === time("2030-01-07 12:00")));

  const { multi } = submitRequests(f);
  const rows = (startAt: string, endAt: string): WeeklyExcelRow[] => [
    ...f.w().regular,
    ...f.machines[3].slice(1).map(r => ({ kind: "multi" as const, resourceId: r.id, groupId: multi.groupId, demandId: multi.id, startAt, endAt })),
  ];
  assert.deepEqual(validateWeeklyExcel(f.state(), f.plan(), rows("2030-01-13 09:00", "2030-01-14 09:00"), now).issues, []);
  assert.deepEqual(validateWeeklyExcel(f.state(), f.plan(), rows("2030-01-12 23:00", "2030-01-13 10:00"), now).issues, []);
  assert.deepEqual(validateWeeklyExcel(f.state(), f.plan(), rows("2030-01-07 12:00", "2030-01-07 14:00"), now).issues, []);
  assert.match(validateWeeklyExcel(f.state(), f.plan(), rows("2030-01-14 12:00", "2030-01-14 14:00"), now).issues.join(), /超出/);
  assert.match(validateWeeklyExcel(f.state(), f.plan(), rows("2030-01-12 12:00", "2030-01-12 14:00"), now).issues.join(), /超出/);
});

test("Excel round trip, stale file, shared day, overnight capacity, conflict at commit, D1 and host receipts", async () => {
  const f = fixture(), { day, other, multi } = submitRequests(f);
  const p = f.plan(), w = f.w();
  const wb = await makeWeeklyExcelWorkbook(f.state(), p, now);
  assert.deepEqual(wb.worksheets.slice(0, 5).map(sh => sh.name), [
    "白天排期", "多机排期-蓝区 A5", "多机排期-绿区 A5", "多机排期-绿区 A3 裸机", "多机排期-绿区 A3 灵枢",
  ]);
  assert.ok(wb.getWorksheet("多机排期-绿区 A3 灵枢")!.getColumn(1).values.includes(multi.id));
  assert.ok(!wb.getWorksheet("多机排期-蓝区 A5")!.getColumn(1).values.includes(multi.id));
  assert.equal(wb.getWorksheet("白天排期")!.getCell("A1").fill?.type, "pattern");
  const sheet = wb.getWorksheet("分配明细")!;
  const shared = f.machines[0][1].id;
  sheet.addRows([["白天", shared, day.groupId, day.id], ["白天", shared, other.groupId, other.id]]);
  sheet.addRows(f.machines[3].slice(1).map(r => ["多机", r.id, multi.groupId, multi.id, new Date("2030-01-07T21:00:00Z"), "2030-01-08 09:00"]));
  const bytes = await wb.xlsx.writeBuffer();
  const workbook = await readWeeklyExcelWorkbook(Uint8Array.from(new Uint8Array(bytes)).buffer);
  assert.equal(workbook.rows.at(-1)?.startAt, "2030-01-07 21:00");
  assert.throws(() => f.run("import", { workbook: { ...workbook, inputVersion: 1 } }), /过期/);
  assert.throws(() => f.run("import", { workbook: { ...workbook, planId: "another" } }), /不匹配/);
  assert.throws(() => f.run("import", { workbook: { ...workbook, windowRulesVersion: undefined } }), /多机开放时段已更新/);
  assert.match(validateWeeklyExcel(f.state(), p, workbook.rows.slice(0, -1), now).issues.join(), /只有 8 卡/);
  const invalid = [...workbook.rows, { ...workbook.rows.at(-1)!, startAt: "2030-01-07 12:00" }];
  assert.match(validateWeeklyExcel(f.state(), p, invalid, now).issues.join(), /超出/);
  assert.match(validateWeeklyExcel(f.state(), p, [...workbook.rows, workbook.rows.at(-1)!], now).issues.join(), /重复占用/);
  const noShare = structuredClone(p);
  const legacyDemand = noShare.v3!.demands.find(d => d.id === day.id)!;
  delete legacyDemand.shareCount;
  legacyDemand.share = true;
  assert.deepEqual(validateWeeklyExcel(f.state(), noShare, workbook.rows, now).issues, []);
  legacyDemand.share = false;
  assert.match(validateWeeklyExcel(f.state(), noShare, workbook.rows, now).issues.join(), /未获准共用/);
  assert.deepEqual(validateWeeklyExcel(f.state(), p, workbook.rows, now).issues, []);
  f.run("import", { workbook });
  const draftId = f.w().draft!.id;
  const oldDraft = structuredClone(f.state());
  delete oldDraft.weeklyPlans[0].v3!.draft!.windowRulesVersion;
  assert.throws(() => mutate(oldDraft, admin, { type: "weekly.v3.publish", planId: p.id, draftId }, now), /多机开放时段已更新/);
  const conflict: Booking = { id: "new-booking", requestId: "external-request", groupId: "g3", resourceId: shared, priority: "normal", status: "scheduled",
    startAt: "2030-01-07T06:00:00.000Z", endAt: "2030-01-07T07:00:00.000Z", purpose: "刚批准", parentId: "", createdAt: now, updatedAt: now };
  f.state().bookings.push(conflict);
  assert.throws(() => f.run("publish", { draftId }), /有预约/);
  assert.equal(f.w().published, undefined);
  f.state().bookings.pop();
  f.run("publish", { draftId });
  assert.equal(f.w().published?.hosts.length, 7);
  assert.ok(f.state().bookings.every(b => b.startAt >= weeklyExcelRange(week).startAt));
  const count = f.state().bookings.length;
  f.run("publish", { draftId });
  assert.equal(f.state().bookings.length, count);
  assert.ok(count > 16);
  const visitor = serializePublic(f.state(), { ...admin, role: "visitor" }, now, true);
  assert.equal(visitor.weeklyPlans[0].v3?.demands.length, 0);
  assert.ok(visitor.bookings.some(b => b.purpose === "夜间训练"));

  const next = "2030-01-14";
  f.run("create", { weekStart: next });
  const nextPlan = f.state().weeklyPlans.find(q => q.weekStart === next)!;
  f.run("setup", { planId: nextPlan.id, setup: { ...f.config("blue-a5", 0, true), windows: [], assignments: [] } });
  assert.equal(f.state().weeklyPlans.find(q => q.id === nextPlan.id)!.v3!.regular[0].groupId, "g1");

  const mf = new Miniflare({ modules: true, script: "export default {fetch(){return new Response('ok')}}", compatibilityDate: "2026-05-15", d1Databases: ["DB"] });
  try {
    const db = await mf.getD1Database("DB") as unknown as D1Database;
    const migrations = (await readdir("drizzle")).filter(n => n.endsWith(".sql")).sort();
    const sql = (await Promise.all(migrations.map(n => readFile(`drizzle/${n}`, "utf8")))).join("\n--> statement-breakpoint\n");
    await db.batch(sql.split("--> statement-breakpoint").filter(x => x.trim()).map(x => db.prepare(x)));
    const databaseState = structuredClone(f.state());
    const historical = Array.from({ length: 36 }, (_, i) => ({
      ...conflict, id: `legacy-${i}`, status: "cancelled" as const,
    }));
    databaseState.bookings.push(...historical);
    await saveState(db, await loadState(db), databaseState);
    const loaded = await loadState(db);
    const persistedPlan = loaded.weeklyPlans.find(q => q.id === p.id)!;
    assert.deepEqual(persistedPlan.v3?.published, f.w().published);
    const targets = [f.machines[3][1].id, f.machines[3][2].id, shared];
    const projected = serverScheduleProjection(loaded, targets, now);
    assert.equal(projected.published.length, 1);
    assert.deepEqual(projected.resources.map(r => r.id).sort(), [...targets].sort());
    const request = loaded.requests.find(r => r.weeklySection === "multi")!;
    const after = mutate(loaded, admin, { type: "request.cancelPartial", id: request.id, resourceIds: [targets[0]], startAt: request.startAt, endAt: request.endAt, note: "后续临时释放" }, now);
    assert.equal(serverScheduleProjection(after, targets, now).bookings.some(b => b.resourceId === targets[0] && b.requestId === request.id), false);
    const checkedAt = "2030-01-01T02:05:00.000Z", receipt = { planId: p.id, draftId };
    await saveServerScheduleReceipts(db, loaded, { checkedAt, receipts: [
      { ...receipt, resourceId: targets[0], state: "success" }, { ...receipt, resourceId: targets[1], state: "failed" },
      { ...receipt, resourceId: shared, state: "unconfigured" }, { ...receipt, resourceId: "unexpected", state: "success" },
    ] }, checkedAt);
    const status = () => weeklyHostStatus(db, loaded, persistedPlan);
    assert.deepEqual((await status()).hosts.filter(h => targets.includes(h.id)).map(h => h.state).sort(), ["failed", "success", "unconfigured"]);
    assert.ok((await status()).hosts.some(h => h.state === "pending"));
    await saveServerScheduleReceipts(db, loaded, { checkedAt, receipts: [{ ...receipt, resourceId: targets[1], state: "success" }] }, checkedAt);
    await saveServerScheduleReceipts(db, loaded, { checkedAt: now, receipts: [{ ...receipt, resourceId: targets[1], state: "failed" }] }, checkedAt);
    assert.equal((await status()).hosts.find(h => h.id === targets[1])?.state, "success");
    assert.equal(loaded.bookings.length, count + historical.length);
  } finally { await mf.dispose(); }
});

test("configured openings replace defaults, including an empty list", () => {
  const f = fixture();
  const onlyLunch = { startAt: "2030-01-08 12:00", endAt: "2030-01-08 14:00" };
  f.run("setup", { setup: { ...f.config("blue-a5", 0), multiWindows: [onlyLunch] } });
  assert.deepEqual(weeklyWindows(f.plan(), f.w().pools["blue-a5"]!, "multi"), [{
    startAt: parseWeeklyExcelTime(onlyLunch.startAt), endAt: parseWeeklyExcelTime(onlyLunch.endAt),
  }]);
  f.run("setup", { setup: { ...f.config("blue-a5", 0), multiWindows: [] } });
  assert.deepEqual(weeklyWindows(f.plan(), f.w().pools["blue-a5"]!, "multi"), []);
});

test("approved weekly coverage can be inherited for a shared bare rack and does not create duplicate bookings", () => {
  const f = fixture(), resourceId = f.machines[2][0].id;
  f.state().resources.find(r => r.id === resourceId)!.sharingMode = "shared";
  const startAt = "2029-12-25T06:00:00.000Z", endAt = "2030-01-15T07:00:00.000Z";
  for (const groupId of ["g1", "g2"]) {
    const q: UsageRequest = { id: `monthly-${groupId}`, groupId, resourceIds: [resourceId], startAt, endAt,
      purpose: "月度常态", priority: "normal", status: "approved", applicantId: "admin", applicantName: "管理员",
      createdAt: startAt, reviewedAt: startAt, reviewer: "管理员", reviewNote: "" };
    f.state().requests.push(q);
    f.state().bookings.push({ id: `booking-${groupId}`, requestId: q.id, resourceId, groupId, startAt, endAt,
      purpose: q.purpose, priority: q.priority, status: "scheduled", parentId: "", createdAt: startAt, updatedAt: startAt });
  }
  f.run("setup", { setup: { ...f.config("green-a3-bare", 2, true), assignments: [] } });
  assert.deepEqual(f.w().regular.filter(r => r.resourceId === resourceId).map(r => r.groupId), ["g1", "g2"]);
  f.run("close");
  const rows = f.w().regular;
  assert.deepEqual(validateWeeklyExcel(f.state(), f.plan(), rows, now).issues, []);
  const missingGroup = rows.filter(r => r.resourceId !== resourceId || r.groupId !== "g2");
  assert.match(validateWeeklyExcel(f.state(), f.plan(), missingGroup, now).issues.join(), /有预约/);
  f.run("import", { workbook: { planId: f.plan().id, inputVersion: f.w().inputVersion,
    windowRulesVersion: currentWeeklyWindowRules, rows, decisions: [] } });
  f.run("publish", { draftId: f.w().draft!.id });
  assert.equal(f.state().bookings.filter(b => b.resourceId === resourceId).length, 2);
  assert.ok(f.w().published?.hosts.includes(resourceId));
});

test("unassigned demands require dispositions and workbook import refuses formulas", async () => {
  const f = fixture();
  submitRequests(f);
  const p = f.plan();
  const rows = p.v3!.regular;
  const workbook = { planId: p.id, inputVersion: p.v3!.inputVersion, windowRulesVersion: currentWeeklyWindowRules,
    rows, decisions: [] as { demandId: string; reason: string }[] };
  f.run("import", { workbook });
  assert.throws(() => f.run("publish", { draftId: f.w().draft!.id }), /处置说明/);
  const validation = validateWeeklyExcel(f.state(), p, rows, now);
  workbook.decisions = validation.gaps.map(g => ({ demandId: g.id, reason: "本周容量不足，延后" }));
  f.run("import", { workbook });
  f.run("publish", { draftId: f.w().draft!.id });
  const book = await makeWeeklyExcelWorkbook(f.state(), f.plan(), now);
  const metadata = book.getWorksheet("排期版本")!;
  metadata.getCell("A4").value = null;
  const oldBytes = await book.xlsx.writeBuffer();
  await assert.rejects(readWeeklyExcelWorkbook(Uint8Array.from(new Uint8Array(oldBytes)).buffer), /多机开放时段已更新/);
  metadata.getCell("A4").value = currentWeeklyWindowRules;
  book.getWorksheet("分配明细")!.getCell("B2").value = { formula: '"r-0-0"' };
  const bytes = await book.xlsx.writeBuffer();
  await assert.rejects(readWeeklyExcelWorkbook(Uint8Array.from(new Uint8Array(bytes)).buffer), /直接填写值/);
  const token = "x".repeat(40);
  await authorizeServerSchedule(new Request("https://example.test", { headers: { authorization: `Bearer ${token}` } }), token);
  await assert.rejects(authorizeServerSchedule(new Request("https://example.test"), token), /认证失败/);
});
