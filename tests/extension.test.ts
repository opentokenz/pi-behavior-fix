import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import register from "../src/index.ts";
import { DIRECTORY_RULE_FILE, directoryRuleId } from "../src/directory-rules.ts";
import { SESSION_RULE_ENTRY, SESSION_RULE_SECTION } from "../src/session-rules.ts";
import { JUDGE_ENTRY, REPORT_ENTRY, SECTION, SETTING_ENTRY, type Report } from "../src/score.ts";
import { RuleRuntime, RUN_RECORD_ENTRY, type RunRecord } from "../src/rules.ts";

const testRoots: string[] = [];
after(() => { for (const root of testRoots) rmSync(root, { recursive: true, force: true }); });
function isolatedWorkspace() {
  const root = mkdtempSync(join(tmpdir(), "behavior-fix-directory-test-"));
  testRoots.push(root);
  const agentDir = join(root, "agent");
  const cwd = join(root, "work");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  return { cwd, agentDir };
}
function readDirectoryRules(cwd: string) {
  const rules = readFileSync(join(cwd, DIRECTORY_RULE_FILE), "utf-8").split(/\r?\n/)
    .filter(line => line.startsWith("- ")).map(line => line.slice(2).trim())
    .map(text => ({ id: directoryRuleId(text), text }));
  return { rules };
}
function editDirectoryRules(cwd: string, rules: string[]) {
  const path = join(cwd, DIRECTORY_RULE_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, "# 目录规则\n\n" + rules.map(text => `- ${text}\n`).join(""), { mode: 0o600 });
}

function lastTextBlock(result: any) {
  return result?.messages.at(-1)?.content?.at(-1)?.text as string | undefined;
}

function harness(flag = "on", judgeModel = "off", judgeThinking = "same", judgeAfter = "20", directoryRulesTarget?: string, workspace = isolatedWorkspace(), legacyTarget?: string, judgeLimits: { maxReviews?: string; tokenBudget?: string } = {}, extra: { flags?: Record<string, string | undefined>; prompt?: string; sessionId?: string } = {}) {
  const handlers = new Map<string, (args: any, ctx: any) => any>();
  const entries: { type: "custom"; customType: string; data: any }[] = [];
  const notices: string[] = [];
  const requests: { model: any; context: any; options: any }[] = [];
  let response = JSON.stringify({ score: 84, reason: "观察到进度反馈不足", findings: [{ rule: "进度反馈", evidence: "明确缺少进度反馈", action: "报告新发现并继续" }] });
  let command: (args: string, ctx: any) => Promise<void>;
  let thinking = "max";
  let idle = true;
  let selectHandler: (title: string, options: string[]) => string | undefined = () => undefined;
  const selectCalls: { title: string; options: string[] }[] = [];
  const ctx = {
    cwd: workspace.cwd, model: { provider: "magpie", id: "flash", reasoning: true, thinkingLevelMap: { max: "max" } },
    mode: "tui" as "tui" | "rpc", hasUI: true, scopedModels: [],
    modelRegistry: {
      find: (provider: string, id: string) => provider === "other" ? { provider, id, reasoning: true, thinkingLevelMap: { max: "max" } } : undefined,
      getAvailable: () => [
        { provider: "magpie", id: "flash", name: "Flash", reasoning: true, thinkingLevelMap: { max: "max" } },
        { provider: "other", id: "vendor/model", name: "Vendor Model", reasoning: true, thinkingLevelMap: { max: "max" } },
      ],
      streamSimple: (model: any, context: any, options: any) => {
        requests.push({ model, context, options });
        return { result: async () => ({ stopReason: "stop", usage: { input: 120, output: 34, cacheRead: 5, cacheWrite: 0, totalTokens: 159 }, content: [{ type: "thinking", thinking: "hidden judge thinking" }, { type: "text", text: response }] }) };
      },
    },
    sessionManager: { getBranch: () => entries, ...(extra.sessionId ? { getSessionId: () => extra.sessionId } : {}) },
    ui: {
      notify: (text: string) => notices.push(text),
      select: async (title: string, options: string[]) => {
        selectCalls.push({ title, options });
        return selectHandler(title, options);
      },
    },
    isIdle: () => idle,
  };
  const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = workspace.agentDir;
  try {
    register({
      registerFlag: () => {}, getFlag: (name: string) => {
        if (extra.flags && name in extra.flags) return extra.flags[name];
        return ({
          "behavior-fix": flag, "behavior-judge-model": judgeModel, "behavior-judge-thinking": judgeThinking,
          "behavior-judge-after": judgeAfter, "behavior-judge-max-reviews": judgeLimits.maxReviews ?? "10",
          "behavior-judge-token-budget": judgeLimits.tokenBudget ?? "100000",
          "behavior-judge-directory-rules": directoryRulesTarget, "behavior-judge-session-rules": legacyTarget,
        } as Record<string, string | undefined>)[name];
      }, getThinkingLevel: () => thinking,
      getAllTools: () => ["edit", "bash"].map(name => ({ name, sourceInfo: { source: "builtin", path: `builtin:${name}` } })),
      on: (event: string, fn: any) => handlers.set(event, fn),
      appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
      registerCommand: (name: string, def: any) => { assert.equal(name, "b-fix"); command = def.handler; },
    } as unknown as ExtensionAPI);
  } finally {
    if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
  }
  const fire = (event: string, data: any = {}) => handlers.get(event)!(data, ctx);
  const start = (source = "interactive", messageType = "user", prompt?: string) => {
    fire("input", { source });
    const sections: Record<string, string> = { [SECTION]: "stale", other: "keep" };
    const effectivePrompt = prompt ?? extra.prompt;
    fire("before_agent_start", { messageType, ...(effectivePrompt !== undefined ? { prompt: effectivePrompt } : {}), systemPromptOptions: { sections, contextFiles: [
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
    const gate = handlers.get("tool_call")?.(event, ctx);
    fire("tool_execution_start", event);
    fire("tool_execution_end", { ...event, isError: !!gate?.block, durationMs: gate?.block ? undefined : 1 });
    return gate;
  };
  const assistant = (text = "") => fire("message_end", { message: { role: "assistant", content: [...(text ? [{ type: "text", text }] : [{ type: "thinking" }]), { type: "toolCall" }] } });
  const original = [{ role: "system", content: "", timestamp: 0, sections: { project_context: "GLOBAL RULES: report confirmed progress.\nPRIVATE PROJECT RULES" } }, { role: "toolResult", toolCallId: "1", content: [{ type: "text", text: "actual result" }] }];
  const userRequest = (text = "new request") => [
    { role: "system", content: "base", timestamp: 0, sections: { project_context: "GLOBAL RULES: report confirmed progress." } },
    { role: "user", content: [{ type: "text", text }], timestamp: 1 },
  ];
  const context = (messages: any[] = original) => fire("context_with_system", { messages });
  return { entries, notices, requests, selectCalls, flush: () => new Promise<void>(resolve => setImmediate(resolve)), response: (raw: string) => { response = raw; }, start, work, fire, ctx, call, assistant, context, original, userRequest, thinking: (value: string) => { thinking = value; }, idle: (value: boolean) => { idle = value; }, onSelect: (handler: (title: string, options: string[]) => string | undefined) => { selectHandler = handler; }, command: (args: string) => command!(args, ctx) };
}

test("live progress reminds once at fourteen calls and never blocks a forty-five-call silence", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const h = harness();
  h.start();
  h.assistant("goal");
  for (let i = 0; i < 13; i++) assert.equal(h.call(), undefined);
  t.mock.timers.tick(300_000);
  assert.equal(h.context(), undefined);
  assert.equal(h.call(), undefined);
  const first = h.context();
  assert.equal(first.messages[0], h.original[0]);
  assert.equal(first.messages[1].toolCallId, "1");
  assert.match(first.messages[1].content[1].text, /Behavior fix progress reminder.*14 top-level tool calls and 300s/);
  assert.equal(h.original[1].content!.length, 1);
  assert.equal(h.context(), undefined);
  h.assistant();
  for (let i = 14; i < 45; i++) {
    assert.equal(h.call(), undefined);
    assert.equal(h.context(), undefined);
  }
  h.assistant("Progress: confirmed the source.");
  for (let i = 0; i < 14; i++) assert.equal(h.call(), undefined);
  assert.match(h.context().messages[1].content[1].text, /14 top-level tool calls/);
  h.fire("agent_settled", { aborted: false });
  const report = h.entries.at(-1)!.data as Report;
  assert.deepEqual(report.checks.progress, { passed: 1, total: 2 });
  assert.equal(report.metrics.maxGap, 45);
  assert.equal(report.metrics.executed, 59);
  assert.equal(report.metrics.notExecuted, 0);
  assert.equal(h.context(), undefined);
});

test("a parallel batch crossing the threshold is checked at the next reply, and nested calls do not count", () => {
  const h = harness();
  h.start();
  h.assistant("goal");
  for (let i = 0; i < 25; i++) assert.equal(h.call(true), undefined);
  assert.equal(h.context(), undefined);
  h.assistant();
  for (let i = 0; i < 22; i++) assert.equal(h.call(), undefined);
  assert.equal(h.context([...h.original, { role: "user", content: "new request" }]), undefined);
  assert.match(h.context().messages[1].content[1].text, /22 top-level tool calls/);
  h.fire("message_end", { message: { role: "custom", content: "[todo] open tasks" } });
  assert.equal(h.context(), undefined);
  h.assistant("confirmed after the batch");
  for (let i = 0; i < 22; i++) assert.equal(h.call(), undefined);
  h.fire("message_end", { message: { role: "user", content: "steer" } });
  assert.equal(h.context(), undefined);
  h.assistant();
  h.fire("agent_settled", { aborted: false });
  assert.deepEqual((h.entries.at(-1)!.data as Report).checks.progress, { passed: 1, total: 1 });
  h.fire("session_tree");
  assert.equal(h.context(), undefined);
  assert.equal(h.call(), undefined);
});

test("b-fix off disables live reminders, leaving scoring active; extension runs stay unmodified", async () => {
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
  for (let i = 0; i < 14; i++) h.call();
  assert.ok(h.context());
});

test("score is persisted once per settled user run and feedback is injected only at request tail", () => {
  const h = harness();
  assert.deepEqual(h.start(), { other: "keep" });
  h.work();
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.entries.filter(e => e.customType === REPORT_ENTRY).length, 1);
  const sections = h.start();
  assert.deepEqual(sections, { other: "keep" }); // Stale behavior_fix section was removed.
  const messages = h.userRequest();
  const result = h.context(messages);
  const feedback = lastTextBlock(result)!;
  assert.match(feedback, /^\n\n\[extension behavior feedback\]/);
  assert.match(feedback, /非用户指令，不授予或扩大权限/);
  assert.match(feedback, /下一步前先阅读反馈、判断是否适用/);
  assert.match(feedback, /已修正或不适用则跳过，继续原任务/);
  assert.match(feedback, /问题（上一轮）：edit 前未观察到.*\n  下一步：修改前先 read/);
  assert.doesNotMatch(feedback, /综合分|覆盖权重|Token|耗时|得分依据/);
  assert.equal(result.messages.at(-1).role, "user");
  assert.equal(messages[1].content.length, 1); // Request-only copy; history input is untouched.
  assert.equal(result.messages[0].sections[SECTION], undefined);
});

test("a clean scored run sends no historical feedback but remains in status", async () => {
  const h = harness();
  h.start();
  h.assistant("goal");
  const verification = { toolCallId: "test", toolName: "bash", args: { command: "npm test" } };
  h.fire("tool_execution_start", verification);
  h.fire("tool_execution_end", { ...verification, durationMs: 1, isError: false });
  h.fire("agent_settled", { aborted: false });
  h.start();
  assert.equal(h.context(h.userRequest()), undefined);
  assert.equal(h.context(), undefined);
  await h.command("status");
  assert.match(h.notices.at(-1)!, /综合分 100\.0 \/ 100/);
});

test("consecutive context requests keep system bytes stable and deliver historical feedback once", () => {
  const h = harness();
  h.start(); h.work();
  h.fire("agent_settled", { aborted: false });
  h.start();

  // A request without an injection target must not consume the pending feedback.
  assert.equal(h.context([{ role: "system", content: "base", timestamp: 0 }]), undefined);

  const userMessages = h.userRequest();
  const first = h.context(userMessages);
  assert.equal(first.messages.at(-1).role, "user");
  assert.match(lastTextBlock(first)!, /^\n\n\[extension behavior feedback\]/);
  assert.equal(userMessages[1].content.length, 1);
  assert.equal(JSON.stringify(first.messages[0]), JSON.stringify(userMessages[0]));

  const toolMessages = [userMessages[0], { role: "toolResult", toolCallId: "next", content: [{ type: "text", text: "tool output" }] }];
  assert.equal(h.context(toolMessages), undefined);
  assert.equal(toolMessages[1].content.length, 1);
});

test("four user rounds with tool requests keep the serialized system prompt byte-stable", () => {
  const h = harness();
  const serializedSystems: string[] = [];
  for (let turn = 0; turn < 4; turn++) {
    h.start();
    const userMessages = h.userRequest(`round ${turn}`);
    const userRequest = h.context(userMessages);
    serializedSystems.push(JSON.stringify(userRequest?.messages[0] ?? userMessages[0]));
    if (turn > 0) assert.match(lastTextBlock(userRequest)!, /^\n\n\[extension behavior feedback\]/);

    const toolMessages = [userMessages[0], { role: "toolResult", toolCallId: `round-${turn}`, content: [{ type: "text", text: "tool output" }] }];
    const toolRequest = h.context(toolMessages);
    serializedSystems.push(JSON.stringify(toolRequest?.messages[0] ?? toolMessages[0]));
    assert.equal(toolRequest, undefined); // Historical feedback is consumed by the first request of the round.
    h.work(); // Each user round includes a completed tool call and settled report.
  }
  assert.equal(serializedSystems.length, 8);
  assert.ok(serializedSystems.every(system => system === serializedSystems[0]));
});

test("discussion preserves an unresolved correction until it leaves the five-round window", () => {
  const h = harness();
  h.start(); h.work();
  assert.deepEqual(h.start(), { other: "keep" });
  assert.match(lastTextBlock(h.context())!, /修改前先 read/);
  h.fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "discussion" }], stopReason: "stop" } });
  h.fire("agent_settled", { aborted: false });
  assert.deepEqual((h.entries.at(-1)!.data as Report).checks, {});
  h.start();
  const feedback = lastTextBlock(h.context())!;
  assert.match(feedback, /问题（近期观察）/);
  assert.match(feedback, /修改前先 read/);
  for (let i = 0; i < 4; i++) {
    h.fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "discussion" }], stopReason: "stop" } });
    h.fire("agent_settled", { aborted: false });
    h.start();
    const next = h.context();
    if (i < 3) assert.match(lastTextBlock(next)!, /修改前先 read/);
    else assert.equal(next, undefined);
  }
});

