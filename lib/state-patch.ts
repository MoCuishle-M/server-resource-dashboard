import type { Actor, PublicState } from "./types";

export function stateViewer(actor: Pick<Actor, "userId" | "role" | "groupId">) {
  return JSON.stringify([actor.userId, actor.role, actor.groupId]);
}

export type StateRevision = { revision: number; viewer: string; now: string };

// Entity tables a write can touch. Everything else in a response is small
// enough to send whole.
export const patchedCollections = [
  "resources",
  "groups",
  "accounts",
  "requests",
  "bookings",
  "audits",
  "invitations",
  "weeklyPlans",
  "weeklyDemands",
] as const;
type Collection = (typeof patchedCollections)[number];
type Row = { id: string };
export type StatePatch = Omit<PublicState, Collection> & {
  patch: true;
  baseRevision: number;
  removed: Partial<Record<Collection, string[]>>;
} & Partial<Record<Collection, Row[]>>;

const rows = (state: PublicState, key: Collection) => state[key] as unknown as Row[];

// Diff two serialized views of the same actor, so redaction is already applied
// and the patch carries exactly what that actor's page should change.
export function statePatch(before: PublicState, after: PublicState): StatePatch {
  const patch = { ...after, patch: true as const, baseRevision: before.revision, removed: {} } as StatePatch;
  for (const key of patchedCollections) {
    const previous = new Map(rows(before, key).map((row) => [row.id, JSON.stringify(row)]));
    const current = rows(after, key);
    const changed = current.filter((row) => previous.get(row.id) !== JSON.stringify(row));
    const live = new Set(current.map((row) => row.id));
    const removed = [...previous.keys()].filter((id) => !live.has(id));
    (patch as Record<string, unknown>)[key] = changed;
    if (removed.length) patch.removed[key] = removed;
  }
  return patch;
}

// Fold a patch into the state the page already holds.
export function applyStatePatch(previous: PublicState, patch: StatePatch): PublicState {
  const { patch: _marker, baseRevision: _base, removed: _removed, ...changes } = patch;
  const next = { ...previous, ...changes } as PublicState;
  for (const key of patchedCollections) {
    const changed = (patch[key] ?? []) as Row[];
    const removed = patch.removed?.[key] ?? [];
    if (!changed.length && !removed.length) {
      (next as Record<string, unknown>)[key] = previous[key];
      continue;
    }
    const byId = new Map(rows(previous, key).map((row) => [row.id, row]));
    for (const id of removed) byId.delete(id);
    for (const row of changed) byId.set(row.id, row);
    (next as Record<string, unknown>)[key] = [...byId.values()];
  }
  return next;
}
