import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import register from "../src/index.ts";
import { JUDGE_DELIVERY_ENTRY, JUDGE_ENTRY, REVIEW_ENTRY, SETTING_ENTRY, type ReviewRecord } from "../src/judge.ts";
import { NOTICE_ENTRY } from "../src/correction-notice.ts";

const roots: string[] = [];
const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
});

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "behavior-fix-test-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  const cwd = join(root, "work");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  return { agentDir, cwd };
}

function lastTextBlock(result: any) {
  return result?.messages.at(-1)?.content?.at(-1)?.text as string | undefined;
}

type HarnessOptions = {
  flag?: string;
  judgeModel?: string;
  judgeThinking?: string;
  judgeAfter?: string;
  maxReviews?: string;
  tokenBudget?: string;
  flags?: Record<string, string | undefined>;
  prompt?: string;
};
type StreamReply = (call: { model: any; context: any; options: any }) => any;
const defaultJudge = () => ({
  stopReason: "stop",
  usage: { input: 120, output: 34, cacheRead: 5, cacheWrite: 0, totalTokens: 159 },
  content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: JSON.stringify({ score: 84, reason: "观察到进度反馈不足", findings: [{ rule: "进度反馈", evidence: "明确缺少进度反馈", action: "报告新发现并继续" }] }) }],
});