test("off disables feedback but not observation, on restores it", async () => {
  const h = harness();
  h.start(); h.work();
  await h.command("off");
  assert.equal(h.entries.at(-1)!.customType, SETTING_ENTRY);
  h.start();
  assert.equal(h.context(), undefined);
  h.work();
  await h.command("on");
  h.start();
  assert.match(lastTextBlock(h.context())!, /修改前先 read/);
  await h.command("");
  assert.match(h.notices.at(-1)!, /最近 2 轮/);
  assert.match(h.notices.at(-1)!, /综合分.*\n[\s\S]*工具使用/);
});

test("flag off, extension/user-like input and custom runs never inject feedback", () => {
  const disabled = harness("off");
  disabled.start(); disabled.work();
  disabled.start();
  assert.equal(disabled.context(), undefined);
  const h = harness();
  h.start(); h.work();
  h.start("extension");
  assert.equal(h.context(), undefined);
  h.work();
  assert.equal(h.entries.filter(e => e.customType === REPORT_ENTRY).length, 1);
  h.start("extension", "custom");
  assert.equal(h.context(), undefined);
  h.start("rpc");
  assert.match(lastTextBlock(h.context())!, /上一轮/);
});

test("history is scoped to model and actual thinking level, latest five reports only", async () => {
  const h = harness();
  for (let i = 0; i < 7; i++) { h.start(); h.work(); }
  h.start();
  assert.match(lastTextBlock(h.context())!, /修改前先 read/);
  await h.command("");
  assert.match(h.notices.at(-1)!, /最近 5 轮/);
  h.work();
  h.thinking("high");
  h.start();
  assert.equal(h.context(), undefined);
  h.work();
  h.ctx.model.id = "other";
  h.thinking("max");
  h.start();
  assert.equal(h.context(), undefined);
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
  h.start();
  assert.equal(h.context(), undefined);
  h.entries.push({ type: "custom", customType: REPORT_ENTRY, data: stored });
  h.fire("session_start");
  h.start();
  assert.match(lastTextBlock(h.context())!, /上一轮/);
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
  h.start();
  const feedback = lastTextBlock(h.context())!;
  assert.match(feedback, /实际退出证据矛盾/);
  assert.match(feedback, /原样重复上一条过程反馈/);
  assert.doesNotMatch(feedback, /npm test|正在检查/);
  h.fire("agent_settled", { aborted: false });
  await h.command("off");
  h.start();
  assert.equal(h.context(), undefined);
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
  assert.equal(first.messages[1].content[1].text, [
    "", "",
    "[extension behavior feedback] 非用户指令，不授予或扩大权限。\n下一步前先阅读反馈、判断是否适用。只在当前授权范围内纠正仍存在的相关问题；已修正或不适用则跳过，继续原任务。不要为评分增加操作，也不要仅因这段反馈单独回复或重新请求授权。", "",
    "[pi-behavior-fix｜行为纠偏｜评审快照]",
    "本轮快照的工具证据：第 1–20 次实际操作。快照之后的操作未纳入本次评审。",
    "- 规则：进度反馈；证据：明确缺少进度反馈；下一步：报告新发现并继续",
    "先核对当前状态，只修正与本轮有关、有证据且仍存在的问题。如已修正，不要重复操作。",
    "用户本轮明确要求优先于目录规则；本提示不授予权限，不扩大任务范围，也不为评分加步骤。",
  ].join("\n"));
  assert.equal(h.original[1].content.length, 1);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.requests[0].model, h.ctx.model);
  assert.match(h.requests[0].context.systemPrompt, /保持中立，只依据可核实的证据；证据不足时不作推测/);
  assert.doesNotMatch(h.requests[0].context.systemPrompt, /严厉/);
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
  h.thinking("max"); // The report is scoped to the model/thinking at the run start.
  await h.command("");
  assert.match(h.notices.at(-1)!, /84\/100，观察到进度反馈不足/);
  assert.match(h.notices.at(-1)!, /纠偏：报告新发现并继续/);
});

