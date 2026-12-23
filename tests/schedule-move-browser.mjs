import { build } from "esbuild";
import { chromium, expect } from "playwright/test";

const base = process.env.BASE_URL ?? "http://127.0.0.1:5173";
const bundled = await build({
  stdin: { contents: 'export { demoState, demoAdmin } from "./lib/demo"; export { mutate, serializePublic } from "./lib/domain"; export { fragmentedWeek } from "./tests/fragmented-week";',
    resolveDir: process.cwd() },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { demoState, demoAdmin, mutate, serializePublic, fragmentedWeek } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`
);
const today = "2026-12-13T00:00:00.000Z";
const source = demoState();
source.resources = ["09", "11", "02"].flatMap((rack, index) => Array.from({ length: 8 }, (_, slot) => slot + 1).map(slot => ({
  ...source.resources[0], id: `r-${rack}-${slot}`, name: `柜${rack}-CPU${slot}`,
  zone: "blue", family: "A5", type: "Atlas", location: "", rack, ip: `192.0.2.${index * 8 + slot}`,
  status: "available", accessMode: "bare", sharingMode: "exclusive", hidden: false,
})));
source.requests = [];
source.bookings = [];
let state = source;
for (const [racks, groupId, purpose] of [[["09"], "g1", "Swap Team A"], [["11", "02"], "g2", "Swap Team B"]]) {
  state = mutate(state, demoAdmin, { type: "request.create", startAt: "2026-12-14T12:00:00Z", endAt: "2026-12-14T14:00:00Z",
    resourceIds: state.resources.filter(resource => racks.includes(resource.rack)).map(resource => resource.id), groupId, purpose, priority: "high" }, today);
  state = mutate(state, demoAdmin, { type: "request.review", id: state.requests.at(-1).id, approve: true, note: "" }, today);
}
state.resources.push({ ...state.resources[11], id: "retired", name: "旧机器-CPU4", ip: "192.0.2.99", hidden: true });

function publishedWeek() {
  const resourceIds = ["r-09-1", "r-11-1", "r-02-1"];
  let week = { ...source, weeklyPlans: [], resources: source.resources.filter(r => resourceIds.includes(r.id)) };
  function apply(section, type, data = {}) {
    week = mutate(week, demoAdmin, { type: `weekly.v2.${type}`, planId: week.weeklyPlans[0]?.id, section, ...data }, today);
  }
  function publish(section, groupId) {
    apply(section, "stage", { status: "confirming" });
    apply(section, "confirm", { groupId, status: "confirmed", note: "确认" });
    apply(section, "publish");
  }
  apply("day", "create", { weekStart: "2026-12-14", groupIds: ["g2"], resourceIds });
  apply("day", "settings", { completeSetup: true });
  apply("day", "rows", { rows: resourceIds.map(resourceId => ({ resourceId, assignments: [{ groupId: "g2", purpose: "常态训练" }] })) });
  publish("day", "g2");
  apply("multi", "demand", { demand: { groupId: "g1", title: "周计划训练", desired: 8, negotiated: 1, sameRackCount: 8, slotIds: ["0-晚上"] } });
  apply("multi", "assign", { demandId: week.weeklyPlans[0].v2.sections.multi.demands[0].id, slotId: "0-晚上", resourceIds: [resourceIds[0]] });
  publish("multi", "g1");
  return week;
}

const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1700 } });
  let writes = 0;
  await page.route("**/api/state", route => route.fulfill({ json: serializePublic(state, demoAdmin, today, true) }));
  await page.route("**/api/npu-live/fleet", route => route.fulfill({ json: [] }));
  await page.route("**/api/action", route => {
    writes++;
    state = mutate(state, demoAdmin, route.request().postDataJSON(), today);
    return route.fulfill({ json: serializePublic(state, demoAdmin, today, true) });
  });
  await page.clock.setFixedTime(new Date(today));
  async function openSchedule() {
    await page.goto(base);
    await page.getByRole("button", { name: "使用排期", exact: true }).click();
    await page.getByLabel("排期日期").fill("2026-12-14");
    // The three-cabinet fixture exceeds the default 20-row page.
    await page.getByLabel("资源时间线每页条数").selectOption("0");
  }
  await openSchedule();
  const row = ip => page.locator(".schedule-table tbody tr").filter({ has: page.getByRole("button", { name: `查看服务器 ${ip} 详情`, exact: true }) });
  const first = row("192.0.2.1").getByRole("button", { name: /Swap Team A/ });
  const second = row("192.0.2.9").getByRole("button", { name: /Swap Team B/ });
  await first.click();
  const priorityDialog = page.getByRole("dialog", { name: "调整排期优先级", exact: true });
  await expect(priorityDialog).toBeVisible();
  await priorityDialog.getByRole("button", { name: "关闭", exact: true }).click();
  await first.click({ modifiers: ["Shift"] });
  await expect(page.getByRole("region", { name: "批量调整草稿" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator(".schedule-move-selected")).toHaveCount(8);
  await page.getByRole("button", { name: "取消选择", exact: true }).click();
  await first.click();
  await page.getByRole("button", { name: "选中本柜同任务", exact: true }).click();
  await expect(page.locator(".schedule-move-selected")).toHaveCount(8);
  // Keep both ends visible before mouse-down, just as for the return drag below.
  await first.evaluate(button => button.scrollIntoView({ block: "center", behavior: "instant" }));
  await first.dragTo(row("192.0.2.9").locator(".timeline-cell"));
  await expect(row("192.0.2.9").locator(".timeline-booking")).toHaveCount(2);
  await expect(row("192.0.2.10").locator(".schedule-move-draft")).toHaveCount(1);
  await expect(row("192.0.2.12").locator(".schedule-move-draft")).toHaveCount(1);
  await expect(page.locator(".schedule-move-conflicts")).toContainText("重叠");
  await page.getByRole("button", { name: "核对变更", exact: true }).click();
  await expect(page.getByRole("button", { name: "确认调整", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "收起变更", exact: true }).click();
  await second.click({ modifiers: ["Shift"] });
  await expect(page.locator(".schedule-move-selected")).toHaveCount(8);
  const otherCabinet = row("192.0.2.17").getByRole("button", { name: /Swap Team B/ });
  await expect(otherCabinet).toHaveAttribute("aria-pressed", "false");
  await otherCabinet.click();
  await expect(otherCabinet).toHaveAttribute("aria-pressed", "true");
  await expect(second).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".schedule-move-selected")).toHaveCount(1);
  await row("192.0.2.18").getByRole("button", { name: /Swap Team B/ }).click();
  await expect(page.locator(".schedule-move-selected")).toHaveCount(2);
  await second.click({ modifiers: ["Shift"] });
  await expect(page.locator(".schedule-move-selected")).toHaveCount(8);
  await expect(otherCabinet).toHaveAttribute("aria-pressed", "false");
  // Keep both ends in view so native drag does not auto-scroll past the drop row.
  await second.evaluate(button => button.scrollIntoView({ block: "center", behavior: "instant" }));
  await second.dragTo(row("192.0.2.1").locator(".timeline-cell"));
  await expect(page.locator(".schedule-move-draft")).toHaveCount(16);
  await expect(page.locator(".schedule-move-conflicts")).toHaveCount(0);
  if (writes !== 0) throw new Error("Draft moves must not write to the API");
  await page.getByRole("button", { name: "核对变更", exact: true }).click();
  await expect(page.locator(".schedule-move-list li")).toHaveCount(16);
  await page.getByRole("button", { name: "确认调整", exact: true }).click();
  await expect(row("192.0.2.1").getByRole("button", { name: /Swap Team B/ })).toBeVisible();
  await expect(row("192.0.2.10").getByRole("button", { name: /Swap Team A/ })).toBeVisible();
  await expect(row("192.0.2.17").getByRole("button", { name: /Swap Team B/ })).toBeVisible();
  if (writes !== 1) throw new Error("The swap must commit through one API write");
  console.log("PASS: single-cabinet selection, eight-node swap with a hidden duplicate CPU4, single write");

  state.resources.find(r => r.id === "retired").hidden = false;
  await openSchedule();
  await row("192.0.2.1").getByRole("button", { name: /Swap Team B/ }).click({ modifiers: ["Shift"] });
  await page.getByLabel("移动到目标机器").selectOption("r-11-1");
  await page.getByRole("button", { name: "移动所选" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "无法匹配" })).toBeVisible();
  await expect(page.locator(".schedule-move-draft")).toHaveCount(0);
  console.log("PASS: two active matches for CPU4 prevent the entire batch");

  state = publishedWeek();
  await openSchedule();
  const multi = row("192.0.2.1").getByRole("button", { name: /^历史任务 · .*周计划训练/ });
  await multi.click({ modifiers: ["Shift"] });
  const routine = row("192.0.2.9").locator(".schedule-usage-cell button");
  await expect(routine).toBeVisible();
  await expect(routine).not.toHaveAttribute("aria-label", /多机任务/);
  await page.getByLabel("移动到目标机器").selectOption("r-11-1");
  await page.getByRole("button", { name: "移动所选" }).click();
  await page.getByRole("button", { name: "核对变更", exact: true }).click();
  const effects = page.getByRole("list", { name: "常态分配变更" }).getByRole("listitem");
  await expect(effects).toHaveText([
    /暂停.*多模态算法组.*常态训练.*192\.0\.2\.9.*21:00.*00:00/,
    /恢复.*多模态算法组.*常态训练.*192\.0\.2\.1.*21:00.*00:00/,
  ]);
  if (writes !== 1) throw new Error("Review must not commit routine changes");
  await page.getByRole("button", { name: "确认调整", exact: true }).click();
  await expect(page.getByRole("region", { name: "批量调整草稿" })).toHaveCount(0);
  await expect(row("192.0.2.9").getByRole("button", { name: /^历史任务 · .*周计划训练/ })).toBeVisible();
  if (writes !== 2) throw new Error("Weekly move and routine changes must share one commit");
  console.log("PASS: weekly task and ordinary labels, exact routine impact before confirmation, single commit");

  state = publishedWeek();
  for (const [id, priority] of [["r-11-1", "urgent"], ["r-02-1", "high"]]) {
    const day = state.bookings.find(x => x.resourceId === id && x.status === "scheduled");
    state = mutate(state, demoAdmin, { type: "request.changePriority", id: day.requestId, resourceIds: [id],
      priority, confirm: true, note: "保留机器" }, today);
  }
  await openSchedule();
  await multi.click({ modifiers: ["Shift"] });
  await multi.dragTo(row("192.0.2.9").locator(".timeline-cell"));
  await page.getByRole("button", { name: "核对变更", exact: true }).click();
  const warning = page.getByRole("region", { name: "将被替换的高优或紧急排期" });
  const checkbox = warning.getByRole("checkbox", { name: "确认替换以上 1 段排期" });
  const confirm = page.getByRole("button", { name: "确认调整", exact: true });
  await expect(warning).toContainText(/紧急.*多模态算法组.*常态训练.*192\.0\.2\.9.*21:00.*00:00/);
  await expect(confirm).toBeDisabled();
  await checkbox.check();
  await expect(confirm).toBeEnabled();
  await page.getByLabel("调整 周计划训练 的目标机器").selectOption("r-02-1");
  await expect(warning).toContainText(/高优.*192\.0\.2\.17/);
  await expect(checkbox).not.toBeChecked();
  await expect(confirm).toBeDisabled();
  await page.getByLabel("调整 周计划训练 的目标机器").selectOption("r-11-1");
  await expect(checkbox).not.toBeChecked();
  if (writes !== 2) throw new Error("Reviewing elevated reservations must not submit a change");
  await checkbox.check();
  await confirm.click();
  await expect(page.getByRole("region", { name: "批量调整草稿" })).toHaveCount(0);
  if (writes !== 3 || !state.audits.at(-1).summary.includes("紧急 1 段")) throw new Error("Replacement missing from audit");
  console.log("PASS: elevated replacements require fresh confirmation after each draft edit");

  state = publishedWeek();
  const task = state.bookings.find(x => x.purpose === "周计划训练" && x.status === "scheduled");
  state = mutate(state, demoAdmin, { type: "request.reassign", id: task.requestId, resourceIds: [task.resourceId],
    groupId: "g3", purpose: task.purpose }, today);
  await openSchedule();
  await multi.click({ modifiers: ["Shift"] });
  await page.getByLabel("移动到目标机器").selectOption("r-11-1");
  await page.getByRole("button", { name: "移动所选" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "使用组与已发布周计划不一致" })).toBeVisible();
  await page.getByRole("button", { name: "核对变更", exact: true }).click();
  await expect(confirm).toBeDisabled();
  if (writes !== 3) throw new Error("An inconsistent weekly group must not commit");
  console.log("PASS: inconsistent weekly group blocks the move");

  state = fragmentedWeek(today);
  await openSchedule();
  await page.getByRole("button", { name: "批量调整排期" }).click();
  const compact = page.getByRole("button", { name: "整理 2026-12-14 周的 16 机任务" });
  await expect(compact).toBeVisible();
  const night = row("192.0.2.25").getByRole("button", { name: /强化训练/ });
  await night.evaluate(button => button.scrollIntoView({ block: "center", behavior: "instant" }));
  await night.dragTo(row("192.0.2.17").locator(".timeline-cell"));
  await expect(compact).toHaveCount(0);
  await page.getByRole("button", { name: "核对变更", exact: true }).click();
  const linked = page.getByLabel("调整 强化训练 的目标机器");
  await expect(linked).toHaveCount(2);
  await linked.first().selectOption("server-02-1");
  await expect(linked.last()).toHaveValue("server-02-1");
  await page.getByRole("button", { name: "撤销关联时段" }).first().click();
  await expect(linked).toHaveCount(0);
  await compact.click();
  await expect(page.locator(".schedule-move-list li")).toHaveCount(15);
  await expect(confirm).toBeEnabled();
  if (writes !== 3) throw new Error("Rack suggestions must not write to the API");
  await confirm.click();
  await expect(page.getByRole("region", { name: "批量调整草稿" })).toHaveCount(0);
  if (writes !== 4) throw new Error("All 15 moves must share one commit");
  await expect(row("192.0.2.25").getByRole("button", { name: /上下文扩展/ })).toBeVisible();
  console.log("PASS: linked overnight drag, edit, undo and one 16-host compaction write");

  // Run the same swap entirely by hand, with a temporary conflict between the two legs.
  state = fragmentedWeek(today);
  await openSchedule();
  await night.click({ modifiers: ["Shift"] });
  const choose = page.getByLabel("移动到目标机器");
  const moveSelected = page.getByRole("button", { name: "移动所选", exact: true });
  await choose.selectOption("server-02-0");
  await moveSelected.click();
  await expect(page.locator(".schedule-move-conflicts")).toContainText("重叠");
  await row("192.0.2.9").getByRole("button", { name: /上下文扩展/ }).click({ modifiers: ["Shift"] });
  await choose.selectOption("server-11-0");
  await moveSelected.click();
  await page.getByRole("button", { name: "核对变更", exact: true }).click();
  await expect(page.locator(".schedule-move-list li")).toHaveCount(15);
  await expect(linked).toHaveCount(8);
  await expect(confirm).toBeEnabled();
  if (writes !== 4) throw new Error("Intermediate conflicts must stay in the draft");
  await confirm.click();
  await expect(page.getByRole("region", { name: "批量调整草稿" })).toHaveCount(0);
  if (writes !== 5) throw new Error("Manual swap must commit exactly once");
  await expect(row("192.0.2.9").getByRole("button", { name: /强化训练/ })).toBeVisible();
  await page.getByLabel("排期日期").fill("2026-12-15");
  await expect(row("192.0.2.9").getByRole("button", { name: /强化训练/ })).toBeVisible();
  console.log("PASS: manual 4-host overnight and 7-host return swap saves all 15 moves once");
} finally {
  await browser.close();
}
