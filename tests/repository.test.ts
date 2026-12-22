import { test } from "node:test";
import assert from "node:assert/strict";
import { legacyPendingRequest } from "./legacy-request";
import { readFile, readdir } from "node:fs/promises";
import { Miniflare } from "miniflare";
import { loadState, saveState } from "../lib/repository";
import { mutate } from "../lib/domain";
import type { Actor } from "../lib/types";
const admin: Actor = {
  userId: "a",
  email: "a@test",
  displayName: "管理员",
  role: "admin",
  groupId: "",
  employeeId: "",
};
const now = "2026-10-20T00:00:00.000Z";
const resource = {
  name: "s1",
  ip: "192.0.2.1",
  type: "910B",
  accessMode: "bare",
  status: "available",
  location: "",
  note: "",
};
test("D1 persists timed markers and releases with elapsed history intact", async () => {
  const mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("ok")}}', compatibilityDate: "2026-05-15", d1Databases: ["DB"] });
  try {
    const db = (await mf.getD1Database("DB")) as unknown as D1Database;
    const sql = (await Promise.all((await readdir("drizzle")).filter(name => name.endsWith(".sql")).sort().map(name => readFile(`drizzle/${name}`, "utf8")))).join("\n--> statement-breakpoint\n");
    await db.batch(sql.split("--> statement-breakpoint").filter(x => x.trim()).map(x => db.prepare(x)));
    const initial = await loadState(db);
    let s = mutate(initial, admin, { type: "resource.save", resource }, now);
    s = mutate(s, admin, { type: "resource.timeBlock.save", resourceIds: [s.resources[0].id], kind: "upgrade", label: "CANN升级", startAt: now, endAt: "2026-10-20T03:00:00.000Z" }, now);
    await saveState(db, initial, s);
    const loaded = await loadState(db);
    assert.deepEqual(loaded.resources[0].timeBlocks, s.resources[0].timeBlocks);
    const released = mutate(loaded, admin, { type: "resource.timeBlock.cancel", resourceId: loaded.resources[0].id, id: loaded.resources[0].timeBlocks![0].id, note: "升级完成" }, "2026-10-20T01:00:00.000Z");
    await saveState(db, loaded, released);
    const final = await loadState(db);
    assert.equal(final.resources[0].timeBlocks![0].endAt, "2026-10-20T01:00:00.000Z");
    assert.equal(final.audits.at(-1)!.action, "解除服务器时段标记");
    await assert.rejects(saveState(db, loaded, released), /数据刚刚发生变化/);
    assert.deepEqual(await loadState(db), final);
  } finally { await mf.dispose(); }
});
test("D1 clears contact data on revoke and repairs legacy snapshots on read", async () => {
  const mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("ok")}}', compatibilityDate: "2026-05-15", d1Databases: ["DB"] });
  try {
    const db = (await mf.getD1Database("DB")) as unknown as D1Database;
    const sql = (await Promise.all((await readdir("drizzle")).filter(n => n.endsWith(".sql")).sort().map(n => readFile(`drizzle/${n}`, "utf8")))).join("\n--> statement-breakpoint\n");
    await db.batch(sql.split("--> statement-breakpoint").filter(x => x.trim()).map(x => db.prepare(x)));
    const initial = await loadState(db);
    const member: Actor = { ...admin, userId: "contact", role: "member" };
    let s = mutate(initial, member, { type: "account.apply", groupId: "g1", employeeId: "123", displayName: "接口人" }, now);
    s = mutate(s, admin, { type: "account.review", id: s.accounts[0].id, approve: true }, now);
    await saveState(db, initial, s);
    const before = await loadState(db);
    const revoked = mutate(before, admin, { type: "account.revoke", id: before.accounts[0].id }, now);
    await saveState(db, before, revoked);
    const raw = await db.prepare("SELECT payload FROM groups WHERE id='g1'").first<{ payload: string }>();
    assert.equal(JSON.parse(raw!.payload).contactName, "");
    assert.equal(JSON.parse(raw!.payload).employeeId, "");
    await db.prepare("UPDATE groups SET payload=? WHERE id='g1'").bind(JSON.stringify(before.groups[0])).run();
    const repaired = await loadState(db);
    assert.equal(repaired.groups[0].contactName, "");
    assert.equal(repaired.groups[0].employeeId, "");
    assert.equal(repaired.accounts[0].status, "rejected");
    const corrected = mutate(repaired, admin, { type: "account.update", id: repaired.accounts[0].id, groupId: "g2", employeeId: "456", displayName: "更正接口人" }, now);
    await saveState(db, repaired, corrected);
    const pendingRestore = await loadState(db);
    assert.equal(pendingRestore.accounts[0].status, "rejected");
    assert.equal(pendingRestore.accounts[0].groupId, "g2");
    const restored = mutate(pendingRestore, admin, { type: "account.restore", id: pendingRestore.accounts[0].id }, now);
    await saveState(db, pendingRestore, restored);
    const final = await loadState(db);
    assert.equal(final.accounts[0].status, "approved");
    assert.equal(final.groups[1].contactName, "更正接口人");
    assert.equal(final.groups[1].employeeId, "456");
  } finally { await mf.dispose(); }
});

