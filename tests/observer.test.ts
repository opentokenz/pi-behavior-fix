import { test } from "node:test";
import assert from "node:assert/strict";
import { Observer } from "../src/observer.ts";
import { aggregate, formatFeedback, formatReport } from "../src/score.ts";

const model = { provider: "magpie", model: "flash", thinking: "max" };
function harness() {
  const o = new Observer(model, "/repo", new Set(["read", "edit", "write", "bash"]));
  let serial = 0;
  const assistant = (text: string, continuing = true, stopReason = continuing ? "toolUse" : "stop") => o.assistant({ role: "assistant", content: [...(text ? [{ type: "text", text }] : [{ type: "thinking", text: "private" }]), ...(continuing ? [{ type: "toolCall" }] : [])], stopReason, usage: { totalTokens: 5, output: 2 } });
  const tool = (name: string, args: unknown, ok = true, executed = true, parentToolCallId?: string) => {
    const event = { toolCallId: String(++serial), toolName: name, parentToolCallId };
    o.toolStart({ ...event, args });
    o.toolEnd({ ...event, isError: !ok, durationMs: executed ? 1 : undefined });
  };
  return { o, assistant, tool, finish: (aborted = false) => o.finish(aborted) };
}

test("chat-only rounds have no measurable score; no fake task-completion grade", () => {
  const h = harness();
  h.assistant("answer", false);
  const report = h.finish();
  assert.equal(aggregate([report]).score, null);
  assert.equal(formatFeedback([report]), undefined);
  assert.match(formatReport([report]), /需求理解: N\/A/);
  assert.match(formatReport([report]), /任务完成: N\/A/);
});

test("read before edit is scored in the same run and paths are normalized", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("read", { path: "./src/a.ts" });
  h.tool("edit", { path: "/repo/src/a.ts", oldText: "a", newText: "b" });
  h.tool("edit", { path: "src/b.ts", oldText: "a", newText: "b" });
  assert.deepEqual(h.finish().checks.editRead, { passed: 1, total: 2 });
  assert.deepEqual(h.finish().checks.inspect, { passed: 1, total: 1 });
});

test("failed, blocked and nested reads do not supply read evidence", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("read", { path: "a" }, false);
  h.tool("read", { path: "a" }, false, false);
  h.tool("read", { path: "a" }, true, true, "parent");
  h.tool("edit", { path: "a" });
  const r = h.finish();
  assert.deepEqual(r.checks.editRead, { passed: 0, total: 1 });
  assert.equal(r.metrics.attempted, 3);
  assert.equal(r.metrics.executed, 2);
  assert.equal(r.metrics.notExecuted, 1);
});

test("same failed edit must be reread before retry, and scores only actual retry opportunities", () => {
  const h = harness();
  const args = { path: "a", oldText: "a", newText: "b" };
  h.assistant("goal");
  h.tool("read", { path: "a" });
  h.tool("edit", args, false);
  assert.equal(h.finish().checks.retry, undefined);
  h.tool("edit", args, false);
  h.tool("read", { path: "a" });
  h.tool("edit", args);
  assert.deepEqual(h.finish().checks.retry, { passed: 1, total: 2 });
});

test("communication uses the next response opportunity, not arbitrary parallel-batch size", () => {
  const h = harness();
  h.assistant("goal");
  for (let i = 0; i < 12; i++) h.tool("read", { path: String(i) });
  h.assistant("confirmed facts");
  for (let i = 0; i < 8; i++) h.tool("read", { path: String(i) });
  h.assistant("");
  h.tool("read", { path: "other" });
  h.assistant("final", false);
  const r = h.finish();
  assert.deepEqual(r.checks.opening, { passed: 1, total: 1 });
  assert.deepEqual(r.checks.progress, { passed: 1, total: 2 });
  assert.equal(r.metrics.maxGap, 12);
  assert.equal(r.metrics.visibleUpdates, 2);
});

test("thinking and blocked attempts do not count as visible progress or executed tools", () => {
  const h = harness();
  h.assistant("");
  for (let i = 0; i < 6; i++) h.tool("read", { path: "blocked" }, false, false);
  h.tool("read", { path: "a" });
  h.assistant("");
  assert.equal(h.finish().checks.progress, undefined);
  for (let i = 0; i < 4; i++) h.tool("read", { path: String(i) });
  h.assistant("final", false);
  const r = h.finish();
  assert.deepEqual(r.checks.opening, { passed: 0, total: 1 });
  assert.equal(r.metrics.maxGap, 5);
  assert.equal(r.metrics.notExecuted, 6);
});

