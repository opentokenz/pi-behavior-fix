// "Before the 15th call": check after 14 executed top-level calls, at the
// next assistant reply. Tool batches cannot be interrupted for an update.
export const PROGRESS_AFTER = 14;

export class ProgressTracker {
  private lastUpdate = Date.now();
  private count = 0;
  private longest = 0;
  private reminded = false;

  get calls() { return this.count; }
  get maxGap() { return this.longest; }
  get checkDue() { return this.calls >= PROGRESS_AFTER; }
  get reminderDue() { return this.checkDue && !this.reminded; }
  get secondsSinceUpdate() { return Math.floor((Date.now() - this.lastUpdate) / 1000); }

  recordTool() {
    this.longest = Math.max(this.longest, ++this.count);
  }

  reminderSent() {
    this.reminded = true;
  }

  reset() {
    this.count = 0;
    this.lastUpdate = Date.now();
    this.reminded = false;
  }
}
