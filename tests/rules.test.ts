import { test } from "node:test";
import assert from "node:assert/strict";
import { RuleRuntime, RULES, type RunRecord } from "../src/rules.ts";
import type { ObserverSignal } from "../src/observer.ts";
import type { RepoInfo } from "../src/repositories.ts";

const repoA: RepoInfo = { key: "git:aaaaaaaaaaaa", kind: "git", root: "/repo/a" };
const repoB: RepoInfo = { key: "git:bbbbbbbbbbbb", kind: "git", root: "/repo/b" };
const invalidated = (repo: RepoInfo, commands: string[]): ObserverSignal => ({ type: "invalidated", repo, cause: "mutation", operation: 1, commands });
const mismatch = (repo: RepoInfo, path: string): ObserverSignal => ({ type: "edit-mismatch", repo, path, operation: 1 });
const mutation = (repo: RepoInfo, path: string): ObserverSignal => ({ type: "mutation", repo, path, operation: 2 });
const validation = (repo: RepoInfo, passed: boolean | undefined, signature?: string, command = "npm test"): ObserverSignal => ({
  type: "validation", repo, command, passed, operation: 3, ...(signature ? { signature } : {}),
});

test("edit-mismatch delivers once, resolves on a successful edit, and records correction content without raw paths", () => {
  const runtime = new RuleRuntime("on");
  runtime.observe([mismatch(repoA, "/very/secret/file.ts")]);
  const injections = runtime.prepareContext();
  assert.equal(injections.length, 1);
  assert.equal(injections[0].ruleId, "edit-mismatch");
  assert.match(injections[0].text, /重新 read/);
  assert.equal(runtime.beforeSettle("completed").block, false);

  runtime.observe([mutation(repoA, "/very/secret/file.ts")]);
  const record: RunRecord = runtime.serialize();
  assert.equal(record.obligations.length, 1);
  assert.equal(record.obligations[0].state, "resolved");
  assert.equal(record.rules.find(rule => rule.id === "edit-mismatch")!.delivered, 1);
  assert.equal(record.rules.find(rule => rule.id === "edit-mismatch")!.resolved, 1);
  const text = JSON.stringify(record);
  assert.match(text, /重新 read/);
  assert.doesNotMatch(text, /secret|file\.ts/);
  assert.equal(record.injection.delivered, 1);
  assert.ok(record.injection.bytes > 0);
});

test("rule priority orders injections and repeated triggers obey cooldown and session limits", () => {
  const runtime = new RuleRuntime("on");
  runtime.observe([mismatch(repoA, "/repo/a/x.ts"), invalidated(repoA, ["npm test"])]);
  const first = runtime.prepareContext();
  assert.deepEqual(first.map(injection => injection.ruleId), ["verify-invalidated", "edit-mismatch"]);

  runtime.observe([mutation(repoA, "/repo/a/x.ts")]);
  runtime.observe([mismatch(repoA, "/repo/a/x.ts")]);
  assert.equal(runtime.prepareContext().length, 0);
  runtime.observe([mismatch(repoA, "/repo/a/x.ts")]);
  assert.equal(runtime.prepareContext().length, 0);
  runtime.observe([mismatch(repoA, "/repo/a/x.ts")]);
  assert.equal(runtime.prepareContext().length, 1);
  runtime.observe([mutation(repoA, "/repo/a/x.ts")]);

  for (let cycle = 0; cycle < 2; cycle++) {
    runtime.observe([mismatch(repoA, "/repo/a/x.ts")]);
    assert.equal(runtime.prepareContext().length, 0);
    runtime.observe([mismatch(repoA, "/repo/a/x.ts")]);
    assert.equal(runtime.prepareContext().length, 0);
    runtime.observe([mismatch(repoA, "/repo/a/x.ts")]);
    assert.equal(runtime.prepareContext().length, cycle === 0 ? 1 : 0);
    runtime.observe([mutation(repoA, "/repo/a/x.ts")]);
  }
  runtime.observe([mismatch(repoA, "/repo/a/x.ts")]);
  assert.equal(runtime.prepareContext().length, 0);
  const record = runtime.serialize();
  assert.ok(record.trace.some(entry => entry.kind === "suppressed" && entry.reason === "cooldown"));
  assert.ok(record.trace.some(entry => entry.kind === "suppressed" && entry.reason === "session_limit"));
});

