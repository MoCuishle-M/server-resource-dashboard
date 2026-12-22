import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium, expect } from "playwright/test";

const base = process.env.BASE_URL ?? "http://127.0.0.1:5173";
const bundled = await build({
  stdin: {
    contents: `export { demoState, demoAdmin } from "./lib/demo";
export { mutate, serializePublic } from "./lib/domain";
export { liveView } from "./lib/npu-live";`,
    resolveDir: process.cwd(),
  },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { demoState, demoAdmin, mutate, serializePublic, liveView } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`
);
const visitor = { userId: "", displayName: "访客", email: "", role: "visitor", groupId: "", employeeId: "" };
const fixture = demoState();
let actor = visitor;
const key = "visitor-schedule-group-v1";
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
try {
  const context = await browser.newContext();
  // Every state read uses sample data; no production actions are sent.
  await context.route("**/api/state", route => route.fulfill({ json: serializePublic(fixture, actor, fixture.now, true) }));
  await context.route("**/api/npu-live/fleet", route => route.fulfill({ json: [] }));
  await context.route("**/api/npu-live?*", route => {
    const selectedGroup = new URL(route.request().url()).searchParams.get("group");
    return route.fulfill({ json: liveView(fixture, actor, selectedGroup, Date.now(), 1, [], []) });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const group = page.getByLabel("排期组筛选", { exact: true });
  await page.goto(base);
  await expect(page.getByRole("heading", { name: /^使用排期/ })).toBeVisible();
  await expect(group).toHaveValue("");
  await expect(page.getByRole("region", { name: "当前用机" })).toContainText("选择使用组后查看当前用机");
  await group.selectOption("g1");
  const visibleRows = await page.locator(".schedule-table tbody tr").count();
  assert(visibleRows > 0, "The selected sample team has scheduled resources");
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), "g1");
  await page.getByRole("button", { name: "资源总览", exact: true }).click();
  await page.getByRole("button", { name: "使用排期", exact: true }).click();
  await expect(group).toHaveValue("g1");
  await page.reload();
  await expect(group).toHaveValue("g1");
  assert.equal(await page.locator(".schedule-table tbody tr").count(), visibleRows);

  const secondVisit = await context.newPage();
  await secondVisit.goto(base);
  await expect(secondVisit.getByLabel("排期组筛选")).toHaveValue("g1");
  await secondVisit.close();

  await group.selectOption("");
  await page.reload();
  await expect(group).toHaveValue("");
  await group.selectOption("g2");
  await page.getByRole("button", { name: "清除筛选", exact: true }).click();
  await page.reload();
  await expect(group).toHaveValue("");
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), null);

  await page.evaluate(key => localStorage.setItem(key, "removed-team"), key);
  await page.reload();
  await expect(group).toHaveValue("");
  assert(await page.locator(".schedule-table tbody tr").count() > 0);

  await group.selectOption("g1");
  actor = demoAdmin;
  await page.reload();
  await expect(page.getByRole("heading", { name: /^资源总览/ })).toBeVisible();
  await page.getByRole("button", { name: "使用排期", exact: true }).click();
  await expect(group).toHaveValue("");
  await group.selectOption("g2");
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), "g1");

  actor = visitor;
  await context.addInitScript(() => {
    Storage.prototype.getItem = () => { throw new Error("Storage disabled"); };
    Storage.prototype.setItem = () => { throw new Error("Storage disabled"); };
    Storage.prototype.removeItem = () => { throw new Error("Storage disabled"); };
  });
  await page.reload();
  await expect(group).toHaveValue("");
  await group.selectOption("g2");
  await expect(group).toHaveValue("g2");
  await page.getByRole("button", { name: "清除筛选", exact: true }).click();
  await expect(group).toHaveValue("");
  assert.deepEqual(errors, []);
  console.log("Visitor landing, team persistence, reset, stale teams, admin isolation and disabled storage passed.");

  const state = demoState();
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
  const at = hhmm => new Date(`${day}T${hhmm}:00+08:00`).toISOString();
  const now = Date.parse(at("10:45"));
  const groupId = state.groups[0].id;
  const pendingGroup = state.groups[2].id;
  const resource = { ...state.resources[0], type: "Atlas", name: "柜09-CPU1", zone: "blue", rack: "计算柜09" };
  const pendingResource = { ...state.resources[1], type: "Atlas", name: "柜11-CPU1", zone: "blue", rack: "计算柜11" };
  const handoff = { ...state.requests[0], id: "multi-handoff", groupId, resourceIds: [resource.id],
    weeklySection: "multi", priority: "normal", startAt: at("11:00"), endAt: at("11:50") };
  const ordinary = { ...state.bookings[0], id: "ordinary", requestId: "ordinary-request",
    resourceId: resource.id, groupId, priority: "normal", weeklyUse: "regular", status: "scheduled", startAt: at("10:00"), endAt: at("11:50") };
  const hiddenResource = { ...resource, id: "hidden-node", ip: "192.0.2.200", name: "柜09-CPU2", hidden: true };
  state.resources = [resource, pendingResource, hiddenResource];
  state.requests = [handoff];
  state.bookings = [ordinary, { ...ordinary, id: "multinode", requestId: handoff.id, weeklyUse: "multi", startAt: handoff.startAt },
    { ...ordinary, id: "pending", groupId: pendingGroup, resourceId: pendingResource.id, startAt: at("10:44") }];
  const latest = [{ resourceId: resource.id, expected: 8, snapshot: { at: now - 30_000,
    cards: Array.from({ length: 4 }, (_, i) => ({ key: `${i}-0`, state: "idle", util: 0, hbm: 0 })) } }];
  const liveContext = await browser.newContext();
  let liveActor = demoAdmin;
  let responseTime = now;
  let fullSnapshot = false;
  let delayGroup = "";
  let completeDelayedResponse;
  const publicState = () => serializePublic(state, liveActor, at("10:45"), true);
  await liveContext.route("**/api/state", route => route.fulfill({ json: publicState() }));
  await liveContext.route("**/api/npu-live/fleet", route => route.fulfill({ json: latest.map(row => ({
    id: row.resourceId, snapshot: {...row.snapshot, expected: row.expected},
  })) }));
  await liveContext.route("**/api/npu-live?*", async route => {
    const requestedGroup = new URL(route.request().url()).searchParams.get("group");
    if (requestedGroup === delayGroup) await new Promise(resolve => { completeDelayedResponse = resolve; });
    const snapshots = latest.map(row => ({ ...row, snapshot: {
      at: responseTime - 30_000,
      cards: fullSnapshot ? Array.from({ length: 8 }, (_, i) => ({ key: `${i}-0`, state: "idle", util: 0, hbm: 0 })) : row.snapshot.cards,
    } }));
    await route.fulfill({ json: liveView(state, liveActor, requestedGroup, responseTime, 1, [], snapshots) });
  });
  const livePage = await liveContext.newPage();
  const liveErrors = [];
  livePage.on("pageerror", error => liveErrors.push(error.message));
  livePage.setDefaultTimeout(6000);
  await livePage.clock.install({ time: now });
  await livePage.goto(base);
  const usageNav = livePage.getByRole("button", { name: "NPU 使用分析", exact: true });
  await expect(usageNav).toBeVisible();
  const usageRate = livePage.getByText(/当前资源使用率/);
  await expect(usageRate).toBeVisible();
  const cabinet = livePage.getByRole("button", { name: /计算柜09.*整机空闲 0.*待确认 1/ });
  await cabinet.click();
  await expect(livePage.getByText("空闲 4 / 8 · 样本不全")).toBeVisible();
  await livePage.getByRole("button", { name: "使用排期", exact: true }).click();
  await livePage.getByLabel("排期组筛选", { exact: true }).selectOption(groupId);
  const currentUse = livePage.getByRole("region", { name: "当前用机" });
  await expect(currentUse.getByText("4 / 8", { exact: true })).toBeVisible();
  await expect(currentUse.getByText("状态待确认", { exact: true })).toBeVisible();
  await expect(currentUse.getByText(/11:00/)).toBeVisible();
  await expect(livePage.locator(".timeline-ordinary.is-available")).toHaveAttribute("aria-label", /10:00 — .*11:00$/);
  await expect(livePage.getByRole("button", { name: /常态时段不可用.*11:00.*11:50.*独占任务占用/ })).toBeVisible();
  const history = currentUse.getByRole("columnheader", { name: "近 1 小时卡占用" });
  await expect(history).toBeVisible();
  await livePage.getByLabel("排期组筛选", { exact: true }).selectOption(pendingGroup);
  const outside = currentUse.locator(".npu-live-slot-outside");
  const pending = currentUse.locator(".npu-live-slot-pending");
  await expect(outside.first().locator("path")).toHaveCount(1);
  await expect(outside.first().locator("title")).toHaveText("09:45–09:50 无本组排期");
  await expect(pending.locator("circle")).toHaveCount(1);
  await expect(pending.locator("title")).toHaveText("10:40–10:45 待同步");
  liveActor = visitor;
  await livePage.reload();
  await expect(livePage.getByRole("heading", { name: /^使用排期/ })).toBeVisible();
  await livePage.getByLabel("排期组筛选", { exact: true }).selectOption(groupId);
  await expect(currentUse.getByText("4 / 8", { exact: true })).toBeVisible();
  await expect(history).toHaveCount(0);
  await expect(usageNav).toHaveCount(0);
  await expect(currentUse.getByRole("link", { name: "登录" })).toHaveCount(0);
  liveActor = { ...visitor, userId: "signed-in-member", role: "member", displayName: "普通用户" };
  await livePage.clock.setSystemTime(now + 120_000);
  await livePage.reload();
  await expect(livePage.getByRole("heading", { name: /^资源总览/ })).toBeVisible();
  await livePage.getByRole("button", { name: "使用排期", exact: true }).click();
  const memberGroup = livePage.getByLabel("排期组筛选", { exact: true });
  await memberGroup.selectOption(groupId);
  await expect(currentUse.getByText("4 / 8", { exact: true })).toBeVisible();
  await memberGroup.selectOption(state.groups[1].id);
  await expect(currentUse.getByText("当前展示范围内暂无本组常态用机。")).toBeVisible();
  delayGroup = groupId;
  await memberGroup.selectOption(groupId);
  await expect.poll(() => typeof completeDelayedResponse).toBe("function");
  await expect(currentUse.getByText("4 / 8", { exact: true })).toBeVisible({ timeout: 1000 });
  await expect(currentUse.getByText("正在读取机器状态…")).toHaveCount(0);
  delayGroup = "";
  completeDelayedResponse?.();

  const handoffAt = Date.parse(handoff.startAt);
  responseTime = handoffAt - 70_000;
  fullSnapshot = true;
  await memberGroup.selectOption(groupId);
  await expect(currentUse.getByText("8 / 8", { exact: true })).toBeVisible();
  await expect(currentUse.getByText("还有 2 分钟")).toBeVisible();
  await livePage.clock.runFor(11_000);
  await expect(currentUse.getByText("还有 1 分钟")).toBeVisible();

  responseTime = handoffAt - 8_000;
  await memberGroup.selectOption(state.groups[1].id);
  await memberGroup.selectOption(groupId);
  await expect(currentUse.getByRole("cell", { name: /10:59$/ })).toBeVisible();
  await memberGroup.selectOption(state.groups[1].id);
  await livePage.clock.runFor(9_000);
  responseTime = handoffAt;
  delayGroup = groupId;
  completeDelayedResponse = undefined;
  await memberGroup.selectOption(groupId);
  await expect.poll(() => typeof completeDelayedResponse).toBe("function");
  await expect(currentUse.getByText("8 / 8", { exact: true })).toHaveCount(0);
  await expect(currentUse.getByText("整机空闲", { exact: true })).toHaveCount(0);
  await expect(currentUse.getByText("还有 1 分钟")).toHaveCount(0);
  delayGroup = "";
  completeDelayedResponse();
  await expect(currentUse.getByText("当前展示范围内暂无本组常态用机。")).toBeVisible();
  assert.deepEqual(liveErrors, []);
  liveActor = visitor;
  await livePage.reload({ waitUntil: "networkidle" });
  await expect(livePage.getByRole("heading", { name: /^使用排期/ })).toBeVisible();
  await livePage.getByLabel("排期组筛选", { exact: true }).selectOption("");
  await expect(currentUse).toContainText("选择使用组后查看当前用机");
  await livePage.getByRole("button", { name: "资源总览", exact: true }).click();
  await expect(livePage.getByRole("heading", { name: /^资源总览/ })).toBeVisible();
  await expect(usageRate).toHaveCount(0);
  const fleet = livePage.getByRole("region", { name: "服务器与卡状态" });
  await expect(fleet.getByText("2 柜 · 2 台", { exact: true })).toBeVisible();
  await cabinet.click();
  await expect(fleet.getByRole("button", { name: resource.ip, exact: true })).toBeVisible();
  await expect(fleet.getByRole("button", { name: hiddenResource.ip, exact: true })).toHaveCount(0);
  await expect(fleet.getByText("空闲 4 / 8 · 样本不全")).toBeVisible();
  assert.deepEqual(liveErrors, []);
  await liveContext.close();
  const demo = await browser.newPage();
  demo.setDefaultTimeout(8000);
  await demo.route("https://fonts.googleapis.com/**", route => route.abort());
  await demo.goto(base + "/demo?fleet=large");
  const settings = demo.getByRole("button", { name: "网站设置", exact: true });
  const overview = demo.getByRole("button", { name: "资源总览", exact: true });
  const schedule = demo.getByRole("button", { name: "使用排期", exact: true });
  const current = demo.getByRole("region", { name: "当前用机" });
  const rackSettings = demo.getByRole("region", { name: "机柜范围" });
  const save = rackSettings.getByRole("button", { name: "保存机柜范围" });
  const demoFleet = demo.getByRole("region", { name: "服务器与卡状态" });
  await settings.click();
  await rackSettings.getByRole("group", {name:/^蓝区 A5 ·/}).getByRole("checkbox", { name: /计算柜02/ }).uncheck();
  await save.click();
  await expect(save).toBeDisabled();
  await overview.click();
  await expect(demoFleet).toContainText("8 柜 · 52 台");
  await expect(demo.locator(".kpi-grid .kpi").first().locator("strong")).toContainText("52");
  const analysis = demo.getByRole("button", {name:"NPU 使用分析",exact:true});
  await analysis.click();
  await expect(demo.locator(".npu-kpis strong").first()).toHaveText("38");
  await overview.click();
  await expect(demoFleet.getByRole("button", { name: /蓝区 A5 · .*计算柜02/ })).toHaveCount(0);
  await schedule.click();
  await demo.getByLabel("排期组筛选", { exact: true }).selectOption("g1");
  await expect(current).toContainText("当前展示范围内暂无本组常态用机");
  await settings.click();
  await rackSettings.getByRole("button", { name: "全选", exact: true }).click();
  await save.click();
  await overview.click();
  await expect(demoFleet).toContainText("9 柜 · 60 台");
  await analysis.click();
  await expect(demo.locator(".npu-kpis strong").first()).toHaveText("41");
  await schedule.click();
  await demo.getByLabel("排期组筛选", { exact: true }).selectOption("g1");
  await expect(current.getByRole("button", { name: "192.0.2.23", exact: true })).toBeVisible();
  await demo.goto(base + "/demo?meeting");
  await expect(demo.locator(".wm-routine")).toBeVisible();
  await settings.click();
  await rackSettings.getByRole("checkbox", { name: /计算柜09/ }).uncheck();
  await save.click();
  await demo.getByRole("button", { name: "每周需求与排期", exact:true }).click();
  await expect(demo.locator(".wm-board-head")).toContainText("/ 16 台");
  await demo.getByRole("button",{name:"分配范围",exact:true}).click();
  await expect(demo.getByLabel("柜 02 用途")).toBeVisible();
  await expect(demo.getByLabel("柜 09 用途")).toHaveCount(0);
  await demo.goto(base + "/demo?racks");
  const blue = rackSettings.getByRole("group", { name:"蓝区 A5 · 乌兰" });
  const green = rackSettings.getByRole("group", { name:"绿区 A3 · 苏州" });
  await expect(blue.getByRole("checkbox", {name:/计算柜03/})).not.toBeChecked();
  await expect(blue.getByRole("checkbox", {name:/计算柜04/})).not.toBeChecked();
  await expect(green.getByRole("checkbox", {name:/苏州超一/})).toBeChecked();
  await expect(rackSettings.getByRole("group", {name:"绿区 A5 · 苏州"})).toContainText("C04-B03");
  await green.getByRole("button", {name:"取消本区全选"}).click();
  await save.click();
  await expect(save).toBeDisabled();
  await overview.click();
  await expect(demoFleet).toContainText("10 柜 · 80 台");
  await expect(demoFleet).not.toContainText("苏州超一");
  await expect(demoFleet).toContainText("绿区 A5 · 苏州 · C04-B03");
  await demo.getByRole("button", {name:"每周需求与排期",exact:true}).click();
  await demo.getByRole("button",{name:"分配范围",exact:true}).click();
  await expect(demo.getByLabel("柜 13 用途")).toBeVisible();
  await expect(demo.locator(".wm-green")).toHaveCount(0);
  await demo.goto(base + "/demo?racks");
  const demoRole = demo.getByLabel("演示角色");
  await overview.click();
  await demoRole.selectOption("visitor");
  await expect(demoFleet.getByRole("button", {name:/蓝区 A5 · 乌兰 · 计算柜04/})).toHaveCount(0);
  await demoRole.selectOption("admin");
  await settings.click();
  await blue.getByRole("checkbox", {name:/计算柜04/}).check();
  await save.click();
  await overview.click();
  await demoRole.selectOption("visitor");
  await expect(demoFleet.getByRole("button", {name:/蓝区 A5 · 乌兰 · 计算柜04/})).toBeVisible();
  await schedule.click();
  await demo.getByLabel("搜索排期资源").fill("192.0.2.81");
  await expect(demo.getByRole("button", {name:"查看服务器 192.0.2.81 详情"})).toBeVisible();
  await demo.close();
  console.log("Live access, handoff, cache countdown, clock skew, chart gap markers and visitor cabinet visibility passed.");

  // Exercise two independent switches on the ordinary settings page.
  let rooms = demoState();
  rooms.resources = rooms.resources.slice(0,2).map((r,i) => ({
    ...r, hidden:false, deleted:false, zone:"blue", family:"A5", rack:i ? "A13" : "计算柜13",
    location:i ? "另一机房" : "乌兰", status:"available",
  }));
  rooms.settings.excludedRacks = [];
  rooms.requests = [];
  rooms.bookings = [];
  const roomContext = await browser.newContext();
  const roomPublic = () => serializePublic(rooms, demoAdmin, rooms.now, true);
  await roomContext.route("**/api/state", route => route.fulfill({json:roomPublic()}));
  await roomContext.route("**/api/npu-live/fleet", route => route.fulfill({json:[]}));
  await roomContext.route("**/api/action", route => {
    rooms = mutate(rooms,demoAdmin,route.request().postDataJSON(),rooms.now);
    return route.fulfill({json:roomPublic()});
  });
  const roomPage = await roomContext.newPage();
  await roomPage.goto(base);
  await roomPage.getByRole("button",{name:"网站设置",exact:true}).click();
  const roomSettings = roomPage.getByRole("region",{name:"机柜范围"});
  const wulan = roomSettings.getByRole("group",{name:"蓝区 A5 · 乌兰",exact:true}).getByRole("checkbox",{name:/计算柜13/});
  const other = roomSettings.getByRole("group",{name:"蓝区 A5 · 另一机房",exact:true}).getByRole("checkbox",{name:/计算柜13/});
  await expect(wulan).toBeChecked();
  await expect(other).toBeChecked();
  await wulan.uncheck();
  await roomSettings.getByRole("button",{name:"保存机柜范围"}).click();
  await expect(wulan).not.toBeChecked();
  await expect(other).toBeChecked();
  await roomPage.getByRole("button",{name:"资源总览",exact:true}).click();
  await expect(roomPage.getByRole("region",{name:"服务器与卡状态"})).not.toContainText("乌兰 · 计算柜13");
  await expect(roomPage.getByRole("region",{name:"服务器与卡状态"})).toContainText("另一机房 · 计算柜13");
  await roomContext.close();
  console.log("Identical cabinet numbers in different rooms have independent saved switches.");
} finally {
  await browser.close();
}