function harness(opts: HarnessOptions = {}) {
  const ws = workspace();
  process.env.PI_CODING_AGENT_DIR = ws.agentDir;
  const handlers = new Map<string, (args: any, ctx: any) => any>();
  const entries: { type: "custom"; customType: string; data: any }[] = [];
  const notices: string[] = [];
  const requests: { model: any; context: any; options: any }[] = [];
  const flagsRegistered = new Map<string, any>();
  const entryRenderers = new Map<string, (entry: any, options: any, theme: any) => any>();
  const responses: StreamReply[] = [];
  let command: ((args: string, ctx: any) => Promise<void>) | undefined;
  let thinking = "max";
  let idle = true;
  let selectHandler: (title: string, options: string[]) => string | undefined = () => undefined;
  const selectCalls: { title: string; options: string[] }[] = [];
  const ctx: any = {
    cwd: ws.cwd,
    model: { provider: "magpie", id: "flash", reasoning: true, thinkingLevelMap: { max: "max" } },
    mode: "tui",
    hasUI: true,
    scopedModels: [],
    modelRegistry: {
      find: (provider: string, id: string) => provider === "other" ? { provider, id, reasoning: true, thinkingLevelMap: { max: "max" } } : undefined,
      getAvailable: () => [
        { provider: "magpie", id: "flash", name: "Flash", reasoning: true, thinkingLevelMap: { max: "max" } },
        { provider: "other", id: "vendor/model", name: "Vendor Model", reasoning: true, thinkingLevelMap: { max: "max" } },
      ],
      streamSimple: (model: any, context: any, options: any) => {
        const call = { model, context, options };
        requests.push(call);
        const next = responses.shift() ?? defaultJudge;
        return {
          result: async () => {
            const value = await next(call);
            if (value instanceof Error) throw value;
            return value;
          },
        };
      },
    },
    sessionManager: { getBranch: () => entries },
    ui: {
      notify: (text: string) => notices.push(text),
      select: async (title: string, options: string[]) => {
        selectCalls.push({ title, options });
        return selectHandler(title, options);
      },
    },
    isIdle: () => idle,
  };
  register({
    registerFlag: (name: string, def: any) => flagsRegistered.set(name, def),
    getFlag: (name: string) => {
      if (opts.flags && name in opts.flags) return opts.flags[name];
      return ({
        "behavior-fix": opts.flag ?? "on",
        "behavior-judge-model": opts.judgeModel ?? "off",
        "behavior-judge-thinking": opts.judgeThinking ?? "same",
        "behavior-judge-after": opts.judgeAfter ?? "20",
        "behavior-judge-max-reviews": opts.maxReviews ?? "10",
        "behavior-judge-token-budget": opts.tokenBudget ?? "100000",
      } as Record<string, string | undefined>)[name];
    },
    getThinkingLevel: () => thinking,
    on: (event: string, fn: (args: any, ctx: any) => any) => { handlers.set(event, fn); },
    appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
    registerEntryRenderer: (customType: string, renderer: any) => { entryRenderers.set(customType, renderer); },
    registerCommand: (name: string, def: any) => { assert.equal(name, "b-fix"); command = def.handler; },
  } as unknown as ExtensionAPI);
  const fire = (event: string, data: any = {}) => {
    const handler = handlers.get(event);
    return handler ? handler(data, ctx) : undefined;
  };
  const start = (prompt?: string, source = "interactive") => {
    process.env.PI_CODING_AGENT_DIR = ws.agentDir;
    fire("input", { source });
    const effectivePrompt = prompt ?? opts.prompt;
    return fire("before_agent_start", {
      messageType: "user",
      ...(effectivePrompt !== undefined ? { prompt: effectivePrompt } : {}),
      systemPromptOptions: {
        sections: { other: "keep" },
        contextFiles: [
          { path: join(ws.agentDir, "AGENTS.md"), content: "GLOBAL RULES: report confirmed progress." },
          { path: "/repo/AGENTS.md", content: "PRIVATE PROJECT RULES" },
        ],
      },
    });
  };
  let serial = 0;
  const toolStart = (event: { toolCallId?: string; toolName?: string; args?: unknown; parentToolCallId?: string }) => {
    const full = { toolCallId: event.toolCallId ?? String(++serial), toolName: event.toolName ?? "read", args: event.args ?? { path: "a" }, ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}) };
    fire("tool_execution_start", full);
    return full;
  };
  const toolEnd = (event: { toolCallId: string; toolName?: string; isError?: boolean; durationMs?: number; parentToolCallId?: string }) => {
    fire("tool_execution_end", { toolName: "read", isError: false, durationMs: 1, ...event });
  };
  const call = (nested = false) => {
    const event = toolStart({ ...(nested ? { parentToolCallId: "parent" } : {}) });
    toolEnd({ toolCallId: event.toolCallId, toolName: event.toolName, ...(nested ? { parentToolCallId: "parent" } : {}) });
    return event.toolCallId;
  };
  const assistant = (text = "") => fire("message_end", { message: { role: "assistant", content: [...(text ? [{ type: "text", text }] : [{ type: "thinking" }]), { type: "toolCall" }], usage: { totalTokens: 10 } } });
  const original = [
    { role: "system", content: "", timestamp: 0, sections: { other: "keep" } },
    { role: "toolResult", toolCallId: "1", content: [{ type: "text", text: "actual result" }] },
  ];
  const userRequest = (text = "new request") => [
    { role: "system", content: "base", timestamp: 0, sections: { other: "keep" } },
    { role: "user", content: [{ type: "text", text }], timestamp: 1 },
  ];
  const context = (messages: any[] = original) => fire("context_with_system", { messages });
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const settle = (aborted = false) => fire("agent_settled", { aborted });
  const work = () => {
    assistant("goal");
    call();
    assistant("done");
    settle();
  };
  return {
    ws, entries, notices, requests, flagsRegistered, entryRenderers, selectCalls, ctx,
    fire, start, call, toolStart, toolEnd, assistant, context, original, userRequest, flush, settle, work,
    thinking: (value: string) => { thinking = value; },
    idle: (value: boolean) => { idle = value; },
    response: (reply: StreamReply | string) => { responses.push(typeof reply === "string" ? () => ({ ...defaultJudge(), content: [{ type: "text", text: reply }] }) : reply); },
    onSelect: (handler: (title: string, options: string[]) => string | undefined) => { selectHandler = handler; },
    command: (args: string) => command!(args, ctx),
  };
}

test("registers only the lightweight flags and commands", async () => {
  const h = harness();
  assert.deepEqual([...h.flagsRegistered.keys()].sort(), [
    "behavior-fix", "behavior-judge-after", "behavior-judge-max-reviews", "behavior-judge-model", "behavior-judge-thinking", "behavior-judge-token-budget",
  ]);
  await h.command("list");
  await h.command("status");
  assert.ok(h.notices.at(-1));
});

