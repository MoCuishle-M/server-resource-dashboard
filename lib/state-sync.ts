import { applyStatePatch, stateViewer, type StatePatch, type StateRevision } from "./state-patch";
import type { PublicState } from "./types";

const fullRefreshInterval = 10 * 60 * 1000;

export class StateSync {
  confirmed: PublicState | null = null;
  writing = false;
  private readSequence = 0;
  private nextFullReadAt = 0;

  startRead() {
    return ++this.readSequence;
  }

  isCurrentRead(sequence: number) {
    return !this.writing && sequence === this.readSequence;
  }

  fullReadDue(now: number) {
    return now >= this.nextFullReadAt;
  }

  receiveFull(sequence: number, state: PublicState, now: number) {
    if (!this.isCurrentRead(sequence)) return false;
    if (this.confirmed && stateViewer(state.actor) === stateViewer(this.confirmed.actor) &&
        state.revision < this.confirmed.revision) return false;
    this.confirmed = state;
    this.nextFullReadAt = now + fullRefreshInterval;
    return true;
  }

  receiveRevision(sequence: number, status: StateRevision, now: number) {
    if (!this.isCurrentRead(sequence)) return "ignore";
    if (this.confirmed && status.viewer !== stateViewer(this.confirmed.actor)) {
      this.requireFull(true);
      return "replace";
    }
    return status.revision !== this.confirmed?.revision || this.fullReadDue(now)
      ? "refresh" : "ignore";
  }

  startWrite(state: PublicState) {
    if (this.writing || this.confirmed !== state) return false;
    ++this.readSequence;
    this.writing = true;
    return true;
  }

  receiveWrite(result: PublicState | StatePatch) {
    const base = this.confirmed;
    if (!this.writing || !base) return null;
    if (stateViewer(result.actor) !== stateViewer(base.actor) || result.revision !== base.revision + 1)
      return this.requireFull(true);
    if ("patch" in result && result.patch) {
      if (result.baseRevision !== base.revision) return this.requireFull(true);
      this.confirmed = applyStatePatch(base, result);
    } else {
      this.confirmed = result as PublicState;
    }
    return this.confirmed;
  }

  requireFull(clear = false) {
    this.nextFullReadAt = 0;
    if (clear) this.confirmed = null;
    return this.confirmed;
  }

  finishWrite() {
    this.writing = false;
  }
}
