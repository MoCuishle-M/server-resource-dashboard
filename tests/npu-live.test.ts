import assert from "node:assert/strict";
import { test } from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { Miniflare } from "miniflare";
import { emptyState, mutate, serializePublic } from "../lib/domain";
import { liveHistory, liveLocation, liveView, readFleetSnapshots, readLive } from "../lib/npu-live";
import { loadCurrentUseState, loadState, saveState } from "../lib/repository";
import { layoutGroupAvailability } from "../lib/schedule";
import { inventoryRacks, rackInfo, rackEnabled } from "../lib/resource-policy";
import type { Actor, Booking, Resource, State, UsageRequest } from "../lib/types";

const base = Date.parse("2026-11-26T00:00:00+08:00");
const at = (minute: number) => base + minute*60_000;
const iso = (minute: number) => new Date(at(minute)).toISOString();
const actor: Actor = {userId:"u", displayName:"测试", email:"", role:"contact", groupId:"g1", employeeId:""};
const visitor: Actor = {...actor,userId:"",role:"visitor",groupId:""};
const makeResource = (id: string, hidden = false): Resource => ({
  id, ip: `192.0.2.${id.slice(1)}`, name: `柜09-CPU${id.slice(1)}`, type:"NPU", zone:"blue", rack:"计算柜09",
  accessMode:"bare", sharingMode:"exclusive", location:"", note:"", hidden, status:"available",
  deleted:false, createdAt:iso(0), updatedAt:iso(0),
});
const booking = (id: string, resourceId: string, from: number, until: number, groupId="g1", priority: Booking["priority"]="normal"): Booking => ({
  id, requestId:id, resourceId, startAt:iso(from), endAt:iso(until), groupId, priority, status:"scheduled",
  weeklyUse: priority === "normal" ? "regular" : "multi",
  purpose:"", parentId:"", createdAt:iso(0), updatedAt:iso(0),
});
const request = (id: string, weeklySection?: "day"|"multi", sourceRequestId?: string) =>
  ({id, weeklySection, sourceRequestId, resourceIds: []} as unknown as UsageRequest);
const groups = ["g1","g2"].map(id=>({id,name:id,contactName:"",employeeId:""}));
const now = at(1200);
const state = {...emptyState(), groups, resources:[makeResource("r1"),makeResource("r2"),makeResource("r3",true),makeResource("r4")],
  requests:[request("source","multi"),request("same-group-handoff",undefined,"source")],
  bookings:[
    booking("daily","r1",960,1380), {...booking("same-group-handoff","r1",1260,1380), weeklyUse: undefined},
    booking("other-group","r2",960,1380,"g2"), booking("hidden","r3",960,1380),
    booking("already-dedicated","r4",1100,1260,"g1","high"), booking("daily-4","r4",950,1400),
  ],
};

test("dynamic rack visibility includes new inventory but preserves reservations and role restrictions", () => {
  const admin: Actor = {...actor, role:"admin"};
  const resources = [1,2,9,11,12,13,14,15,16].flatMap(rack =>
    Array.from({length:8}, (_, i) => ({...makeResource("r"+rack+"-"+i), rack:"计算柜"+String(rack).padStart(2,"0")})));
  const s = {...emptyState(), groups, resources, bookings:[
    booking("shared","r12-3",900,1400), booking("extra","r13-7",900,1400),
    booking("base","r16-6",900,1400), booking("other","r16-6",1000,1300,"g2","high"),
  ]};
  const count = (data: State) => data.resources.filter(r => liveLocation(r, data.settings, visitor)).length;
  const ids = (data: State) => liveView(data,visitor,"g1",now,1,[],[]).machines.map(m => m.id);
  assert.equal(count(s), 72);
  assert.deepEqual(ids(s), ["r12-3","r13-7"]);
  const action = {type:"site.racks", changes:[{key:"blue:A5:13", visible:false}]};
  for (const user of [visitor,actor,{...actor,role:"member" as const}])
    assert.throws(() => mutate(s,user,action), {status:403});
  for (const changes of [[null], [{key:"blue:A5:13", visible:"false"}], [{key:"blue:A5:99",visible:true}], [...action.changes,...action.changes]])
    assert.throws(() => mutate(s,admin,{...action,changes}), {status:400});
  const saved = mutate(s,admin,action);
  assert.equal(count(saved),64);
  assert.deepEqual(ids(saved),["r12-3"]);
  assert.deepEqual(saved.bookings,s.bookings);
  assert.deepEqual(saved.resources,s.resources);
  const next = mutate(saved,admin,{type:"site.settings",announcement:"test"});
  next.resources.push({...makeResource("r17"), rack:"17柜"});
  assert.equal(count(serializePublic(next, visitor, iso(1200), true)),65);
  assert.equal(count(mutate(next,admin,{type:"site.racks", changes:[{key:"blue:A5:13",visible:true}]})),73);
  const retired = {...makeResource("r04"),rack:"计算柜04"};
  assert.equal(liveLocation(retired,s.settings,admin),null);
  assert.equal(liveLocation(retired,{...s.settings,excludedRacks:[]},visitor)?.rackKey,rackInfo(retired)?.key);
  for (const override of [{hidden:true},{deleted:true},{ip:""}])
    assert.equal(liveLocation({...resources[0], ...override},s.settings,admin),null);
});

