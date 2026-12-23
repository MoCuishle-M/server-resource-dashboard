import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium, expect } from "playwright/test";

const bundled = await build({
  stdin: {
    contents: 'export { demoState, demoAdmin } from "./lib/demo"; export { mutate, serializePublic } from "./lib/domain"; export { statePatch, stateViewer } from "./lib/state-patch";',
    resolveDir: process.cwd(),
  },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { demoState, demoAdmin, mutate, serializePublic, statePatch, stateViewer } = await import(
  "data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].text).toString("base64"),
);
const now = "2026-12-13T01:00:00.000Z";
let state = demoState();
const resource = {
  ...state.resources[0], id: "ownership-node", ip: "192.0.2.222",
  status: "available", hidden: false, deleted: false,
};
state.resources = [resource];
const routine = {
  ...state.requests[0], id: "base", weeklySection: "day", groupId: "g1",
  weeklyPlanId: "legacy-week",
  resourceIds: [resource.id], priority: "normal", status: "approved",
  startAt: "2026-12-13T00:00:00.000Z", endAt: "2026-12-20T00:00:00.000Z", purpose: "常态分配",
};
const legacyTask = {
  ...routine, id: "old-task", weeklySection: undefined, weeklyPlanId: undefined, groupId: "g2",
  startAt: "2026-12-13T04:00:00.000Z", endAt: "2026-12-13T06:00:00.000Z",
  purpose: "历史负载均衡测试",
};
state.requests = [routine, legacyTask];
state.bookings = state.requests.map(request => ({
  ...state.bookings[0], id: request.id, requestId: request.id, resourceId: resource.id,
  groupId: request.groupId, priority: request.priority, status: "scheduled",
  startAt: request.startAt, endAt: request.endAt, purpose: request.purpose,
}));
state.weeklyPlans = [{
  id: "legacy-week", weekStart: "2026-12-07", endAt: routine.endAt, status: "published",
  allocations: [], deferred: [], confirmations: [], createdAt: routine.startAt, updatedAt: routine.startAt,
  v3: { inputVersion: 1, pools: {}, regular: [], demands: [],
    published: { draftId: "legacy", publishedAt: routine.startAt, hosts: [resource.id] } },
}];
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });

try {
  const page = await browser.newPage({ viewport: { width: 1354, height: 1253 } });
  await page.clock.setFixedTime(new Date(now));
  const publicState = () => serializePublic(state, demoAdmin, now, true);
  await page.route("**/api/state", route => route.fulfill({ json: publicState() }));
  await page.route("**/api/npu-live/fleet", route => route.fulfill({ json: [] }));
  await page.route("**/api/revision", route => route.fulfill({ json: { revision: state.revision, viewer: stateViewer(demoAdmin), now } }));
  await page.route("**/api/action", route => {
    const action = route.request().postDataJSON();
    if (action.type === "request.create") {
      assert.equal(action.priority, "high");
    }
    const before = publicState();
    state = mutate(state, demoAdmin, action, now);
    return route.fulfill({ json: statePatch(before, publicState()) });
  });
  await page.goto(process.env.BASE_URL ?? "http://127.0.0.1:5173");
  await page.getByRole("button", { name: "使用排期", exact: true }).click();
  const row = page.locator(".schedule-table tbody tr").filter({
    has: page.getByRole("button", { name: "查看服务器 192.0.2.222 详情", exact: true }),
  });
  const usage = row.locator(".schedule-usage-cell");
  await expect(usage).toContainText(state.groups[0].name);
  await expect(usage).not.toContainText(state.groups[1].name);
  await expect(row.locator(".timeline-booking")).toContainText("历史负载均衡测试");
  const filter = page.getByLabel("排期组筛选", { exact: true });
  await filter.selectOption("g2");
  await expect(usage).toContainText(state.groups[0].name);
  await expect(usage).not.toContainText(state.groups[1].name);
  await filter.selectOption("");

  await usage.getByRole("button", { name: state.groups[0].name, exact: true }).click();
  const routineDialog = page.getByRole("dialog", { name: "常态使用组", exact: true });
  await expect(routineDialog).toBeVisible();
  await expect(routineDialog.getByRole("checkbox", { name: state.groups[0].name, exact: true })).toBeChecked();
  await routineDialog.getByRole("checkbox", { name: state.groups[0].name, exact: true }).uncheck();
  await routineDialog.getByRole("checkbox", { name: state.groups[3].name, exact: true }).check();
  await routineDialog.getByRole("button", { name: "保存常态分配", exact: true }).click();
  await expect(routineDialog).toHaveCount(0);
  await expect(usage).toContainText(state.groups[3].name);
  await expect(usage).not.toContainText(state.groups[0].name);
  assert.equal(state.bookings.find(b => b.id === routine.id).groupId, "g1");
  assert.equal(state.bookings.find(b => b.id === routine.id).endAt, now);
  assert.equal(state.bookings.find(b => b.id === legacyTask.id).groupId, "g2");
  await expect(row.locator(".timeline-booking")).toContainText("历史负载均衡测试");

  await usage.getByRole("button", { name: state.groups[3].name, exact: true }).click();
  await routineDialog.getByRole("checkbox", { name: state.groups[3].name, exact: true }).uncheck();
  await routineDialog.getByRole("button", { name: "保存常态分配", exact: true }).click();
  await expect(routineDialog).toHaveCount(0);
  await usage.getByRole("button", { name: "分配常态使用组", exact: true }).click();
  await expect(routineDialog.getByRole("checkbox", { name: state.groups[3].name, exact: true })).not.toBeChecked();
  await routineDialog.getByRole("checkbox", { name: state.groups[4].name, exact: true }).check();
  await routineDialog.getByRole("button", { name: "保存常态分配", exact: true }).click();
  await expect(routineDialog).toHaveCount(0);
  await expect(usage).toContainText(state.groups[4].name);
  await expect(row.locator(".timeline-booking")).toContainText("历史负载均衡测试");

  await page.getByRole("button", { name: "申请资源", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "申请服务器资源", exact: true });
  const priority = dialog.getByLabel("任务优先级", { exact: true });
  assert.deepEqual(await priority.locator("option").evaluateAll(options => options.map(option => option.value)), ["high", "urgent"]);
  await expect(priority).toHaveValue("high");
  await dialog.getByLabel("开始时间 *", { exact: true }).fill("2026-12-13T15:00");
  await dialog.getByLabel("结束时间 *", { exact: true }).fill("2026-12-13T16:00");
  await dialog.getByRole("checkbox", { name: "全选当前筛选结果" }).check();
  await dialog.getByLabel("任务用途").fill("浏览器独占任务验证");
  await dialog.getByRole("button", { name: "提交申请", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  assert.equal(state.requests.at(-1).exclusiveUse, true);
  console.log("PASS: routine ownership handover, history retention, exclusive request form");
} finally {
  await browser.close();
}