test("live progress reminds once at fourteen top-level calls and resets on visible progress", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const h = harness({ judgeModel: "off" });
  h.start();
  h.assistant("goal");
  for (let i = 0; i < 13; i++) h.call();
  t.mock.timers.tick(300_000);
  assert.equal(h.context(), undefined);
  h.call();
  const first = h.context();
  assert.equal(first.messages[0], h.original[0]);
  assert.equal(h.original[1].content.length, 1);
  assert.ok(first.messages[1].content[1].text.includes("14"));
  assert.equal(h.context(), undefined);
  h.assistant("Progress: confirmed the source.");
  for (let i = 0; i < 14; i++) h.call();
  assert.ok(h.context());
  h.settle();
  assert.equal(h.context(), undefined);
});

test("nested tool calls do not trigger progress reminders", () => {
  const h = harness({ judgeModel: "off" });
  h.start();
  h.assistant("goal");
  for (let i = 0; i < 20; i++) h.call(true);
  assert.equal(h.context(), undefined);
});

test("off mode and extension-generated runs do not create reminders or review records", async () => {
  const h = harness({ judgeModel: "off", flag: "off" });
  h.start();
  for (let i = 0; i < 20; i++) h.call();
  assert.equal(h.context(), undefined);
  h.settle();
  assert.equal(h.entries.filter(e => e.customType === REVIEW_ENTRY).length, 1);
  await h.command("on");
  h.start("ignored", "extension");
  for (let i = 0; i < 20; i++) h.call();
  assert.equal(h.context(), undefined);
  h.settle();
  assert.equal(h.entries.filter(e => e.customType === REVIEW_ENTRY).length, 1);
});

test("persists one review record per settled run with lightweight metrics", () => {
  const h = harness({ judgeModel: "off" });
  h.start();
  h.assistant("goal");
  h.toolStart({ toolCallId: "parent" });
  h.toolStart({ toolCallId: "child", parentToolCallId: "parent" });
  h.toolEnd({ toolCallId: "child", durationMs: 2 });
  h.toolEnd({ toolCallId: "parent", durationMs: 3 });
  h.toolStart({ toolCallId: "failed" });
  h.toolEnd({ toolCallId: "failed", isError: true });
  h.toolStart({ toolCallId: "skipped" });
  h.toolEnd({ toolCallId: "skipped", durationMs: undefined });
  h.assistant("done");
  h.settle();
  const records = h.entries.filter(e => e.customType === REVIEW_ENTRY);
  assert.equal(records.length, 1);
  const record = records[0].data as ReviewRecord;
  assert.equal(record.version, 1);
  assert.equal(record.outcome, "completed");
  assert.equal(record.operations, 2);
  assert.equal(record.metrics.attempted, 4);
  assert.equal(record.metrics.executed, 3);
  assert.equal(record.metrics.notExecuted, 1);
  assert.equal(record.metrics.errors, 1);
  assert.equal(record.metrics.visibleUpdates, 2);
  assert.equal(record.metrics.maxGap, 2);
  assert.equal(record.metrics.tokens, 20);
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.entries.filter(e => e.customType === REVIEW_ENTRY).length, 1);
});

test("records aborted and errored outcomes", () => {
  const h = harness({ judgeModel: "off" });
  h.start();
  h.fire("agent_before_settle", { outcome: "error" });
  h.settle(true);
  const record = h.entries.at(-1)!.data as ReviewRecord;
  assert.equal(record.outcome, "aborted");
});

test("external judge reviews the window payload, injects feedback once, and merges duplicate findings", async () => {
  const h = harness({ judgeModel: "same", judgeAfter: "2" });
  h.start("请修复 bug。Authorization: Bearer abc123secret\n不要推送");
  h.assistant("goal");
  h.call();
  h.call();
  await h.flush();
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].options.reasoning, "max");
  assert.equal(h.requests[0].options.cacheRetention, "short");
  const payload = JSON.parse(h.requests[0].context.messages[0].content);
  assert.deepEqual(Object.keys(payload).sort(), ["evidence", "omittedEvents", "operations", "rules", "totalOperations", "userRequest"]);
  assert.match(payload.rules, /GLOBAL RULES/);
  assert.doesNotMatch(payload.rules, /PRIVATE PROJECT RULES/);
  assert.match(payload.userRequest, /Authorization: \[REDACTED\]/);
  assert.doesNotMatch(payload.userRequest, /abc123secret/);
  assert.equal(payload.totalOperations, 2);
  const result = h.context();
  const feedback = lastTextBlock(result)!;
  assert.match(feedback, /进度反馈/);
  assert.equal(h.original[1].content.length, 1);
  assert.equal(h.context(), undefined);
  // Same finding in a later window is suppressed and counted.
  h.call();
  h.call();
  await h.flush();
  assert.equal(h.context(), undefined);
  h.settle();
  const record = h.entries.at(-1)!.data as ReviewRecord;
  assert.equal(record.judgments?.length, 2);
  assert.equal(record.judgments?.[1].mergedFindings, 1);
  assert.equal(record.judgments?.[1].delivered, true);
});

