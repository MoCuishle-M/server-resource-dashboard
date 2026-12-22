import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium, expect } from "playwright/test";

const base = process.env.BASE_URL ?? "http://127.0.0.1:5173";
const built = await build({
  stdin: {
    contents: `
      export { meetingDemo } from "./lib/meeting-demo";
      export { mutate, serializePublic } from "./lib/domain";
      export { meetingMulti } from "./lib/weekly-meeting";
      export { statePatch, stateViewer } from "./lib/state-patch";
    `,
    resolveDir: process.cwd(),
  },
  bundle: true, format: "esm", platform: "node", write: false,
});
const { meetingDemo, mutate, serializePublic, meetingMulti, statePatch, stateViewer } = await import(
  "data:text/javascript;base64," + Buffer.from(built.outputFiles[0].text).toString("base64")
);
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
const button = (page, name) => page.getByRole("button", { name, exact: true });
const revision = (state) => ({ revision: state.revision, viewer: stateViewer(state.actor), now: state.now });

async function scenario(run) {
  const page = await browser.newPage();
  try {
    await page.clock.install({ time: new Date() });
    await page.route("https://fonts.googleapis.com/**", (route) => route.abort());
    await page.route("**/api/npu-live/fleet", (route) => route.fulfill({ json: [] }));
    await run(page, meetingDemo());
  } finally {
    await page.close();
  }
}

try {
  await scenario(async (page, state) => {
    const visitor = serializePublic(state,
      { userId: "", role: "visitor", groupId: "", displayName: "访客", email: "", employeeId: "" },
      state.now, true);
    let view = state;
    const visitorRead = Promise.withResolvers();
    await page.route("**/api/state", async (route) => {
      if (view === visitor) await visitorRead.promise;
      await route.fulfill({ json: view });
    });
    await page.route("**/api/revision", (route) => route.fulfill({ json: revision(view) }));
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await button(page, "网站设置").click();
    await expect(page.getByLabel("公告内容")).toBeVisible();
    view = visitor;
    await page.clock.fastForward(31000);
    await expect(page.getByLabel("公告内容")).toHaveCount(0);
    visitorRead.resolve();
    await expect(page.getByRole("link", { name: /登录/ }).first()).toBeVisible();
  });

  await scenario(async (page, original) => {
    original.settings.announcement = "旧公告";
    let state = original;
    const refreshStarted = Promise.withResolvers();
    const refreshResponse = Promise.withResolvers();
    let reads = 0;
    await page.route("**/api/state", async (route) => {
      const snapshot = state;
      if (++reads === 2) {
        refreshStarted.resolve();
        await refreshResponse.promise;
      }
      await route.fulfill({ json: snapshot });
    });
    await page.route("**/api/revision", (route) => route.fulfill({ json: revision(state) }));
    await page.route("**/api/action", async (route) => {
      const action = route.request().postDataJSON();
      assert.equal(action.viewer, stateViewer(state.actor));
      assert.equal(action.revision, state.revision);
      const next = { ...state, ...mutate(state, state.actor, action, state.now) };
      const patch = statePatch(state, next);
      state = next;
      await route.fulfill({ json: patch });
    });
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await button(page, "网站设置").click();
    await page.clock.setSystemTime(Date.now() + 11 * 60000);
    await page.clock.fastForward(31000);
    await refreshStarted.promise;
    const announcement = page.getByLabel("公告内容");
    await announcement.fill("已保存公告");
    await button(page, "保存公告与签名").click();
    await expect(page.getByRole("status").filter({ hasText: "公告与作者签名已保存" })).toBeVisible();
    const staleResponse = page.waitForResponse((response) => response.url().endsWith("/api/state"));
    refreshResponse.resolve();
    await (await staleResponse).finished();
    await page.clock.runFor(100);
    await expect(announcement).toHaveValue("已保存公告");
  });

  await scenario(async (page, state) => {
    let offline = false;
    let reads = 0;
    await page.route("**/api/state", (route) => {
      reads++;
      return offline ? route.abort() : route.fulfill({ json: state });
    });
    await page.route("**/api/revision", (route) => route.fulfill({ json: revision(state) }));
    await page.route("**/api/action", (route) => {
      offline = true;
      return route.abort();
    });
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await button(page, "每周需求与排期").click();
    await button(page, "多机任务").click();
    await button(page, "查看任务明细").click();
    const star = button(page, "高优 奖励模型");
    await expect(star).toHaveAttribute("aria-pressed", "false");
    await star.click();
    await expect.poll(() => reads).toBe(2);
    await expect(star).toHaveAttribute("aria-pressed", "false");
    offline = false;
    await page.clock.fastForward(31000);
    await expect.poll(() => reads).toBe(3);
    await expect(star).toHaveAttribute("aria-pressed", "false");
  });

  await scenario(async (page, original) => {
    const plan = original.weeklyPlans[0];
    const preview = meetingMulti(original, plan, original.now);
    const task = plan.v2.sections.multi.demands.find(d => preview.assignments.get(d.id)?.length > 1);
    assert(task);
    const published = mutate(original, original.actor, {
      type: "weekly.meeting.publish", planId: plan.id, section: "multi", reviewedRevision: original.revision, ids: [task.id],
    }, original.now);
    const cancelled = published.requests.find(request => request.weeklyDemandId === task.id);
    assert(cancelled);
    const state = mutate(published, original.actor, { type: "request.cancel", id: cancelled.id }, original.now);
    await page.route("**/api/state", (route) => route.fulfill({
      json: serializePublic(state, original.actor, original.now, true),
    }));
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await button(page, "每周需求与排期").click();
    await button(page, "多机任务").click();
    const card = page.locator(".wm-chip").filter({ hasText: task.title }).first();
    const count = Number(await card.locator("b").innerText());
    assert(count < (task.negotiated ?? task.desired));
    await expect(card).toHaveAttribute("title", new RegExp(" · " + count + "台"));
  });
  console.log("PASS: session changes, stale full responses, failed optimistic writes and published tooltip counts");
} finally {
  await browser.close();
}
