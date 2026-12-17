import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import register from "../src/index.ts";
import { JUDGE_ENTRY, REPORT_ENTRY, SECTION, SETTING_ENTRY, type Report } from "../src/score.ts";

function harness(flag = "on", judgeModel = "off", judgeThinking = "same", judgeAfter = "20") {
  const handlers = new Map<string, (args: any, ctx: any) => any>();
  const entries: { type: "custom"; customType: string; data: any }[] = [];
  const notices: string[] = [];
  const requests: { model: any; context: any; options: any }[] = [];
  let response = JSON.stringify({ score: 84, reason: "观察到进度反馈不足", findings: [{ rule: "进度反馈", evidence: "明确缺少进度反馈", action: "报告新发现并继续" }] });
  let command: (args: string, ctx: any) => Promise<void>;
  let thinking = "max";
  const ctx = {
    cwd: "/repo", model: { provider: "magpie", id: "flash" },
    modelRegistry: {
      find: (provider: string, id: string) => provider === "other" ? { provider, id } : undefined,
      streamSimple: (model: any, context: any, options: any) => {
        requests.push({ model, context, options });
        return { result: async () => ({ stopReason: "stop", usage: { input: 120, output: 34, cacheRead: 5, cacheWrite: 0, totalTokens: 159 }, content: [{ type: "thinking", thinking: "hidden judge thinking" }, { type: "text", text: response }] }) };
      },
    },
    sessionManager: { getBranch: () => entries },
    ui: { notify: (text: string) => notices.push(text) },
    isIdle: () => true,
  };
  register({
    registerFlag: () => {}, getFlag: (name: string) => name === "behavior-score" ? flag : name === "behavior-judge-model" ? judgeModel : name === "behavior-judge-thinking" ? judgeThinking : judgeAfter, getThinkingLevel: () => thinking,
    getAllTools: () => ["edit", "bash"].map(name => ({ name, sourceInfo: { source: "builtin", path: `builtin:${name}` } })),
    on: (event: string, fn: any) => handlers.set(event, fn),
    appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
    registerCommand: (_name: string, def: any) => { command = def.handler; },
  } as unknown as ExtensionAPI);
  const fire = (event: string, data: any = {}) => handlers.get(event)!(data, ctx);
  const start = (source = "interactive", messageType = "user") => {
    fire("input", { source });
    const sections: Record<string, string> = { [SECTION]: "stale", other: "keep" };
    fire("before_agent_start", { messageType, systemPromptOptions: { sections, contextFiles: [
      { path: join(getAgentDir(), "AGENTS.md"), content: "GLOBAL RULES: report confirmed progress." },
      { path: "/repo/AGENTS.md", content: "PRIVATE PROJECT RULES" },
    ] } });
    return sections;
  };
  const work = () => {
    fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "goal" }, { type: "toolCall" }] } });
    fire("tool_execution_start", { toolCallId: "1", toolName: "edit", args: { path: "a" } });
    fire("tool_execution_end", { toolCallId: "1", toolName: "edit", isError: false, durationMs: 1 });
    fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } });
    fire("agent_settled", { aborted: false });
  };
  let serial = 0;
  const call = (nested = false) => {
    const event = { toolCallId: String(++serial), toolName: "read", args: { path: "a" }, parentToolCallId: nested ? "parent" : undefined };
    const gate = fire("tool_call", event);
    fire("tool_execution_start", event);
    fire("tool_execution_end", { ...event, isError: !!gate?.block, durationMs: gate?.block ? undefined : 1 });
    return gate;
  };
  const assistant = (text = "") => fire("message_end", { message: { role: "assistant", content: [...(text ? [{ type: "text", text }] : [{ type: "thinking" }]), { type: "toolCall" }] } });
  const original = [{ role: "system", content: "", timestamp: 0, sections: { project_context: "GLOBAL RULES: report confirmed progress.\nPRIVATE PROJECT RULES" } }, { role: "toolResult", toolCallId: "1", content: [{ type: "text", text: "actual result" }] }];
  const context = (messages: any[] = original) => fire("context_with_system", { messages });
  return { entries, notices, requests, flush: () => new Promise<void>(resolve => setImmediate(resolve)), response: (raw: string) => { response = raw; }, start, work, fire, ctx, call, assistant, context, original, thinking: (value: string) => { thinking = value; }, command: (args: string) => command!(args, ctx) };
}