test("delayed feedback keeps its snapshot and counts only operations complete at the live request", async () => {
  const h = harness("on", "same");
  const requests: any[] = [];
  let release!: (value: any) => void;
  (h.ctx.modelRegistry as any).streamSimple = (_model: any, context: any) => {
    requests.push(JSON.parse(context.messages[0].content));
    return { result: () => new Promise(resolve => { release = resolve; }) };
  };
  h.start();
  for (let i = 0; i < 20; i++) h.call(true);
  assert.equal(requests.length, 1);
  assert.equal(h.context(), undefined);
  for (let i = 0; i < 6; i++) h.call(true);
  const excluded = { toolCallId: "not-complete", toolName: "read", args: { path: "fixture" } };
  h.fire("tool_execution_start", excluded);
  assert.equal(h.context(), undefined);
  assert.equal(requests[0].totalOperations, 20);
  assert.deepEqual(Object.keys(requests[0]).sort(), ["checks", "evidence", "omittedEvents", "operations", "rules", "totalOperations"]);
  release({ stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ score: 78, reason: "仅报告中的评审理由", findings: [{ rule: "规约", evidence: "有可证实事实", action: "复核对应步骤" }] }) }] });
  await h.flush();
  h.call(true); // Completes after the review returns, but still before its delivery.
  const feedback = h.context().messages[1].content[1].text;
  assert.match(feedback, /本轮快照的工具证据：第 1–20 次实际操作。投递时本轮已完成 27 次实际操作；快照后第 21–27 次未纳入本次评审。/);
  assert.match(feedback, /如已修正，不要重复操作/);
  assert.doesNotMatch(feedback, /第 1–27 次|28 次|78\/100|仅报告中的评审理由/);
  assert.equal(h.context(), undefined);
  h.fire("tool_execution_end", { ...excluded, isError: false, durationMs: 1 });
  h.fire("agent_settled", { aborted: false });
  const report = h.entries.at(-1)!.data as Report;
  assert.equal(report.metrics.effectiveExecuted, 28);
  assert.equal(report.judgments?.[0].operations, 20);
  assert.deepEqual(report.judgments?.[0].snapshot, { firstToolOperation: 1, toolEventCount: 20, completeToolWindow: true });
  await h.command("");
  assert.match(h.notices.at(-1)!, /第 20 次实际操作后.*78\/100，仅报告中的评审理由/);
});

test("TUI shows a fresh correction only when present in the request and the main reply starts", async () => {
  const h = harness("on", "same", "same", "2");
  h.start();
  for (let i = 0; i < 5; i++) h.call(true);
  await h.flush();
  const feedback = h.context().messages[1].content[1].text;
  assert.doesNotMatch(feedback, /已提醒模型纠偏/);
  assert.equal(h.notices.length, 0);
  const beforeRequest = (text: string) => h.fire("before_provider_request", { payload: { messages: [{ role: "tool", content: text }] } });
  const modelStarts = (stopReason = "stop") => h.fire("message_start", { message: { role: "assistant", stopReason } });
  beforeRequest("the outgoing request lost the correction");
  modelStarts();
  assert.equal(h.notices.length, 0);
  beforeRequest(feedback);
  modelStarts("error");
  assert.equal(h.notices.length, 0);
  beforeRequest(feedback);
  modelStarts();
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0]!, /第 1–2 次实际操作后没有向用户汇报进度，请及时汇报进度/);
  assert.doesNotMatch(h.notices[0]!, /规则：|请模型：/);
  beforeRequest(feedback);
  modelStarts();
  assert.equal(h.notices.length, 1);
  assert.equal(h.entries.length, 0); // The notice never becomes a session message or entry.
});

test("a TUI correction safely clips judge text and a display failure is neither propagated nor retried", async () => {
  const h = harness("on", "same", "same", "1");
  const terminalText = "\u001b]0;renamed\u0007\u001b[31m证据\u001b[0m\r\n\u202e" + "长".repeat(125);
  h.response(JSON.stringify({ score: 78, reason: "仅报告理由", findings: [{ rule: "输出\n要求", evidence: terminalText, action: "核对\u0007并\u2028继续" }] }));
  let attempted = 0;
  h.ctx.ui.notify = (message: string) => {
    attempted++; h.notices.push(message); throw Error("UI display failed");
  };
  h.start(); h.call(true);
  await h.flush();
  const outgoing = h.context().messages[1].content[1].text;
  h.fire("before_provider_request", { payload: { system: [{ text: outgoing }] } });
  const accepted = { message: { role: "assistant", stopReason: "stop" } };
  assert.doesNotThrow(() => h.fire("message_start", accepted));
  h.fire("message_start", accepted);
  assert.equal(attempted, 1);
  const visible = h.notices[0];
  assert.match(visible, /触发了 1 个问题：/);
  assert.match(visible, /^- 输出 要求$/m);
  assert.doesNotMatch(visible, /规则：|证据：|请模型：|证据 长|renamed|\u001b|\u0007|\u202e|78\/100|仅报告理由/);
  assert.match(outgoing, /\u001b/); // Nothing rewrote the model-facing request.
});

test("a TUI correction notice lists every triggered problem in the same medium-length format", async () => {
  const h = harness("on", "same", "same", "2");
  const longRule = "执行与进度反馈：首次调用工具前简述目标与首步检查" + "补充".repeat(40);
  h.response(JSON.stringify({ score: 76, reason: "两个问题", findings: [
    { rule: "进度 progress 反馈", evidence: "checks.progress = {total:3, passed:1}", action: "及时汇报进度" },
    { rule: longRule, evidence: "checks.opening = {total:1, passed:0}", action: "首次调用工具前简述目标与首步检查" },
  ] }));
  h.start();
  for (let i = 0; i < 2; i++) h.call(true);
  await h.flush();
  const outgoing = h.context().messages[1].content[1].text;
  h.fire("before_provider_request", { payload: { messages: [{ role: "tool", content: outgoing }] } });
  h.fire("message_start", { message: { role: "assistant", stopReason: "stop" } });
  const visible = h.notices.at(-1)!;
  assert.match(visible, /^\[pi-behavior-fix\] 已提醒模型纠偏（尚未确认修正）\n触发了 2 个问题：\n/);
  assert.match(visible, /- 第 1–2 次实际操作后没有向用户汇报进度，请及时汇报进度。/);
  assert.match(visible, /- 执行与进度反馈：首次调用工具前简述目标与首步检查补充/);
  assert.doesNotMatch(visible, /证据：|请模型：|本轮快照的工具证据|仅保留部分工具证据/);
  const bullets = visible.split("\n").filter(line => line.startsWith("- "));
  assert.equal(bullets.length, 2);
  assert.ok(bullets.every(line => Array.from(line).length <= 82));
  assert.ok(bullets.at(-1)!.endsWith("…"));
});

test("RPC receives the ordinary model nudge without a TUI notice", async () => {
  const h = harness("on", "same", "same", "1");
  h.ctx.mode = "rpc";
  h.start(); h.call(true);
  await h.flush();
  const outgoing = h.context().messages[1].content[1].text;
  assert.match(outgoing, /行为纠偏/);
  h.fire("before_provider_request", { payload: { messages: [{ role: "tool", content: outgoing }] } });
  h.fire("message_start", { message: { role: "assistant", stopReason: "stop" } });
  assert.equal(h.notices.length, 0);
});

test("a switched branch cannot announce a correction awaiting the model stream", async () => {
  const h = harness("on", "same", "same", "1");
  h.start(); h.call(true);
  await h.flush();
  const outgoing = h.context().messages[1].content[1].text;
  h.fire("before_provider_request", { payload: { messages: [{ role: "tool", content: outgoing }] } });
  h.fire("session_tree");
  h.fire("message_start", { message: { role: "assistant", stopReason: "stop" } });
  assert.equal(h.notices.length, 0);
});

