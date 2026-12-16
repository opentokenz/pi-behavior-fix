import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import register from "../src/index.ts";
import { REPORT_ENTRY, SECTION, SETTING_ENTRY, type Report } from "../src/score.ts";

function harness(flag = "on") {
  const handlers = new Map<string, (args: any, ctx: any) => any>();
  const entries: { type: "custom"; customType: string; data: any }[] = [];
  const notices: string[] = [];
  let command: (args: string, ctx: any) => Promise<void>;
  let thinking = "max";
  const ctx = {
    cwd: "/repo", model: { provider: "magpie", id: "flash" },
    sessionManager: { getBranch: () => entries },
    ui: { notify: (text: string) => notices.push(text) },
    isIdle: () => true,
  };
  register({
    registerFlag: () => {}, getFlag: () => flag, getThinkingLevel: () => thinking,
    getAllTools: () => [{ name: "edit", sourceInfo: { source: "builtin", path: "builtin:edit" } }],
    on: (event: string, fn: any) => handlers.set(event, fn),
    appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
    registerCommand: (_name: string, def: any) => { command = def.handler; },
  } as unknown as ExtensionAPI);
  const fire = (event: string, data: any = {}) => handlers.get(event)!(data, ctx);
  const start = (source = "interactive", messageType = "user") => {
    fire("input", { source });
    const sections: Record<string, string> = { [SECTION]: "stale", other: "keep" };
    fire("before_agent_start", { messageType, systemPromptOptions: { sections } });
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
  const original = [{ role: "system", content: "system" }, { role: "toolResult", toolCallId: "1", content: [{ type: "text", text: "actual result" }] }];
  const context = (messages = original) => fire("context_with_system", { messages });
  return { entries, notices, start, work, fire, ctx, call, assistant, context, original, thinking: (value: string) => { thinking = value; }, command: (args: string) => command!(args, ctx) };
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
