import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyState, mutate } from "../lib/domain";
import { rebuildWorkspaceBookings, sectionIssues } from "../lib/weekly-workspace";
import { compatibleMoveTarget, previewScheduleMoves, type ScheduleMove } from "../lib/schedule-move";
import type { Actor, State, WeeklyPlan, WorkspaceDemand, WorkspaceSection } from "../lib/types";

const now = "2026-12-13T00:00:00.000Z";
const startAt = "2026-12-14T13:00:00.000Z", endAt = "2026-12-14T16:00:00.000Z";
const admin: Actor = { userId: "admin", displayName: "管理员", email: "admin@example.test", role: "admin", groupId: "g1", employeeId: "" };
const act = (s: State, type: string, data: Record<string, unknown>) => mutate(s, admin, { type, ...data }, now);

function resources() {
  return ["02", "09", "11", "12"].reduce((s, rack, index) => act(s, "resource.save", { resource: {
    name: `柜${rack}-CPU1`, rack, ip: `192.0.2.${index + 1}`, type: "Atlas", accessMode: "bare",
    status: "available", zone: "blue", family: "A5", location: "", note: "",
  } }), emptyState());
}

function request(s: State, resourceId: string, groupId: string) {
  const pending = act(s, "request.create", { resourceIds: [resourceId], groupId, purpose: groupId, startAt, endAt, priority: "high" });
  return act(pending, "request.review", { id: pending.requests.at(-1)!.id, approve: true, note: "" });
}

test("only the actual blue cabinet prefix may differ when moving between hardware types", () => {
  const [source, target] = resources().resources;
  source.type = "蓝区-计算柜02 950DT · 8卡";
  target.type = "蓝区-计算柜09 950DT · 8卡";
  assert.ok(compatibleMoveTarget(source, target));
  assert.ok(compatibleMoveTarget(source, { ...target, type: "950DT · 8卡" }));
  for (const type of ["蓝区-计算柜09 950DT · 4卡", "蓝区-计算柜09 910B · 8卡", "蓝区-计算柜11 950DT · 8卡"]) {
    assert.equal(compatibleMoveTarget(source, { ...target, type }), false);
  }
  assert.equal(compatibleMoveTarget(source, { ...target, family: "A3" }), false);
  assert.equal(compatibleMoveTarget(source, { ...target, zone: "green" }), false);
  assert.equal(compatibleMoveTarget(source, { ...target, accessMode: "lingshu" }), false);
});

test("conflicting intermediate moves become valid when both reservations are swapped together", () => {
  let s = resources();
  const [a, b] = s.resources;
  s = request(request(s, a.id, "g1"), b.id, "g2");
  const moves = [{ bookingId: s.bookings[0].id, resourceId: b.id }, { bookingId: s.bookings[1].id, resourceId: a.id }];
  const revision = s.revision;
  assert.match(previewScheduleMoves(s, [moves[0]], now, admin).schedule!.conflicts[0], /重叠/);
  assert.throws(() => act(s, "schedule.move", { moves: [moves[0]], draftRevision: revision }), /重叠/);
  assert.throws(() => act(s, "schedule.move", { moves, draftRevision: revision - 1 }), /已更新/);
  assert.throws(() => mutate(s, { ...admin, role: "contact" }, { type: "schedule.move", moves, draftRevision: revision }, now), { status: 403 });
  const result = act(s, "schedule.move", { moves, draftRevision: revision });
  assert.deepEqual(result.bookings.map(b => [b.resourceId, b.startAt, b.endAt]), [[b.id, startAt, endAt], [a.id, startAt, endAt]]);
  assert.deepEqual(result.requests.map(r => r.resourceIds), [[b.id], [a.id]]);
  assert.deepEqual(s.bookings.map(b => b.resourceId), [a.id, b.id]);
  assert.equal(result.audits.at(-1)?.action, "批量换机");
});

test("time blocks on a target prevent even a partial batch from taking effect", () => {
  let s = resources();
  const [a, b, c] = s.resources;
  s = request(s, a.id, "g1");
  s = act(s, "resource.timeBlock.save", { resourceIds: [c.id], kind: "upgrade", label: "测试升级", startAt, endAt });
  const move = { bookingId: s.bookings[0].id, resourceId: c.id };
  assert.throws(() => act(s, "schedule.move", { moves: [move], draftRevision: s.revision }), /测试升级/);
  assert.equal(s.bookings[0].resourceId, a.id);
  const valid = act(s, "schedule.move", { moves: [{ ...move, resourceId: b.id }], draftRevision: s.revision });
  assert.equal(valid.bookings[0].resourceId, b.id);
});