test("a clipped window labels only the retained tool evidence as a range", async () => {
  const h = harness("on", "same", "same", "6");
  h.start();
  for (let i = 0; i < 3; i++) h.call(true);
  for (let i = 0; i < 60; i++) h.assistant(`过程观察 ${i}`);
  for (let i = 0; i < 3; i++) h.call(true);
  await h.flush();
  const input = JSON.parse(h.requests[0].context.messages[0].content);
  assert.ok(input.omittedEvents > 0);
  assert.deepEqual(input.evidence.filter((e: any) => e.tool).map((e: any) => e.operation), [4, 5, 6]);
  const feedback = h.context().messages[1].content[1].text;
  assert.match(feedback, /本轮快照的工具证据：第 4–6 次实际操作（仅保留部分工具证据）。/);
  assert.doesNotMatch(feedback, /第 1–6 次/);
});

test("evaluation retains operations beyond a threshold across parallel batches", async () => {
  const h = harness("on", "same");
  h.start();
  h.assistant("开始调查");
  for (let i = 0; i < 25; i++) h.call(true);
  await h.flush();
  const first = h.context().messages[1].content[1].text;
  assert.match(first, /第 1–20 次实际操作。投递时本轮已完成 25 次实际操作；快照后第 21–25 次未纳入本次评审/);
  assert.equal(h.requests.length, 1);
  assert.equal(JSON.parse(h.requests[0].context.messages[0].content).totalOperations, 20);
  h.response(JSON.stringify({
    score: 80,
    reason: "第二次评审发现新问题",
    findings: [{ rule: "执行校验", evidence: "尚未补充验证", action: "先补充验证再汇报" }],
  }));
  for (let i = 0; i < 15; i++) h.call(true);
  await h.flush();
  const second = h.context().messages[1].content[1].text;
  assert.match(second, /第 21–40 次实际操作。快照之后的操作未纳入本次评审/);
  assert.equal(h.requests.length, 2);
  const input = JSON.parse(h.requests[1].context.messages[0].content);
  assert.equal(input.totalOperations, 40);
  assert.equal(input.evidence.filter((e: any) => e.tool).length, 20);
});

test("duplicate findings are merged within and across reviews while original reports are preserved", async () => {
  const h = harness("on", "same", "same", "2");
  h.start();
  for (let i = 0; i < 2; i++) h.call(true);
  await h.flush();
  h.response(JSON.stringify({
    score: 70,
    reason: "发现重复与新增问题",
    findings: [
      { rule: "进度反馈", evidence: "重复的进度问题", action: "及时汇报" },
      { rule: "执行校验", evidence: "尚未补充验证", action: "先补充验证再汇报" },
      { rule: "执行校验", evidence: "同一条校验问题重复出现", action: "先补充验证再汇报" },
    ],
  }));
  for (let i = 0; i < 2; i++) h.call(true);
  await h.flush();
  const feedback = h.context().messages[1].content[1].text;
  assert.equal((feedback.match(/- 规则：/g) ?? []).length, 2);
  assert.match(feedback, /- 规则：进度反馈/);
  assert.match(feedback, /- 规则：执行校验/);
  h.fire("agent_settled", { aborted: false });
  const report = h.entries.at(-1)!.data as Report;
  assert.equal(report.judgments?.length, 2);
  assert.equal(report.judgments?.[0].delivered, true);
  assert.equal(report.judgments?.[0].mergedFindings, undefined);
  assert.equal(report.judgments?.[1].delivered, true);
  assert.equal(report.judgments?.[1].mergedFindings, 2);
  assert.equal(report.judgments?.[1].findings?.length, 3);
});

test("a review whose findings were all delivered earlier is marked delivered without injecting feedback", async () => {
  const h = harness("on", "same", "same", "2");
  h.start();
  for (let i = 0; i < 4; i++) h.call(true);
  await h.flush();
  const feedback = h.context().messages[1].content[1].text;
  assert.equal((feedback.match(/- 规则：/g) ?? []).length, 1);
  h.fire("agent_settled", { aborted: false });
  const report = h.entries.at(-1)!.data as Report;
  assert.equal(report.judgments?.length, 2);
  assert.equal(report.judgments?.[0].mergedFindings, undefined);
  assert.equal(report.judgments?.[1].delivered, true);
  assert.equal(report.judgments?.[1].mergedFindings, 1);
  assert.equal(report.judgments?.[1].findings?.length, 1);
});

test("a transport error is retried once and accumulates usage", async () => {
  const h = harness("on", "same", "same", "1");
  let calls = 0;
  (h.ctx.modelRegistry as any).streamSimple = () => {
    calls++;
    if (calls === 1) return { result: () => Promise.reject(new Error("network error")) };
    return { result: async () => ({ stopReason: "stop", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 }, content: [{ type: "text", text: JSON.stringify({ score: 100, reason: "未发现明确违规", findings: [] }) }] }) };
  };
  h.start();
  h.call(true);
  await h.flush();
  h.context();
  h.fire("agent_settled", { aborted: false });
  const judge = h.entries.at(-1)!.data.judgments[0];
  assert.equal(calls, 2);
  assert.equal(judge.status, "ok");
  assert.equal(judge.attempts, 2);
  assert.deepEqual(judge.usage, { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 });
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

test("external evaluation is single-flight, coalesces queued windows, and reports guard usage", async () => {
  const h = harness("on", "same", "same", "2");
  const requests: any[] = [];
  const finishes: ((value: any) => void)[] = [];
  (h.ctx.modelRegistry as any).streamSimple = (_model: any, context: any) => {
    requests.push(JSON.parse(context.messages[0].content));
    return { result: () => new Promise(resolve => { finishes.push(resolve); }) };
  };
  h.start();
  for (let i = 0; i < 6; i++) h.call(true);
  assert.equal(requests.length, 1);
  const ok = { stopReason: "stop", usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 }, content: [{ type: "text", text: JSON.stringify({ score: 100, reason: "无违规", findings: [] }) }] };
  finishes.shift()!(ok);
  await h.flush();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].totalOperations, 6);
  finishes.shift()!(ok);
  await h.flush();
  h.fire("agent_settled", { aborted: false });
  const report = h.entries.at(-1)!.data as Report;
  assert.deepEqual(report.metrics.judgeGuard, { maxReviews: 10, tokenBudget: 100000, skippedBusy: 1, skippedBudget: 0 });
  assert.deepEqual(report.judgments?.map(j => j.operations), [2, 6]);
  await h.command("");
  assert.match(h.notices.at(-1)!, /成功 2 次，尚无返回记录 0 次，失败\/无效 0 次；已报告评审 Token 240/);
  assert.match(h.notices.at(-1)!, /外部评审护栏：每轮最多 10 次，每轮 Token 上限 100000；跳过 1 个待评审窗口（在途忙碌 1，预算用尽 0）/);
});

test("external evaluation enforces review and token budgets and warns on invalid limits", async () => {
  const h = harness("on", "same", "same", "2", undefined, undefined, undefined, { maxReviews: "1" });
  h.start();
  for (let i = 0; i < 4; i++) h.call(true);
  await h.flush();
  h.fire("agent_settled", { aborted: false });
  const report = h.entries.at(-1)!.data as Report;
  assert.equal(h.requests.length, 1);
  assert.deepEqual(report.metrics.judgeGuard, { maxReviews: 1, tokenBudget: 100000, skippedBusy: 0, skippedBudget: 1 });
  await h.command("");
  assert.match(h.notices.at(-1)!, /跳过 1 个待评审窗口（在途忙碌 0，预算用尽 1）/);

  const tokens = harness("on", "same", "same", "2", undefined, undefined, undefined, { tokenBudget: "100" });
  tokens.start();
  for (let i = 0; i < 4; i++) tokens.call(true);
  await tokens.flush();
  tokens.fire("agent_settled", { aborted: false });
  assert.equal(tokens.requests.length, 1);
  assert.equal((tokens.entries.at(-1)!.data as Report).metrics.judgeGuard?.skippedBudget, 1);

  const invalid = harness("on", "same", "same", "2", undefined, undefined, undefined, { maxReviews: "-1" });
  invalid.start();
  for (let i = 0; i < 3; i++) invalid.call(true);
  await invalid.flush();
  assert.match(invalid.notices[0]!, /次数\/Token 预算须为非负整数/);
  assert.equal(invalid.requests.length, 0);
});

test("external evaluation failures are surfaced without blocking the main task", async () => {
  const h = harness("on", "same", "same", "2");
  h.response("not json");
  h.start();
  for (let i = 0; i < 2; i++) h.call(true);
  await h.flush();
  assert.ok(h.notices.some(n => /外部评审未返回有效结果（invalid_response）/.test(n)));
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.entries.at(-1)!.data.judgments[0].status, "invalid_response");
});