test("real D1 persistence, atomic rollback and concurrent writers", async () => {
  const mf = new Miniflare({
    modules: true,
    script: 'export default {fetch(){return new Response("ok")}}',
    compatibilityDate: "2026-05-15",
    d1Databases: ["DB"],
  });
  try {
    const db = (await mf.getD1Database("DB")) as unknown as D1Database;
    const sql = (await Promise.all((await readdir("drizzle")).filter(name => name.endsWith(".sql")).sort()
      .map(name => readFile(`drizzle/${name}`, "utf8")))).join("\n--> statement-breakpoint\n");
    await db.batch(
      sql
        .split("--> statement-breakpoint")
        .filter((x) => x.trim())
        .map((x) => db.prepare(x)),
    );
    const initial = await loadState(db);
    assert.equal(initial.revision, 0);
    assert.equal(initial.groups.length, 11);
    const first = mutate(
      initial,
      admin,
      { type: "resource.save", resource },
      now,
    );
    await saveState(db, initial, first);
    const loaded = await loadState(db);
    assert.deepEqual(loaded, first);
    const a = mutate(
      loaded,
      admin,
      {
        type: "resource.save",
        resource: { ...resource, name: "s2", ip: "192.0.2.2" },
      },
      now,
    );
    const b = mutate(
      loaded,
      admin,
      {
        type: "resource.save",
        resource: { ...resource, name: "s3", ip: "192.0.2.3" },
      },
      now,
    );
    const result = await Promise.allSettled([
      saveState(db, loaded, a),
      saveState(db, loaded, b),
    ]);
    assert.equal(result.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(result.filter((r) => r.status === "rejected").length, 1);
    const after = await loadState(db);
    assert.equal(after.revision, 2);
    assert.equal(after.resources.length, 2);
    assert.equal(after.audits.length, 2);
    await assert.rejects(saveState(db, initial, first), /数据刚刚发生变化/);
    assert.deepEqual(await loadState(db), after);
    const guards = await db
      .prepare("SELECT COUNT(*) AS count FROM guards")
      .first<{ count: number }>();
    assert.equal(guards?.count, 0);
    // Two conflicting approvals from the same snapshot cannot both commit.
    let planned = mutate(
      after,
      { ...admin, role: "contact", groupId: "g1" },
      {
        type: "request.create",
        resourceIds: [after.resources[0].id],
        startAt: "2026-10-20T01:00:00.000Z",
        endAt: "2026-10-20T04:00:00.000Z",
        purpose: "任务A",
        priority: "high",
      },
      now,
    );
    await saveState(db, after, planned);
    let next = mutate(
      planned,
      { ...admin, role: "contact", groupId: "g2" },
      {
        type: "request.create",
        resourceIds: [after.resources[0].id],
        startAt: "2026-10-20T02:00:00.000Z",
        endAt: "2026-10-20T05:00:00.000Z",
        purpose: "任务B",
        priority: "high",
      },
      now,
    );
    await saveState(db, planned, next);
    const approved = next.requests.map((r) =>
      mutate(
        next,
        admin,
        { type: "request.review", id: r.id, approve: true, note: "" },
        now,
      ),
    );
    const concurrent = await Promise.allSettled(
      approved.map((a) => saveState(db, next, a)),
    );
    assert.equal(concurrent.filter((r) => r.status === "fulfilled").length, 1);
    const final = await loadState(db);
    assert.equal(final.bookings.length, 1);
    assert.equal(
      final.requests.filter((r) => r.status === "pending").length,
      1,
    );
    const published = mutate(final, admin, { type: "site.settings", announcement: "D1持久化公告", authorSignature: "测试作者" }, now);
    await saveState(db, final, published);
    const invited = mutate(published, admin, { type: "admin.invite", email: "next@example.test" }, now);
    await saveState(db, published, invited);
    assert.deepEqual(await loadState(db), { ...invited,
      audits: [...invited.audits].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)),
    });
    const staleSettings = mutate(final, admin, { type: "site.settings", announcement: "不应写入" }, now);
    await assert.rejects(saveState(db, final, staleSettings), /数据刚刚发生变化/);
    assert.equal((await loadState(db)).settings.announcement, "D1持久化公告");
    const booking = invited.bookings[0];
    const partial = mutate(invited, admin, {
      type: "request.cancelPartial", id: booking.requestId, resourceIds: [booking.resourceId],
      startAt: new Date(Date.parse(booking.startAt) + 30 * 60000).toISOString(),
      endAt: new Date(Date.parse(booking.startAt) + 60 * 60000).toISOString(),
      note: "D1部分取消验证",
    }, now);
    await saveState(db, invited, partial);
    const persisted = await loadState(db);
    assert.equal(persisted.revision, partial.revision);
    assert.deepEqual([...persisted.bookings].sort((a, b) => a.id.localeCompare(b.id)), [...partial.bookings].sort((a, b) => a.id.localeCompare(b.id)));
    assert.equal(persisted.bookings.filter(b => b.status === "scheduled").length, 2);
    assert.equal(persisted.audits.filter(a => a.action === "取消部分时段").length, 1);
    const staleCancel = mutate(invited, admin, { type: "request.cancel", id: booking.requestId }, now);
    await assert.rejects(saveState(db, invited, staleCancel), /数据刚刚发生变化/);
    assert.deepEqual(await loadState(db), persisted);
    const privateResource = mutate(persisted, admin, {
      type: "resource.bulkUpdate", ids: [persisted.resources[1].id], changes: { status: "unavailable", hidden: true },
    }, now);
    await saveState(db, persisted, privateResource);
    const privateLoaded = await loadState(db);
    assert.equal(privateLoaded.resources.find(r => r.id === persisted.resources[1].id)?.status, "unavailable");
    assert.equal(privateLoaded.resources.find(r => r.id === persisted.resources[1].id)?.hidden, true);
    const stalePublic = mutate(persisted, admin, { type: "resource.bulkUpdate", ids: [persisted.resources[1].id], changes: { hidden: false } }, now);
    await assert.rejects(saveState(db, persisted, stalePublic), /数据刚刚发生变化/);
    assert.deepEqual(await loadState(db), privateLoaded);
    // A split allocation, its booking links and audit must persist in one revision.
    let allocation = await loadState(db);
    const restored = mutate(allocation, admin, { type: "resource.bulkUpdate", ids: allocation.resources.map(r => r.id), changes: { status: "available" } }, now);
    await saveState(db, allocation, restored);
    allocation = await loadState(db);
    for (const action of [
      { type: "request.create", resourceIds: allocation.resources.map(r => r.id), groupId: "g1", purpose: "整批预留",
        priority: "high", startAt: "2026-10-21T01:00:00.000Z", endAt: "2026-10-21T04:00:00.000Z" },
      { type: "request.review", approve: true, note: "整批批准" },
    ]) {
      const saved = mutate(allocation, admin, { ...action, ...(action.type === "request.review" ? { id: allocation.requests.at(-1)!.id } : {}) }, now);
      await saveState(db, allocation, saved);
      allocation = await loadState(db);
    }
    const reassigned = mutate(allocation, admin, { type: "request.reassign", id: allocation.requests.at(-1)!.id,
      resourceIds: [allocation.resources[0].id], groupId: "g11", purpose: "平台使用事项" }, now);
    await saveState(db, allocation, reassigned);
    const allocationPersisted = await loadState(db);
    assert.deepEqual(allocationPersisted, { ...reassigned, audits: [...reassigned.audits].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)) });
    const child = allocationPersisted.requests.find(r => r.purpose === "平台使用事项")!;
    assert(child.sourceRequestId);
    assert.equal(allocationPersisted.bookings.find(b => b.requestId === child.id)!.groupId, "g11");
    const staleAllocation = mutate(allocation, admin, { type: "request.reassign", id: allocation.requests.at(-1)!.id,
      resourceIds: allocation.resources.map(r => r.id), groupId: "g3", purpose: "过期修改" }, now);
    await assert.rejects(saveState(db, allocation, staleAllocation), /数据刚刚发生变化/);
    assert.deepEqual(await loadState(db), allocationPersisted);
    const renewalEnd = "2026-10-21T05:00:00.000Z";
    const pendingRenewal = mutate(allocationPersisted, { ...admin, role: "contact", groupId: "g11" },
      { type: "request.extend", id: child.id, endAt: renewalEnd, note: "D1续期测试" }, now);
    await saveState(db, allocationPersisted, pendingRenewal);
    let renewalState = await loadState(db);
    const renewal = renewalState.requests.find(r => r.id === child.id)!.pendingExtension!;
    assert.equal(renewal.endAt, renewalEnd);
    assert.equal(renewalState.requests.find(r => r.id === child.id)!.endAt, child.endAt);
    const broken = mutate(renewalState, admin, { type: "resource.fault", id: child.resourceIds[0], description: "D1硬盘故障" }, now);
    await saveState(db, renewalState, broken);
    renewalState = await loadState(db);
    assert.equal(renewalState.resources.find(r => r.id === child.resourceIds[0])!.faultDescription, "D1硬盘故障");
    const renewalAction = { type: "request.reviewExtension", id: child.id, extensionId: renewal.id, approve: true };
    assert.throws(() => mutate(renewalState, admin, renewalAction, now), /无法续期/);
    const recovered = mutate(renewalState, admin, { type: "resource.recover", id: child.resourceIds[0] }, now);
    await saveState(db, renewalState, recovered);
    renewalState = await loadState(db);
    const renewalApproved = mutate(renewalState, admin, renewalAction, now);
    await saveState(db, renewalState, renewalApproved);
    renewalState = await loadState(db);
    assert.equal(renewalState.requests.find(r => r.id === child.id)!.endAt, renewalEnd);
    assert(!renewalState.requests.find(r => r.id === child.id)!.pendingExtension);
    assert.equal(renewalState.bookings.find(b => b.requestId === child.id)!.endAt, renewalEnd);
  } finally {
    await mf.dispose();
  }
});

