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
  return { entries, notices, start, work, fire, ctx, thinking: (value: string) => { thinking = value; }, command: (args: string) => command!(args, ctx) };
}

test("score is persisted once per settled user run and feedback reaches only the next start", () => {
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