function weeklyFixture(overrides: Partial<WorkspaceDemand> = {}) {
  const s = resources();
  const [a, b] = s.resources;
  const slot = { id: "monday", label: "周一晚", startAt, endAt, enabled: true, saturdayDay: false };
  const demand: WorkspaceDemand = { id: "d1", title: "周多机任务", groupId: "g1", desired: 1, negotiated: 1,
    slotIds: [slot.id], continuous: false, sameRackCount: 1, shareCount: 0, model: "", requirements: "", applicantName: "", ...overrides };
  const resourceIds = s.resources.slice(0, demand.negotiated).map(r => r.id);
  const rows = [a, b].map(resource => ({ resourceId: resource.id, specialNote: "",
    assignments: [{ groupId: "g2", purpose: "白天常态分配" }] }));
  const section = (demands: WorkspaceSection["demands"], allocations: WorkspaceSection["allocations"], rows: WorkspaceSection["rows"]): WorkspaceSection => ({
    status: "published", demands, allocations, rows, confirmations: [],
    published: { demands: structuredClone(demands), allocations: structuredClone(allocations), rows: structuredClone(rows), slots: [slot], publishedAt: now },
  });
  const plan: WeeklyPlan = { id: "week", weekStart: "2026-12-14", status: "published", resourceIds: s.resources.map(r => r.id),
    allocations: [], confirmations: [], deferred: [], createdAt: now, updatedAt: now, publishedAt: now,
    v2: { version: 2, startAt: "2026-12-13T16:00:00.000Z", slots: [slot], participantGroupIds: ["g2"], priorityNote: "",
      previousRows: [], suppressions: [], sections: { day: section([], [], rows),
        multi: section([demand], [{ demandId: demand.id, slotId: slot.id, resourceIds, locked: true }], []) } } };
  s.weeklyPlans = [plan];
  rebuildWorkspaceBookings(s, plan, now, admin);
  return s;
}

test("weekly moves update published allocations and restore routine use on the original machine", () => {
  const s = weeklyFixture();
  const [a, b] = s.resources;
  const booking = s.bookings.find(b => b.purpose === "周多机任务")!;
  const result = act(s, "schedule.move", { moves: [{ bookingId: booking.id, resourceId: b.id }], draftRevision: s.revision });
  const plan = result.weeklyPlans[0];
  const multi = plan.v2!.sections.multi;
  assert.deepEqual(multi.allocations, multi.published?.allocations);
  assert.deepEqual(multi.published?.allocations[0].resourceIds, [b.id]);
  const inSlot = (state: State) => state.bookings.filter(b => b.status === "scheduled" && b.startAt < endAt && b.endAt > startAt).map(b => [b.groupId, b.resourceId]);
  assert.deepEqual(inSlot(result).sort(), [["g1", b.id], ["g2", a.id]]);
  rebuildWorkspaceBookings(result, plan, now, admin);
  assert.deepEqual(inSlot(result).sort(), [["g1", b.id], ["g2", a.id]]);
});

function expectBlockedMove(s: State, moves: ScheduleMove[], reason: RegExp) {
  const before = structuredClone(s);
  const preview = previewScheduleMoves(s, moves, now, admin);
  assert.equal(preview.error?.status, 409);
  assert.match(preview.error.message, reason);
  assert.throws(() => act(s, "schedule.move", { moves, draftRevision: s.revision, confirmPriorityReplacement: true }),
    { status: 409, message: preview.error.message });
  assert.deepEqual(s, before);
}