test("legacy resource payloads default to exclusive; shared bookings persist for multiple groups", async () => {
  const mf = new Miniflare({
    modules: true,
    script: 'export default {fetch(){return new Response("ok")}}',
    compatibilityDate: "2026-05-15",
    d1Databases: ["DB"],
  });
  try {
    const db = (await mf.getD1Database("DB")) as unknown as D1Database;
    const sql = await readFile("drizzle/0000_rainy_serpent_society.sql", "utf8");
    await db.batch(
      sql
        .split("--> statement-breakpoint")
        .filter((x) => x.trim())
        .map((x) => db.prepare(x)),
    );
    await db
      .prepare("INSERT INTO resources(id,payload) VALUES(?,?)")
      .bind(
        "legacy",
        JSON.stringify({
          ...resource,
          id: "legacy",
          deleted: false,
          createdAt: now,
          updatedAt: now,
        }),
      )
      .run();
    const upgrade = (await Promise.all((await readdir("drizzle"))
      .filter(name => name.endsWith(".sql") && !name.startsWith("0000_")).sort()
      .map(name => readFile(`drizzle/${name}`, "utf8")))).join("\n--> statement-breakpoint\n");
    await db.batch(upgrade.split("--> statement-breakpoint").filter(x => x.trim()).map(x => db.prepare(x)));
    let s = await loadState(db);
    assert.equal(s.resources[0].sharingMode, "exclusive");
    let next = mutate(
      s,
      admin,
      {
        type: "resource.save",
        id: "legacy",
        resource: { ...resource, sharingMode: "shared" },
      },
      now,
    );
    await saveState(db, s, next);
    s = await loadState(db);
    for (const groupId of ["g1", "g2"]) {
      next = legacyPendingRequest(
        s,
        admin,
        {
          type: "request.create",
          groupId,
          resourceIds: ["legacy"],
          startAt: "2026-10-20T01:00:00.000Z",
          endAt: "2026-10-20T04:00:00.000Z",
          purpose: groupId + "共享测试",
          priority: "normal",
        },
        now,
      );
      await saveState(db, s, next);
      s = await loadState(db);
      next = mutate(
        s,
        admin,
        {
          type: "request.review",
          id: s.requests.at(-1)!.id,
          approve: true,
          note: "",
        },
        now,
      );
      await saveState(db, s, next);
      s = await loadState(db);
    }
    assert.equal(s.bookings.filter((b) => b.status === "scheduled").length, 2);
    assert.equal(s.resources[0].sharingMode, "shared");
    assert.deepEqual(
      s.bookings.map((b) => b.groupId),
      ["g1", "g2"],
    );
    await db.prepare("INSERT INTO resources(id,payload) VALUES(?,?)").bind("legacy-platform", JSON.stringify({
      ...resource, id: "legacy-platform", name: "旧灵枢资源", ip: "192.0.2.77", accessMode: "lingshu",
      deleted: false, createdAt: now, updatedAt: now,
    })).run();
    await db.prepare("DELETE FROM groups WHERE id='g11'").run();
    s = await loadState(db);
    assert.equal(s.groups.length, 11);
    assert.equal(s.groups.find(g => g.id === "g11")!.name, "灵枢平台");
    assert.equal(s.resources.find(r => r.id === "legacy-platform")!.lingshuStatus, "platform");
    next = mutate(s, admin, { type: "group.save", id: "g11", name: "灵枢平台", contactName: "平台接口人", employeeId: "L001" }, now);
    await saveState(db, s, next);
    s = await loadState(db);
    assert.equal(s.groups.find(g => g.id === "g11")!.contactName, "平台接口人");
    next = legacyPendingRequest(s, admin, { type: "request.create", groupId: "g11", resourceIds: ["legacy"],
      startAt: "2026-10-20T01:00:00.000Z", endAt: "2026-10-20T04:00:00.000Z", purpose: "平台共享排期", priority: "normal" }, now);
    await saveState(db, s, next);
    s = await loadState(db);
    next = mutate(s, admin, { type: "request.review", id: s.requests.at(-1)!.id, approve: true }, now);
    await saveState(db, s, next);
    assert((await loadState(db)).bookings.some(b => b.groupId === "g11"));
  } finally {
    await mf.dispose();
  }
});

