import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyState } from "../lib/domain";
import { statePatch, stateViewer } from "../lib/state-patch";
import { StateSync } from "../lib/state-sync";
import type { Actor, PublicState } from "../lib/types";

const admin: Actor = { userId: "admin", role: "admin", groupId: "", displayName: "Admin", email: "", employeeId: "" };
const visitor: Actor = { ...admin, userId: "", role: "visitor" };
const now = 1000;
const view = (actor = admin, revision = 1): PublicState => ({
  ...emptyState(), actor, revision, now: new Date(now).toISOString(), adminConfigured: true,
});
const status = (state: PublicState) => ({
  revision: state.revision, viewer: stateViewer(state.actor), now: state.now,
});
function load(state = view()) {
  const sync = new StateSync();
  assert(sync.receiveFull(sync.startRead(), state, now));
  return sync;
}

test("an idle poll detects logout and a role or group change independently of revision", () => {
  const contact = { ...admin, role: "contact" as const, groupId: "g1" };
  for (const [before, after] of [
    [view(), view(visitor)],
    [view(), view(contact)],
    [view(contact), view({ ...contact, groupId: "g2" })],
  ]) {
    const sync = load(before);
    const read = sync.startRead();
    assert.equal(sync.receiveRevision(read, status(after), now), "replace");
    assert.equal(sync.confirmed, null);
    assert(sync.receiveFull(read, after, now));
    assert.equal(sync.confirmed, after);
  }
});

test("a slow read cannot replace the view during or after a confirmed write", () => {
  const original = view();
  const updated = { ...view(admin, 2), settings: { ...original.settings, announcement: "Saved" } };
  const sync = load(original);
  const stale = sync.startRead();
  assert(sync.startWrite(original));
  assert.equal(sync.receiveFull(stale, original, now), false);
  assert.deepEqual(sync.receiveWrite(statePatch(original, updated)), updated);
  sync.finishWrite();
  assert.equal(sync.receiveFull(stale, original, now), false);
  assert.equal(sync.receiveFull(sync.startRead(), original, now), false);
  assert.deepEqual(sync.confirmed, updated);
});

test("an obsolete probe cannot clear a view after a newer read", () => {
  const sync = load();
  const stale = sync.startRead();
  const confirmed = view(admin, 2);
  assert(sync.receiveFull(sync.startRead(), confirmed, now));
  assert.equal(sync.receiveRevision(stale, status(view(visitor)), now), "ignore");
  assert.equal(sync.confirmed, confirmed);
});

test("a failed optimistic write restores the confirmed state and retries even at the same revision", () => {
  const original = view();
  const sync = load(original);
  assert(sync.startWrite(original));
  const optimistic = { ...original, settings: { ...original.settings, announcement: "Unsaved" } };
  assert.equal(sync.startWrite(optimistic), false);
  assert.equal(sync.requireFull(), original);
  sync.finishWrite();
  const probe = sync.startRead();
  assert.equal(sync.receiveRevision(probe, status(original), now), "refresh");
  assert(sync.receiveFull(probe, original, now));
  assert.equal(sync.receiveRevision(sync.startRead(), status(original), now), "ignore");
});

test("a patch for another identity or a different base revision requires a clean reload", () => {
  const original = view();
  for (const patch of [
    statePatch(view(visitor), view(visitor, 2)),
    statePatch(view(admin, 2), view(admin, 3)),
    statePatch(original, view(admin, 3)),
  ]) {
    const sync = load(original);
    assert(sync.startWrite(original));
    assert.equal(sync.receiveWrite(patch), null);
    assert.equal(sync.confirmed, null);
  }
});