test("verify-invalidated opens a completion gate once and resolves only on the same passing command", () => {
  const runtime = new RuleRuntime("on", { gateMax: 2 });
  runtime.observe([invalidated(repoA, ["npm test"])]);
  assert.equal(runtime.prepareContext().length, 1);
  const blocked = runtime.beforeSettle("completed");
  assert.equal(blocked.block, true);
  assert.match(blocked.message ?? "", /npm test/);
  assert.equal(runtime.beforeSettle("completed").block, false);

  runtime.observe([validation(repoA, false)]);
  assert.equal(runtime.beforeSettle("completed").block, false);
  runtime.observe([validation(repoA, true)]);
  assert.equal(runtime.beforeSettle("completed").block, false);
  const record = runtime.serialize();
  assert.equal(record.gate.refusals, 1);
  assert.equal(record.gate.blocked, true);
  assert.equal(record.obligations.find(obligation => obligation.rule === "verify-invalidated")!.state, "resolved");
  assert.match(record.gate.lastMessage ?? "", /npm test/);
  const serialized = JSON.stringify(record);
  assert.match(serialized, /npm test/);
  assert.doesNotMatch(serialized, /\/repo\/a/);
});

test("verify-invalidated gate stays open until every invalidated command passes", () => {
  const runtime = new RuleRuntime("on", { gateMax: 2 });
  runtime.observe([invalidated(repoA, ["npm test", "npm run lint"])]);
  assert.equal(runtime.prepareContext().length, 1);
  const first = runtime.beforeSettle("completed");
  assert.equal(first.block, true);
  assert.match(first.message ?? "", /npm test/);
  assert.match(first.message ?? "", /npm run lint/);

  runtime.observe([validation(repoA, true, undefined, "npm test")]);
  const second = runtime.beforeSettle("completed");
  assert.equal(second.block, true);
  assert.match(second.message ?? "", /npm run lint/);
  assert.doesNotMatch(second.message ?? "", /npm test/);

  runtime.observe([validation(repoA, true, undefined, "npm run lint")]);
  assert.equal(runtime.beforeSettle("completed").block, false);
  const record = runtime.serialize();
  assert.equal(record.obligations.find(obligation => obligation.rule === "verify-invalidated")!.state, "resolved");
  assert.ok(record.trace.some(entry => entry.kind === "progress" && entry.rule === "verify-invalidated"));
});

test("gate limits distinct refusals and can be disabled without dropping deterministic reminders", () => {
  const limited = new RuleRuntime("on", { gateMax: 1 });
  limited.observe([invalidated(repoA, ["npm test"])]);
  limited.prepareContext();
  assert.equal(limited.beforeSettle("completed").block, true);
  limited.observe([invalidated(repoB, ["npm run build"])]);
  limited.prepareContext();
  assert.equal(limited.beforeSettle("completed").block, false);
  const limitedRecord = limited.serialize();
  assert.equal(limitedRecord.gate.refusals, 1);
  assert.ok(limitedRecord.trace.some(entry => entry.kind === "gate" && entry.reason === "session_limit"));

  const disabled = new RuleRuntime("on", { gateEnabled: false });
  disabled.observe([invalidated(repoA, ["npm test"])]);
  const injections = disabled.prepareContext();
  assert.equal(injections.length, 1);
  assert.equal(disabled.beforeSettle("completed").block, false);
  const disabledRecord = disabled.serialize();
  assert.equal(disabledRecord.gate.enabled, false);
  assert.equal(disabledRecord.gate.refusals, 0);
  assert.equal(disabledRecord.obligations[0].gate, false);
});

test("repeated or persistent verification failures produce a bounded repair-ledger reminder", () => {
  const runtime = new RuleRuntime("on");
  runtime.observe([validation(repoA, false, "one")]);
  runtime.observe([validation(repoA, false, "two")]);
  assert.equal(runtime.prepareContext().length, 0);
  runtime.observe([validation(repoA, false, "three")]);
  const injections = runtime.prepareContext();
  assert.equal(injections.length, 1);
  assert.equal(injections[0].ruleId, "stuck-repair");
  assert.match(injections[0].text, /连续 3 次验证失败/);
  runtime.observe([validation(repoA, true)]);
  const record = runtime.serialize();
  assert.equal(record.obligations.find(obligation => obligation.rule === "stuck-repair")!.state, "resolved");
  assert.equal(record.rules.find(rule => rule.id === "stuck-repair")!.delivered, 1);
  assert.equal(record.rules.find(rule => rule.id === "stuck-repair")!.resolved, 1);

  const repeated = new RuleRuntime("on");
  repeated.observe([validation(repoA, false, "same")]);
  repeated.observe([validation(repoA, false, "same")]);
  const repeatedInjections = repeated.prepareContext();
  assert.equal(repeatedInjections.length, 1);
  assert.equal(repeatedInjections[0].ruleId, "stuck-repair");
  assert.match(repeatedInjections[0].text, /签名重复 2 次/);
});

