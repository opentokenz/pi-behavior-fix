import { test } from "node:test";
import assert from "node:assert/strict";
import { ProgressTracker } from "../src/progress-gate.ts";

test("live reminder and scoring share the fourteenth call boundary", () => {
  const progress = new ProgressTracker();
  for (let i = 0; i < 13; i++) progress.recordTool();
  assert.equal(progress.checkDue, false);
  assert.equal(progress.reminderDue, false);
  progress.recordTool();
  assert.equal(progress.calls, 14);
  assert.equal(progress.checkDue, true);
  assert.equal(progress.reminderDue, true);
  progress.reminderSent();
  progress.recordTool();
  assert.equal(progress.calls, 15);
  assert.equal(progress.checkDue, true);
  assert.equal(progress.reminderDue, false);
});

test("a new user message or visible progress can reset reminder and timer without dropping run history", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const progress = new ProgressTracker();
  for (let i = 0; i < 20; i++) progress.recordTool();
  progress.reminderSent();
  t.mock.timers.tick(300_000);
  assert.equal(progress.secondsSinceUpdate, 300);
  progress.reset();
  assert.equal(progress.calls, 0);
  assert.equal(progress.maxGap, 20);
  assert.equal(progress.secondsSinceUpdate, 0);
  assert.equal(progress.reminderDue, false);
  for (let i = 0; i < 14; i++) progress.recordTool();
  assert.equal(progress.reminderDue, true);
});
