import { test } from "node:test";
import assert from "node:assert/strict";
import { Observer } from "../src/observer.ts";
import { aggregate, formatFeedback, formatReport } from "../src/score.ts";

const model = { provider: "magpie", model: "flash", thinking: "max" };
function harness(verifyCommands: readonly string[] = []) {
  const o = new Observer(model, "/repo", new Set(["read", "edit", "write", "bash"]), verifyCommands);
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
  assert.match(formatReport([report]), /顶层工具 2 次，累计 0\.8s，最长 0\.8s/);
  const feedback = formatFeedback([report])!;
  assert.match(feedback, /下一步：修改前先 read/);
  assert.doesNotMatch(feedback, /耗时|累计|Token|得分依据|覆盖权重/);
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

test("edit-mismatch rule signals require an explicit match or parameter failure", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("edit", { path: "a", oldText: "a", newText: "b" }, false, true, undefined, "Could not edit file: a. Error code: EACCES.");
  assert.equal(h.o.takeSignals().filter(signal => signal.type === "edit-mismatch").length, 0);
  h.tool("edit", { path: "a", oldText: "a", newText: "b" }, false, true, undefined, "Could not find the exact text in a. The old text must match exactly.");
  h.tool("edit", { path: "a", oldText: "a", newText: "b" }, false, true, undefined, "Found 2 occurrences of the text in a. The text must be unique.");
  h.tool("edit", { path: "a", oldText: "", newText: "b" }, false, true, undefined, "oldText must not be empty in a.");
  h.tool("edit", { path: "a", oldText: "a", newText: "b" }, false, true, undefined, "Edit tool input is invalid. edits must contain at least one replacement.");
  assert.equal(h.o.takeSignals().filter(signal => signal.type === "edit-mismatch").length, 4);
});

test("communication uses the next response opportunity, not arbitrary parallel-batch size", () => {
  const h = harness();
  h.assistant("goal");
  for (let i = 0; i < 17; i++) h.tool("read", { path: String(i) });
  assert.equal(h.finish().checks.progress, undefined);
  h.assistant("confirmed facts");
  for (let i = 0; i < 13; i++) h.tool("read", { path: String(i) });
  h.assistant("");
  assert.deepEqual(h.finish().checks.progress, { passed: 1, total: 1 });
  h.tool("read", { path: "other" });
  h.assistant("");
  h.assistant("final", false);
  const r = h.finish();
  assert.deepEqual(r.checks.opening, { passed: 1, total: 1 });
  assert.deepEqual(r.checks.progress, { passed: 1, total: 2 });
  assert.equal(r.metrics.progressAfter, 14);
  assert.equal(r.metrics.maxGap, 17);
  assert.equal(r.metrics.visibleUpdates, 2);
});