test("area scope isolates identical labels and keeps inactive racks manageable without unhiding machines", () => {
  const admin: Actor = {...actor,role:"admin"};
  const blue = {...makeResource("r1"),rack:"计算柜04"};
  const green = {...makeResource("r2"),zone:"green" as const,family:"A3" as const,rack:"04"};
  const hidden = {...makeResource("r3",true),rack:"计算柜03"};
  const retired = {...makeResource("r4"),deleted:true,rack:"计算柜07"};
  const s = {...emptyState(),resources:[blue,green,hidden,retired],groups,
    bookings:[booking("g","r2",900,1400),booking("b","r1",900,1400)]};
  const inventory = inventoryRacks(s.resources);
  assert.equal(inventory.get(rackInfo(hidden)!.key)?.hidden,1);
  assert.equal(inventory.get(rackInfo(retired)!.key)?.count,0);
  const ids = (state:State) => liveView(state,actor,"g1",now,1,[],[]).machines.map(m=>m.id);
  assert.deepEqual(ids(s),["r2"]);
  const updated = mutate(s,admin,{type:"site.racks",changes:[
    {key:"blue:A5:04",visible:true},{key:"green:A3:04",visible:false},{key:"blue:A5:03",visible:true}]});
  assert.deepEqual(ids(updated),["r1"]);
  assert.deepEqual(serializePublic(updated,visitor,iso(1200),true).resources.map(r=>r.id),["r1","r2","r4"]);
  assert.deepEqual(updated.resources,s.resources);
});

test("same-number cabinets in separate rooms can be enabled independently", () => {
  const admin: Actor = {...actor,role:"admin"};
  const first = {...makeResource("r1"),family:"A5" as const,location:"乌兰",rack:"计算柜13"};
  const second = {...makeResource("r2"),family:"A5" as const,location:"另一机房",rack:"A13"};
  const alias = {...makeResource("r3"),family:"A5" as const,location:" 乌兰 ",rack:"13柜"};
  const s: State = {...emptyState(),resources:[first,second,alias],groups,
    bookings:[booking("one","r1",900,1400),booking("two","r2",900,1400),booking("three","r3",900,1400)]};
  const key = rackInfo(first)!.key;
  assert.equal(inventoryRacks(s.resources).size,2);
  assert.equal(key,rackInfo(alias)!.key);
  assert.notEqual(key,rackInfo(second)!.key);
  assert.equal(rackInfo(first)!.area,"蓝区 A5 · 乌兰");
  assert.throws(() => mutate(s,admin,{type:"site.racks",changes:[{key:"blue:A5:13",visible:false}]}),{status:400});
  const off = mutate(s,admin,{type:"site.racks",changes:[{key,visible:false}]});
  const ids = (state:State) => liveView(state,visitor,"g1",now,1,[],[]).machines.map(m=>m.id);
  assert.deepEqual(ids(off),["r2"]);
  const publicState = serializePublic(off,visitor,iso(1200),true);
  assert.deepEqual(publicState.resources.filter(r=>rackEnabled(r,publicState.settings)).map(r=>r.id),["r2"]);
  assert.deepEqual(off.bookings,s.bookings);
  // Existing broad exclusions remain effective, but a new choice can enable just one room.
  const old = {...s,settings:{...s.settings,excludedRacks:["blue:A5:13"]}};
  assert.deepEqual(ids(old),[]);
  const on = mutate(old,admin,{type:"site.racks",changes:[{key,visible:true}]});
  assert.deepEqual(ids(on).sort(),["r1","r3"]);
});

test("current use includes dedicated tasks, with a separate availability window at handoff", () =>{
  const data=liveView(state,actor,"g1",now,1,[],[]);
  assert.deepEqual(data.machines.map(x=>[x.id,x.until,x.status]),[["r1",at(1260),"uncertain"],["r4",at(1260),"uncertain"]]);
  assert.equal(data.machines[0].idle,null);
  assert.equal(data.machines[1].exclusive,true);
  assert.deepEqual(liveView(state,actor,"g1",at(1260),1,[],[]).machines.map(x=>[x.id,x.exclusive]),[["r1",true],["r4",false]]);
});