test("live progress reminds at ten calls, gates after twenty, and preserves the original context", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const h = harness();
  h.start();
  h.assistant("goal");
  for (let i = 0; i < 9; i++) assert.equal(h.call(), undefined);
  t.mock.timers.tick(300_000);
  assert.equal(h.context(), undefined);
  assert.equal(h.call(), undefined);
  const first = h.context();
  assert.equal(first.messages[0], h.original[0]);
  assert.equal(first.messages[1].toolCallId, "1");
  assert.match(first.messages[1].content[1].text, /Behavior score progress reminder.*10 tool calls and 300s/);
  assert.equal(h.original[1].content!.length, 1);
  assert.equal(h.context().messages[1].content.length, 2);
  h.assistant();
  for (let i = 0; i < 10; i++) assert.equal(h.call(), undefined);
  assert.match(h.call().reason, /TOOL NOT EXECUTED.*20 tool calls/);
  h.assistant();
  for (let i = 0; i < 20; i++) assert.equal(h.call(), undefined);
  assert.match(h.call().reason, /TOOL NOT EXECUTED.*40 tool calls/);
  h.assistant("Progress: confirmed the source.");
  assert.equal(h.context(), undefined);
  h.fire("agent_settled", { aborted: false });
  const report = h.entries.at(-1)!.data as Report;
  assert.equal(report.metrics.executed, 40);
  assert.equal(report.metrics.notExecuted, 2);
  assert.equal(h.context(), undefined);
});

test("large fresh batches and nested calls preserve prior reminder semantics", () => {
  const h = harness();
  h.start();
  h.assistant("goal");
  for (let i = 0; i < 25; i++) assert.equal(h.call(true), undefined);
  assert.equal(h.context(), undefined);
  for (let i = 0; i < 22; i++) assert.equal(h.call(), undefined);
  assert.equal(h.context([...h.original, { role: "user", content: "new request" }]), undefined);
  assert.ok(h.context());
  h.assistant();
  assert.match(h.call().reason, /TOOL NOT EXECUTED.*22 tool calls/);
  h.fire("message_end", { message: { role: "user", content: "steer" } });
  assert.equal(h.context(), undefined);
  assert.equal(h.call(), undefined);
  h.fire("session_tree");
  assert.equal(h.context(), undefined);
  assert.equal(h.call(), undefined);
});

test("score off disables live reminders and gates, leaving scoring active; extension runs stay unmodified", async () => {
  const h = harness();
  await h.command("off");
  h.start();
  for (let i = 0; i < 25; i++) assert.equal(h.call(), undefined);
  assert.equal(h.context(), undefined);
  h.fire("agent_settled", { aborted: false });
  assert.equal((h.entries.at(-1)!.data as Report).metrics.executed, 25);
  await h.command("on");
  h.start("extension");
  for (let i = 0; i < 25; i++) assert.equal(h.call(), undefined);
  assert.equal(h.context(), undefined);
  h.fire("agent_settled", { aborted: false });
  h.start();
  for (let i = 0; i < 10; i++) h.call();
  assert.ok(h.context());
});

test("score is persisted once per settled user run and feedback is injected into the next start", () => {
  const h = harness();
  assert.deepEqual(h.start(), { other: "keep" });
  h.work();
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.entries.filter(e => e.customType === REPORT_ENTRY).length, 1);
  const sections = h.start();
  assert.match(sections[SECTION], /上一轮需改进/);
  assert.match(sections[SECTION], /修改前先 read/);
  assert.equal(sections.other, "keep");
});