test("turn injection budget suppresses oversized rule output without arming an obligation", () => {
  const runtime = new RuleRuntime("on");
  const commands = Array.from({ length: 50 }, (_, index) => `npm test --suite-${index}-${"x".repeat(90)}`);
  runtime.observe([invalidated(repoA, commands)]);
  assert.equal(runtime.prepareContext().length, 0);
  const record = runtime.serialize();
  assert.equal(record.injection.delivered, 0);
  assert.equal(record.injection.bytes, 0);
  assert.equal(record.injection.dropped, 1);
  assert.equal(record.obligations.length, 0);
  assert.ok(record.trace.some(entry => entry.kind === "suppressed" && entry.reason === "turn_budget"));
  assert.doesNotMatch(JSON.stringify(record), /suite-/);
});

test("observe mode and A/B shadow arms record proposals without injecting or arming obligations", () => {
  const observed = new RuleRuntime("observe", { sessionId: "session-1", abSeed: "seed" });
  observed.observe([invalidated(repoA, ["npm test"])]);
  assert.deepEqual(observed.prepareContext(), []);
  const observedRecord = observed.serialize();
  assert.equal(observedRecord.mode, "observe");
  assert.equal(observedRecord.injection.delivered, 0);
  assert.equal(observedRecord.injection.bytes, 0);
  assert.equal(observedRecord.rules.find(rule => rule.id === "verify-invalidated")!.proposed, 1);
  assert.equal(observedRecord.obligations.length, 0);
  assert.equal(observedRecord.ab?.arms["verify-invalidated"], "observe");
  assert.match(JSON.stringify(observedRecord), /npm test/);

  const first = new RuleRuntime("on", { sessionId: "session-1", abSeed: "seed" });
  const second = new RuleRuntime("on", { sessionId: "session-1", abSeed: "seed" });
  assert.deepEqual(RULES.map(rule => first.armFor(rule.id)), RULES.map(rule => second.armFor(rule.id)));

  let shadowSeed: string | undefined;
  for (let index = 0; index < 32; index++) {
    const candidate = `shadow-${index}`;
    if (new RuleRuntime("on", { sessionId: "ab-session", abSeed: candidate }).armFor("verify-invalidated") === "observe") {
      shadowSeed = candidate;
      break;
    }
  }
  assert.ok(shadowSeed);
  const shadow = new RuleRuntime("on", { sessionId: "ab-session", abSeed: shadowSeed });
  shadow.observe([invalidated(repoA, ["npm test"])]);
  assert.deepEqual(shadow.prepareContext(), []);
  const shadowRecord = shadow.serialize();
  assert.equal(shadowRecord.ab?.arms["verify-invalidated"], "observe");
  assert.equal(shadowRecord.rules.find(rule => rule.id === "verify-invalidated")!.proposed, 1);
  assert.equal(shadowRecord.injection.delivered, 0);
  assert.equal(shadowRecord.obligations.length, 0);
});

test("observe-arm proposals report zero bytes and do not consume cooldown or session-limit counters", () => {
  const runtime = new RuleRuntime("observe", { sessionId: "observe-counters" });
  for (let index = 0; index < 4; index++) {
    runtime.observe([invalidated(repoA, ["npm test"])]);
    assert.deepEqual(runtime.prepareContext(), []);
  }
  const record = runtime.serialize();
  const verify = record.rules.find(rule => rule.id === "verify-invalidated")!;
  assert.equal(verify.proposed, 4);
  assert.equal(verify.suppressed, 0);
  const proposed = record.trace.filter(entry => entry.kind === "proposed");
  assert.equal(proposed.length, 4);
  assert.ok(proposed.every(entry => entry.bytes === 0));
});

test("observe-arm proposals neither consume nor get dropped by the active injection budget", () => {
  let seed: string | undefined;
  for (let index = 0; index < 128; index++) {
    const candidate = `budget-${index}`;
    const runtime = new RuleRuntime("on", { sessionId: "ab-budget", abSeed: candidate });
    if (runtime.armFor("verify-invalidated") === "observe" && runtime.armFor("edit-mismatch") === "active") {
      seed = candidate;
      break;
    }
  }
  assert.ok(seed);
  const runtime = new RuleRuntime("on", { sessionId: "ab-budget", abSeed: seed });
  const commands = Array.from({ length: 50 }, (_, index) => `npm test --suite-${index}-${"x".repeat(90)}`);
  runtime.observe([invalidated(repoA, commands), mismatch(repoA, "/repo/a/x.ts")]);
  const injections = runtime.prepareContext();
  assert.deepEqual(injections.map(injection => injection.ruleId), ["edit-mismatch"]);
  const record = runtime.serialize();
  const verify = record.rules.find(rule => rule.id === "verify-invalidated")!;
  assert.equal(verify.proposed, 1);
  assert.equal(verify.suppressed, 0);
  assert.equal(record.injection.dropped, 0);
  assert.equal(record.injection.delivered, 1);
});

