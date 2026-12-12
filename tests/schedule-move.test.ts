import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyState, mutate } from "../lib/domain";
import { rebuildWorkspaceBookings, sectionIssues } from "../lib/weekly-workspace";
import { previewScheduleMoves } from "../lib/schedule-move";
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

test("matching rack numbers in different rooms cannot satisfy a weekly same-rack requirement", () => {
  const s = weeklyFixture({ desired: 2, negotiated: 2, sameRackCount: 2 });
  const [a, b, c] = s.resources;
  b.rack = c.rack = a.rack;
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