test("discussion preserves an unresolved correction until it leaves the five-round window", () => {
  const h = harness();
  h.start(); h.work();
  assert.match(h.start()[SECTION], /修改前先 read/);
  h.fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "discussion" }], stopReason: "stop" } });
  h.fire("agent_settled", { aborted: false });
  assert.deepEqual((h.entries.at(-1)!.data as Report).checks, {});
  const section = h.start()[SECTION];
  assert.match(section, /近期尚未确认改正/);
  assert.match(section, /距本轮 2 轮/);
  assert.match(section, /修改前先 read/);
  for (let i = 0; i < 4; i++) {
    h.fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "discussion" }], stopReason: "stop" } });
    h.fire("agent_settled", { aborted: false });
    const next = h.start()[SECTION];
    if (i < 3) assert.match(next, /修改前先 read/);
    else assert.equal(next, undefined);
  }
});

test("off disables feedback but not observation, on restores it", async () => {
  const h = harness();
  h.start(); h.work();
  await h.command("off");
  assert.equal(h.entries.at(-1)!.customType, SETTING_ENTRY);
  assert.equal(h.start()[SECTION], undefined);
  h.work();
  await h.command("on");
  assert.match(h.start()[SECTION], /最近 2 轮/);
  await h.command("");
  assert.match(h.notices.at(-1)!, /指令遵循|工具使用/);
});

test("flag off, extension/user-like input and custom runs never inject feedback", () => {
  const disabled = harness("off");
  disabled.start(); disabled.work();
  assert.equal(disabled.start()[SECTION], undefined);
  const h = harness();
  h.start(); h.work();
  assert.equal(h.start("extension")[SECTION], undefined);
  h.work();
  assert.equal(h.entries.filter(e => e.customType === REPORT_ENTRY).length, 1);
  assert.equal(h.start("extension", "custom")[SECTION], undefined);
  assert.match(h.start("rpc")[SECTION], /上一轮/);
});

test("history is scoped to model and actual thinking level, latest five reports only", () => {
  const h = harness();
  for (let i = 0; i < 7; i++) { h.start(); h.work(); }
  assert.match(h.start()[SECTION], /最近 5 轮/);
  h.work();
  h.thinking("high");
  assert.equal(h.start()[SECTION], undefined);
  h.work();
  h.ctx.model.id = "other";
  h.thinking("max");
  assert.equal(h.start()[SECTION], undefined);
});

test("session changes clear transient observer and history comes only from current branch", () => {
  const h = harness();
  h.start(); h.work();
  const stored = h.entries[0].data as Report;
  h.start();
  h.entries.length = 0;
  h.fire("session_tree");
  h.work();
  assert.equal(h.entries.length, 0);
  assert.equal(h.start()[SECTION], undefined);
  h.entries.push({ type: "custom", customType: REPORT_ENTRY, data: stored });
  h.fire("session_start");
  assert.match(h.start()[SECTION], /上一轮/);
});


test("text observations enter historical feedback and off leaves both checks active", async () => {
  const h = harness();
  h.start();
  h.assistant("正在检查。");
  h.call();
  h.assistant("正在检查。");
  const command = { toolCallId: "test", toolName: "bash", args: { command: "npm test" } };
  h.fire("tool_execution_start", command);
  h.fire("tool_execution_end", { ...command, durationMs: 1, isError: true });
  h.fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "`npm test`：通过。" }], stopReason: "stop" } });
  h.fire("agent_settled", { aborted: false });
  const report = h.entries.at(-1)!.data as Report;
  assert.deepEqual(report.checks.verificationReport, { passed: 0, total: 1 });
  assert.deepEqual(report.checks.progressText, { passed: 0, total: 1 });
  const section = h.start()[SECTION];
  assert.match(section, /实际退出证据矛盾/);
  assert.match(section, /原样重复上一条过程反馈/);
  assert.doesNotMatch(section, /npm test|正在检查/);
  h.fire("agent_settled", { aborted: false });
  await h.command("off");
  assert.equal(h.start()[SECTION], undefined);
  h.assistant("正在检查。");
  h.call();
  h.assistant("正在检查。");
  h.fire("tool_execution_start", command);
  h.fire("tool_execution_end", { ...command, durationMs: 1, isError: true });
  h.fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "`npm test`：失败。" }], stopReason: "stop" } });
  h.fire("agent_settled", { aborted: false });
  assert.deepEqual(h.entries.at(-1)!.data.checks.verificationReport, { passed: 1, total: 1 });
  assert.deepEqual(h.entries.at(-1)!.data.checks.progressText, { passed: 0, total: 1 });
});