test("D1 loads an audit history larger than a single RPC response", async () => {
  const mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("ok")}}', compatibilityDate: "2026-05-15", d1Databases: ["DB"] });
  try {
    const db = (await mf.getD1Database("DB")) as unknown as D1Database;
    const sql = (await Promise.all((await readdir("drizzle")).filter(name => name.endsWith(".sql")).sort().map(name => readFile(`drizzle/${name}`, "utf8")))).join("\n--> statement-breakpoint\n");
    await db.batch(sql.split("--> statement-breakpoint").filter(x => x.trim()).map(x => db.prepare(x)));
    const insert = db.prepare(`
      INSERT INTO audits(id, payload)
      SELECT printf('audit-%03d', value), json_object(
        'id', printf('audit-%03d', value), 'at', ?, 'after', hex(zeroblob(262144)),
        'entityType', CASE WHEN value = 0 THEN 'account' ELSE 'resource' END
      )
      FROM json_each(?)
    `);
    const ids = Array.from({ length: 66 }, (_, i) => i);
    await insert.bind(now, JSON.stringify(ids)).run();

    const loaded = await loadState(db);
    assert.deepEqual(loaded.audits.map(audit => audit.id), ids.map(id => `audit-${String(id).padStart(3, "0")}`));
    assert.equal(loaded.audits.at(-1)?.after.length, 524288);

    const summary = await loadState(db, () => "summary");
    assert.deepEqual(summary.audits.map(audit => audit.id), loaded.audits.slice(1).map(audit => audit.id));
    assert(summary.audits.every(audit => !Object.hasOwn(audit, "after")));
    assert.deepEqual((await loadState(db, () => "none")).audits, []);
  } finally { await mf.dispose(); }
});