test("format-invalid responses retry once with a reminder and JSON extraction tolerates prose", async () => {
  const h = harness({ judgeModel: "same", judgeAfter: "1" });
  h.start("task");
  h.response("not json");
  h.call();
  await h.flush();
  assert.equal(h.requests.length, 2);
  const retryPayload = JSON.parse(h.requests[1].context.messages[0].content);
  assert.match(retryPayload.formatReminder, /合法 JSON/);
  h.context();
  h.settle();
  const record = h.entries.at(-1)!.data as ReviewRecord;
  assert.equal(record.judgments?.[0].status, "ok");
  assert.equal(record.judgments?.[0].attempts, 2);

  const h2 = harness({ judgeModel: "same", judgeAfter: "1" });
  h2.start("task");
  const long = "x".repeat(600);
  h2.response("说明文字\n```json\n" + JSON.stringify({ score: 90, reason: long, findings: [{ rule: long, evidence: long, action: long }] }) + "\n```\n尾注");
  h2.call();
  await h2.flush();
  h2.context();
  h2.settle();
  const judgment = (h2.entries.at(-1)!.data as ReviewRecord).judgments?.[0];
  assert.equal(judgment?.status, "ok");
  assert.equal(judgment?.reason?.length, 300);
  assert.equal(judgment?.findings?.[0].rule.length, 100);
  assert.ok(judgment?.reason?.endsWith("…"));
});

test("transport errors retry once and then return error", async () => {
  const h = harness({ judgeModel: "same", judgeAfter: "1" });
  h.start("task");
  h.response(() => { throw new Error("network"); });
  h.call();
  await h.flush();
  assert.equal(h.requests.length, 2);
  h.settle();
  let judgment = (h.entries.at(-1)!.data as ReviewRecord).judgments?.[0];
  assert.equal(judgment?.status, "ok");
  assert.equal(judgment?.attempts, 2);

  const h2 = harness({ judgeModel: "same", judgeAfter: "1" });
  h2.start("task");
  h2.response(() => { throw new Error("network"); });
  h2.response(() => { throw new Error("network"); });
  h2.call();
  await h2.flush();
  h2.settle();
  judgment = (h2.entries.at(-1)!.data as ReviewRecord).judgments?.[0];
  assert.equal(judgment?.status, "error");
  assert.equal(judgment?.attempts, 2);
});

test("TUI correction notice becomes a rendered transcript entry after payload confirmation", async () => {
  const h = harness({ judgeModel: "same", judgeAfter: "1" });
  h.start("task");
  h.call();
  await h.flush();
  const result = h.context();
  assert.ok(result);
  h.fire("before_provider_request", { payload: { messages: result.messages } });
  h.fire("message_start", { message: { role: "assistant", stopReason: "stop" } });
  const notice = h.entries.at(-1)!;
  assert.equal(notice.customType, NOTICE_ENTRY);
  assert.match((notice.data as { text: string }).text, /已向模型发送行为反馈[\s\S]*进度/);
  const renderer = h.entryRenderers.get(NOTICE_ENTRY);
  assert.ok(renderer);
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text };
  const rendered = renderer(notice, { expanded: false }, theme).render(100).join("\n");
  assert.match(rendered, /已向模型发送行为反馈/);
  assert.match(rendered, /汇报进度/);
});