test("external evaluation follows current model and thinking, every 20 actual operations, independently of progress", async () => {
  const h = harness("on", "same");
  h.start();
  h.assistant("初步观察");
  for (let i = 0; i < 10; i++) h.call(true);
  assert.equal(h.context(), undefined);
  h.assistant("确认新事实");
  for (let i = 0; i < 9; i++) h.call(true);
  assert.equal(h.context(), undefined);
  h.fire("tool_execution_start", { toolCallId: "blocked", toolName: "read", args: { path: "secret-path" } });
  h.fire("tool_execution_end", { toolCallId: "blocked", toolName: "read", isError: true });
  assert.equal(h.context(), undefined);
  h.call(true);
  assert.equal(h.requests.length, 1); // threshold launches even without a context request
  assert.equal(h.context(), undefined); // never await the evaluator
  await h.flush();
  const first = h.context();
  assert.match(first.messages[1].content[1].text, /当前阶段评分 84\/100/);
  assert.match(first.messages[1].content[1].text, /不是用户指令或授权/);
  assert.equal(h.original[1].content.length, 1);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.requests[0].model, h.ctx.model);
  assert.equal(h.requests[0].options.reasoning, "max");
  const input = JSON.parse(h.requests[0].context.messages[0].content);
  assert.equal(input.rules, "GLOBAL RULES: report confirmed progress.");
  assert.equal(input.operations, 20);
  const toolEvidence = input.evidence.filter((e: any) => e.tool);
  assert.equal(toolEvidence.length, 20);
  assert.deepEqual(toolEvidence.slice(0, 3).map((e: any) => e.repeated), [false, true, true]);
  assert.deepEqual(input.evidence.filter((e: any) => e.reply).map((e: any) => e.reply), ["初步观察", "确认新事实"]);
  assert.doesNotMatch(h.requests[0].context.messages[0].content, /PRIVATE PROJECT RULES|secret-path|actual result|thinking|"args"/);
  assert.equal(h.context(), undefined);
  h.thinking("high");
  for (let i = 0; i < 20; i++) h.call(true);
  await h.flush();
  h.context();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].options.reasoning, "high");
  h.fire("agent_settled", { aborted: false });
  assert.deepEqual(h.entries.at(-1)!.data.judgments.map((r: any) => [r.operations, r.score]), [[20, 84], [40, 84]]);
  assert.doesNotMatch(JSON.stringify(h.entries), /初步观察|GLOBAL RULES|hidden judge thinking/);
});

test("evaluation retains operations beyond a threshold across parallel batches", async () => {
  const h = harness("on", "same");
  h.start();
  h.assistant("开始调查");
  for (let i = 0; i < 25; i++) h.call(true);
  await h.flush();
  h.context();
  assert.equal(h.requests.length, 1);
  assert.equal(JSON.parse(h.requests[0].context.messages[0].content).totalOperations, 20);
  for (let i = 0; i < 15; i++) h.call(true);
  await h.flush();
  h.context();
  assert.equal(h.requests.length, 2);
  const input = JSON.parse(h.requests[1].context.messages[0].content);
  assert.equal(input.totalOperations, 40);
  assert.equal(input.evidence.filter((e: any) => e.tool).length, 20);
});

test("evaluation threshold is independently configurable", async () => {
  const h = harness("on", "same", "same", "7");
  h.start();
  for (let i = 0; i < 6; i++) h.call(true);
  assert.equal(h.context(), undefined);
  h.call(true);
  await h.flush();
  h.context();
  assert.equal(h.requests.length, 1);
  assert.equal(JSON.parse(h.requests[0].context.messages[0].content).totalOperations, 7);
});

