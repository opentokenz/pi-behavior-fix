import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Observer } from "./observer.ts";
import { formatFeedback, formatReport, sameIdentity, REPORT_ENTRY, SETTING_ENTRY, SECTION, WINDOW, type Identity, type Report } from "./score.ts";

export default function (pi: ExtensionAPI) {
  pi.registerFlag("behavior-score", { type: "string", default: "on", description: "Behavior score feedback: on or off (observation stays enabled)" });
  let observer: Observer | undefined;
  let extensionInput = false;
  let errored = false;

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
    if (feedbackEnabled(ctx)) {
      const feedback = formatFeedback(history(ctx));
      if (feedback) event.systemPromptOptions.sections[SECTION] = feedback;
    }
  });
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant") observer?.assistant(message);
  });
  pi.on("tool_execution_start", event => observer?.toolStart(event));
  pi.on("tool_execution_end", event => observer?.toolEnd(event));

  pi.on("agent_before_settle", event => { if (observer) errored = event.outcome === "error"; });
  pi.on("agent_settled", (event) => {
    if (!observer) return;
    pi.appendEntry(REPORT_ENTRY, observer.finish(event.aborted, errored));
    observer = undefined;
    extensionInput = false;
  });
  function resetObservation() {
    observer = undefined;
    extensionInput = false;
    errored = false;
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
        ctx.ui.notify(command === "on" ? "评分反馈已开启（下次用户消息生效）" : "评分反馈已关闭，继续记录评分。", "info");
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