test("open obligations expire or remain unresolved at finish and record that state", () => {
  const runtime = new RuleRuntime("on");
  runtime.observe([mismatch(repoA, "/repo/a/x.ts")]);
  runtime.prepareContext();
  runtime.prepareContext();
  runtime.prepareContext();
  const record = runtime.serialize();
  assert.equal(record.obligations[0].state, "unresolved");
  assert.equal(record.rules.find(rule => rule.id === "edit-mismatch")!.unresolved, 1);
});

test("a resolved gate obligation allows a fresh refusal for the same command", () => {
  const runtime = new RuleRuntime("on", { gateMax: 2 });
  runtime.observe([invalidated(repoA, ["npm test"])]);
  assert.equal(runtime.prepareContext().length, 1);
  assert.equal(runtime.beforeSettle("completed").block, true);
  runtime.observe([validation(repoA, true)]);
  runtime.observe([invalidated(repoA, ["npm test"])]);
  assert.equal(runtime.prepareContext().length, 1);
  assert.equal(runtime.beforeSettle("completed").block, true);
  assert.equal(runtime.beforeSettle("completed").block, false);
  runtime.observe([validation(repoA, true)]);
  const record = runtime.serialize();
  assert.equal(record.gate.refusals, 2);
  assert.equal(record.obligations.length, 2);
  assert.ok(record.obligations.every(obligation => obligation.state === "resolved"));
  assert.ok(!record.trace.some(entry => entry.kind === "gate" && entry.reason === "unresolved_state_limit"));
});

test("expired edit-mismatch obligations no longer block later reminders", () => {
  const runtime = new RuleRuntime("on");
  runtime.observe([mismatch(repoA, "/repo/a/x.ts")]);
  assert.equal(runtime.prepareContext().length, 1);
  for (let index = 0; index < 4; index++) assert.equal(runtime.prepareContext().length, 0);
  runtime.observe([mismatch(repoA, "/repo/a/x.ts")]);
  const injections = runtime.prepareContext();
  assert.equal(injections.length, 1);
  assert.equal(injections[0].ruleId, "edit-mismatch");
  const record = runtime.serialize();
  assert.ok(record.trace.some(entry => entry.kind === "unresolved" && entry.reason === "deadline" && entry.rule === "edit-mismatch"));
});

test("long verification commands keep distinct identities and full runnable references", () => {
  const shared = "npm test --" + "a".repeat(120);
  const first = `${shared}-first`;
  const second = `${shared}-second`;
  const runtime = new RuleRuntime("on", { gateMax: 2 });
  runtime.observe([invalidated(repoA, [first, second])]);
  const injections = runtime.prepareContext();
  assert.equal(injections.length, 1);
  assert.ok(injections[0].text.includes(first));
  assert.ok(injections[0].text.includes(second));
  runtime.observe([validation(repoA, true, undefined, first)]);
  const blocked = runtime.beforeSettle("completed");
  assert.equal(blocked.block, true);
  assert.ok((blocked.message ?? "").includes(second));
  assert.equal((blocked.message ?? "").includes(first), false);
  runtime.observe([validation(repoA, true, undefined, second)]);
  assert.equal(runtime.beforeSettle("completed").block, false);
});

test("persisted corrections redact absolute paths from verification commands", () => {
  const runtime = new RuleRuntime("on");
  const commands = [
    "cd /Users/alice/private/repo && npm test",
    "npm --prefix /srv/secret/project test",
    "npm --prefix=/opt/very/private test",
    "npm --cwd '/var/tmp/hidden dir' test",
    "npm -C/tmp/hidden test",
  ];
  runtime.observe([invalidated(repoA, commands)]);
  const injections = runtime.prepareContext();
  assert.equal(injections.length, 1);
  assert.match(injections[0].text, /\/Users\/alice\/private\/repo/);
  const blocked = runtime.beforeSettle("completed");
  assert.equal(blocked.block, true);
  assert.match(blocked.message ?? "", /\/Users\/alice\/private\/repo/);
  const serialized = JSON.stringify(runtime.serialize());
  assert.doesNotMatch(serialized, /\/Users\/alice|\/srv\/secret|\/opt\/very|\/var\/tmp\/hidden|\/tmp\/hidden/);
  assert.match(serialized, /<path>/);
});
