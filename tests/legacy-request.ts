import { mutate } from "../lib/domain";
import type { Action, Actor, Priority, State } from "../lib/types";

/** Create a valid pending fixture, then restore the shape of a request persisted before exclusive intake. */
export function legacyPendingRequest(state: State, actor: Actor, action: Action, now: string) {
  const result = mutate(state, actor, { ...action, priority: action.priority === "normal" ? "high" : action.priority }, now);
  const request = result.requests.at(-1)!;
  request.priority = action.priority as Priority;
  delete request.exclusiveUse;
  const audit = result.audits.at(-1);
  if (audit?.entityId === request.id) audit.after = JSON.stringify(request);
  return result;
}
