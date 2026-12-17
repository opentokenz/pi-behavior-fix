import { dirname, resolve } from "node:path";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { evaluate, formatJudgment, JudgeWindow, JUDGE_AFTER, type Judgment } from "./judge.ts";
import { Observer } from "./observer.ts";
import { formatFeedback, formatReport, sameIdentity, PROGRESS_AFTER, REPORT_ENTRY, SETTING_ENTRY, SECTION, WINDOW, type Identity, type Report } from "./score.ts";

const GATE_AFTER = 20;
const REMINDER = "Behavior score progress reminder (extension-generated, not a new user request)";

export default function (pi: ExtensionAPI) {
  pi.registerFlag("behavior-score", { type: "string", default: "on", description: "Behavior score history and live progress feedback: on or off (observation stays enabled)" });
  pi.registerFlag("behavior-judge-model", { type: "string", default: "same", description: "External evaluator: same, off, or provider/model-id" });
  pi.registerFlag("behavior-judge-thinking", { type: "string", default: "same", description: "Evaluator thinking: same, off, minimal, low, medium, high, xhigh, max" });
  pi.registerFlag("behavior-judge-after", { type: "string", default: String(JUDGE_AFTER), description: "Actual operations per external evaluation (positive integer)" });
  let observer: Observer | undefined;
  let judgeWindow: JudgeWindow | undefined;
  let globalRules = "";
  let judgments: Judgment[] = [];
  let extensionInput = false;
  let errored = false;
  let liveFeedback = false;
  let calls = 0;
  let lastUpdate = Date.now();
  let nextGate = GATE_AFTER;
  let reminded = false;
  let blockedBatch = false;

  function resetProgress() {
    calls = 0;
    lastUpdate = Date.now();
    nextGate = GATE_AFTER;
    reminded = false;
    blockedBatch = false;
  }

  function identity(ctx: ExtensionContext): Identity {
    return { provider: ctx.model?.provider ?? "unknown", model: ctx.model?.id ?? "unknown", thinking: pi.getThinkingLevel() };
  }

  function history(ctx: ExtensionContext) {
    const model = identity(ctx);
    return ctx.sessionManager.getBranch().flatMap(entry => {
      if (entry.type !== "custom" || entry.customType !== REPORT_ENTRY) return [];
      const report = entry.data as Report | undefined;
      return report?.version === 1 && report.identity && report.checks && report.metrics && sameIdentity(report.identity, model) ? [report] : [];
    }).slice(-WINDOW);
  }

  function feedbackEnabled(ctx: ExtensionContext) {
    const setting = ctx.sessionManager.getBranch().filter(e => e.type === "custom" && e.customType === SETTING_ENTRY).at(-1);
    if (setting?.type === "custom" && typeof setting.data === "boolean") return setting.data;
    return pi.getFlag("behavior-score") !== "off";
  }

  pi.on("input", event => {
    // A steer delivered inside the current run is part of that observation, not a new round.
    if (event.streamingBehavior !== "steer") extensionInput = event.source === "extension";
  });
  pi.on("before_agent_start", (event, ctx) => {
    delete event.systemPromptOptions.sections[SECTION];
    if (event.messageType !== "user" || extensionInput) {
      extensionInput = false;
      return;
    }
    // Queued follow-ups can be part of the same unsettled user-initiated run.
    if (observer) return;
    errored = false;
    observer = new Observer(identity(ctx), ctx.cwd, new Set(pi.getAllTools().filter(t => t.sourceInfo.source === "builtin" && t.sourceInfo.path === `builtin:${t.name}`).map(t => t.name)));
    resetProgress();
    liveFeedback = feedbackEnabled(ctx);
    judgments = [];
    if (liveFeedback && pi.getFlag("behavior-judge-model") !== "off") {
      const threshold = Number(pi.getFlag("behavior-judge-after") ?? JUDGE_AFTER);
      if (Number.isSafeInteger(threshold) && threshold > 0) judgeWindow = new JudgeWindow(threshold);
      else ctx.ui.notify("外部评审阈值须为正整数；本轮外部评审已关闭。", "warning");
      const agentDir = resolve(getAgentDir());
      // Use the actual loaded global context, not the full system prompt or project AGENTS.
      globalRules = (event.systemPromptOptions.contextFiles ?? [])
        .filter(f => dirname(resolve(f.path)) === agentDir)
        .map(f => f.content).join("\n\n");
    }
    if (liveFeedback) {
      const feedback = formatFeedback(history(ctx));
      if (feedback) event.systemPromptOptions.sections[SECTION] = feedback;
    }
  });
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant") {
      observer?.assistant(message);
      judgeWindow?.assistant(message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n"));
    } else if (message.role === "user") observer?.userMessage();
    if (!liveFeedback) return;
    if (message.role === "user") resetProgress();
    if (message.role !== "assistant") return;
    blockedBatch = false;
    // Thinking, tool logs and extension messages are not visible progress.
    if (message.content.some(block => block.type === "text" && block.text.trim())) resetProgress();
  });

  pi.on("tool_call", event => {
    if (!liveFeedback || event.parentToolCallId) return;
    // Do not interrupt a fresh parallel batch before the model has seen a reminder.
    if (blockedBatch || (reminded && calls >= nextGate)) {
      if (!blockedBatch) {
        blockedBatch = true;
        nextGate = calls + GATE_AFTER;
      }
      return { block: true, reason: `${REMINDER}: TOOL NOT EXECUTED; no changes or other effects from this call. ${calls} tool calls without visible progress after a reminder. Give a short update in the user's language: confirmed findings, next step. Retry only the unexecuted calls, then continue authorized work without asking for approval.` };
    }
    calls++;
  });

  pi.on("context_with_system", (event, ctx) => {
    const judgeDue = judgeWindow?.ready();
    const remind = calls >= PROGRESS_AFTER;
    if (!liveFeedback || (!remind && !judgeDue)) return;
    // Change only this request; do not persist synthetic user messages or tool results.
    let index = event.messages.length - 1;
    while (index >= 0 && event.messages[index].role !== "toolResult") {
      const { role } = event.messages[index--];
      if (role === "user" || role === "assistant") return;
    }
    if (index < 0) return;
    const message = event.messages[index];
    if (message.role !== "toolResult") return;
    const messages = [...event.messages];
    const content = [...message.content];
    if (remind) {
      const seconds = Math.floor((Date.now() - lastUpdate) / 1000);
      content.push({
        type: "text",
        text: `\n\n[${REMINDER}] ${calls} tool calls and ${seconds}s since the last visible progress (or task start). Give a brief factual update in the user's language now: confirmed findings, problems if any, and next step. Then continue authorized work. Do not ask for re-approval or stop solely for this reminder.`,
      });
      reminded = true;
    }
    messages[index] = { ...message, content };
    if (judgeDue && judgeWindow && observer) {
      const window = judgeWindow;
      const inputs = window.take();
      const rules = getCurrentSystemPrompt(event.messages.map(message => {
        if (message.role !== "system" || !message.sections) return message;
        const sections = { ...message.sections };
        if (typeof sections.project_context === "string") {
          sections.project_context = globalRules && sections.project_context.includes(globalRules) ? globalRules : null;
        }
        delete sections.cwd;
        delete sections.skills;
        delete sections[SECTION];
        return { ...message, sections };
      }));
      return Promise.all(inputs.map(input => evaluate(ctx, pi.getThinkingLevel(), String(pi.getFlag("behavior-judge-model") ?? "same"), String(pi.getFlag("behavior-judge-thinking") ?? "same"), rules, input))).then(reviews => {
        if (judgeWindow !== window) return { messages };
        judgments.push(...reviews);
        for (const review of reviews) {
          const feedback = formatJudgment(review);
          if (feedback) content.push({ type: "text", text: "\n\n" + feedback });
        }
        return { messages };
      });
    }
    return { messages };
  });
  pi.on("tool_execution_start", event => observer?.toolStart(event));
  pi.on("tool_execution_end", event => {
    if (!observer) return;
    const before = observer.actualOperations;
    const signature = observer.toolEnd(event);
    if (observer.actualOperations > before) judgeWindow?.tool(event.toolName, event.isError, observer.judgeChecks(), signature);
  });

  pi.on("agent_before_settle", event => { if (observer) errored = event.outcome === "error"; });
  pi.on("agent_settled", (event) => {
    if (!observer) return;
    const report = observer.finish(event.aborted, errored);
    if (judgments.length) report.judgments = judgments;
    pi.appendEntry(REPORT_ENTRY, report);
    observer = undefined;
    judgeWindow = undefined;
    globalRules = "";
    judgments = [];
    extensionInput = false;
    liveFeedback = false;
    resetProgress();
  });
  function resetObservation() {
    observer = undefined;
    judgeWindow = undefined;
    globalRules = "";
    judgments = [];
    extensionInput = false;
    errored = false;
    liveFeedback = false;
    resetProgress();
  }
  pi.on("session_start", resetObservation);
  pi.on("session_tree", resetObservation);

  pi.registerCommand("score", {
    description: "Show the rolling behavior score, or /score on|off to toggle feedback",
    handler: async (args, ctx) => {
      const command = args.trim().toLowerCase();
      if (command === "on" || command === "off") {
        if (!ctx.isIdle()) {
          ctx.ui.notify("本轮执行结束后再切换评分反馈。", "warning");
          return;
        }
        pi.appendEntry(SETTING_ENTRY, command === "on");
        ctx.ui.notify(command === "on" ? "评分反馈、实时进度提醒和外部评审已开启（下次用户消息生效；评审可独立关闭）" : "评分反馈、实时进度提醒、进度拦截及外部评审已关闭，继续记录确定性评分。", "info");
        return;
      }
      if (command) {
        ctx.ui.notify("用法：/score [on|off]", "warning");
        return;
      }
      ctx.ui.notify(`反馈：${feedbackEnabled(ctx) ? "on" : "off"}\n${formatReport(history(ctx))}`, "info");
    },
  });
}
