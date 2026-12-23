import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { Miniflare } from "miniflare";
import { analyzeUsage, isBlueRack04, minuteMs, usageRange, type NpuDay } from "../lib/npu-usage";
import { routineUsageBooking } from "../lib/npu-usage-scope";
import { authorizeCollector, readCollectorPayload, readUsage, saveUsage } from "../lib/npu-storage";
import type { Actor, Booking, Group, Resource } from "../lib/types";

const day = "2026-11-10";
const midnight = Date.parse(`${day}T00:00:00+08:00`);
const at = (minute: number) => new Date(midnight + minute * minuteMs).toISOString();
const now = Date.parse(at(600));
const resource: Resource = {
  id: "r1", name: "示例服务器", ip: "192.0.2.1", type: "NPU", accessMode: "bare",
  sharingMode: "shared", zone: "blue", location: "", note: "", status: "available",
  deleted: false, createdAt: at(0), updatedAt: at(0),
};
const groups: Group[] = ["a", "b", "c"].map(id => ({ id, name: id, contactName: "", employeeId: "" }));
const admin: Actor = { userId: "admin", email: "admin@example.test", displayName: "管理员", role: "admin", groupId: "", employeeId: "" };
const booking = (id: string, groupId: string, from: number, to: number, priority: Booking["priority"] = "normal"): Booking => ({
  id, resourceId: resource.id, groupId, requestId: id, startAt: at(from), endAt: at(to), priority,
  status: "scheduled", purpose: "", parentId: "", createdAt: at(0), updatedAt: at(0),
});

test("shared observations count for each group while same-group duplicates and fleet are counted once", () => {
  const state = {
    resources: [{ ...resource, sharingMode: "exclusive" as const }], groups,
    bookings: [
      booking("a1", "a", 540, 544), booking("a2", "a", 541, 542),
      booking("b1", "b", 541, 544), booking("c1", "c", 542, 543, "high"),
    ],
  };
  const result = analyzeUsage(state, [{
    resourceId: resource.id, day, expected: 8,
    samples: { 540: [8, 0, 8, 0], 541: [8, 4, 8, 240], 542: [8, 8, 8, 640] },
  }], [{ resourceId: resource.id, expected: 8, snapshot: { at: now, cards: [] } }],
  usageRange(day, day, now), "b", resource.id);
  const [a, b, c] = result.groups;
  assert.deepEqual([a.observed, a.occupied, a.expected], [16, 4, 24]);
  assert.deepEqual([b.observed, b.occupied, b.expected], [8, 4, 16]);
  assert.deepEqual([a.shared, b.shared, a.sharedOccupied, b.sharedOccupied], [16, 16, 4, 4]);
  assert.deepEqual([c.observed, c.occupied, c.shared], [8, 8, 0]);
  assert.equal(result.fleet.occupied, 12);
  assert.equal(result.groupHeatmap[0].values[36].sharedOccupied, 4);
  assert.deepEqual(result.groupTrend[36], result.groupHeatmap[0].values[36]);
  assert.equal(result.machineTrend[36].observed, 24);
});