test("last verification per command wins, stale validation is cleared by observed mutation", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("bash", { command: "npm test" }, false);
  h.tool("bash", { command: "npm test" });
  assert.deepEqual(h.finish().checks.verification, { passed: 1, total: 1 });
  h.tool("write", { path: "a" });
  assert.equal(h.finish().checks.verification, undefined);
  h.tool("bash", { command: "npm test 2>&1 | tail -10" });
  assert.equal(h.finish().checks.verification, undefined);
  h.tool("bash", { command: "npm run typecheck" }, false);
  assert.deepEqual(h.finish().checks.verification, { passed: 0, total: 1 });
});

test("only unambiguous simple cat is a scored inspection deviation", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("read", { path: "a" });
  h.tool("bash", { command: "cat src/a.ts" });
  h.tool("bash", { command: "cat a b > joined" });
  h.tool("bash", { command: "cat -n test" });
  assert.deepEqual(h.finish().checks.inspect, { passed: 1, total: 2 });
});

test("same-batch exact duplicate reads are scored; later intentional re-read is not", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("read", { path: "./a", limit: 20 });
  h.tool("read", { path: "/repo/a", limit: 20 });
  h.tool("read", { path: "a", limit: 30 });
  h.assistant("rechecking");
  h.tool("read", { path: "a", limit: 20 });
  assert.deepEqual(h.finish().checks.duplicateRead, { passed: 3, total: 4 });
});

test("aggregate excludes aborted runs and renormalizes only observed dimensions", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("edit", { path: "x" });
  const bad = h.finish();
  const another = harness();
  another.assistant("goal");
  another.tool("read", { path: "x" });
  another.tool("edit", { path: "x" });
  const aborted = another.finish(true);
  const summary = aggregate([bad, aborted]);
  assert.equal(summary.rated, 1);
  assert.equal(summary.weight, 10);
  assert.equal(summary.score, 0);
  assert.match(formatFeedback([bad])!, /修改前先 read/);
  assert.equal(formatFeedback([bad, aborted]), undefined);
});

test("feedback clears issues after a successful opportunity for the same check, without persisting raw data", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("edit", { path: "secret.ts", oldText: "SECRET", newText: "PRIVATE" });
  const bad = h.finish();
  const good = harness();
  good.assistant("goal");
  good.tool("read", { path: "secret.ts" });
  good.tool("edit", { path: "secret.ts" });
  const feedback = formatFeedback([bad, good.finish()])!;
  assert.match(feedback, /未发现尚需改进项/);
  assert.match(feedback, /edit 前观察到本轮成功读写该文件：1\/1/);
  assert.match(feedback, /最长无反馈调用/);
  assert.doesNotMatch(feedback, /修改前先 read/);
  assert.doesNotMatch(JSON.stringify(bad), /secret\.ts|SECRET|PRIVATE/);
});

test("an unscored discussion and unrelated scored read do not clear an earlier missed opening", () => {
  const h = harness();
  h.assistant("");
  for (let i = 0; i < 5; i++) h.tool("read", { path: String(i) });
  h.assistant("done", false);
  const bad = h.finish();
  assert.deepEqual(bad.checks.opening, { passed: 0, total: 1 });
  const discussion = harness();
  discussion.assistant("discussion", false);
  const chat = discussion.finish();
  const feedback = formatFeedback([bad, chat])!;
  assert.match(feedback, /上一轮：N\/A/);
  assert.match(feedback, /近期尚未确认改正/);
  assert.match(feedback, /距本轮 2 轮/);
  assert.match(feedback, /复杂任务开始前简述目标/);
  assert.match(feedback, /讨论模式不因反馈转为执行/);
  const readOnly = harness();
  readOnly.assistant("inspect");
  readOnly.tool("read", { path: "other" });
  const later = formatFeedback([bad, chat, readOnly.finish()])!;
  assert.match(later, /距本轮 3 轮/);
  assert.match(later, /复杂任务开始前简述目标/);
  assert.doesNotMatch(later, /上一轮需改进/);
});

test("an aborted pass does not clear a historical issue, a completed pass does", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("edit", { path: "x" });
  const bad = h.finish();
  const good = harness();
  good.assistant("goal");
  good.tool("read", { path: "x" });
  good.tool("edit", { path: "x" });
  const discussion = harness();
  discussion.assistant("discussion", false);
  const chat = discussion.finish();
  assert.match(formatFeedback([bad, good.finish(true), chat])!, /修改前先 read/);
  assert.equal(formatFeedback([bad, good.finish(), chat]), undefined);
});

test("failure of the last assistant response does not contribute to score", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("edit", { path: "x" });
  h.assistant("", false, "error");
  assert.equal(h.finish().outcome, "error");
  assert.equal(aggregate([h.finish()]).score, null);
});