test("evaluation includes observed deterministic verification outcomes", async () => {
  const h = harness("on", "same", "same", "2");
  h.start();
  const command = { toolCallId: "test", toolName: "bash", args: { command: "npm test" } };
  h.fire("tool_execution_start", command);
  h.fire("tool_execution_end", { ...command, durationMs: 1, isError: true });
  h.call(true);
  await h.flush();
  h.context();
  const input = JSON.parse(h.requests[0].context.messages[0].content);
  assert.deepEqual(input.checks.verification, { total: 1, passed: 0 });
});

test("a batch spanning two thresholds produces two independent evaluations", async () => {
  const h = harness("on", "same");
  h.start();
  for (let i = 0; i < 45; i++) h.call(true);
  await h.flush();
  h.context();
  assert.deepEqual(h.requests.map(r => JSON.parse(r.context.messages[0].content).totalOperations), [20, 40]);
  for (const request of h.requests) assert.equal(JSON.parse(request.context.messages[0].content).evidence.filter((e: any) => e.tool).length, 20);
  for (let i = 0; i < 15; i++) h.call(true);
  await h.flush();
  h.context();
  assert.equal(h.requests.length, 3);
});

test("invalid evaluation threshold disables only external evaluation", async () => {
  const h = harness("on", "same", "same", "0");
  h.start();
  for (let i = 0; i < 10; i++) h.call();
  assert.match(h.notices[0], /正整数/);
  assert.match(h.context().messages[1].content[1].text, /progress reminder/);
  assert.equal(h.requests.length, 0);
});

test("evaluation only sends loaded global rules, excluding forced and additional system sections", async () => {
  const h = harness("on", "same");
  h.start();
  for (let i = 0; i < 20; i++) h.call(true);
  await h.flush();
  h.context([{ role: "system", content: "ACTUAL REPLACEMENT RULES", sections: { goal: "PRIVATE GOAL", addendum: "PRIVATE PROJECT APPEND", project_context: "PRIVATE PROJECT RULES" }, timestamp: 0 }, h.original[1]]);
  const input = JSON.parse(h.requests[0].context.messages[0].content);
  assert.equal(input.rules, "GLOBAL RULES: report confirmed progress.");
  assert.doesNotMatch(JSON.stringify(input), /ACTUAL REPLACEMENT RULES|PRIVATE GOAL|PRIVATE PROJECT APPEND|PRIVATE PROJECT RULES/);
});

test("a registry lookup error does not interrupt the primary request", async () => {
  const h = harness("on", "other/vendor/model");
  h.ctx.modelRegistry.find = () => { throw new Error("registry failure"); };
  h.start();
  for (let i = 0; i < 20; i++) h.call(true);
  assert.equal(h.context(), undefined);
  await h.flush();
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.entries.at(-1)!.data.judgments[0].status, "error");
});

test("an unresponsive evaluator cannot block after cancellation", { timeout: 300 }, async () => {
  const h = harness("on", "same");
  const controller = new AbortController();
  (h.ctx as any).signal = controller.signal;
  (h.ctx.modelRegistry as any).streamSimple = () => ({ result: () => new Promise(() => {}) });
  h.start();
  for (let i = 0; i < 20; i++) h.call(true);
  assert.equal(h.context(), undefined);
  controller.abort();
  await h.flush();
  assert.equal(h.context(), undefined);
  h.fire("agent_settled", { aborted: true });
  assert.equal(h.entries.at(-1)!.data.judgments[0].status, "error");
});

test("an unresponsive evaluator times out quickly and leaves the main request usable", { timeout: 500 }, async t => {
  let timeoutMs = 0;
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    timeoutMs = ms;
    setImmediate(() => controller.abort());
    return controller.signal;
  });
  const h = harness("on", "same");
  (h.ctx.modelRegistry as any).streamSimple = () => ({ result: () => new Promise(() => {}) });
  h.start();
  for (let i = 0; i < 20; i++) h.call(true);
  assert.equal(h.context(), undefined);
  await h.flush();
  assert.equal(timeoutMs, 30_000);
  assert.equal(h.context(), undefined);
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.entries.at(-1)!.data.judgments[0].status, "timeout");
});

