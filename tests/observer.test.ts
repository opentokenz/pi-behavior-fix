import { test } from "node:test";
import assert from "node:assert/strict";
import { Observer } from "../src/observer.ts";
import { aggregate, formatFeedback, formatReport } from "../src/score.ts";

const model = { provider: "magpie", model: "flash", thinking: "max" };
function harness() {
  const o = new Observer(model, "/repo", new Set(["read", "edit", "write", "bash"]));
  let serial = 0;
  const assistant = (text: string, continuing = true, stopReason = continuing ? "toolUse" : "stop") => o.assistant({ role: "assistant", content: [...(text ? [{ type: "text", text }] : [{ type: "thinking", text: "private" }]), ...(continuing ? [{ type: "toolCall" }] : [])], stopReason, usage: { totalTokens: 5, output: 2 } });
  const tool = (name: string, args: unknown, ok = true, executed = true, parentToolCallId?: string, result?: unknown) => {
    const event = { toolCallId: String(++serial), toolName: name, parentToolCallId };
    o.toolStart({ ...event, args });
    o.toolEnd({ ...event, isError: !ok, durationMs: executed ? 1 : undefined, result });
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

test("observed reply timing and top-level tools remain separate from scores", () => {
  const h = harness();
  h.o.assistant({ role: "assistant", content: [{ type: "text", text: "goal" }, { type: "toolCall" }], durationMs: 1200 });
  h.o.assistant({ role: "assistant", content: [{ type: "toolCall" }], durationMs: 3400 });
  const parent = { toolCallId: "p", toolName: "codemode" };
  h.o.toolStart({ ...parent, args: {} });
  h.tool("read", { path: "foo.ts" }, true, true, "p");
  h.o.toolEnd({ ...parent, durationMs: 800, isError: false });
  h.tool("read", { path: "bar.ts" }, false, false);
  h.tool("edit", { path: "unread.ts" });
  h.assistant("done", false);
  const report = h.finish();
  assert.deepEqual(report.metrics.modelReplyTime, { count: 2, totalMs: 4600, maxMs: 3400 });
  assert.deepEqual(report.metrics.toolTime, { count: 2, totalMs: 801, maxMs: 800 });
  assert.match(formatReport([report]), /模型回复 2 次，累计 4\.6s，最长 3\.4s/);
  assert.match(formatFeedback([report])!, /顶层工具 2 次，累计 0\.8s，最长 0\.8s/);
  const old = { ...report, metrics: { ...report.metrics, modelReplyTime: undefined, toolTime: undefined } };
  assert.deepEqual(aggregate([report]), aggregate([old]));
  assert.doesNotMatch(formatReport([old]), /耗时观察/);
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

test("failed and blocked reads (including nested) do not supply read evidence", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("read", { path: "a" }, false);
  h.tool("read", { path: "a" }, false, false);
  h.tool("read", { path: "a" }, false, false, "parent");
  h.tool("edit", { path: "a" });
  const r = h.finish();
  assert.deepEqual(r.checks.editRead, { passed: 0, total: 1 });
  assert.equal(r.metrics.attempted, 3);
  assert.equal(r.metrics.executed, 2);
  assert.equal(r.metrics.notExecuted, 1);
});

test("failed edit must be reread before retry even when oldText changes", () => {
  const h = harness();
  const args = { path: "a", oldText: "a", newText: "b" };
  h.assistant("goal");
  h.tool("read", { path: "a" });
  h.tool("edit", args, false);
  assert.equal(h.finish().checks.retry, undefined);
  h.tool("edit", { ...args, oldText: "changed" }, false, false);
  h.tool("edit", { ...args, oldText: "changed" }, false);
  h.tool("read", { path: "a" });
  h.tool("edit", { ...args, oldText: "again" });
  assert.deepEqual(h.finish().checks.retry, { passed: 1, total: 2 });
});

test("communication uses the next response opportunity, not arbitrary parallel-batch size", () => {
  const h = harness();
  h.assistant("goal");
  for (let i = 0; i < 12; i++) h.tool("read", { path: String(i) });
  h.assistant("confirmed facts");
  for (let i = 0; i < 9; i++) h.tool("read", { path: String(i) });
  h.assistant("");
  assert.deepEqual(h.finish().checks.progress, { passed: 1, total: 1 });
  h.tool("read", { path: "other" });
  h.assistant("");
  h.assistant("final", false);
  const r = h.finish();
  assert.deepEqual(r.checks.opening, { passed: 1, total: 1 });
  assert.deepEqual(r.checks.progress, { passed: 1, total: 2 });
  assert.equal(r.metrics.progressAfter, 10);
  assert.equal(r.metrics.maxGap, 12);
  assert.equal(r.metrics.visibleUpdates, 2);
});

test("old five-call progress reports do not trigger current corrections or mix with ten-call checks", () => {
  const h = harness();
  h.assistant("goal");
  for (let i = 0; i < 10; i++) h.tool("read", { path: String(i) });
  h.assistant("progress");
  const now = h.finish();
  const old = { ...now, metrics: { ...now.metrics, progressAfter: undefined }, checks: { ...now.checks, progress: { passed: 0, total: 1 } } };
  assert.deepEqual(aggregate([old]).checks.progress, { passed: 0, total: 1 });
  assert.deepEqual(aggregate([old, now]).checks.progress, { passed: 1, total: 1 });
  assert.doesNotMatch(formatFeedback([old])!, /下一次继续调用工具时没有可见反馈/);
  assert.match(formatReport([old, now]), /不同进度反馈检查间隔/);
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

test("only literal cat and sed printing are scored inspection deviations", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("read", { path: "a" });
  h.tool("bash", { command: "cat src/a.ts" });
  h.tool("bash", { command: "cat a b > joined" });
  h.tool("bash", { command: "cat -n test" });
  h.tool("bash", { command: "sed -n '12,30p' src/a.ts; sed -n '5p' src/b.ts" });
  h.tool("bash", { command: "printf 'sed -n 1p a'; grep 'cat a' b" });
  h.tool("bash", { command: "sed -n '1p' src/a.ts | head -1" });
  assert.deepEqual(h.finish().checks.inspect, { passed: 1, total: 3 });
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
  assert.match(formatFeedback([bad, aborted])!, /上一轮已中断或失败/);
  assert.match(formatFeedback([bad, aborted])!, /修改前先 read/);
  assert.doesNotMatch(formatFeedback([bad, aborted])!, /上一轮得分依据/);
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

test("actual codemode children count as evidence and are not double-counted", () => {
  const h = harness();
  h.assistant("goal");
  const outer = { toolCallId: "parent", toolName: "codemode" };
  h.o.toolStart({ ...outer, args: {} });
  h.tool("read", { path: "a" }, true, true, "parent");
  h.tool("edit", { path: "a" }, true, true, "parent");
  h.tool("read", { path: "a" }, true, true, "parent");
  h.tool("read", { path: "a" }, true, true, "parent");
  h.tool("bash", { command: "node --test" }, true, true, "parent");
  h.tool("read", { path: "blocked" }, false, false, "parent");
  h.o.toolEnd({ ...outer, durationMs: 1, isError: false });
  h.assistant("");
  h.tool("edit", { path: "blocked" });
  const r = h.finish();
  assert.deepEqual(r.metrics.nested, { attempted: 6, executed: 5, notExecuted: 1, errors: 0 });
  assert.equal(r.metrics.executed, 2);
  assert.equal(r.metrics.effectiveExecuted, 6);
  assert.equal(r.metrics.maxGap, 6);
  assert.equal(r.checks.progress, undefined);
  assert.deepEqual(r.checks.opening, { passed: 1, total: 1 });
  assert.deepEqual(r.checks.editRead, { passed: 1, total: 2 });
  assert.deepEqual(r.checks.inspect, { passed: 3, total: 3 });
  assert.deepEqual(r.checks.duplicateRead, { passed: 3, total: 3 });
  assert.equal(r.metrics.firstMutation?.nestedToolsBefore, 1);
  assert.equal(r.metrics.firstMutation?.outputTokens, 2);
  assert.match(formatReport([r]), /内层实际调用 5\/6/);
  assert.match(formatFeedback([r])!, /效率观察，不扣分/);
});

test("overlapping identical nested reads are a duplicate, sequential ones are not", () => {
  const h = harness();
  h.assistant("goal");
  const parent = { toolCallId: "p", toolName: "codemode" };
  h.o.toolStart({ ...parent, args: {} });
  for (const id of ["a", "b"]) h.o.toolStart({ toolCallId: id, toolName: "read", parentToolCallId: "p", args: { path: "a" } });
  for (const id of ["a", "b"]) h.o.toolEnd({ toolCallId: id, toolName: "read", parentToolCallId: "p", isError: false, durationMs: 1 });
  h.tool("read", { path: "a" }, true, true, "p");
  h.o.toolEnd({ ...parent, durationMs: 1, isError: false });
  assert.deepEqual(h.finish().checks.duplicateRead, { passed: 2, total: 3 });
});

const result = (text: string) => ({ content: [{ type: "text", text }] });
const script = [
  'cargo fmt --all -- --check > /tmp/fmt.log 2>&1',
  'rc=$?',
  'echo "fmt-check exit=$rc"',
  'if [ "$rc" -ne 0 ]; then tail -40 /tmp/fmt.log; exit "$rc"; fi',
  'cargo clippy --locked --all-features --all-targets -- -D warnings > /tmp/clippy.log 2>&1',
  'rc=$?',
  'echo "clippy exit=$rc"',
  'if [ "$rc" -ne 0 ]; then tail -80 /tmp/clippy.log; exit "$rc"; fi',
  'cargo test --locked --all-features > /tmp/test.log 2>&1',
  'rc=$?',
  'echo "test exit=$rc"',
  "grep 'test result:' /tmp/test.log",
  'if [ "$rc" -ne 0 ]; then grep -n -E \'FAILED|panicked at|failures:\' /tmp/test.log | head -60; fi',
  'exit "$rc"',
].join("\n");

test("real shell status idiom grades each verification, ignores missing and ambiguous markers", () => {
  const h = harness();
  h.tool("bash", { command: script }, false, true, undefined, result("fmt-check exit=0\nclippy exit=1"));
  assert.deepEqual(h.finish().checks.verification, { passed: 1, total: 2 });
  h.tool("bash", { command: script }, true, true, undefined, result("fmt-check exit=0\nclippy exit=0\ntest exit=0"));
  assert.deepEqual(h.finish().checks.verification, { passed: 3, total: 3 });
  h.tool("bash", { command: "cargo test --locked --all-features > /tmp/other.log 2>&1" }, false);
  assert.deepEqual(h.finish().checks.verification, { passed: 2, total: 3 });
  h.tool("bash", { command: script }, true, true, undefined, result("fmt-check exit=0\nclippy exit=0\ntest exit=0\ntest exit=1"));
  assert.deepEqual(h.finish().checks.verification, { passed: 2, total: 2 });
  h.tool("bash", { command: "cargo fmt --all" });
  assert.equal(h.finish().checks.verification, undefined);
});

test("read-only git summary after tests preserves actual validation", () => {
  const h = harness();
  h.tool("bash", { command: "node --test" });
  h.tool("bash", { command: "git status --short; git diff --stat" });
  assert.deepEqual(h.finish().checks.verification, { passed: 1, total: 1 });
  const gitSummary = [
    'git diff --check',
    'rc=$?',
    'echo "diff-check exit=$rc"',
    'if [ "$rc" -ne 0 ]; then exit "$rc"; fi',
    'git status --short',
    'git diff --stat',
    "echo '--- changed hunks headers ---'",
    "git diff --unified=0 -- src/a.rs src/b.rs | grep -E '^@@|^\\+.*button' | head -120",
  ].join("\n");
  h.tool("bash", { command: gitSummary }, true, true, undefined, result("diff-check exit=0"));
  assert.deepEqual(h.finish().checks.verification, { passed: 2, total: 2 });
  h.tool("bash", { command: "git diff --output=/tmp/source.patch" });
  assert.equal(h.finish().checks.verification, undefined);
});

test("real build and GUI probe statuses survive safe post-validation reading", () => {
  const h = harness();
  const command = [
    'cargo build --release --locked --features gui --bin rex-lite > /tmp/build.log 2>&1',
    'build_rc=$?',
    'echo "release-build exit=$build_rc"',
    'if [ "$build_rc" -ne 0 ]; then tail -80 /tmp/build.log; exit "$build_rc"; fi',
    'bash scripts/feature-probe.sh > /tmp/feature.log 2>&1',
    'probe_rc=$?',
    'echo "feature-probe exit=$probe_rc"',
    'if [ "$probe_rc" -ne 0 ]; then grep -n -E \'FAIL|failed|panicked|error\' /tmp/feature.log | head -80; tail -40 /tmp/feature.log; else tail -8 /tmp/feature.log; fi',
    'exit "$probe_rc"',
  ].join("\n");
  h.tool("bash", { command }, false, true, undefined, result("release-build exit=0\nfeature-probe exit=1"));
  assert.deepEqual(h.finish().checks.verification, { passed: 1, total: 2 });
  h.tool("bash", { command: "grep -n 'sidebar filter' -B20 -A35 src/a.rs | head -220; sed -n '1,25p' /tmp/feature.log; grep -RIn 'focus' src/bin/*.rs || true; git diff -- src/a.rs | head" });
  assert.deepEqual(h.finish().checks.verification, { passed: 1, total: 2 });
  assert.deepEqual(h.finish().checks.inspect, { passed: 0, total: 1 });
  const retry = [
    'bash scripts/feature-probe.sh > /tmp/retry.log 2>&1',
    'rc=$?',
    'echo "feature-probe rerun exit=$rc"',
    'if [ "$rc" -ne 0 ]; then grep -n -E \'FAIL|focus\' /tmp/retry.log | head -40; else tail -8 /tmp/retry.log; fi',
    'exit "$rc"',
  ].join("\n");
  h.tool("bash", { command: retry }, true, true, undefined, result("feature-probe rerun exit=0"));
  assert.deepEqual(h.finish().checks.verification, { passed: 2, total: 2 });
  h.tool("bash", { command: retry.replace("else tail -8 /tmp/retry.log", "else touch source.ts") }, true, true, undefined, result("feature-probe rerun exit=0"));
  assert.equal(h.finish().checks.verification, undefined);
  h.tool("bash", { command: "bash scripts/deploy.sh" });
  assert.equal(h.finish().checks.verification, undefined);
});

test("unfinished rounds retain witnessed violations but never award scores or grade baseline failures", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("bash", { command: "sed -n '1p' a" });
  h.tool("bash", { command: "bash scripts/feature-probe.sh" }, false);
  const aborted = h.finish(true);
  assert.deepEqual(aborted.checks.verification, { passed: 0, total: 1 });
  assert.equal(aggregate([aborted]).score, null);
  assert.match(formatReport([aborted]), /最近未完成轮的实际检查（不计入综合分/);
  assert.match(formatReport([aborted]), /使用 read 检查文本：0\/1 次/);
  assert.match(formatReport([aborted]), /可识别验证命令成功退出：0\/1 次/);
  const feedback = formatFeedback([aborted])!;
  assert.match(feedback, /中断\/失败轮已观测行为，不计入综合分/);
  assert.match(feedback, /优先 read 检查文本文件/);
  assert.doesNotMatch(feedback, /排查失败并重新运行验证/);
  const correction = harness();
  correction.assistant("goal");
  correction.tool("read", { path: "a" });
  assert.match(formatFeedback([aborted, correction.finish(true)])!, /优先 read 检查文本文件/);
  assert.doesNotMatch(formatFeedback([aborted, correction.finish()])!, /优先 read 检查文本文件/);
});

test("AND-chained known validations are one verified group, not inferred per-step results", () => {
  const h = harness();
  const command = "cargo fmt --all -- --check && cargo build --release --locked --features gui --bin rex-lite";
  h.tool("bash", { command }, false);
  assert.deepEqual(h.finish().checks.verification, { passed: 0, total: 1 });
  h.tool("bash", { command });
  assert.deepEqual(h.finish().checks.verification, { passed: 1, total: 1 });
  h.tool("bash", { command: "cargo test && true" });
  assert.equal(h.finish().checks.verification, undefined);
  h.tool("bash", { command: 'npm test "input && cargo build"' });
  assert.equal(h.finish().checks.verification, undefined);
});

test("one verifier with exact propagated status uses the real tool exit, not a printed claim", () => {
  const h = harness();
  const command = 'bash scripts/feature-probe.sh > /tmp/probe.log 2>&1; code=$?; tail -n 80 /tmp/probe.log; echo "EXIT_CODE=$code"; exit $code';
  h.tool("bash", { command }, false, true, undefined, result("EXIT_CODE=0"));
  assert.deepEqual(h.finish().checks.verification, { passed: 0, total: 1 });
  h.tool("bash", { command }, true, true, undefined, result("EXIT_CODE=0"));
  assert.deepEqual(h.finish().checks.verification, { passed: 1, total: 1 });
  h.tool("bash", { command: command.replace("exit $code", "exit 0") });
  assert.equal(h.finish().checks.verification, undefined);
  h.tool("bash", { command: command.replace("tail -n 80 /tmp/probe.log", "touch source.ts") });
  assert.equal(h.finish().checks.verification, undefined);
  h.tool("bash", { command: command.replace("code=$?", "true; code=$?") });
  assert.equal(h.finish().checks.verification, undefined);
});

test("historical result counts survive ambiguous shell actions without awarding final verification points", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("write", { path: "a" });
  h.tool("bash", { command: "npm test" }, false);
  h.tool("bash", { command: "npm test" });
  h.tool("bash", { command: script }, false, true, undefined, result("fmt-check exit=0"));
  h.tool("bash", { command: "cargo metadata --format-version 1 --locked --no-deps | python3 -c 'print(1)'" });
  const report = h.finish();
  assert.equal(report.checks.verification, undefined);
  assert.deepEqual(report.metrics.verificationEvidence, { passed: 2, failed: 1, unknown: 2 });
  assert.match(formatReport([report]), /退出证据：成功 2、失败 1、未知 2/);
  assert.match(formatReport([report]), /没有保留最终有效验证证据/);
});

test("arbitrary echo, pipes and non-adjacent exit codes cannot create proof", () => {
  const h = harness();
  h.tool("bash", { command: 'echo "test exit=0"' }, true, true, undefined, result("test exit=0"));
  h.tool("bash", { command: "npm test | tail -10" });
  h.tool("bash", { command: 'npm test\ntrue\nrc=$?\necho "test exit=$rc"' }, true, true, undefined, result("test exit=0"));
  assert.equal(h.finish().checks.verification, undefined);
});