test("only a confirmed admin move can replace elevated day intervals, including an ongoing booking's urgent tail", () => {
  for (const priority of ["high", "urgent"] as const) {
    let s = weeklyFixture();
    const [, target, c, d] = s.resources;
    s = request(s, c.id, "g4");
    const day = s.bookings.find(x => x.resourceId === target.id)!;
    const clock = priority === "urgent" ? "2026-12-14T04:00:00.000Z" : now;
    s = mutate(s, admin, { type: "request.changePriority", id: day.requestId, resourceIds: [target.id],
      priority, note: "保留该机", confirm: true }, clock);
    const batch = [
      { bookingId: s.bookings.find(x => x.resourceId === c.id)!.id, resourceId: d.id },
      { bookingId: s.bookings.find(x => x.purpose === "周多机任务")!.id, resourceId: target.id },
    ];
    const before = structuredClone(s);
    const preview = previewScheduleMoves(s, batch, clock, admin).schedule!;
    assert.deepEqual(preview.priorityReplacements, [{ priority, groupId: day.groupId, resourceId: target.id,
      purpose: day.purpose, startAt, endAt }]);
    assert.ok(!preview.routineChanges.some(x => x.kind === "pause"));
    const action = { type: "schedule.move", moves: batch, draftRevision: s.revision };
    for (const confirmPriorityReplacement of [undefined, false, "true"]) {
      assert.throws(() => mutate(s, admin, { ...action, confirmPriorityReplacement }, clock), { status: 409, message: /确认替换/ });
    }
    const confirmed = { ...action, confirmPriorityReplacement: true };
    assert.throws(() => mutate(s, { ...admin, role: "contact" }, confirmed, clock), { status: 403 });
    assert.throws(() => mutate(s, admin, { ...confirmed, draftRevision: s.revision - 1 }, clock), { status: 409, message: /已更新/ });
    assert.deepEqual(s, before);
    const result = mutate(s, admin, confirmed, clock);
    assert.match(result.audits.at(-1)!.summary, priority === "urgent" ? /已确认替换.*紧急 1 段/ : /已确认替换高优 1 段/);
    const retained = result.bookings.filter(x => x.requestId === day.requestId && x.priority === priority && x.status === "scheduled");
    assert.deepEqual(retained.map(x => [x.startAt, x.endAt]), [[day.startAt > clock ? day.startAt : clock, startAt], [endAt, day.endAt]]);
    assert.deepEqual(batch.map(move => result.bookings.find(x => x.id === move.bookingId)?.resourceId), [d.id, target.id]);
  }
});

test("elevated day reservations adjacent to the requested interval do not block a move", () => {
  let s = weeklyFixture();
  const target = s.resources[1];
  const day = s.bookings.find(x => x.resourceId === target.id)!;
  const selection = { id: day.requestId, resourceIds: [target.id] };
  s = act(s, "request.cancelPartial", { ...selection, startAt, endAt, note: "让出晚间时段" });
  s = act(s, "request.changePriority", { ...selection, priority: "urgent", confirm: true, note: "保留其余时段" });
  const moves = [{ bookingId: s.bookings.find(x => x.purpose === "周多机任务")!.id, resourceId: target.id }];
  const result = act(s, "schedule.move", { moves, draftRevision: s.revision });
  assert.deepEqual(result.bookings.filter(x => x.requestId === day.requestId), s.bookings.filter(x => x.requestId === day.requestId));
  assert.equal(result.bookings.find(x => x.id === moves[0].bookingId)?.resourceId, target.id);
});

test("a reassigned multi booking must agree with the published demand before moving or checking exclusions", () => {
  let s = weeklyFixture();
  const [source, target, free] = s.resources;
  const day = s.bookings.find(x => x.resourceId === target.id)!;
  const task = s.bookings.find(x => x.purpose === "周多机任务")!;
  const selection = { id: day.requestId, resourceIds: [target.id] };
  s = act(s, "request.reassign", { ...selection, groupId: "g1", purpose: day.purpose });
  s = act(s, "request.cancelPartial", { ...selection, startAt, endAt, note: "取消原组的晚间时段" });
  const original = { id: task.requestId, resourceIds: [source.id], purpose: task.purpose };
  s = act(s, "request.reassign", { ...original, groupId: "g3" });
  const excludedMove = [{ bookingId: task.id, resourceId: target.id }];
  const freeMove = [{ bookingId: task.id, resourceId: free.id }];
  expectBlockedMove(s, excludedMove, /使用组.*周计划/);
  expectBlockedMove(s, freeMove, /使用组.*周计划/);
  s = act(s, "request.reassign", { ...original, groupId: "g1" });
  expectBlockedMove(s, excludedMove, /已从此组周计划取消/);
  const result = act(s, "schedule.move", { moves: freeMove, draftRevision: s.revision });
  rebuildWorkspaceBookings(result, result.weeklyPlans[0], now, admin);
  const active = result.bookings.filter(x => x.resourceId === free.id && x.status === "scheduled");
  assert.deepEqual(active.map(x => [x.groupId, x.startAt, x.endAt]), [["g1", startAt, endAt]]);
});

test("a missing published demand cannot leave a moved booking without a rebuild source", () => {
  const s = weeklyFixture();
  const task = s.bookings.find(x => x.purpose === "周多机任务")!;
  s.weeklyPlans[0].v2!.sections.multi.published!.demands = [];
  expectBlockedMove(s, [{ bookingId: task.id, resourceId: s.resources[1].id }], /周计划/);
});

