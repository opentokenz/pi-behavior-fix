import { PROGRESS_AFTER } from "./score.ts";

export const PROGRESS_GATE_AFTER = 20;

type ProgressState =
  | { phase: "tracking"; calls: number; lastUpdate: number; nextGate: number }
  | { phase: "reminded"; calls: number; lastUpdate: number; nextGate: number }
  | { phase: "blocked-batch"; calls: number; lastUpdate: number; nextGate: number };

export class ProgressGate {
  private state: ProgressState = this.initialState();

  private initialState(): ProgressState {
    return { phase: "tracking", calls: 0, lastUpdate: Date.now(), nextGate: PROGRESS_GATE_AFTER };
  }

  get calls() { return this.state.calls; }
  get reminderDue() { return this.calls >= PROGRESS_AFTER; }
  get secondsSinceUpdate() { return Math.floor((Date.now() - this.state.lastUpdate) / 1000); }

  toolCall() {
    const state = this.state;
    if (state.phase === "blocked-batch" || (state.phase === "reminded" && state.calls >= state.nextGate)) {
      this.state = {
        ...state,
        phase: "blocked-batch",
        nextGate: state.phase === "reminded" ? state.calls + PROGRESS_GATE_AFTER : state.nextGate,
      };
      return true;
    }
    this.state = { ...state, calls: state.calls + 1 };
    return false;
  }

  reminderSent() {
    if (this.state.phase === "tracking" && this.reminderDue) {
      this.state = { ...this.state, phase: "reminded" };
    }
  }

  assistantMessage(visible: boolean) {
    if (visible) {
      this.state = this.initialState();
    } else if (this.state.phase === "blocked-batch") {
      this.state = { ...this.state, phase: "reminded" };
    }
  }

  userMessage() {
    this.state = this.initialState();
  }
}