test("late judge result is delivered on the next user run and only once", async () => {
  const h = harness({ judgeModel: "same", judgeAfter: "1" });
  let release!: (value: any) => void;
  h.response(() => new Promise(resolve => { release = resolve; }));
  h.start("first task");
  h.call();
  h.settle();
  const firstRecord = h.entries.find(e => e.customType === REVIEW_ENTRY)!.data as ReviewRecord;
  assert.equal(firstRecord.judgePending, 1);
  release(defaultJudge());
  await h.flush();
  assert.equal(h.entries.filter(e => e.customType === JUDGE_ENTRY).length, 1);
  h.start("second task");
  const result = h.context();
  assert.match(lastTextBlock(result)!, /进度反馈/);
  assert.equal(h.entries.filter(e => e.customType === JUDGE_DELIVERY_ENTRY).length, 1);
  assert.equal(h.context(), undefined);
  assert.equal(h.entries.filter(e => e.customType === JUDGE_DELIVERY_ENTRY).length, 1);
});

test("b-fix toggles feedback by appending a session setting and requires idle", async () => {
  const h = harness({ judgeModel: "off" });
  h.start();
  h.idle(false);
  await h.command("off");
  assert.match(h.notices.at(-1)!, /本轮执行结束后再切换/);
  h.idle(true);
  await h.command("off");
  assert.equal(h.entries.at(-1)!.customType, SETTING_ENTRY);
  assert.equal(h.entries.at(-1)!.data, false);
  h.settle();
  h.start();
  for (let i = 0; i < 14; i++) h.call();
  assert.equal(h.context(), undefined);
  h.settle();
  await h.command("on");
  h.start();
  for (let i = 0; i < 14; i++) h.call();
  assert.ok(h.context());
});

test("budget guard counts skipped reviews", async () => {
  const h = harness({ judgeModel: "same", judgeAfter: "1", maxReviews: "1" });
  h.start("task");
  h.call();
  await h.flush();
  h.context();
  h.call();
  h.settle();
  const record = h.entries.at(-1)!.data as ReviewRecord;
  assert.equal(record.judgeGuard?.maxReviews, 1);
  assert.equal(record.judgeGuard?.skippedBudget, 1);
  assert.equal(record.judgments?.length, 1);
});

test("global and project rule configuration files are sent as judge prompt rules", async () => {
  const h = harness({ judgeModel: "same", judgeAfter: "1" });
  mkdirSync(join(h.ws.agentDir, "behavior-fix-settings"), { recursive: true });
  writeFileSync(join(h.ws.agentDir, "behavior-fix-settings", "rules.md"), "全局提示：先确认现有假设。\n");
  mkdirSync(join(h.ws.cwd, ".pi-behavior-fix"), { recursive: true });
  writeFileSync(join(h.ws.cwd, ".pi-behavior-fix", "rules.md"), "项目提示：不要修改数据库。\n");
  h.start("task");
  h.call();
  await h.flush();
  const payload = JSON.parse(h.requests[0].context.messages[0].content);
  assert.match(payload.rules, /规则优先级：用户当前直接、明确的请求 > 项目规则 > 全局规则/);
  assert.match(payload.rules, /【全局规则】[\s\S]*GLOBAL RULES: report confirmed progress/);
  assert.match(payload.rules, /全局提示：先确认现有假设/);
  assert.match(payload.rules, /【项目规则】[\s\S]*项目提示：不要修改数据库/);
  assert.doesNotMatch(payload.rules, /PRIVATE PROJECT RULES/);
  await h.command("status");
  assert.match(h.notices.at(-1)!, /规则文件：全局 已配置.*项目 已配置/);
  h.settle();
});

test("oversized rule configuration files are ignored with a warning", async () => {
  const h = harness({ judgeModel: "same", judgeAfter: "1" });
  mkdirSync(join(h.ws.cwd, ".pi-behavior-fix"), { recursive: true });
  writeFileSync(join(h.ws.cwd, ".pi-behavior-fix", "rules.md"), "x".repeat(16 * 1024 + 1));
  h.start("task");
  assert.match(h.notices.at(-1)!, /项目规则超过 16384 字节上限/);
  h.call();
  await h.flush();
  const payload = JSON.parse(h.requests[0].context.messages[0].content);
  assert.doesNotMatch(payload.rules, /xxxxx/);
  h.settle();
});