test("scoped usage removes standalone overlaps and clips shared workdays to Beijing 09:00–18:00", () => {
  const friday = "2026-11-13", saturday = "2026-11-14";
  const onDay = (date: string, minute: number) => new Date(Date.parse(`${date}T00:00:00+08:00`) + minute * minuteMs).toISOString();
  const regular = (id: string, group: string, date: string, from: number, to: number) => ({
    ...booking(id, group, from, to), startAt: onDay(date, from), endAt: onDay(date, to),
    purpose: "蓝区 A5 02 柜白天按需用机",
  });
  const state = { resources: [resource], groups, bookings: [
    regular("day-a", "a", friday, 539, 1081), regular("day-b", "b", friday, 541, 542),
    { ...booking("standalone", "c", 540, 541), startAt: onDay(friday, 540), endAt: onDay(friday, 541) },
    regular("weekend", "a", saturday, 540, 541),
    { ...booking("cancelled", "c", 541, 542), startAt: onDay(friday, 541), endAt: onDay(friday, 542), status: "cancelled" as const },
  ] };
  const routineBookingIds = new Set(state.bookings.filter(routineUsageBooking([])).map(row => row.id));
  const days: NpuDay[] = [{ resourceId: resource.id, day: friday, expected: 8,
    samples: { 539: [8, 2, 8, 200], 540: [8, 8, 8, 800], 541: [8, 4, 8, 400], 1080: [8, 5, 8, 500] } },
  { resourceId: resource.id, day: saturday, expected: 8, samples: { 540: [8, 6, 8, 600] } }];
  const range = usageRange(friday, saturday, Date.parse(onDay(saturday, 1440)));
  const aggregate = (scope: "exclusive" | "shared-workday" | "shared-all") =>
    analyzeUsage(state, days, [], range, "a", resource.id, undefined, { scope, routineBookingIds });
  const exclusive = aggregate("exclusive"), workday = aggregate("shared-workday"), full = aggregate("shared-all");
  assert.deepEqual([exclusive.fleet.expected, exclusive.fleet.observed, exclusive.fleet.computeSum], [8, 8, 800]);
  assert.equal(exclusive.groups[2].occupied, 8);
  assert.deepEqual([workday.fleet.expected, workday.fleet.observed, workday.fleet.occupied], [539 * 8, 8, 4]);
  assert.deepEqual(workday.groups.slice(0, 2).map(group => group.occupied), [4, 4]);
  assert.equal(workday.groupTrend[9].observed, 8);
  assert.equal(workday.machineTrend[24 + 9].expected, 0);
  assert.deepEqual([full.fleet.expected, full.fleet.observed, full.fleet.occupied], [542 * 8, 32, 17]);
  assert.equal(full.machineTrend[24 + 9].observed, 8);
});

test("registered replacements are pending, and hidden or deleted hosts count only on sampled days", () => {
  const retired: Resource = { ...resource, id: "retired", name: "柜04-CPU1", hidden: true };
  const deleted: Resource = { ...resource, id: "deleted", name: "柜04-CPU2", deleted: true };
  const pending: Resource = { ...resource, id: "pending", name: "柜09-CPU1" };
  const green: Resource = { ...resource, id: "green", zone: "green" };
  const state = { resources: [resource, retired, deleted, pending, green], groups, bookings: [],
    settings: { announcement:"", authorSignature:"", excludedRacks: [] } };
  const latest = [resource, retired, deleted].map(host => ({
    resourceId: host.id, expected: 8, snapshot: { at: now, cards: [] },
  }));
  const today = usageRange(day, day, now);
  const current = analyzeUsage(state, [], latest, today);
  assert.deepEqual(current.machines.map(row => row.id), [resource.id]);
  assert.deepEqual(current.pendingMachines, [{ id: pending.id, name: pending.name }]);
  assert.equal(current.fleet.expected, 600 * 8);

  const yesterday = "2026-11-09";
  const historical = analyzeUsage(state, [retired, deleted].map(host => ({
    resourceId: host.id, day: yesterday, expected: 8, samples: { 1: [8, 2, 8, 100] },
  })), latest, usageRange(yesterday, day, now));
  for (const host of [retired, deleted]) {
    const old = historical.machines.find(row => row.id === host.id);
    assert.equal(old?.observed, 8);
    assert.equal(old?.expected, 1440 * 8);
    assert.equal(old?.snapshot, null);
  }
});

test("rack filters apply before usage aggregation and leave the samples intact", () => {
  const hosts = [{...resource,rack:"13柜"}, {...resource,id:"r2",rack:"计算柜14"}, {...resource,id:"r3",rack:"13"}];
  const days: NpuDay[] = hosts.slice(0,2).map(r => ({resourceId:r.id,day,expected:8,samples:{540:[8,4,8,240]}}));
  const bookings = hosts.slice(0,2).map(r => ({...booking(r.id,"a",540,541),resourceId:r.id}));
  const run = (excludedBlueRacks: number[], scope?: "exclusive"|"shared-workday"|"shared-all") =>
    analyzeUsage({resources:hosts,bookings,groups,settings:{announcement:"",authorSignature:"",excludedRacks:excludedBlueRacks.map(n => "blue:A5:"+n)}},
      days,[],usageRange(day,day,now),"a",resource.id,undefined,
      scope && {scope,routineBookingIds:new Set(scope === "exclusive" ? [] : bookings.map(b=>b.id))});
  for (const scope of [undefined,"exclusive","shared-workday","shared-all"] as const) {
    const data = run([13],scope);
    assert.deepEqual(data.machines.map(r=>r.id),["r2"]);
    assert.deepEqual(data.pendingMachines,[]);
    assert.deepEqual(data.machineTrend,[]);
    assert.deepEqual(data.groupHeatmap.map(r=>r.id),["r2"]);
    assert.equal(data.fleet.observed,8);
    assert.equal(data.groups[0].observed,8);
    assert.equal(run([],scope).fleet.observed,16);
  }
});