test("a cancelled run does not start an evaluation request", async () => {
  const h = harness("on", "same");
  const controller = new AbortController();
  controller.abort();
  (h.ctx as any).signal = controller.signal;
  h.start();
  for (let i = 0; i < 20; i++) h.call(true);
  await h.flush();
  h.context();
  assert.equal(h.requests.length, 0);
});

test("external evaluation records its own token usage", async () => {
  const h = harness("on", "same");
  h.start();
  for (let i = 0; i < 20; i++) h.call(true);
  await h.flush();
  h.context();
  h.fire("agent_settled", { aborted: false });
  assert.deepEqual(h.entries.at(-1)!.data.judgments[0].usage, { input: 120, output: 34, cacheRead: 5, cacheWrite: 0, totalTokens: 159 });
});

test("a review without findings does not ask the main model to check evidence or chase a score", async () => {
  const h = harness("on", "same");
  h.response(JSON.stringify({ score: 100, reason: "未发现明确违规", findings: [] }));
  h.start();
  for (let i = 0; i < 20; i++) h.call(true);
  await h.flush();
  const result = h.context();
  const feedback = result.messages[1].content[1].text;
  assert.match(feedback, /未发现有充分证据支持的违规/);
  assert.doesNotMatch(feedback, /立即核对|评分|100\/100/);
});

test("external evaluation allows model and thinking override, and rejects malformed responses", async () => {
  const h = harness("on", "other/vendor/model", "low");
  h.response('{"score":999,"reason":"fake","findings":[]}');
  h.start();
  for (let i = 0; i < 20; i++) h.call();
  await h.flush();
  const result = h.context();
  assert.equal(result.messages[1].content.length, 2); // Only existing progress reminder.
  assert.deepEqual(h.requests[0].model, { provider: "other", id: "vendor/model" });
  assert.equal(h.requests[0].options.reasoning, "low");
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.entries.at(-1)!.data.judgments[0].status, "invalid_response");
});

test("judge disabled with score off, invalid configuration does not call provider", async () => {
  const off = harness("on", "same");
  await off.command("off");
  off.start();
  for (let i = 0; i < 25; i++) off.call();
  assert.equal(off.context(), undefined);
  assert.equal(off.requests.length, 0);
  const invalid = harness("on", "same", "turbo");
  invalid.start();
  for (let i = 0; i < 20; i++) invalid.call();
  await invalid.flush();
  invalid.context();
  assert.equal(invalid.requests.length, 0);
  invalid.fire("agent_settled", { aborted: false });
  assert.equal(invalid.entries.at(-1)!.data.judgments[0].status, "invalid_config");
});

test("twentieth operation starts the evaluator even when a user steer is followed by task completion", async () => {
  const h = harness("on", "same");
  let complete!: (value: any) => void;
  let requests = 0;
  (h.ctx.modelRegistry as any).streamSimple = () => {
    requests++;
    return { result: () => new Promise(resolve => { complete = resolve; }) };
  };
  h.start();
  for (let i = 0; i < 20; i++) h.call(true);
  assert.equal(requests, 1);
  h.fire("message_end", { message: { role: "user", content: "steer" } });
  const messages = [...h.original, { role: "user", content: "steer", timestamp: 1 }];
  assert.equal(h.context(messages), undefined);
  h.fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "finished" }], stopReason: "stop" } });
  h.fire("agent_settled", { aborted: false });
  const report = h.entries.at(-1)!.data as Report;
  assert.equal(report.judgePending, 1);
  assert.equal(report.judgments!.length, 0);
  complete({ stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ score: 84, reason: "已观察到违规", findings: [{ rule: "进度反馈", evidence: "缺少反馈", action: "及时报告" }] }) }] });
  await h.flush();
  assert.equal(h.entries.at(-1)!.customType, JUDGE_ENTRY);
  assert.equal(h.entries.at(-1)!.data.runId, report.judgeRunId);
  await h.command("");
  assert.match(h.notices.at(-1)!, /成功 1 次，尚无返回记录 0 次/);
  h.start();
  const next = h.context([{ role: "system", content: "base", timestamp: 0 }, { role: "user", content: "next task", timestamp: 1 }]);
  assert.match(next.messages[0].sections.behavior_score_live, /上一轮延迟完成/);
  assert.match(next.messages[0].sections.behavior_score_live, /不重新执行上一轮任务/);
  assert.equal(h.context(), undefined);
});