test("a legacy cabinet assignment yields to another group's high priority task until it ends", () => {
  const routine = { ...booking("routine", "r1", 840, 2160), weeklyUse: undefined, purpose: "13柜 MM1 本周常态分配" };
  const task = { ...booking("task", "r1", 1260, 1980, "g2", "high"), weeklyUse: undefined };
  const source = { ...state, requests: [request("routine"), request("task")], bookings: [routine, task] };
  const visible = serializePublic(source, actor, iso(1320), true);
  assert.equal(visible.bookings[0].weeklyUse, "regular");
  assert.equal(visible.bookings[0].dedicated, undefined);
  const timeline = layoutGroupAvailability(visible.resources[0], visible.bookings, "g1", routine);
  assert.deepEqual(timeline.map(row => [row.startAt, row.endAt, row.available]), [
    [iso(840), iso(1260), true],
    [iso(1260), iso(1980), false],
    [iso(1980), iso(2160), true],
  ]);
  assert.equal(liveView(source, actor, "g1", at(1260), 1, [], []).machines.length, 0);
  assert.equal(liveView(source, actor, "g1", at(1980), 1, [], []).machines.length, 1);
});

test("the visible timeline uses the same handoff even when the multi-node source request is private", () => {
  const mixed = {...state, requests: state.requests.map(r => r.id === "source"
    ? {...r, resourceIds: ["r1", "r3"]} : r)};
  const visible = serializePublic(mixed, actor, iso(1200), true);
  assert(!visible.requests.some(r => r.id === "source"));
  assert(!visible.bookings.some(b => b.resourceId === "r3"));
  const timeline = layoutGroupAvailability(visible.resources[0], visible.bookings, "g1",
    {startAt: iso(1200), endAt: iso(1380)});
  assert.deepEqual(timeline.map(row => [row.endAt, row.available, row.reason]),
    [[iso(1260), true, ""], [iso(1380), false, "独占任务占用"]]);
  assert.equal(liveView(mixed, actor, "g1", now, 1, [], []).machines[0].until, Date.parse(timeline[0].endAt));
});

test("visitors and signed-in users can read the selected group without exposing hidden servers", async () =>{
  const db = {prepare(){throw Error("telemetry must not be queried");}} as unknown as D1Database;
  const member: Actor = {...actor,role:"member",groupId:""};
  assert.deepEqual(liveView(state, visitor, "g1", now, 1, [], []).machines.map(row => row.id), ["r1","r4"]);
  assert.deepEqual(liveView(state, visitor, "g2", now, 1, [], []).machines.map(row => row.id), ["r2"]);
  assert.deepEqual(liveView(state, member, "g2", now, 1, [], []).machines.map(row => row.id), ["r2"]);
  assert.deepEqual(liveView(state, actor, "g2", now, 1, [], []).machines.map(row => row.id), ["r2"]);
  assert.deepEqual(liveView(state, member, "g1", now, 1, [], []).machines.map(row => row.id), ["r1","r4"]);
  await assert.rejects(readLive(db,state,visitor,new URL("https://example.test/api/npu-live"),now),{status:400});
  await assert.rejects(readLive(db,state,member,new URL("https://example.test/api/npu-live"),now),{status:400});
  const url = new URL("https://example.test/api/npu-live?group=all");
  await assert.rejects(readLive(db,state,visitor,url,now),{status:403});
  await assert.rejects(readLive(db,state,actor,url,now),{status:403});
});

test("admin overall view counts a shared machine and overlapping observations once", () => {
  const admin: Actor = {...actor,role:"admin"};
  const sharedState = {...state,bookings:[
    ...state.bookings, booking("share","r1",1198,1230,"g2"),
  ]};
  const days = [{resourceId:"r1",day:"2026-11-26",expected:8,samples:{
    1197:[8,0,8,0],1198:[8,8,8,0],
  }}] satisfies Parameters<typeof liveView>[5];
  const data = liveView(sharedState,admin,"",now,1,days,[]);
  assert.equal(data.group,"all");
  assert.deepEqual(data.machines.map(row=>row.id),["r1","r2","r3","r4"]);
  const first = data.machines[0];
  assert.deepEqual(first.groupNames,["g1","g2"]);
  assert.equal(first.shared,true);
  assert.equal(first.until,at(1230));
  assert.equal(first.mean,50);
  assert.equal(liveView(sharedState,admin,"g1",now,1,days,[]).machines[0].until,at(1260));
});

test("history covers only the group's ordinary period and leaves missing observations unknown", () =>{
  const result = liveHistory([{resourceId:"r1",day:"2026-11-26",expected:8,samples:{
    1194:[8,8,8,0],1197:[8,4,8,0],1198:[4,0,4,0],1199:[0,0,0,0],
  }}],[{start:at(1196),end:at(1200)}],now,1);
  assert.equal(result.values.length,12);
  assert(result.values.slice(0,-1).every(x=>x===null));
  assert(result.gaps.slice(0,-1).every(x=>x==="outside"));
  assert.equal(result.gaps.at(-1),null);
  assert.equal(result.mean,100/3);
});