test("new cabinets 13 through 16 participate in utilization and group aggregates", () => {
  const hosts = [13, 14, 15, 16].map(rack => ({ ...resource, id: "r" + rack, rack: "计算柜" + rack }));
  const days: NpuDay[] = hosts.map(r => ({ resourceId: r.id, day, expected: 8, samples: { 540: [8, 4, 8, 240] } }));
  const bookings = hosts.map(r => ({ ...booking(r.id, "a", 540, 541), resourceId: r.id }));
  const run = (excludedRacks: string[]) => analyzeUsage({
    resources: hosts, bookings, groups, settings: { announcement: "", authorSignature: "", excludedRacks },
  }, days, [], usageRange(day, day, now));
  const enabled = run([]);
  assert.deepEqual(enabled.machines.map(r => r.id).sort(), hosts.map(r => r.id));
  assert.equal(enabled.fleet.observed, 32);
  assert.equal(enabled.groups[0].observed, 32);
  const limited = run(["blue:A5:16"]);
  assert.deepEqual(limited.machines.map(r => r.id).sort(), ["r13", "r14", "r15"]);
  assert.equal(limited.fleet.observed, 24);
  assert.equal(limited.groups[0].observed, 24);
});

test("the machine ranking excludes blue rack 04 labels, including older records without a rack field", () => {
  for (const rack of ["04", "计算柜04", "机柜 04", "B04"]) {
    assert.equal(isBlueRack04({ ...resource, rack }), true);
  }
  assert.equal(isBlueRack04({ ...resource, name: "柜04-CPU1" }), true);
  assert.equal(isBlueRack04({ name: "蓝区-计算柜04-CPU8" }), true);
  assert.equal(isBlueRack04({ ...resource, rack: "计算柜09", name: "柜04-CPU1" }), false);
  assert.equal(isBlueRack04({ ...resource, rack: "040" }), false);
  assert.equal(isBlueRack04({ ...resource, zone: "green", rack: "04" }), false);
});

test("a shared booking stops during upgrade and preserves valid history before release", () => {
  const host: Resource = { ...resource, timeBlocks: [{
    id: "upgrade", kind: "upgrade", label: "", startAt: at(541), endAt: at(542),
    status: "active", createdAt: at(0), updatedAt: at(0),
  }] };
  const released = { ...booking("a", "a", 540, 543), status: "released" as const };
  const analysis = analyzeUsage({ resources: [host], groups, bookings: [released] },
    [{ resourceId: host.id, day, expected: 8, samples: { 540: [8, 1, 8, 80], 541: [8, 8, 8, 800], 542: [8, 2, 8, 160] } }],
    [{ resourceId: host.id, expected: 8, snapshot: { at: now, cards: [] } }],
    usageRange(day, day, now));
  assert.equal(analysis.groups[0].expected, 16);
  assert.equal(analysis.groups[0].occupied, 3);
});

test("day-only and snapshot-only machines remain visible without double counting machines with both", () => {
  const second = { ...resource, id: "r2" };
  const third = { ...resource, id: "r3" };
  const result = analyzeUsage({ resources: [resource, second, third], groups, bookings: [] }, [
    { resourceId: resource.id, day, expected: 8, samples: { 540: [8, 4, 8, 240] } },
    { resourceId: second.id, day, expected: 4, samples: { 540: [4, 2, 4, 120] } },
  ], [
    { resourceId: second.id, expected: 4, snapshot: { at: now, cards: [] } },
    { resourceId: third.id, expected: 8, snapshot: { at: now, cards: [] } },
  ], usageRange(day, day, now), "", resource.id);
  assert.equal(result.machines.length, 3);
  assert.equal(result.machines.find(row => row.id === resource.id)?.snapshot, null);
  assert.equal(result.fleet.observed, 12);
  assert.equal(result.fleet.occupied, 6);
  assert.equal(result.fleet.expected, 20 * 600);
  assert.equal(result.machineTrend[36].observed, 8);
});

