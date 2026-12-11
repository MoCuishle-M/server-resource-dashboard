import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyState, mutate } from "../lib/domain";
import { rebuildWorkspaceBookings } from "../lib/weekly-workspace";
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

function weeklyFixture() {
  const s = resources();
  const [a, b] = s.resources;
  const slot = { id: "monday", label: "周一晚", startAt, endAt, enabled: true, saturdayDay: false };
  const demand: WorkspaceDemand = { id: "d1", title: "周多机任务", groupId: "g1", desired: 1, negotiated: 1,
    slotIds: [slot.id], continuous: false, sameRackCount: 1, shareCount: 0, model: "", requirements: "", applicantName: "" };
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
        multi: section([demand], [{ demandId: demand.id, slotId: slot.id, resourceIds: [a.id], locked: true }], []) } } };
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
