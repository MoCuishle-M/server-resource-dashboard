import test from "node:test";
import assert from "node:assert/strict";
import { applyStatePatch, statePatch } from "../lib/state-patch";
import { emptyState } from "../lib/domain";
import type { Actor, PublicState, Resource } from "../lib/types";

const actor: Actor = { userId: "u1", displayName: "管理员", email: "a@test", role: "admin", groupId: "", employeeId: "" };
const resource = (id: string, name: string): Resource => ({
  id, name, type: "A5", ip: "10.0.0." + id, accessMode: "bare", sharingMode: "exclusive",
  location: "蓝区", note: "", status: "available", deleted: false,
  createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
});
const view = (resources: Resource[], extra: Partial<PublicState> = {}): PublicState => ({
  ...emptyState(), resources, actor, now: "2026-12-22T00:00:00.000Z", adminConfigured: true, ...extra,
});

test("a patch carries only the rows a write changed, added or removed", () => {
  const before = view([resource("r1", "甲"), resource("r2", "乙"), resource("r3", "丙")]);
  const after = view([resource("r1", "甲"), { ...resource("r2", "乙改"), updatedAt: "2026-12-22T01:00:00.000Z" }, resource("r4", "丁")], { revision: 7 });
  const patch = statePatch(before, after);
  assert.deepEqual(patch.resources?.map((r) => r.id), ["r2", "r4"]);
  assert.deepEqual(patch.removed.resources, ["r3"]);
  assert.equal(patch.revision, 7);
  assert.equal(patch.baseRevision, before.revision);
  assert.deepEqual(patch.bookings, []);
  assert.deepEqual(patch.removed.bookings, undefined);
});

test("applying a patch reproduces the full response the server would have sent", () => {
  const before = view([resource("r1", "甲"), resource("r2", "乙"), resource("r3", "丙")]);
  const after = view([resource("r1", "甲"), { ...resource("r2", "乙改"), updatedAt: "2026-12-22T01:00:00.000Z" }, resource("r4", "丁")], { revision: 7 });
  const merged = applyStatePatch(before, statePatch(before, after));
  const byId = (s: PublicState) => new Map(s.resources.map((r) => [r.id, JSON.stringify(r)]));
  assert.deepEqual(byId(merged), byId(after));
  assert.equal(merged.revision, after.revision);
  assert.equal("patch" in merged, false);
  assert.equal("baseRevision" in merged, false);
  assert.equal("removed" in merged, false);
});

test("untouched collections keep the rows the page already holds", () => {
  const before = view([resource("r1", "甲")], {
    audits: [{ id: "a1", at: "2026-12-20T00:00:00.000Z", actorId: "u1", actorName: "管理员", action: "新增服务器", entityType: "resource", entityId: "r1", summary: "新增甲", before: "", after: "" }],
  });
  // The server loads no audit history for a write, so its view has none to diff.
  const after = view([resource("r1", "甲"), resource("r9", "新")], { revision: 2 });
  const merged = applyStatePatch(before, statePatch(view([resource("r1", "甲")]), after));
  assert.deepEqual(merged.audits.map((a) => a.id), ["a1"]);
  assert.deepEqual(merged.resources.map((r) => r.id), ["r1", "r9"]);
});