test("D1 minute-only uploads appear in machine and group analysis; non-blue resources are rejected without writes", async () => {
  const mf = new Miniflare({
    modules: true, script: 'export default {fetch(){return new Response("ok")}}',
    compatibilityDate: "2026-05-15", d1Databases: ["DB"],
  });
  try {
    const db = await mf.getD1Database("DB") as unknown as D1Database;
    const sql = await Promise.all((await readdir("drizzle")).filter(name => name.endsWith(".sql")).sort()
      .map(name => readFile(`drizzle/${name}`, "utf8")));
    await db.batch(sql.flatMap(text => text.split("--> statement-breakpoint")).filter(x => x.trim()).map(x => db.prepare(x)));
    const hosts = [resource, { ...resource, id: "green", ip: "192.0.2.2", zone: "green" },
      { ...resource, id: "unknown", ip: "192.0.2.3", zone: undefined }];
    await db.batch(hosts.map(host => db.prepare("INSERT INTO resources (id, payload) VALUES (?, ?)")
      .bind(host.id, JSON.stringify(host))));
    const sample = { day, ip: resource.ip, expected: 8, points: [[540, 8, 4, 8, 240]] };
    await saveUsage(db, sample, now);
    for (const host of hosts.slice(1)) {
      await assert.rejects(saveUsage(db, { ...sample, ip: host.ip }, now), /匹配蓝区资源/);
    }
    const { emptyState } = await import("../lib/domain");
    const result = await readUsage(db, { ...emptyState(), resources: [resource], groups, bookings: [booking("a", "a", 540, 541)] }, admin,
      new URL(`https://test.invalid/?start=${day}&end=${day}&group=a&machine=${resource.id}`), now);
    assert.equal(result.machines.length, 1);
    assert.equal(result.machines[0].snapshot, null);
    assert.equal(result.fleet.observed, 8);
    assert.equal(result.fleet.occupied, 4);
    assert.equal(result.groups[0].expected, 8);
    assert.equal(result.groups[0].observed, 8);
    assert.equal(result.groupTrend[36].occupied, 4);
    assert.equal(result.machineTrend[36].observed, 8);
    assert.equal((await db.prepare("SELECT count(*) AS count FROM npu_days").first<{ count: number }>())?.count, 1);
    assert.equal((await db.prepare("SELECT count(*) AS count FROM npu_latest").first<{ count: number }>())?.count, 0);
    const pending = { ...resource, id: "pending", ip: "192.0.2.4" };
    await db.prepare("INSERT INTO resources (id, payload) VALUES (?, ?)").bind(pending.id, JSON.stringify(pending)).run();
    await saveUsage(db, { ...sample, ip: pending.ip, points: [] }, now);
    const state = { ...emptyState(), resources: [resource, pending] };
    for (const selectedDay of [day, "2026-11-09"]) {
      const analysis = await readUsage(db, state, admin,
        new URL(`https://test.invalid/?start=${selectedDay}&end=${selectedDay}`), now);
      assert.deepEqual(analysis.pendingMachines, [{ id: pending.id, name: pending.name }]);
      assert.deepEqual(analysis.machines.map(row => row.id), selectedDay === day ? [resource.id] : []);
    }
  } finally {
    await mf.dispose();
  }
});