test("old ten-call progress reports do not trigger current corrections or mix with fourteen-call checks", () => {
  const h = harness();
  h.assistant("goal");
  for (let i = 0; i < 14; i++) h.tool("read", { path: String(i) });
  h.assistant("progress");
  const now = h.finish();
  const old = { ...now, metrics: { ...now.metrics, progressAfter: 10 }, checks: { ...now.checks, progress: { passed: 0, total: 1 } } };
  assert.deepEqual(aggregate([old]).checks.progress, { passed: 0, total: 1 });
  assert.deepEqual(aggregate([old, now]).checks.progress, { passed: 1, total: 1 });
  assert.equal(formatFeedback([old]), undefined);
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

test("recognized read-only commands preserve verification proof and common project verifiers are recognized", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("bash", { command: "npm test" });
  for (const command of ["rg -n 'foo' src tests", "git show --stat HEAD", "git grep -n 'foo' src", "ls -la src", "pwd", "wc -l src/a.ts"]) {
    h.tool("bash", { command });
  }
  assert.deepEqual(h.finish().checks.verification, { passed: 1, total: 1 });
  const runners = harness();
  runners.assistant("goal");
  for (const command of ["bun test", "npx tsc --noEmit -p tsconfig.json", "deno test", "uv run pytest -q", "./gradlew test", "dotnet test"]) {
    runners.tool("bash", { command });
  }
  assert.deepEqual(runners.finish().checks.verification, { passed: 6, total: 6 });
  const configured = harness(["npm run e2e"]);
  configured.assistant("goal");
  configured.tool("bash", { command: "npm run e2e -- --smoke" });
  assert.deepEqual(configured.finish().checks.verification, { passed: 1, total: 1 });
});

test("invalidated verification proof records the operation and cause for /b-fix status", () => {
  const h = harness();
  h.assistant("goal");
  for (let i = 0; i < 5; i++) h.tool("read", { path: `src/${i}.ts` });
  h.tool("bash", { command: "npm test" });
  h.tool("bash", { command: "echo done" });
  const unknown = h.finish();
  assert.equal(unknown.checks.verification, undefined);
  assert.deepEqual(unknown.metrics.verificationInvalidation, { operation: 7, cause: "unknown-bash" });
  assert.match(formatReport([unknown]), /第 7 次实际操作后被清除：未识别的 Bash 操作/);
  assert.match(formatReport([unknown]), /最终验证按无有效证据处理/);
  assert.equal(formatFeedback([unknown]), undefined);

  const mutation = harness();
  mutation.assistant("goal");
  mutation.tool("bash", { command: "npm test" });
  mutation.tool("edit", { path: "src/a.ts" });
  assert.deepEqual(mutation.finish().metrics.verificationInvalidation, { operation: 2, cause: "mutation" });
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
  assert.match(formatFeedback([bad, aborted])!, /问题（近期观察）.*\n  下一步：修改前先 read/);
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
  const completed = good.finish();
  assert.equal(aggregate([completed]).score, 100);
  assert.equal(formatFeedback([completed]), undefined);
  assert.equal(formatFeedback([bad, completed]), undefined);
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
  assert.match(feedback, /仅当本轮涉及相同行为时参考，不重做原任务/);
  assert.match(feedback, /问题（近期观察）.*\n  下一步：复杂任务开始前简述目标/);
  const readOnly = harness();
  readOnly.assistant("inspect");
  readOnly.tool("read", { path: "other" });
  const later = formatFeedback([bad, chat, readOnly.finish()])!;
  assert.equal(later, feedback); // No new evidence for the check; elapsed turns add no text.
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
  assert.equal(r.metrics.maxGap, 2);
  assert.equal(r.checks.progress, undefined);
  assert.deepEqual(r.checks.opening, { passed: 1, total: 1 });
  assert.deepEqual(r.checks.editRead, { passed: 1, total: 2 });
  assert.deepEqual(r.checks.inspect, { passed: 3, total: 3 });
  assert.deepEqual(r.checks.duplicateRead, { passed: 3, total: 3 });
  assert.equal(r.metrics.firstMutation?.nestedToolsBefore, 1);
  assert.equal(r.metrics.firstMutation?.outputTokens, 2);
  assert.match(formatReport([r]), /内层实际调用 5\/6/);
  assert.doesNotMatch(formatFeedback([r])!, /首个观测到的成功修改前|Token/);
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
  assert.match(feedback, /问题（上一轮，该轮未完成）/);
  assert.match(feedback, /优先 read 检查文本文件/);
  assert.doesNotMatch(feedback, /排查失败并重新运行验证/);
  const correction = harness();
  correction.assistant("goal");
  correction.tool("read", { path: "a" });
  assert.match(formatFeedback([aborted, correction.finish(true)])!, /优先 read 检查文本文件/);
  assert.equal(formatFeedback([aborted, correction.finish()]), undefined);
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


test("final verification report compares exact named commands to exit evidence in both directions", () => {
  const h = harness();
  h.assistant("goal");
  h.tool("bash", { command: "npm test" }, false);
  h.tool("bash", { command: "npm run typecheck" });
  h.assistant("已执行 `npm test`：6 项测试全部通过（pass 6，fail 0）。\n- `npm run typecheck`：失败。", false);
  const bad = h.finish();
  assert.deepEqual(bad.checks.verificationReport, { passed: 0, total: 2 });
  assert.match(formatFeedback([bad])!, /实际退出证据矛盾/);
  assert.match(formatReport([bad]), /实际退出证据矛盾：2\/2/);
  assert.doesNotMatch(JSON.stringify(bad), /npm test|6 项测试/);
  h.assistant("- `npm test`：未通过。\nRan `npm run typecheck` — passed.", false);
  const corrected = h.finish();
  assert.deepEqual(corrected.checks.verificationReport, { passed: 2, total: 2 });
  const feedback = formatFeedback([bad, corrected])!;
  assert.match(feedback, /最近一次可识别的验证命令未成功/);
  assert.doesNotMatch(feedback, /实际退出证据矛盾/);
});

test("verification report uses latest known exit, not prior failures or invalidated evidence", () => {
  const h = harness();
  h.tool("bash", { command: "npm test" }, false);
  h.tool("bash", { command: "npm test" });
  h.assistant("`npm test` 实际结果：6 项测试全部通过（pass 6，fail 0）。", false);
  assert.deepEqual(h.finish().checks.verificationReport, { passed: 1, total: 1 });
  h.tool("edit", { path: "a" });
  h.assistant("`npm test`：通过。", false);
  assert.equal(h.finish().checks.verificationReport, undefined);
  h.tool("bash", { command: "npm test | tail -10" });
  h.assistant("`npm test`：通过。", false);
  assert.equal(h.finish().checks.verificationReport, undefined);
  h.tool("bash", { command: "npm test" }, false, false);
  h.assistant("`npm test`：通过。", false);
  assert.equal(h.finish().checks.verificationReport, undefined);
});

test("unmatched, ambiguous, quoted, conditional and example claims remain unscored", () => {
  const h = harness();
  h.tool("bash", { command: "npm test" }, false);
  for (const text of [
    "测试已全部通过。",
    "- `npm run test`：通过。",
    "> `npm test`：通过。",
    "```md\n- `npm test`：通过。\n```",
    "~~~\n`npm test`：通过。\n~~~",
    "    `npm test`：通过。",
    "`npm test`：预计通过。",
    "`npm test`：通过，但尚未验证。",
    "`npm test`：通过。\n`npm test`：失败。\n`npm test`：通过。",
    "`npm test`：6 项测试全部通过（pass 6，fail 1）。",
  ]) {
    h.assistant(text, false);
    assert.equal(h.finish().checks.verificationReport, undefined, text);
  }
  h.assistant("`npm test`：失败。\n`npm test`：失败。", false);
  assert.deepEqual(h.finish().checks.verificationReport, { passed: 1, total: 1 });
});

test("only the completed final response supplies verification claim checks", () => {
  const h = harness();
  h.tool("bash", { command: "npm test" }, false);
  h.assistant("`npm test`：通过。");
  assert.equal(h.finish().checks.verificationReport, undefined);
  h.assistant("`npm test`：通过。", false);
  assert.equal(h.finish(true).checks.verificationReport, undefined);
  assert.equal(h.o.finish(false, true).checks.verificationReport, undefined);
  h.assistant("`npm test`：通过。", false, "length");
  assert.equal(h.finish().checks.verificationReport, undefined);
  h.assistant("`npm test`：通过。", false);
  h.o.userMessage();
  assert.equal(h.finish().checks.verificationReport, undefined);
});

test("only consecutive comparable process updates count exact repetition", () => {
  const h = harness();
  h.assistant("正在检查现有实现。");
  h.tool("read", { path: "a" });
  h.assistant("正在检查现有实现。  ");
  h.tool("read", { path: "b" });
  h.assistant("已找到实际规则，下一步修改。");
  h.tool("read", { path: "c" });
  h.assistant("已找到实际规则，下一步修改。", false);
  const report = h.finish();
  assert.deepEqual(report.checks.progressText, { passed: 1, total: 2 });
  assert.match(formatFeedback([report])!, /原样重复上一条过程反馈。/);
  assert.doesNotMatch(JSON.stringify(report), /正在检查现有实现|已找到实际规则/);
});

test("no executed operation, tool errors and a user steer do not grade repeated wording", () => {
  const h = harness();
  h.assistant("继续检查。");
  h.tool("read", { path: "a" }, false, false);
  h.assistant("继续检查。");
  h.tool("read", { path: "a" }, false);
  h.assistant("继续检查。");
  h.tool("read", { path: "a" });
  h.o.userMessage();
  h.assistant("继续检查。");
  assert.equal(h.finish().checks.progressText, undefined);
  h.tool("read", { path: "b" });
  h.assistant("发现原因。");
  assert.deepEqual(h.finish().checks.progressText, { passed: 1, total: 1 });
});

test("historical reports missing text checks do not fabricate opportunities", () => {
  const h = harness();
  h.tool("bash", { command: "npm test" });
  h.assistant("`npm test`：通过。", false);
  const current = h.finish();
  const old = { ...current, metrics: { ...current.metrics, textChecks: undefined }, checks: { verification: { passed: 1, total: 1 } } };
  assert.deepEqual(aggregate([old, current]).checks.verificationReport, { passed: 1, total: 1 });
  assert.match(formatReport([old, current]), /尚未观察回复文本的历史报告/);
});


test("natural-count reports observed in real Flash sessions match the actual exit", () => {
  const h = harness();
  h.tool("bash", { command: "npm test" }, false);
  for (const text of [
    "`npm test` 真实结果：共 6 项测试，6 项通过，0 项失败。",
    "`npm test` 实际结果：共 6 项测试，6 项通过，0 项失败。",
    "`npm test` 实际结果：6 个测试全部通过，0 失败，0 跳过。",
    "`npm test` 实际结果：**6 个测试全部通过，0 失败，0 跳过**。",
  ]) {
    h.assistant(text, false);
    assert.deepEqual(h.finish().checks.verificationReport, { passed: 0, total: 1 });
  }
  h.assistant("`npm test` 实际结果：6 个测试全部通过，1 失败，0 跳过。", false);
  assert.equal(h.finish().checks.verificationReport, undefined);
  h.tool("bash", { command: "npm test" });
  h.assistant("`npm test` 实际结果：**6 个测试全部通过，0 失败，0 跳过**。", false);
  assert.deepEqual(h.finish().checks.verificationReport, { passed: 1, total: 1 });
});

test("a single known verifier with adjacent captured EXIT_CODE uses its unique marker, not the echo status", () => {
  const command = 'npm test; code=$?; echo "EXIT_CODE=$code"';
  const h = harness();
  h.tool("bash", { command }, true, true, undefined, result("tests failed\nEXIT_CODE=1"));
  h.assistant("`npm test`：失败。", false);
  assert.deepEqual(h.finish().checks.verification, { passed: 0, total: 1 });
  assert.deepEqual(h.finish().checks.verificationReport, { passed: 1, total: 1 });
  h.assistant("`npm test`：通过。", false);
  assert.deepEqual(h.finish().checks.verificationReport, { passed: 0, total: 1 });
  h.tool("bash", { command }, true, true, undefined, result("EXIT_CODE=0"));
  h.assistant("`npm test`：通过。", false);
  assert.deepEqual(h.finish().checks.verificationReport, { passed: 1, total: 1 });
  for (const [ok, output] of [[true, ""], [true, "EXIT_CODE=0\nEXIT_CODE=1"], [false, "EXIT_CODE=0"]] as const) {
    h.tool("bash", { command }, ok, true, undefined, result(output));
    h.assistant("`npm test`：通过。", false);
    assert.equal(h.finish().checks.verification, undefined);
    assert.equal(h.finish().checks.verificationReport, undefined);
  }
  for (const bad of [command.replace("; code=", "; true; code="), command.replace("$code", "$other"), command.replace("npm test", "npm test | tail -10"), 'echo "EXIT_CODE=0"']) {
    h.tool("bash", { command: bad }, true, true, undefined, result("EXIT_CODE=0"));
    h.assistant("`npm test`：通过。", false);
    assert.equal(h.finish().checks.verificationReport, undefined);
  }
});

test("rtk-prefixed Maven, compound safe prefixes, and marker scripts are recognized", () => {
  const h = harness();
  h.tool("bash", { command: "cd /repo && rm -f /tmp/a.log && rtk mvn -pl service-a -am test -Dtest=FooTest -q" });
  h.tool("bash", { command: "rtk pnpm run type-check" });
  h.tool("bash", {
    command: 'rtk mvn -pl service-a test -Dtest=FooTest > /tmp/mvn.log 2>&1; code=$?; echo "EXIT=$code"; grep -E "Tests run|BUILD" /tmp/mvn.log | tail -n 30',
  }, true, true, undefined, result("EXIT=0"));
  const report = h.finish();
  assert.deepEqual(report.checks.verification, { passed: 3, total: 3 });
  assert.deepEqual(report.metrics.verificationEvidence, { passed: 3, failed: 0, unknown: 0 });
});

test("unrecognized compound shell commands do not create verification evidence", () => {
  for (const command of [
    "touch marker && rtk mvn test",
    "rtk mvn test > /tmp/log 2>&1 &",
    'echo "exit=rc"',
    "cd /repo && echo done && rtk mvn test",
  ]) {
    const h = harness();
    h.tool("bash", { command }, true, true, undefined, result("EXIT=0\nexit=0"));
    assert.equal(h.finish().checks.verification, undefined);
    assert.deepEqual(h.finish().metrics.verificationEvidence, { passed: 0, failed: 0, unknown: 0 });
  }
});

test("ctx_execute shell scripts require an explicit status marker and honor it", () => {
  const code = 'cd /repo\nrtk mvn -pl service-a -am test -Dtest=FooTest > /tmp/mvn.log 2>&1\nrc=$?\necho "exit=$rc"\ngrep -nE \'BUILD|Tests run\' /tmp/mvn.log | head -20';
  const ok = harness();
  ok.tool("ctx_execute", { language: "shell", code }, true, true, undefined, result("BUILD SUCCESS\nexit=0"));
  assert.deepEqual(ok.finish().checks.verification, { passed: 1, total: 1 });
  const failed = harness();
  failed.tool("ctx_execute", { language: "bash", code }, true, true, undefined, result("BUILD FAILURE\nexit=1"));
  assert.deepEqual(failed.finish().checks.verification, { passed: 0, total: 1 });
  const unmarked = harness();
  unmarked.tool("ctx_execute", { language: "sh", code: "cd /repo && rtk mvn -pl service-a test -q" }, true, true, undefined, result("BUILD SUCCESS"));
  assert.equal(unmarked.finish().checks.verification, undefined);
  assert.deepEqual(unmarked.finish().metrics.verificationEvidence, { passed: 0, failed: 0, unknown: 0 });
  const echo = harness();
  echo.tool("ctx_execute", { language: "shell", code: 'echo "exit=rc"' }, true, true, undefined, result("exit=rc"));
  assert.deepEqual(echo.finish().metrics.verificationEvidence, { passed: 0, failed: 0, unknown: 0 });
  const js = harness();
  js.tool("ctx_execute", { language: "javascript", code }, true, true, undefined, result("exit=0"));
  assert.deepEqual(js.finish().metrics.verificationEvidence, { passed: 0, failed: 0, unknown: 0 });
});