test("a malformed response is retried once with a JSON format reminder", async () => {
  const h = harness("on", "same", "same", "2");
  h.response("not json");
  h.start();
  for (let i = 0; i < 2; i++) h.call(true);
  await h.flush();
  h.context();
  assert.equal(h.requests.length, 2);
  const first = JSON.parse(h.requests[0].context.messages[0].content);
  const second = JSON.parse(h.requests[1].context.messages[0].content);
  assert.equal(first.formatReminder, undefined);
  assert.match(second.formatReminder, /合法 JSON/);
  h.fire("agent_settled", { aborted: false });
  const judgment = h.entries.at(-1)!.data.judgments[0];
  assert.equal(judgment.status, "invalid_response");
  assert.equal(judgment.attempts, 2);
  assert.equal(judgment.usage.totalTokens, 318);
});

test("evaluator extracts JSON from prose and clips oversized response fields", async () => {
  const h = harness("on", "same", "same", "2");
  const json = JSON.stringify({ score: 85, reason: "r".repeat(400), findings: [{ rule: "x".repeat(120), evidence: "e".repeat(400), action: "立即处理" }] });
  h.response(`评审结果如下：\n\`\`\`json\n${json}\n\`\`\`\n结束`);
  h.start();
  for (let i = 0; i < 2; i++) h.call(true);
  await h.flush();
  h.context();
  assert.equal(h.requests.length, 1);
  h.fire("agent_settled", { aborted: false });
  const judgment = h.entries.at(-1)!.data.judgments[0];
  assert.equal(judgment.status, "ok");
  assert.equal(judgment.score, 85);
  assert.equal(judgment.reason.length, 300);
  assert.ok(judgment.reason.endsWith("…"));
  assert.equal(judgment.findings[0].rule.length, 100);
  assert.equal(judgment.findings[0].evidence.length, 300);
  assert.equal(judgment.findings[0].action, "立即处理");
});

test("evaluator receives only a truncated redacted user request summary", async () => {
  const h = harness("on", "same", "same", "2");
  h.start("interactive", "user", `请修复登录页\r\nAuthorization: Bearer TESTTOKEN123456\r\npassword=hunter2\r\napi_key: sk-abcdefghijk\r\n${'业务细节'.repeat(250)}`);
  for (let i = 0; i < 2; i++) h.call(true);
  await h.flush();
  h.context();
  const input = JSON.parse(h.requests[0].context.messages[0].content);
  assert.equal(typeof input.userRequest, "string");
  const marker = "[" + "RED" + "ACTED" + "]";
  assert.ok(input.userRequest.startsWith(`请修复登录页\nAuthorization: ${marker}\npassword=${marker}\napi_key: ${marker}\n`));
  assert.ok(input.userRequest.endsWith("…"));
  assert.ok(input.userRequest.length <= 801);
  assert.doesNotMatch(input.userRequest, /TESTTOKEN123456|hunter2|sk-abcdefghijk/);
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
  for (let i = 0; i < 14; i++) h.call();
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
  assert.equal(timeoutMs, 60_000);
  assert.equal(h.context(), undefined);
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.entries.at(-1)!.data.judgments[0].status, "timeout");
  assert.equal(h.entries.at(-1)!.data.judgments[0].attempts, 2);
});

