import { dirname, resolve } from "node:path";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { evaluate, formatJudgment, JudgeWindow, JUDGE_AFTER, type Judgment } from "./judge.ts";
import { Observer } from "./observer.ts";
import { ProgressGate } from "./progress-gate.ts";
import { formatFeedback, formatReport, sameIdentity, REPORT_ENTRY, SETTING_ENTRY, SECTION, WINDOW, type Identity, type Report } from "./score.ts";

const REMINDER = "Behavior score progress reminder (extension-generated, not a new user request)";

type RunSession = {
  observer: Observer;
  judgeWindow?: JudgeWindow;
  globalRules: string;
  judgments: Judgment[];
  errored: boolean;
  feedbackEnabled: boolean;
  progress: ProgressGate;
};

export default function (pi: ExtensionAPI) {
  pi.registerFlag("behavior-score", { type: "string", default: "on", description: "Behavior score history and live progress feedback: on or off (observation stays enabled)" });
  pi.registerFlag("behavior-judge-model", { type: "string", default: "same", description: "External evaluator: same, off, or provider/model-id" });
  pi.registerFlag("behavior-judge-thinking", { type: "string", default: "same", description: "Evaluator thinking: same, off, minimal, low, medium, high, xhigh, max" });
  pi.registerFlag("behavior-judge-after", { type: "string", default: String(JUDGE_AFTER), description: "Actual operations per external evaluation (positive integer)" });
  let run: RunSession | undefined;
  let extensionInput = false;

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
    if (run) return;
    const observer = new Observer(identity(ctx), ctx.cwd, new Set(pi.getAllTools().filter(t => t.sourceInfo.source === "builtin" && t.sourceInfo.path === `builtin:${t.name}`).map(t => t.name)));
    const progress = new ProgressGate();
    run = {
      observer,
      globalRules: "",
      judgments: [],
      errored: false,
      feedbackEnabled: feedbackEnabled(ctx),
      progress,
    };
    const current = run;
    if (current.feedbackEnabled && pi.getFlag("behavior-judge-model") !== "off") {
      const threshold = Number(pi.getFlag("behavior-judge-after") ?? JUDGE_AFTER);
      if (Number.isSafeInteger(threshold) && threshold > 0) current.judgeWindow = new JudgeWindow(threshold);
      else ctx.ui.notify("外部评审阈值须为正整数；本轮外部评审已关闭。", "warning");
      const agentDir = resolve(getAgentDir());
      // Use the actual loaded global context, not the full system prompt or project AGENTS.
      current.globalRules = (event.systemPromptOptions.contextFiles ?? [])
        .filter(f => dirname(resolve(f.path)) === agentDir)
        .map(f => f.content).join("\n\n");
    }
    if (current.feedbackEnabled) {
      const feedback = formatFeedback(history(ctx));
      if (feedback) event.systemPromptOptions.sections[SECTION] = feedback;
    }
  });
  pi.on("message_end", ({ message }) => {
    const current = run;
    if (!current) return;
    if (message.role === "assistant") {
      current.observer.assistant(message);
      current.judgeWindow?.assistant(message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n"));
    } else if (message.role === "user") current.observer.userMessage();
    if (!current.feedbackEnabled) return;
    if (message.role === "user") current.progress.userMessage();
    if (message.role !== "assistant") return;
    // Thinking, tool logs and extension messages are not visible progress.
    current.progress.assistantMessage(message.content.some(block => block.type === "text" && block.text.trim()));
  });

  pi.on("tool_call", event => {
    const current = run;
    if (!current?.feedbackEnabled || event.parentToolCallId) return;
    // Do not interrupt a fresh parallel batch before the model has seen a reminder.
    if (current.progress.toolCall()) {
      return { block: true, reason: `${REMINDER}: TOOL NOT EXECUTED; no changes or other effects from this call. ${current.progress.calls} tool calls without visible progress after a reminder. Give a short update in the user's language: confirmed findings, next step. Retry only the unexecuted calls, then continue authorized work without asking for approval.` };
    }
  });

  pi.on("context_with_system", (event, ctx) => {
    const current = run;
    if (!current?.feedbackEnabled) return;
    const judgeDue = current.judgeWindow?.ready();
    const remind = current.progress.reminderDue;
    if (!remind && !judgeDue) return;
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
      const seconds = current.progress.secondsSinceUpdate;
      content.push({
        type: "text",
        text: `\n\n[${REMINDER}] ${current.progress.calls} tool calls and ${seconds}s since the last visible progress (or task start). Give a brief factual update in the user's language now: confirmed findings, problems if any, and next step. Then continue authorized work. Do not ask for re-approval or stop solely for this reminder.`,
      });
      current.progress.reminderSent();
    }
    messages[index] = { ...message, content };
    if (judgeDue && current.judgeWindow) {
      const window = current.judgeWindow;
      const inputs = window.take();
      const rules = getCurrentSystemPrompt(event.messages.map(message => {
        if (message.role !== "system" || !message.sections) return message;
        const sections = { ...message.sections };
        if (typeof sections.project_context === "string") {
          sections.project_context = current.globalRules && sections.project_context.includes(current.globalRules) ? current.globalRules : null;
        }
        delete sections.cwd;
        delete sections.skills;
        delete sections[SECTION];
        return { ...message, sections };
      }));
      return Promise.all(inputs.map(input => evaluate(ctx, pi.getThinkingLevel(), String(pi.getFlag("behavior-judge-model") ?? "same"), String(pi.getFlag("behavior-judge-thinking") ?? "same"), rules, input))).then(reviews => {
        if (run !== current) return { messages };
        current.judgments.push(...reviews);
        for (const review of reviews) {
          const feedback = formatJudgment(review);
          if (feedback) content.push({ type: "text", text: "\n\n" + feedback });
        }
        return { messages };
      });
    }
    return { messages };
  });
  pi.on("tool_execution_start", event => run?.observer.toolStart(event));
  pi.on("tool_execution_end", event => {
    const current = run;
    if (!current) return;
    const before = current.observer.actualOperations;
    const signature = current.observer.toolEnd(event);
    if (current.observer.actualOperations > before) current.judgeWindow?.tool(event.toolName, event.isError, current.observer.judgeChecks(), signature);
  });

  pi.on("agent_before_settle", event => { if (run) run.errored = event.outcome === "error"; });
  pi.on("agent_settled", (event) => {
    const current = run;
    if (!current) return;
    const report = current.observer.finish(event.aborted, current.errored);
    if (current.judgments.length) report.judgments = current.judgments;
    pi.appendEntry(REPORT_ENTRY, report);
    run = undefined;
    extensionInput = false;
  });
  function resetObservation() {
    run = undefined;
    extensionInput = false;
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