test("D1 ingest authenticates, merges repeat uploads and keeps the newest snapshot", async () => {
  const secret = "test-token-for-local-d1-integration";
  await assert.rejects(authorizeCollector(new Request("https://test.invalid"), secret), /认证失败/);
  await assert.rejects(authorizeCollector(new Request("https://test.invalid"), undefined), /尚未配置/);
  await authorizeCollector(new Request("https://test.invalid", { headers: { Authorization: `Bearer ${secret}` } }), secret);
  const mf = new Miniflare({
    modules: true, script: 'export default {fetch(){return new Response("ok")}}',
    compatibilityDate: "2026-05-15", d1Databases: ["DB"],
  });
  try {
    const db = await mf.getD1Database("DB") as unknown as D1Database;
    const files = (await readdir("drizzle")).filter(name => name.endsWith(".sql")).sort();
    const sql = await Promise.all(files.map(name => readFile(`drizzle/${name}`, "utf8")));
    await db.batch(sql.flatMap(text => text.split("--> statement-breakpoint")).filter(x => x.trim()).map(x => db.prepare(x)));
    await db.prepare("INSERT INTO resources (id, payload) VALUES (?, ?)").bind(resource.id, JSON.stringify(resource)).run();
    const sample = { day, ip: resource.ip, expected: 8, points: [[541, 8, 4, 8, 240]],
      snapshot: { at: Date.parse(at(541)), cards: Array.from({ length: 4 }, (_, i) =>
        ({ key: `${i}-0`, state: "idle", util: 0, hbm: 0 })) } };
    await saveUsage(db, sample, now);
    await saveUsage(db, sample, now);
    await saveUsage(db, { ...sample, points: [[540, 8, 0, 8, 0]], snapshot: { ...sample.snapshot, at: Date.parse(at(540)) } }, now);
    await assert.rejects(saveUsage(db, { ...sample, ip: "192.0.2.255" }, now), /匹配蓝区资源/);
    const { emptyState } = await import("../lib/domain");
    const hidden = { ...resource, id: "hidden", ip: "192.0.2.2", hidden: true };
    await db.prepare("INSERT INTO resources (id, payload) VALUES (?, ?)").bind(hidden.id, JSON.stringify(hidden)).run();
    await saveUsage(db, { ...sample, ip: hidden.ip }, now);
    const state = { ...emptyState(), resources: [resource, hidden], groups, bookings: [
      booking("a", "a", 540, 542), { ...booking("hidden", "b", 541, 542), resourceId: hidden.id },
    ] };
    const url = new URL(`https://test.invalid/?start=${day}&end=${day}&machine=hidden&group=b`);
    const result = await readUsage(db, state, admin, url, now);
    assert.equal(result.groups[0].observed, 16);
    assert.equal(result.groups[0].occupied, 4);
    assert.equal(result.machines.find(row => row.id === resource.id)?.snapshot?.at, sample.snapshot.at);
    assert.equal(result.machines.find(row => row.id === resource.id)?.snapshot?.expected, 8);
    assert.equal(result.machines.find(row => row.id === resource.id)?.snapshot?.cards.length, 4);
    assert.equal(result.machines.find(row => row.id === hidden.id)?.snapshot, null);
    assert.equal(result.machines.length, 2);
    assert.equal(result.fleet.observed, 24);
    assert.equal(result.groupHeatmap.length, 1);

    const contact = { ...admin, role: "contact" as const, groupId: "a" };
    for (const scope of [null, "exclusive", "shared-workday", "shared-all"]) {
      const scoped = new URL(url);
      if (scope !== null) scoped.searchParams.set("scope", scope);
      const contactResult = await readUsage(db, state, contact, scoped, now);
      assert(!JSON.stringify(contactResult).includes(hidden.id));
      assert.deepEqual(contactResult.machineTrend, []);
      assert.deepEqual(contactResult.groupHeatmap, []);
      if (scope === null || scope === "exclusive") {
        assert.deepEqual(contactResult.machines.map(machine => machine.id), [resource.id]);
        assert.equal(contactResult.fleet.observed, 16);
      }
    }
    const details = await readUsage(db, state, admin,
      new URL(`https://test.invalid/?start=${day}&end=${day}&group=a&machine=${resource.id}`), now);
    assert.equal(details.machineTrend[36].observed, 16);
    assert.equal(details.groupTrend[36].occupied, 4);
    assert.deepEqual(details.groupHeatmap.map(machine => machine.id), [resource.id]);
  } finally {
    await mf.dispose();
  }
});

test("NPU usage denies guests and members for default and scoped requests before reading telemetry", async () => {
  const { emptyState } = await import("../lib/domain");
  const db = { batch: () => { throw new Error("Unauthorized request must not query telemetry"); } } as unknown as D1Database;
  for (const scope of [null, "exclusive", "shared-workday", "shared-all"]) {
    const url = new URL(`https://test.invalid/?start=${day}&end=${day}&group=a&machine=${resource.id}`);
    if (scope !== null) url.searchParams.set("scope", scope);
    for (const role of ["visitor", "member"] as const) {
      const actor = role === "visitor" ? { ...admin, role, userId: "", email: "", displayName: "访客" } : { ...admin, role };
      await assert.rejects(readUsage(db, emptyState(), actor, url, now), { status: 403 });
    }
  }
});

test("collector body size is enforced on received bytes and malformed JSON is rejected", async () => {
  const request = (body: string) => new Request("https://test.invalid", {
    method: "POST", body, headers: { "Content-Type": "application/json" },
  });
  await assert.rejects(readCollectorPayload(request(JSON.stringify("测".repeat(40_000)))), /数据过大/);
  await assert.rejects(readCollectorPayload(request("{")), /不是有效的 JSON/);
  assert.deepEqual(await readCollectorPayload(request('{"day":"2026-11-10"}')), { day });
});