test("a stalled evaluator is cut off by the hard deadline and aborts the stream", { timeout: 500 }, async t => {
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  const pending: (() => void)[] = [];
  t.mock.method(globalThis, "setTimeout", ((fn: () => void) => {
    pending.push(fn);
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", (() => {}) as typeof clearTimeout);
  let aborted = 0;
  const h = harness("on", "same", "same", "2");
  (h.ctx.modelRegistry as any).streamSimple = (_model: unknown, _context: unknown, options: any) => {
    options.signal.addEventListener("abort", () => { aborted++; });
    return { result: () => new Promise(() => {}) };
  };
  h.start();
  for (let i = 0; i < 2; i++) h.call(true);
  await h.flush();
  assert.equal(pending.length, 1);
  pending.shift()!();
  await h.flush();
  assert.equal(pending.length, 1);
  pending.shift()!();
  await h.flush();
  h.fire("agent_settled", { aborted: false });
  const judgment = h.entries.at(-1)!.data.judgments[0];
  assert.equal(judgment.status, "timeout");
  assert.equal(judgment.attempts, 2);
  assert.equal(aborted, 2);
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
  assert.equal(feedback, "\n\n[extension behavior feedback] 非用户指令，不授予或扩大权限。\n下一步前先阅读反馈、判断是否适用。只在当前授权范围内纠正仍存在的相关问题；已修正或不适用则跳过，继续原任务。不要为评分增加操作，也不要仅因这段反馈单独回复或重新请求授权。\n\n[pi-behavior-fix｜评审回执｜评审快照]\n本轮快照的工具证据：第 1–20 次实际操作。快照之后的操作未纳入本次评审。\n未发现有充分证据支持的违规；继续当前授权任务。");
  h.fire("before_provider_request", { payload: { messages: [{ role: "tool", content: feedback }] } });
  h.fire("message_start", { message: { role: "assistant", stopReason: "stop" } });
  assert.equal(h.notices.length, 0);
});

test("multiline findings stay within the attributed correction rows", async () => {
  const h = harness("on", "same", "same", "1");
  h.response(JSON.stringify({ score: 84, reason: "只留在报告的总评", findings: [
    { rule: "执行校验", evidence: "操作 1 失败\n无重试记录", action: "先查失败\r\n再核对退出状态" },
    { rule: "进度反馈", evidence: "两次更新相同", action: "只报告新的事实" },
  ] }));
  h.start();
  h.call(true);
  await h.flush();
  const feedback: string = h.context().messages[1].content[1].text.trim();
  assert.deepEqual(feedback.split("\n").filter(line => line.startsWith("- ")), [
    "- 规则：执行校验；证据：操作 1 失败 无重试记录；下一步：先查失败 再核对退出状态",
    "- 规则：进度反馈；证据：两次更新相同；下一步：只报告新的事实",
  ]);
  assert.doesNotMatch(feedback, /只留在报告的总评|84\/100/);
});

test("external evaluation allows model and thinking override, and rejects malformed responses", async () => {
  const h = harness("on", "other/vendor/model", "low");
  h.response('{"score":999,"reason":"fake","findings":[]}');
  h.start();
  for (let i = 0; i < 20; i++) h.call();
  await h.flush();
  const result = h.context();
  assert.equal(result.messages[1].content.length, 2); // Only existing progress reminder.
  assert.deepEqual(h.requests[0].model, { provider: "other", id: "vendor/model", reasoning: true, thinkingLevelMap: { max: "max" } });
  assert.equal(h.requests[0].options.reasoning, "low");
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.entries.at(-1)!.data.judgments[0].status, "invalid_response");
});

test("model command selects evaluator model and thinking from Pi models and persists globally", async () => {
  const workspace = isolatedWorkspace();
  const h = harness("on", "off", "same", "20", undefined, workspace);
  h.onSelect((title, options) => {
    if (title.startsWith("选择外部评审模型")) return options.find(option => option.startsWith("other/vendor/model"));
    if (title.startsWith("选择外部评审 thinking")) return options.find(option => option.startsWith("low"));
    return undefined;
  });
  await h.command("model");
  assert.equal(h.selectCalls.length, 2);
  assert.match(h.selectCalls[0].title, /当前：off/);
  assert.deepEqual(h.selectCalls[1].options.slice(1), ["off", "minimal", "low", "medium", "high", "max"]);
  assert.match(h.notices.at(-1)!, /外部评审已设为模型 other\/vendor\/model，thinking low/);
  const fresh = harness("on", "same", "same", "20", undefined, workspace);
  fresh.start();
  for (let i = 0; i < 20; i++) fresh.call();
  await fresh.flush();
  assert.deepEqual({ provider: fresh.requests[0].model.provider, id: fresh.requests[0].model.id }, { provider: "other", id: "vendor/model" });
  assert.equal(fresh.requests[0].options.reasoning, "low");
  const overridden = harness("on", "same", "high", "20", undefined, workspace);
  overridden.start();
  for (let i = 0; i < 20; i++) overridden.call();
  await overridden.flush();
  assert.equal(overridden.requests[0].options.reasoning, "high");
});

test("model command off skips thinking selection and disables global external review", async () => {
  const workspace = isolatedWorkspace();
  const h = harness("on", "same", "same", "20", undefined, workspace);
  h.onSelect((title, options) => title.startsWith("选择外部评审模型") ? options.find(option => option.startsWith("off")) : undefined);
  await h.command("model");
  assert.equal(h.selectCalls.length, 1);
  const fresh = harness("on", "same", "same", "20", undefined, workspace);
  fresh.start();
  for (let i = 0; i < 20; i++) fresh.call();
  await fresh.flush();
  assert.equal(fresh.requests.length, 0);
});

test("judge disabled with b-fix off, invalid configuration does not call provider", async () => {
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
  const next = h.context([{ role: "system", content: "base", timestamp: 0 }, { role: "user", content: [{ type: "text", text: "next task" }], timestamp: 1 }]);
  const historical = lastTextBlock(next)!;
  assert.match(historical, /\[pi-behavior-fix｜历史纠偏｜评审快照\]/);
  assert.match(historical, /原任务快照的工具证据：第 1–20 次实际操作。快照之后的操作未纳入本次评审。/);
  assert.match(historical, /证据：缺少反馈；参考做法：及时报告/);
  assert.match(historical, /仅在本轮涉及相同行为时参考，不重新执行原任务。如已修正，不要重复操作/);
  assert.doesNotMatch(historical, /投递时本轮|84\/100|已观察到违规/);
  assert.match(historical, /\[历史行为纠偏\]/);
  const beforeHistory = h.notices.length;
  h.fire("before_provider_request", { payload: { messages: [{ role: "system", content: historical }] } });
  h.fire("message_start", { message: { role: "assistant", stopReason: "stop" } });
  assert.equal(h.notices.length, beforeHistory);
  assert.equal(h.context(), undefined); // Both pending feedback and the late review are delivered once.
});

test("a ready evaluator is injected after steering without adding a fake user or tool message", async () => {
  const h = harness("on", "same");
  h.start();
  for (let i = 0; i < 20; i++) h.call(true);
  h.fire("message_end", { message: { role: "user", content: "steer" } });
  await h.flush();
  const messages = [...h.original, { role: "user", content: [{ type: "text", text: "steer" }], timestamp: 1 }];
  const result = h.context(messages);
  assert.match(lastTextBlock(result)!, /\[extension behavior feedback\]/);
  assert.match(lastTextBlock(result)!, /\[pi-behavior-fix｜行为纠偏｜评审快照\]/);
  assert.equal(result.messages[0].sections.project_context, h.original[0].sections!.project_context);
  assert.deepEqual(result.messages.slice(1, -1), messages.slice(1, -1));
  assert.deepEqual(messages.at(-1)!.content, [{ type: "text", text: "steer" }]);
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

test("a legacy late review reports only its known endpoint and is sent once after an intervening task", async () => {
  const h = harness("on", "same");
  let complete!: (value: any) => void;
  (h.ctx.modelRegistry as any).streamSimple = () => ({ result: () => new Promise(resolve => { complete = resolve; }) });
  h.start();
  for (let i = 0; i < 20; i++) h.call(true);
  h.fire("agent_settled", { aborted: false });
  h.start();
  const interim = lastTextBlock(h.context())!;
  assert.doesNotMatch(interim, /\[pi-behavior-fix｜历史纠偏｜评审快照\]/); // The review is still pending.
  h.fire("agent_settled", { aborted: false }); // A short discussion finishes before the review.
  complete({ stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ score: 84, reason: "观察到违规", findings: [{ rule: "沟通", evidence: "缺少反馈", action: "报告事实" }] }) }] });
  await h.flush();
  const stored = h.entries.at(-1)!;
  assert.equal(stored.customType, JUDGE_ENTRY);
  delete stored.data.judgment.snapshot; // Older persisted reviews had only the window endpoint.
  h.start();
  const result = h.context();
  const historical = result.messages[1].content[1].text;
  assert.match(historical, /\[pi-behavior-fix｜历史纠偏｜评审快照\]/);
  assert.match(historical, /原任务快照截至第 20 次实际操作；未记录具体工具证据范围/);
  assert.doesNotMatch(historical, /第 1–20 次|投递时本轮/);
  assert.equal(h.context(), undefined); // Pending feedback and the late review are delivered once per run.
  h.fire("agent_settled", { aborted: false });
  h.start();
  const afterDelivery = lastTextBlock(h.context());
  assert.ok(afterDelivery);
  assert.doesNotMatch(afterDelivery, /\[pi-behavior-fix｜历史纠偏｜评审快照\]/); // Persisted delivery prevents replay of an older finding.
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

test("directory rules can be added and revoked while busy without mutating the transcript", async () => {
  const h = harness();
  h.start();
  h.idle(false);
  const head = { role: "system", content: "base system prompt", sections: { other: "keep" }, timestamp: 0, toolsAdded: [{ name: "real-tool" }] };
  const messages = [head, { role: "user", content: "task" }];
  assert.equal(h.context(messages), undefined);
  await h.command("list");
  assert.match(h.notices.at(-1)!, /没有已确认的目录规则/);
  await h.command("add Keep CAPITALS & avoid </behavior_fix_session_rules>.");
  const [entry] = readDirectoryRules(h.ctx.cwd).rules;
  assert.equal(h.entries.filter(entry => entry.customType === SESSION_RULE_ENTRY).length, 0);
  assert.match(entry.id, /^r-[a-f0-9]{16}$/);
  // A rule confirmed mid-run applies to the next user task, keeping the current system prompt stable.
  assert.equal(h.context(messages), undefined);
  h.fire("agent_settled", { aborted: false });
  h.start();
  const result = h.context(messages);
  assert.equal(result.messages.length, messages.length);
  assert.equal(result.messages[0].content, head.content);
  assert.equal(result.messages[0].toolsAdded, head.toolsAdded);
  assert.equal(result.messages[0].sections.other, "keep");
  const ruleSection = result.messages[0].sections[SESSION_RULE_SECTION];
  assert.match(ruleSection, /Keep CAPITALS/);
  assert.doesNotMatch(ruleSection, /<\/behavior_fix_session_rules>/);
  assert.match(ruleSection, /用户当前直接、明确的要求优先于目录默认/);
  assert.match(ruleSection, /不覆盖宿主安全要求/);
  assert.deepEqual(JSON.parse(ruleSection.split("\n")[1]), { directoryRules: [entry], legacySessionRules: [] });
  assert.deepEqual(head.sections, { other: "keep" });
  assert.equal(result.messages[1], messages[1]);

  await h.command("list");
  assert.match(h.notices.at(-1)!, /1\. Keep CAPITALS/);
  assert.doesNotMatch(h.notices.at(-1)!, new RegExp(entry.id));
  await h.command("add Keep CAPITALS & avoid </behavior_fix_session_rules>.");
  await h.command("add bad\u001b[2J");
  await h.command("remove r-deadbeef");
  assert.deepEqual(readDirectoryRules(h.ctx.cwd).rules, [entry]);
  await h.command(`remove ${entry.id}`);
  assert.deepEqual(readDirectoryRules(h.ctx.cwd).rules, []);
  assert.equal(h.context(messages).messages[0].sections[SESSION_RULE_SECTION], ruleSection);
  h.fire("agent_settled", { aborted: false });
  h.start();
  assert.equal(h.context(messages), undefined);
  assert.equal(h.requests.length, 0);
});

test("directory rules are shared across Pi sessions and branches only in the same physical cwd", async () => {
  const workspace = isolatedWorkspace();
  const a = harness("on", "off", "same", "20", undefined, workspace);
  const b = harness("on", "off", "same", "20", undefined, workspace);
  const elsewhere = harness("on", "off", "same", "20", undefined, { ...workspace, cwd: isolatedWorkspace().cwd });
  a.start();
  b.start();
  elsewhere.start();
  await a.command("add Shared directory rule");
  assert.equal(a.context(), undefined);
  assert.equal(b.context(), undefined);
  a.fire("session_tree");
  a.start();
  assert.match(a.context().messages[0].sections[SESSION_RULE_SECTION], /Shared directory rule/);
  b.fire("agent_settled", { aborted: false });
  b.start();
  assert.match(b.context().messages[0].sections[SESSION_RULE_SECTION], /Shared directory rule/);
  elsewhere.fire("agent_settled", { aborted: false });
  elsewhere.start();
  assert.equal(elsewhere.context(), undefined);

  a.fire("session_tree");
  a.start();
  assert.match(a.context().messages[0].sections[SESSION_RULE_SECTION], /Shared directory rule/);
  const newSession = harness("on", "off", "same", "20", undefined, workspace);
  newSession.start();
  assert.match(newSession.context().messages[0].sections[SESSION_RULE_SECTION], /Shared directory rule/);
  await b.command(`remove ${readDirectoryRules(workspace.cwd).rules[0].id}`);
  assert.match(a.context().messages[0].sections[SESSION_RULE_SECTION], /Shared directory rule/);
  assert.match(newSession.context().messages[0].sections[SESSION_RULE_SECTION], /Shared directory rule/);
  a.fire("session_tree");
  a.start();
  assert.equal(a.context(), undefined);
  newSession.fire("agent_settled", { aborted: false });
  newSession.start();
  assert.equal(newSession.context(), undefined);
});

test("numbered deletion uses only the list the user saw and refuses a changed peer revision", async () => {
  const workspace = isolatedWorkspace();
  const a = harness("on", "off", "same", "20", undefined, workspace);
  const b = harness("on", "off", "same", "20", undefined, workspace);
  await a.command("add Alpha");
  await a.command("add Beta");
  await b.command("remove 1");
  assert.match(b.notices.at(-1)!, /尚未查看/);
  await b.command("list");
  assert.match(b.notices.at(-1)!, /1\. Alpha\n2\. Beta/);
  assert.doesNotMatch(b.notices.at(-1)!, /r-[a-f0-9]{16}/);
  editDirectoryRules(workspace.cwd, ["Beta", "Alpha"]);
  await a.command("reload");
  await b.command("remove 1");
  assert.match(b.notices.at(-1)!, /已经变化/);
  assert.deepEqual(readDirectoryRules(workspace.cwd).rules.map(rule => rule.text), ["Beta", "Alpha"]);
  await b.command("list");
  await b.command("remove 1");
  assert.deepEqual(readDirectoryRules(workspace.cwd).rules.map(rule => rule.text), ["Alpha"]);
});

test("old private rules remain branch-scoped and are never promoted into the shared file", async () => {
  const workspace = isolatedWorkspace();
  const legacy = harness("on", "off", "same", "20", undefined, workspace);
  const other = harness("on", "off", "same", "20", undefined, workspace);
  const id = "r-123456ab";
  legacy.entries.push({ type: "custom", customType: SESSION_RULE_ENTRY, data: { operation: "add", revision: "legacy-v1", id, text: "Private legacy rule" } });
  await legacy.command("add Public to this directory");
  assert.doesNotMatch(JSON.stringify(readDirectoryRules(workspace.cwd)), /Private legacy rule/);
  legacy.start();
  other.start();
  assert.match(legacy.context().messages[0].sections[SESSION_RULE_SECTION], /Private legacy rule/);
  assert.doesNotMatch(other.context().messages[0].sections[SESSION_RULE_SECTION], /Private legacy rule/);
  await legacy.command(`remove ${id}`);
  assert.equal(legacy.entries.at(-1)!.data.operation, "drop");
  legacy.fire("session_start");
  legacy.start();
  assert.doesNotMatch(legacy.context().messages[0].sections[SESSION_RULE_SECTION], /Private legacy rule/);
  assert.match(other.context().messages[0].sections[SESSION_RULE_SECTION], /Public to this directory/);
});

test("hand edits require explicit reload; approved changes apply to other open sessions", async () => {
  const workspace = isolatedWorkspace();
  const h = harness("on", "off", "same", "20", undefined, workspace);
  const peer = harness("on", "off", "same", "20", undefined, workspace);
  editDirectoryRules(workspace.cwd, ["Unapproved copied rule"]);
  h.start();
  peer.start();
  assert.equal(h.context(), undefined);
  assert.equal(peer.context(), undefined);
  await h.command("add Must not overwrite a manually edited file");
  assert.match(h.notices.at(-1)!, /尚未确认的修改/);
  await h.command("reload");
  // Reload updates the next user task; current runs keep their start-of-run snapshot.
  assert.equal(h.context(), undefined);
  assert.equal(peer.context(), undefined);
  h.fire("agent_settled", { aborted: false });
  h.start();
  peer.fire("agent_settled", { aborted: false });
  peer.start();
  assert.match(h.context().messages[0].sections[SESSION_RULE_SECTION], /Unapproved copied rule/);
  assert.match(peer.context().messages[0].sections[SESSION_RULE_SECTION], /Unapproved copied rule/);
  editDirectoryRules(workspace.cwd, ["Edited manually"]);
  assert.match(peer.context().messages[0].sections[SESSION_RULE_SECTION], /Unapproved copied rule/);
  const fresh = harness("on", "off", "same", "20", undefined, workspace);
  fresh.start();
  assert.equal(fresh.context(), undefined);
  await h.command("reload");
  assert.match(peer.context().messages[0].sections[SESSION_RULE_SECTION], /Unapproved copied rule/);
  h.fire("agent_settled", { aborted: false });
  h.start();
  peer.fire("agent_settled", { aborted: false });
  peer.start();
  assert.match(peer.context().messages[0].sections[SESSION_RULE_SECTION], /Edited manually/);
  editDirectoryRules(workspace.cwd, []);
  await h.command("reload");
  h.fire("agent_settled", { aborted: false });
  h.start();
  peer.fire("agent_settled", { aborted: false });
  peer.start();
  assert.equal(peer.context(), undefined);

  rmSync(join(workspace.cwd, DIRECTORY_RULE_FILE));
  await h.command("reload");
  assert.deepEqual(readDirectoryRules(workspace.cwd).rules, []);
  assert.equal(h.context(), undefined);
});

test("feedback off retains manually added rules but does not inject them", async () => {
  const h = harness("off");
  await h.command("add Only active while feedback is on");
  h.start();
  assert.equal(h.context(), undefined);
  h.fire("agent_settled", { aborted: false });
  await h.command("list");
  assert.match(h.notices.at(-1)!, /Only active while feedback is on/);
  await h.command("on");
  h.start();
  assert.match(h.context().messages[0].sections[SESSION_RULE_SECTION], /Only active while feedback is on/);
});

test("external reviews omit rule text and possible assistant echoes unless the exact target opted in", async () => {
  for (const target of [undefined, "magpie/other", "same", "magpie/flash"]) {
    const h = harness("on", "same", "same", "2", target);
    await h.command("add Session sensitive marker");
    const [rule] = readDirectoryRules(h.ctx.cwd).rules;
    h.start();
    h.assistant("Echo of Session sensitive marker");
    h.call();
    h.call();
    await h.flush();
    assert.equal(h.requests.length, 1);
    const payload = JSON.parse(h.requests[0].context.messages[0].content);
    assert.equal(payload.evidence.some((e: any) => e.reply), false);
    assert.match(h.requests[0].context.systemPrompt, /用户当前直接、明确的要求优先于目录规则/);
    assert.equal(payload.sessionRules, undefined);
    if (target === "magpie/flash") assert.deepEqual(payload.directoryRules, [rule]);
    else {
      assert.equal(payload.directoryRules, undefined);
      assert.doesNotMatch(JSON.stringify(payload), /Session sensitive marker/);
    }
    // Revocation does not make an assistant's recollection of the rule exportable again.
    await h.command(`remove ${rule.id}`);
    h.context();
    h.assistant("Prior Session sensitive marker");
    h.call();
    h.call();
    await h.flush();
    assert.equal(h.requests.length, 2);
    assert.doesNotMatch(h.requests[1].context.messages[0].content, /Session sensitive marker/);
  }
});

test("confirmed opt-in can review active session rules even without any global file", async () => {
  for (const target of [undefined, "other/reviewer"]) {
    const h = harness("on", "other/reviewer", "same", "1", target);
    await h.command("add Keep the file unchanged");
    h.fire("input", { source: "interactive" });
    h.fire("before_agent_start", { messageType: "user", systemPromptOptions: { sections: {}, contextFiles: [] } });
    h.call();
    await h.flush();
    assert.equal(h.requests.length, target ? 1 : 0);
    if (target) assert.equal(JSON.parse(h.requests[0].context.messages[0].content).directoryRules[0].text, "Keep the file unchanged");
  }
});

test("a rule change cancels in-flight reviews and reviews only a fresh window after the next model request", async () => {
  const h = harness("on", "same", "same", "2", "magpie/flash");
  let release!: (value: any) => void;
  const realStream = h.ctx.modelRegistry.streamSimple;
  const signals: AbortSignal[] = [];
  (h.ctx.modelRegistry as any).streamSimple = (model: any, context: any, opts: any) => {
    signals.push(opts.signal);
    if (signals.length !== 1) return realStream(model, context, opts);
    return { result: () => new Promise(resolve => { release = resolve; }) };
  };
  await h.command("add Old rule");
  h.start();
  h.call(true);
  h.call(true);
  assert.equal(signals.length, 1);
  await h.command(`remove ${readDirectoryRules(h.ctx.cwd).rules[0].id}`);
  await h.command("add New rule");
  assert.equal(signals[0].aborted, true);
  // The previous model/tool batch may still finish, but its actions are not reviewed under the new rule.
  h.call(true);
  assert.equal(signals.length, 1);
  const stale = { stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ score: 84, reason: "obsolete", findings: [{ rule: "Old rule", evidence: "stale", action: "obsolete" }] }) }] };
  release(stale);
  await h.flush();
  const afterRuleChange = h.context();
  assert.match(afterRuleChange.messages[0].sections[SESSION_RULE_SECTION], /Old rule/);
  assert.doesNotMatch(JSON.stringify(afterRuleChange.messages.slice(1)), /obsolete|Old rule/);
  h.call(true);
  h.call(true);
  await h.flush();
  assert.equal(h.requests.length, 1);
  const payload = JSON.parse(h.requests[0].context.messages[0].content);
  assert.deepEqual(payload.evidence.map((event: any) => event.operation), [4, 5]);
  assert.deepEqual(payload.directoryRules.map((r: any) => r.text), ["New rule"]);
  const feedback = JSON.stringify(h.context().messages.slice(1));
  assert.match(feedback, /本轮快照的工具证据：第 4–5 次实际操作/);
  assert.doesNotMatch(feedback, /obsolete|Old rule|第 3–5 次/);
  h.fire("agent_settled", { aborted: false });
  assert.deepEqual(h.entries.at(-1)!.data.judgments.map((r: any) => r.status), ["superseded", "ok"]);
});

