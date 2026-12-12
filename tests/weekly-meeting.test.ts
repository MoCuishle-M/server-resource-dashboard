import { test } from "node:test";
import assert from "node:assert/strict";
import { Miniflare } from "miniflare";
import { readFile, readdir } from "node:fs/promises";
import { loadState, saveState } from "../lib/repository";
import { demoAdmin, demoContact } from "../lib/demo";
import { mutate, serializePublic } from "../lib/domain";
import { meetingDemo } from "../lib/meeting-demo";
import {
  meetingMulti,
  meetingRoutine,
  meetingBounds,
  meetingSlots,
  priorRoutine,
  duration,
  shiftSlots,
} from "../lib/weekly-meeting";
import { overlaps, chinaStamp } from "../lib/weekly-workspace";
import type { State, Actor } from "../lib/types";

const now = "2026-12-13T01:00:00.000Z";
const current = (s: State) => s.weeklyPlans[0];
const ws = (s: State) => current(s).v2!;
const multi = (s: State) => ws(s).sections.multi;
const act = (s: State, type: string, data: Record<string, unknown> = {}, actor: Actor = demoAdmin) =>
  mutate(s, actor, { type: "weekly.meeting." + type, planId: current(s).id, section: "multi", ...data }, now);
const publish = (s: State, ids: string[]) => act(s, "publish", { ids, reviewedRevision: s.revision });
const day = (s: State) => act(s, "publish", { section: "day", reviewedRevision: s.revision });
const preview = (s: State) => meetingMulti(s, current(s), now);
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

test("Beijing week is 14:00 to 14:00, only 16 whole slots, Sunday night ends Monday morning", () => {
  const slots = meetingSlots("2026-12-14"),
    range = meetingBounds("2026-12-14");
  assert.equal(chinaStamp(range.startAt), "2026-12-14 14:00");
  assert.equal(chinaStamp(range.endAt), "2026-12-21 14:00");
  assert.equal(slots.length, 16);
  assert.equal(
    duration(
      slots,
      slots.map((t) => t.id),
    ),
    102,
  );
  assert.equal(chinaStamp(slots.at(-1)!.endAt), "2026-12-21 09:00");
  assert.deepEqual(
    slots.filter((x) => x.id.endsWith("晚上")).map((x) => chinaStamp(x.startAt).slice(-5)),
    ["21:00", "21:00", "19:00", "21:00", "19:00", "19:00", "19:00"],
  );
  assert.deepEqual(shiftSlots(slots, ["0-晚上", "0-凌晨"], "0-凌晨", "3-凌晨"), ["3-晚上", "3-凌晨"]);
  assert.deepEqual(shiftSlots(slots, ["0-晚上", "0-凌晨"], "0-晚上", "1-凌晨"), []);
});
test("bulk submission needs only operator names, respects group ownership and hides names across groups", () => {
  const s = meetingDemo(now);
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
  const out = publish(next, [d.id]);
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
  assert.equal(m.slots[0].requested, 28);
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
test("routine protection shares eight servers among ten groups separately; a configurable different cabinet is excluded", () => {
  const s = meetingDemo(now),
    m = meetingRoutine(s, current(s), now);
  assert.equal(new Set(m.groups.flatMap((g) => g.reserved)).size, 8);
  assert.equal(new Set(m.groups.flatMap((g) => g.assigned)).size, 24);
  assert.ok(m.groups.every((g) => g.reserved.length === 1));
  const alt = act(s, "config", {
    resourceIds: current(s).resourceIds,
    reservedRacks: ["09"],
    groups: ws(s).participantGroupIds,
  });
  assert.ok([...preview(alt).assignments.values()].flat().every((id) => !id.startsWith("server-09")));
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
  assert.throws(
    () =>
      mutate(
        created,
        demoAdmin,
        { type: "request.review", id: created.requests.at(-1)!.id, approve: true, preempt: true, note: "抢占" },
        now,
      ),
    /常占柜/,
  );
});
test("either publication order leaves no overlaps and no gap outside the task", () => {
  const s = meetingDemo(now),
    id = multi(s).demands[0].id;
  for (const out of [day(publish(s, [id])), publish(day(s), [id])]) {
    const bookings = out.bookings
      .filter(
        (b) =>
          b.resourceId === out.requests.find((q) => q.weeklySection === "multi")!.resourceIds[0] && b.status === "scheduled",
      )
      .sort((a, b) => a.startAt.localeCompare(b.startAt));
    assert.equal(bookings.length, 3);
    assert.equal(bookings[0].startAt, ws(s).startAt);
    assert.equal(bookings[2].endAt, current(s).endAt);
    assert.equal(bookings[0].endAt, bookings[1].startAt);
    assert.equal(bookings[1].endAt, bookings[2].startAt);
    assert.ok(!overlaps(bookings[1], bookings[0]));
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
    meetingRoutine(created, created.weeklyPlans[1], now, { g1: 4 }).groups[0].assigned.includes(direct.resourceIds[0]),
  );
});
test("late maintenance and under-capacity never yield a partial task or oversubscribed day allocation", () => {
  const s = meetingDemo(now);
  for (const r of s.resources.filter((x) => x.rack === "计算柜02")) r.status = "maintenance";
  assert.equal(preview(s).slots[0].capacity, 16);
  assert.throws(() => day(s), /超出/);
  const high = multi(s).demands[1];
  const slot = ws(s).slots[1];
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
  const during = ws(out).slots[0];
  const next = ws(out).slots[1];
  const ids = preview(out)
    .live.get(high.id)!
    .map((b) => b.resourceId);
  assert.ok(ids.every((id) => /^server-(02|09|11)-/.test(id)));
  for (const id of new Set(ids)) {
    const owner = base.bookings.find((b) => b.resourceId === id)!;
    const bookings = out.bookings.filter((b) => b.resourceId === id && b.status === "scheduled");
    for (const slot of [during, next]) {
      const concurrent = bookings.filter((b) => overlaps(b, slot));
      assert.equal(concurrent.length, 1);
      assert.equal(concurrent[0].groupId, high.groupId);
    }
    assert.equal(bookings.find((b) => b.startAt === next.endAt)?.groupId, owner.groupId);
  }
  const guaranteed = (s: State) => s.bookings.filter((b) => b.resourceId.startsWith("server-12"));
  assert.deepEqual(guaranteed(out), guaranteed(base));
});
test("D1 reload keeps routine plus partial multi requests and rejects a stale publish", async () => {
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
    const s = meetingDemo(now),
      before = await loadState(db),
      init = day(s);
    await saveState(db, before, init);
    const reloaded = await loadState(db),
      out = publish(reloaded, [multi(s).demands[1].id]);
    await saveState(db, reloaded, out);
    assert.equal(preview(await loadState(db)).totals.get("g3")?.published, 144);
    await assert.rejects(saveState(db, reloaded, out), /数据刚刚/);
  } finally {
    await mf.dispose();
  }
});
