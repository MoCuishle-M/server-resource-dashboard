import { build } from "esbuild";
import { chromium, expect } from "playwright/test";

const base = process.env.BASE_URL ?? "http://127.0.0.1:5173";
const bundled = await build({
  stdin: { contents: 'export { demoState, demoAdmin } from "./lib/demo"; export { mutate, serializePublic } from "./lib/domain";',
    resolveDir: process.cwd() },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { demoState, demoAdmin, mutate, serializePublic } = await import(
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
  await page.goto(base);
  await page.getByRole("button", { name: "使用排期", exact: true }).click();
  await page.getByLabel("排期日期").fill("2026-12-14");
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
  await first.dragTo(row("192.0.2.9").locator(".timeline-cell"));
  await expect(row("192.0.2.9").locator(".timeline-booking")).toHaveCount(2);
  await expect(row("192.0.2.10").locator(".schedule-move-draft")).toHaveCount(1);
  await expect(page.locator(".schedule-move-conflicts")).toContainText("重叠");
  await page.getByRole("button", { name: "核对变更", exact: true }).click();
  await expect(page.getByRole("button", { name: "确认调整", exact: true })).toBeDisabled();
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
  await second.dragTo(row("192.0.2.1").locator(".timeline-cell"));
  await expect(page.locator(".schedule-move-conflicts")).toHaveCount(0);
  if (writes !== 0) throw new Error("Draft moves must not write to the API");
  await page.getByRole("button", { name: "核对变更", exact: true }).click();
  await expect(page.locator(".schedule-move-list li")).toHaveCount(16);
  await page.getByRole("button", { name: "确认调整", exact: true }).click();
  await expect(row("192.0.2.1").getByRole("button", { name: /Swap Team B/ })).toBeVisible();
  await expect(row("192.0.2.10").getByRole("button", { name: /Swap Team A/ })).toBeVisible();
  await expect(row("192.0.2.17").getByRole("button", { name: /Swap Team B/ })).toBeVisible();
  if (writes !== 1) throw new Error("The swap must commit through one API write");
  console.log("PASS: plain click opens priority, Shift and manual selection stay within one cabinet, eight-node swap and single write");
} finally {
  await browser.close();
}