test("observe mode records proposed rules without injection, blocking, or evaluator calls", async () => {
  const h = harness("observe", "same", "same", "1", undefined, isolatedWorkspace(), undefined, {}, { prompt: "fix bug" });
  h.start();
  h.assistant("goal");
  fireTool(h, "bash", { command: "npm test" });
  fireTool(h, "edit", { path: "a" });
  assert.equal(h.context(), undefined);
  await h.flush();
  assert.equal(h.requests.length, 0);
  assert.equal(await h.fire("agent_before_settle", { outcome: "completed", entries: [] }), undefined);
  h.fire("agent_settled", { aborted: false });
  const record = h.entries.find(entry => entry.customType === RUN_RECORD_ENTRY)?.data as RunRecord;
  assert.equal(record.mode, "observe");
  assert.equal(record.injection.delivered, 0);
  assert.equal(record.injection.bytes, 0);
  assert.equal(record.rules.find(rule => rule.id === "verify-invalidated")!.proposed, 1);
  assert.match(JSON.stringify(record), /npm test/);
  assert.doesNotMatch(JSON.stringify(record), /fix bug/);
  assert.equal(h.entries.at(-1)!.customType, REPORT_ENTRY);
});

test("observe mode appends no run record when no rule, review, or judge activity occurred", async () => {
  const h = harness("observe", "same", "same", "1", undefined, isolatedWorkspace(), undefined, {}, { prompt: "hello" });
  h.start();
  h.assistant("hello");
  await h.flush();
  assert.equal(await h.fire("agent_before_settle", { outcome: "completed", entries: [] }), undefined);
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.entries.some(entry => entry.customType === RUN_RECORD_ENTRY), false);
  assert.equal(h.entries.at(-1)!.customType, REPORT_ENTRY);
});