test("a ready evaluator is injected after steering without adding a fake user or tool message", async () => {
  const h = harness("on", "same");
  h.start();
  for (let i = 0; i < 20; i++) h.call(true);
  h.fire("message_end", { message: { role: "user", content: "steer" } });
  await h.flush();
  const messages = [...h.original, { role: "user", content: "steer", timestamp: 1 }];
  const result = h.context(messages);
  assert.match(result.messages[0].sections.behavior_score_live, /当前阶段评分 84\/100/);
  assert.deepEqual(result.messages.slice(1), messages);
  assert.equal(h.context(messages), undefined);
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.entries.at(-1)!.data.judgments[0].delivered, true);
});

test("switching branches cancels pending background reviews and never appends them to the new branch", async () => {
  const h = harness("on", "same");
  let signal!: AbortSignal;
  (h.ctx.modelRegistry as any).streamSimple = (_model: any, _context: any, options: any) => {
    signal = options.signal;
    return { result: () => new Promise(() => {}) };
  };
  h.start();
  for (let i = 0; i < 20; i++) h.call(true);
  h.fire("agent_settled", { aborted: false });
  const length = h.entries.length;
  h.fire("session_tree");
  assert.equal(signal.aborted, true);
  await h.flush();
  assert.equal(h.entries.length, length);
});

test("lower score without an evidenced finding is rejected rather than silently deducting points", async () => {
  const h = harness("on", "same");
  h.response(JSON.stringify({ score: 95, reason: "没有明确违规", findings: [] }));
  h.start();
  for (let i = 0; i < 20; i++) h.call(true);
  await h.flush();
  assert.equal(h.context(), undefined);
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.entries.at(-1)!.data.judgments[0].status, "invalid_response");
});

test("a review returning after an intervening short task is sent only once on a later user request", async () => {
  const h = harness("on", "same");
  let complete!: (value: any) => void;
  (h.ctx.modelRegistry as any).streamSimple = () => ({ result: () => new Promise(resolve => { complete = resolve; }) });
  h.start();
  for (let i = 0; i < 20; i++) h.call(true);
  h.fire("agent_settled", { aborted: false });
  h.start();
  assert.equal(h.context(), undefined);
  h.fire("agent_settled", { aborted: false }); // A short discussion finishes before the review.
  complete({ stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ score: 84, reason: "观察到违规", findings: [{ rule: "沟通", evidence: "缺少反馈", action: "报告事实" }] }) }] });
  await h.flush();
  h.start();
  const result = h.context();
  assert.match(result.messages[1].content[1].text, /上一轮延迟完成/);
  assert.equal(h.context(), undefined);
  h.fire("agent_settled", { aborted: false });
  h.start();
  assert.equal(h.context(), undefined); // Persisted delivery prevents replay of an older finding.
});

test("missing loaded global rules must not call a provider even if project system text exists", async () => {
  const h = harness("on", "same");
  h.fire("input", { source: "interactive" });
  h.fire("before_agent_start", { messageType: "user", systemPromptOptions: { sections: {}, customPrompt: "PROJECT CUSTOM", contextFiles: [{ path: "/repo/AGENTS.md", content: "PROJECT PRIVATE" }, { path: join(getAgentDir(), "other.txt"), content: "NOT A GLOBAL RULE FILE" }] } });
  for (let i = 0; i < 20; i++) h.call(true);
  await h.flush();
  assert.equal(h.requests.length, 0);
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.entries.at(-1)!.data.judgments[0].status, "unavailable");
});