test("history distinguishes no assignment, overdue missing data and a pending minute", () => {
  const result = liveHistory([], [{start:at(1180),end:at(1185)},{start:at(1199),end:at(1200)}],now,1);
  assert.equal(result.gaps[7],"outside");
  assert.equal(result.gaps[8],"missing");
  assert.equal(result.gaps[11],"pending");
});

test("expired idle snapshots are not offered as available", () =>{
  const cards=Array.from({length:8},(_,i)=>({key:`${i}-0`,state:"idle",util:0,hbm:0}));
  const snapshots=(age:number)=>[{resourceId:"r1",expected:8,snapshot:{at:at(1200-age),cards}}];
  assert.equal(liveView(state,actor,"g1",now,1,[],snapshots(2)).machines[0].idle,8);
  assert.equal(liveView(state,actor,"g1",now,1,[],snapshots(4)).machines[0].idle,null);
});

test("live D1 query preserves inherited task sections while omitting unrelated historical bookings", async () => {
  const mf = new Miniflare({ modules: true, script: "export default {fetch: () => new Response('ok')}", d1Databases: ["DB"] });
  try {
    const db = await mf.getD1Database("DB") as unknown as D1Database;
    const files = (await readdir("drizzle")).filter(name => name.endsWith(".sql")).sort();
    const sql = await Promise.all(files.map(name => readFile(`drizzle/${name}`, "utf8")));
    await db.batch(sql.flatMap(content => content.split("--> statement-breakpoint")).filter(x => x.trim()).map(x => db.prepare(x)));
    const olderBooking = booking("previous", "r1", 600, 730);
    await db.batch([
      ...state.resources.map(row => db.prepare("INSERT INTO resources(id,payload) VALUES(?,?)").bind(row.id, JSON.stringify(row))),
      ...groups.map(row => db.prepare("INSERT INTO groups(id,payload) VALUES(?,?)").bind(row.id, JSON.stringify(row))),
      ...state.requests.map(row => db.prepare("INSERT INTO requests(id,payload) VALUES(?,?)").bind(row.id, JSON.stringify(row))),
      ...[...state.bookings, olderBooking].map(row => db.prepare("INSERT INTO bookings(id,payload) VALUES(?,?)").bind(row.id, JSON.stringify(row))),
    ]);
    const liveState = await loadCurrentUseState(db, null, null, iso(900));
    assert(!liveState.bookings.some(row => row.id === olderBooking.id));
    const cards = JSON.stringify([{key:"0-0", state:"idle", util:15, hbm:25}]);
    await db.batch(["r1", "r3"].map(id => db.prepare(
      "INSERT INTO npu_latest(resource_id, expected, sampled_at, cards) VALUES(?, ?, ?, ?)",
    ).bind(id, 1, now, cards)));
    await db.prepare("INSERT INTO npu_days(id, resource_id, day, expected, samples) VALUES(?, ?, ?, ?, ?)")
      .bind("2026-11-26/r1", "r1", "2026-11-26", 1, JSON.stringify({1199: [1, 1, 1, 60]})).run();
    const url = new URL("https://example.test/api/npu-live?group=g1");
    for (const user of [visitor, {...visitor, role:"member" as const}]) {
      const response = await readLive(db, liveState, user, url, now);
      assert.deepEqual(response.machines.map(row => [row.id, row.until, row.idle]), [["r1", at(1260), 1],["r4", at(1260), null]]);
      for (const field of ["mean", "values", "gaps"]) assert(!(field in response.machines[0]));
    }
    for (const user of [actor, {...actor, role:"admin" as const}]) {
      const usage = await readLive(db, liveState, user, url, now);
      assert.equal(usage.machines[0].mean, 100);
      assert.equal(usage.machines[0].values?.at(-1), 100);
    }
    assert.deepEqual(await readFleetSnapshots(db, liveState, visitor), [
      {id:"r1", snapshot:{at:now, expected:1, cards:[{state:"idle"}]}},
    ]);
    const original = await loadState(db);
    const updated = mutate(original, {...actor,role:"admin"}, {type:"site.racks",changes:[{key:"blue:A5:09",visible:false}]});
    await saveState(db,original,updated);
    const filtered = await loadCurrentUseState(db,null,null,iso(900));
    assert.deepEqual(filtered.settings.excludedRacks, (await loadState(db)).settings.excludedRacks);
    assert.deepEqual(await readFleetSnapshots(db,filtered,visitor), []);
    assert.deepEqual((await readLive(db,filtered,actor,url,now)).machines, []);
  } finally {
    await mf.dispose();
  }
});
