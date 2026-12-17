import { test } from "node:test";
import assert from "node:assert/strict";
import { ProgressGate } from "../src/progress-gate.ts";

test("progress gate reminds at ten, blocks after twenty, and opens the next recovery window", () => {
  const gate = new ProgressGate();
  for (let i = 0; i < 10; i++) assert.equal(gate.toolCall(), false);
  assert.equal(gate.calls, 10);
  assert.equal(gate.reminderDue, true);
  gate.reminderSent();

  for (let i = 0; i < 10; i++) assert.equal(gate.toolCall(), false);
  assert.equal(gate.calls, 20);
  assert.equal(gate.toolCall(), true);
  assert.equal(gate.toolCall(), true); // Keep the rest of this parallel batch blocked.

  gate.assistantMessage(false);
  assert.equal(gate.calls, 20);
  for (let i = 0; i < 20; i++) assert.equal(gate.toolCall(), false);
  assert.equal(gate.calls, 40);
  assert.equal(gate.toolCall(), true);

  gate.assistantMessage(true);
  assert.equal(gate.calls, 0);
  assert.equal(gate.reminderDue, false);
});

test("a user steer resets the gate and visible progress resets its elapsed timer", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const gate = new ProgressGate();
  for (let i = 0; i < 10; i++) gate.toolCall();
  t.mock.timers.tick(300_000);
  assert.equal(gate.secondsSinceUpdate, 300);
  gate.userMessage();
  assert.equal(gate.calls, 0);
  assert.equal(gate.reminderDue, false);
  assert.equal(gate.secondsSinceUpdate, 0);
});