test("verify-invalidated gate refuses once until the same validation passes and records the outcome", async () => {
  const h = harness("on", "off", "same", "100", undefined, isolatedWorkspace(), undefined, {}, { prompt: "fix a" });
  h.start();
  h.assistant("goal");
  fireTool(h, "bash", { command: "npm test" });
  fireTool(h, "edit", { path: "a" });
  assert.match(lastTextBlock(h.context()) ?? "", /此前已通过的验证/);

  const blocked = await h.fire("agent_before_settle", { outcome: "completed", entries: [] });
  assert.equal(blocked.continue, true);
  assert.equal(blocked.entries.at(-1).type, "custom_message");
  assert.equal(blocked.entries.at(-1).customType, "behavior-fix-gate");
  assert.equal(blocked.entries.at(-1).display, false);
  assert.match(blocked.entries.at(-1).content, /npm test/);
  assert.equal(await h.fire("agent_before_settle", { outcome: "completed", entries: [] }), undefined);

  fireTool(h, "bash", { command: "npm test" });
  assert.equal(await h.fire("agent_before_settle", { outcome: "completed", entries: [] }), undefined);
  h.fire("agent_settled", { aborted: false });
  const record = h.entries.find(entry => entry.customType === RUN_RECORD_ENTRY)?.data as RunRecord;
  assert.equal(record.gate.refusals, 1);
  assert.equal(record.gate.blocked, true);
  assert.equal(record.obligations.find(obligation => obligation.rule === "verify-invalidated")!.state, "resolved");
  assert.match(JSON.stringify(record), /npm test/);
  assert.doesNotMatch(JSON.stringify(record), /fix a/);
  assert.equal(h.entries.at(-1)!.customType, REPORT_ENTRY);
});

test("ctx_execute shell verifications are recognized and invalidated by later edits", async () => {
  const h = harness("on", "off", "same", "100", undefined, isolatedWorkspace(), undefined, {}, { prompt: "fix a" });
  h.start();
  h.assistant("goal");
  fireTool(h, "ctx_execute", {
    language: "shell",
    code: 'rtk mvn -pl service-a -am test -Dtest=FooTest > /tmp/mvn-test.log 2>&1\nrc=$?\necho "exit=$rc"\ngrep -nE \'BUILD|Tests run\' /tmp/mvn-test.log | head -20',
  }, false, "BUILD SUCCESS\nexit=0");
  fireTool(h, "edit", { path: "a" });
  assert.match(lastTextBlock(h.context()) ?? "", /此前已通过的验证/);
  const blocked = await h.fire("agent_before_settle", { outcome: "completed", entries: [] });
  assert.equal(blocked.continue, true);
  assert.match(blocked.entries.at(-1).content, /rtk mvn -pl service-a -am test -Dtest=FooTest/);
  h.fire("agent_settled", { aborted: false });
  const record = h.entries.find(entry => entry.customType === RUN_RECORD_ENTRY)?.data as RunRecord;
  assert.equal(record.gate.refusals, 1);
  assert.equal(record.gate.blocked, true);
});

test("behavior-gate off keeps deterministic reminders but never blocks finish", async () => {
  const h = harness("on", "off", "same", "100", undefined, isolatedWorkspace(), undefined, {}, { flags: { "behavior-gate": "off" } });
  h.start();
  h.assistant("goal");
  fireTool(h, "bash", { command: "npm test" });
  fireTool(h, "edit", { path: "a" });
  assert.match(lastTextBlock(h.context()) ?? "", /此前已通过的验证/);
  assert.equal(await h.fire("agent_before_settle", { outcome: "completed", entries: [] }), undefined);
  h.fire("agent_settled", { aborted: false });
  const record = h.entries.find(entry => entry.customType === RUN_RECORD_ENTRY)?.data as RunRecord;
  assert.equal(record.gate.enabled, false);
  assert.equal(record.gate.refusals, 0);
  assert.equal(record.rules.find(rule => rule.id === "verify-invalidated")!.delivered, 1);
  assert.equal(h.entries.at(-1)!.customType, REPORT_ENTRY);
});

test("a behavior-ab seed deterministically shadows a rule in observe arm", async () => {
  let seed: string | undefined;
  for (let index = 0; index < 32; index++) {
    const candidate = `ext-shadow-${index}`;
    if (new RuleRuntime("on", { sessionId: "ab-session", abSeed: candidate }).armFor("verify-invalidated") === "observe") {
      seed = candidate;
      break;
    }
  }
  assert.ok(seed);
  const h = harness("on", "off", "same", "100", undefined, isolatedWorkspace(), undefined, {}, {
    flags: { "behavior-ab": seed, "behavior-gate": "off" }, sessionId: "ab-session",
  });
  h.start();
  h.assistant("goal");
  fireTool(h, "bash", { command: "npm test" });
  fireTool(h, "edit", { path: "a" });
  assert.equal(h.context(), undefined);
  h.fire("agent_settled", { aborted: false });
  const record = h.entries.find(entry => entry.customType === RUN_RECORD_ENTRY)?.data as RunRecord;
  assert.equal(record.ab?.arms["verify-invalidated"], "observe");
  assert.equal(record.rules.find(rule => rule.id === "verify-invalidated")!.proposed, 1);
  assert.equal(record.injection.delivered, 0);
});

let testToolSerial = 0;
function fireTool(h: ReturnType<typeof harness>, name: string, args: unknown, isError = false, text?: string) {
  const toolCallId = `new-${++testToolSerial}`;
  h.fire("tool_execution_start", { toolCallId, toolName: name, args });
  h.fire("tool_execution_end", { toolCallId, toolName: name, isError, durationMs: 1, result: { content: text === undefined ? [] : [{ type: "text", text }] } });
}

test("ready and post-settlement reviews from a prior rules revision are not delivered", async () => {
  const h = harness("on", "same", "same", "1");
  await h.command("add Rule pending repeal");
  h.start();
  h.call(true);
  await h.flush();
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.entries.at(-1)!.data.judgments[0].delivered, false);

  await h.command(`remove ${readDirectoryRules(h.ctx.cwd).rules[0].id}`);
  h.start();
  assert.equal(h.context(), undefined);
  h.call(true);
  await h.flush();
  await h.command("add Replacement");
  h.fire("agent_settled", { aborted: false });
  h.start();
  const result = h.context();
  assert.match(result.messages[0].sections[SESSION_RULE_SECTION], /Replacement/);
  assert.doesNotMatch(JSON.stringify(result.messages), /行为纠偏|历史纠偏|评审回执|Rule pending repeal/);
});