test("review shows exact routine intervals and the audit captures all changed bookings, including split rows", () => {
  const s = weeklyFixture();
  const [a, b] = s.resources;
  const task = s.bookings.find(x => x.purpose === "周多机任务")!;
  const routine = s.bookings.find(x => x.resourceId === b.id)!;
  const moves = [{ bookingId: task.id, resourceId: b.id }];
  const preview = previewScheduleMoves(s, moves, now, admin).schedule!;
  const interval = { startAt, endAt, groupId: "g2", purpose: "白天常态分配" };
  assert.deepEqual(preview.routineChanges, [
    { ...interval, kind: "pause", resourceId: b.id },
    { ...interval, kind: "restore", resourceId: a.id },
  ]);
  const result = act(s, "schedule.move", { moves, draftRevision: s.revision });
  const audit = result.audits.at(-1)!;
  assert.match(audit.summary, /调整 1 条.*暂停 1 段、恢复 1 段/);
  assert.deepEqual(JSON.parse(audit.before), [routine, task]);
  const after = result.bookings.filter(x => x.id === task.id || x.id === routine.id || x.parentId === routine.id
    || (x.resourceId === a.id && x.groupId === "g2" && x.startAt === startAt));
  assert.equal(after.length, 4);
  assert.deepEqual(JSON.parse(audit.after), after);
  assert.deepEqual(new Set(audit.entityId.split(",")), new Set(after.map(x => x.id)));
  assert.equal(after.find(x => x.id === routine.id)?.endAt, startAt);
  assert.equal(after.find(x => x.parentId === routine.id)?.startAt, endAt);
});

test("review excludes suppressed routine periods and records a fully displaced booking as cancelled", () => {
  const s = weeklyFixture();
  const [a, b] = s.resources;
  const middle = "2026-12-14T14:00:00.000Z";
  const plan = s.weeklyPlans[0];
  plan.v2!.suppressions.push(
    { resourceId: a.id, groupId: "g2", startAt, endAt: middle },
    { resourceId: b.id, groupId: "g2", startAt: plan.v2!.startAt, endAt: middle },
    { resourceId: b.id, groupId: "g2", startAt: endAt, endAt: "2026-12-21T00:00:00.000Z" },
  );
  rebuildWorkspaceBookings(s, plan, now, admin);
  const task = s.bookings.find(x => x.status === "scheduled" && x.purpose === "周多机任务")!;
  const moves = [{ bookingId: task.id, resourceId: b.id }];
  const preview = previewScheduleMoves(s, moves, now, admin).schedule!;
  assert.deepEqual(preview.routineChanges.map(c => [c.kind, c.startAt, c.endAt]), [
    ["pause", middle, endAt], ["restore", middle, endAt],
  ]);
  const result = act(s, "schedule.move", { moves, draftRevision: s.revision });
  const after: State["bookings"] = JSON.parse(result.audits.at(-1)!.after);
  assert.ok(after.some(x => x.resourceId === b.id && x.groupId === "g2" && x.status === "cancelled"));
});

test("moves and weekly publication both cap the same-rack minimum at the negotiated quantity", () => {
  const s = weeklyFixture({ desired: 8, negotiated: 1, sameRackCount: 8 });
  const task = s.bookings.find(x => x.purpose === "周多机任务")!;
  const moves = [{ bookingId: task.id, resourceId: s.resources[1].id }];
  const result = act(s, "schedule.move", { moves, draftRevision: s.revision });
  assert.deepEqual(sectionIssues(result, result.weeklyPlans[0], "multi"), []);
});

test("normalized cabinet names match within a room but not across rooms during weekly moves", () => {
  const s = weeklyFixture({ desired: 2, negotiated: 2, sameRackCount: 2 });
  const [a, b, c] = s.resources;
  a.rack = "A02";
  b.rack = c.rack = "计算柜02";
  a.location = b.location = "A";
  c.location = "B";
  const task = s.bookings.find(x => x.purpose === "周多机任务" && x.resourceId === b.id)!;
  const moves = [{ bookingId: task.id, resourceId: c.id }];
  assert.deepEqual(sectionIssues(s, s.weeklyPlans[0], "multi"), []);
  assert.throws(() => act(s, "schedule.move", { moves, draftRevision: s.revision }), /同柜机器数不足/);
  c.location = "A";
  const result = act(s, "schedule.move", { moves, draftRevision: s.revision });
  assert.deepEqual(sectionIssues(result, result.weeklyPlans[0], "multi"), []);
});
