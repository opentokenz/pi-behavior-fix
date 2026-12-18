import { randomUUID } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { confirmationsInPayload, formatCorrectionNotice, type LiveCorrection } from "./correction-notice.ts";
import { evaluate, formatJudgment, JudgeWindow, JUDGE_AFTER, type Judgment } from "./judge.ts";
import { DIRECTORY_RULE_FILE, DirectoryRuleStore, type DirectoryRuleSnapshot } from "./directory-rules.ts";
import { Observer } from "./observer.ts";
import { ProgressGate } from "./progress-gate.ts";
import { formatSessionRules, newSessionRuleId, readSessionRules, SESSION_RULE_ENTRY, SESSION_RULE_LIMIT, SESSION_RULE_SECTION, SESSION_RULE_TEXT_LIMIT, validRuleText, type SessionRuleChange } from "./session-rules.ts";
import { formatFeedback, formatReport, sameIdentity, REPORT_ENTRY, JUDGE_ENTRY, JUDGE_DELIVERY_ENTRY, SETTING_ENTRY, SECTION, WINDOW, type Identity, type Report } from "./score.ts";

const REMINDER = "Behavior score progress reminder (extension-generated, not a new user request)";
const GLOBAL_CONTEXT_FILES = new Set(["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]);

type RunSession = {
  id: string;
  controller: AbortController;
  pending: number;
  abandoned: boolean;
  previousRunId?: string;
  observer: Observer;
  judgeWindow?: JudgeWindow;
  judgeThreshold?: number;
  rulesRevision?: string;
  globalRules: string;
  judgments: Judgment[];
  noticeCandidates?: LiveCorrection[];
  noticeConfirmed?: LiveCorrection[];
  errored: boolean;
  feedbackEnabled: boolean;
  progress: ProgressGate;
};

export default function (pi: ExtensionAPI) {
  pi.registerFlag("behavior-score", { type: "string", default: "on", description: "Behavior score history and live progress feedback: on or off (observation stays enabled)" });
  pi.registerFlag("behavior-judge-model", { type: "string", default: "same", description: "External evaluator: same, off, or provider/model-id" });
  pi.registerFlag("behavior-judge-thinking", { type: "string", default: "same", description: "Evaluator thinking: same, off, minimal, low, medium, high, xhigh, max" });
  pi.registerFlag("behavior-judge-after", { type: "string", default: String(JUDGE_AFTER), description: "Actual operations per external evaluation (positive integer)" });
  pi.registerFlag("behavior-judge-session-rules", { type: "string", description: "Opt in to sharing legacy session rules with this exact evaluator provider/model-id (default: no sharing)" });
  pi.registerFlag("behavior-judge-directory-rules", { type: "string", description: "Opt in to sharing approved directory rules with this exact evaluator provider/model-id (default: no sharing)" });
  const directoryStore = new DirectoryRuleStore(getAgentDir());
  let directoryState: { cwd: string; snapshot: DirectoryRuleSnapshot; notice?: string } | undefined;
  let run: RunSession | undefined;
  let extensionInput = false;
  let ruleState: ReturnType<typeof readSessionRules> | undefined;
  const backgroundRuns = new Set<RunSession>();

  function sessionRules(ctx: ExtensionContext) {
    const legacy = ruleState ??= readSessionRules(ctx.sessionManager.getBranch());
    const directory = directoryState?.cwd === ctx.cwd ? directoryState.snapshot : { rules: [] };
    return {
      directory: directory.rules,
      legacy: legacy.active,
      known: legacy.known,
      revision: directory.revision ? `directory:${directory.revision};legacy:${legacy.revision ?? ""}` : legacy.revision,
    };
  }

  function setDirectory(ctx: ExtensionContext, snapshot: DirectoryRuleSnapshot, notice?: string) {
    const before = sessionRules(ctx).revision;
    directoryState = { cwd: ctx.cwd, snapshot, notice };
    const current = sessionRules(ctx);
    if (current.revision !== before) invalidateRuleReviews(current.revision);
    return current;
  }

  function refreshDirectory(ctx: ExtensionContext) {
    const previous = directoryState?.cwd === ctx.cwd ? directoryState.snapshot : undefined;
    try {
      const disk = directoryStore.inspect(ctx.cwd);
      if (disk.snapshot) return setDirectory(ctx, disk.snapshot);
      const notice = disk.pending ? "目录规则文件有尚未确认的内容；核对后执行 /score rules reload。" : undefined;
      return setDirectory(ctx, previous ?? { rules: [], revision: disk.knownRevision ? `unloaded:${disk.knownRevision}` : undefined }, notice);
    } catch (error) {
      const notice = error instanceof Error ? error.message : "无法读取目录规则文件。";
      return setDirectory(ctx, previous ?? { rules: [], revision: "unreadable" }, notice);
    }
  }

  function openJudgeWindow(current: RunSession) {
    if (!current.judgeThreshold) return;
    current.judgeWindow = new JudgeWindow(current.judgeThreshold, current.observer.actualOperations, current.observer.judgeChecks());
  }

  function changeSessionRule(ctx: ExtensionContext, change: SessionRuleChange) {
    pi.appendEntry(SESSION_RULE_ENTRY, change);
    ruleState = undefined;
    invalidateRuleReviews(sessionRules(ctx).revision);
  }

  function invalidateRuleReviews(revision?: string) {
    // Old jobs can still resolve (or already be ready), but none can steer the new revision.
    for (const pending of backgroundRuns) pending.controller.abort();
    if (run) {
      run.controller.abort();
      run.controller = new AbortController();
      run.rulesRevision = revision;
      run.judgeWindow = undefined;
      run.previousRunId = undefined;
      run.noticeCandidates = undefined;
      run.noticeConfirmed = undefined;
    }
  }

  function identity(ctx: ExtensionContext): Identity {
    return { provider: ctx.model?.provider ?? "unknown", model: ctx.model?.id ?? "unknown", thinking: pi.getThinkingLevel() };
  }

  function history(ctx: ExtensionContext) {
    const model = identity(ctx);
    const branch = ctx.sessionManager.getBranch();
    const late = new Map<string, Judgment[]>();
    const deliveries = new Map<string, Set<number>>();
    for (const entry of branch) {
      if (entry.type !== "custom") continue;
      if (entry.customType === JUDGE_ENTRY) {
        const data = entry.data as { runId: string; judgment: Judgment } | undefined;
        if (!data?.runId || !data.judgment) continue;
        const reviews = late.get(data.runId) ?? [];
        reviews.push(data.judgment);
        late.set(data.runId, reviews);
      } else if (entry.customType === JUDGE_DELIVERY_ENTRY) {
        const data = entry.data as { runId: string; operations: number } | undefined;
        if (!data?.runId || !Number.isSafeInteger(data.operations)) continue;
        const delivered = deliveries.get(data.runId) ?? new Set<number>();
        delivered.add(data.operations);
        deliveries.set(data.runId, delivered);
      }
    }
    return branch.flatMap(entry => {
      if (entry.type !== "custom" || entry.customType !== REPORT_ENTRY) return [];
      const report = entry.data as Report | undefined;
      if (report?.version !== 1 || !report.identity || !report.checks || !report.metrics || !sameIdentity(report.identity, model)) return [];
      if (!report.judgeRunId) return [report];
      const reviews = late.get(report.judgeRunId) ?? [];
      const delivered = deliveries.get(report.judgeRunId);
      if (!reviews.length && !delivered?.size) return [report];
      const judgments = [...(report.judgments ?? []), ...reviews].sort((a, b) => a.operations - b.operations)
        .map(review => delivered?.has(review.operations) ? { ...review, delivered: true } : review);
      return [{ ...report, judgments, judgePending: Math.max(0, (report.judgePending ?? 0) - reviews.length) }];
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
      id: randomUUID(),
      controller: new AbortController(),
      pending: 0,
      abandoned: false,
      observer,
      rulesRevision: refreshDirectory(ctx).revision,
      globalRules: "",
      judgments: [],
      errored: false,
      feedbackEnabled: feedbackEnabled(ctx),
      progress,
    };
    const current = run;
    if (current.feedbackEnabled && pi.getFlag("behavior-judge-model") !== "off") {
      const threshold = Number(pi.getFlag("behavior-judge-after") ?? JUDGE_AFTER);
      if (Number.isSafeInteger(threshold) && threshold > 0) {
        current.judgeThreshold = threshold;
        openJudgeWindow(current);
      } else ctx.ui.notify("外部评审阈值须为正整数；本轮外部评审已关闭。", "warning");
      const agentDir = resolve(getAgentDir());
      // Use the actual loaded global context, not the full system prompt or project AGENTS.
      current.globalRules = (event.systemPromptOptions.contextFiles ?? [])
        .filter(f => dirname(resolve(f.path)) === agentDir && GLOBAL_CONTEXT_FILES.has(basename(f.path)))
        .map(f => f.content).join("\n\n");
    }
    if (current.feedbackEnabled) {
      const reports = history(ctx);
      if (current.judgeWindow) current.previousRunId = reports.filter(report =>
        (report.judgePending && report.judgeRulesRevision === current.rulesRevision) ||
        report.judgments?.some(review => review.rulesRevision === current.rulesRevision && review.status === "ok" && review.delivered === false && review.findings?.length)
      ).at(-1)?.judgeRunId;
      const feedback = formatFeedback(reports);
      if (feedback) event.systemPromptOptions.sections[SECTION] = feedback;
    }
  });
  pi.on("message_end", ({ message }) => {
    const current = run;
    if (!current) return;
    if (message.role === "assistant") {
      current.observer.assistant(message);
      // Do not collect text that could repeat active or revoked manual rules for the evaluator.
      if (current.rulesRevision === undefined) current.judgeWindow?.assistant(message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n"));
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
    current.noticeCandidates = undefined;
    current.noticeConfirmed = undefined;
    const rules = refreshDirectory(ctx);
    // Adopt another session's approved changes only at a request boundary.
    if (!current.judgeWindow) openJudgeWindow(current);
    const messages = [...event.messages];
    const head = messages[0];
    const withRules = !!(rules.directory.length || rules.legacy.length) && head?.role === "system";
    if (withRules) {
      messages[0] = { ...head, sections: { ...head.sections, [SESSION_RULE_SECTION]: formatSessionRules(rules.directory, rules.legacy) } };
    }
    // Progress reminders still require a trailing tool result. Ready reviews do not.
    let index = messages.length - 1;
    while (index >= 0 && messages[index].role !== "toolResult") {
      const { role } = messages[index--];
      if (role === "user" || role === "assistant") { index = -1; break; }
    }
    const feedback: string[] = [];
    if (index >= 0 && current.progress.reminderDue) {
      feedback.push(`[${REMINDER}] ${current.progress.calls} tool calls and ${current.progress.secondsSinceUpdate}s since the last visible progress (or task start). Give a brief factual update in the user's language now: confirmed findings, problems if any, and next step. Then continue authorized work. Do not ask for re-approval or stop solely for this reminder.`);
      current.progress.reminderSent();
    }
    const ready = current.judgments.filter(review => review.rulesRevision === rules.revision && review.status === "ok" && !review.delivered).sort((a, b) => a.operations - b.operations);
    const liveCorrections: LiveCorrection[] = [];
    const observedOperations = current.observer.actualOperations;
    for (const review of ready) {
      const text = formatJudgment(review, { observedOperations });
      if (text) {
        feedback.push(text);
        if (ctx.mode === "tui" && ctx.hasUI && review.findings?.length) {
          liveCorrections.push({ prompt: text, review, observedOperations });
        }
      }
      review.delivered = true;
    }
    // A normally settled run may finish before its evaluator. Carry its undelivered
    // observations to the following user run, without reviving the previous task.
    if (current.previousRunId) {
      const previous = history(ctx).find(report => report.judgeRunId === current.previousRunId);
      for (const review of previous?.judgments ?? []) {
        if (review.rulesRevision !== rules.revision || review.status !== "ok" || review.delivered !== false) continue;
        const text = formatJudgment(review, "history");
        if (!text) continue;
        feedback.push(text);
        pi.appendEntry(JUDGE_DELIVERY_ENTRY, { runId: current.previousRunId, operations: review.operations });
      }
    }
    if (!feedback.length) return withRules ? { messages } : undefined;
    if (index >= 0) {
      const message = messages[index];
      if (message.role !== "toolResult") return;
      messages[index] = { ...message, content: [...message.content, ...feedback.map(text => ({ type: "text" as const, text: "\n\n" + text }))] };
    } else {
      // Keep Pi's original system head and tool declarations intact.
      const message = messages[0];
      if (message?.role !== "system") return;
      messages[0] = { ...message, sections: { ...message.sections, behavior_score_live: feedback.join("\n\n") } };
    }
    if (liveCorrections.length) current.noticeCandidates = liveCorrections;
    return { messages };
  });

  pi.on("before_provider_request", ({ payload }) => {
    const current = run;
    if (!current?.noticeCandidates?.length) return;
    current.noticeConfirmed = undefined;
    try {
      const confirmed = confirmationsInPayload(payload, current.noticeCandidates);
      if (confirmed.length) current.noticeConfirmed = confirmed;
    } catch {
      // Notification visibility is best-effort and never alters the outgoing request.
    }
  });
  pi.on("message_start", ({ message }, ctx) => {
    const current = run;
    if (!current?.noticeConfirmed?.length || message.role !== "assistant" ||
      message.stopReason === "error" || message.stopReason === "aborted" || ctx.signal?.aborted) return;
    // Only the main assistant's actual stream starts a message here, not the judge or cache warmer.
    const confirmed = current.noticeConfirmed;
    current.noticeCandidates = undefined;
    current.noticeConfirmed = undefined;
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    try {
      const notice = formatCorrectionNotice(confirmed);
      if (notice) ctx.ui.notify(notice, "info");
    } catch {
      // A display failure must not affect the assistant or repeat the notice.
    }
  });
  pi.on("tool_execution_start", event => run?.observer.toolStart(event));
  pi.on("tool_execution_end", (event, ctx) => {
    const current = run;
    if (!current) return;
    const before = current.observer.actualOperations;
    const signature = current.observer.toolEnd(event);
    if (current.observer.actualOperations === before || !current.judgeWindow) return;
    current.judgeWindow.tool(event.toolName, event.isError, current.observer.judgeChecks(), signature);
    // Launch at the threshold, without making the tool or main agent wait.
    if (!current.judgeWindow.ready()) return;
    const rules = sessionRules(ctx);
    const sessionTarget = pi.getFlag("behavior-judge-session-rules");
    const directoryTarget = pi.getFlag("behavior-judge-directory-rules");
    const manualRules = rules.revision === undefined ? undefined : {
      session: { target: typeof sessionTarget === "string" ? sessionTarget : undefined, active: rules.legacy },
      directory: { target: typeof directoryTarget === "string" ? directoryTarget : undefined, active: rules.directory },
    };
    for (const input of current.judgeWindow.take()) {
      current.pending++;
      backgroundRuns.add(current);
      void evaluate(ctx, pi.getThinkingLevel(), String(pi.getFlag("behavior-judge-model") ?? "same"), String(pi.getFlag("behavior-judge-thinking") ?? "same"), current.globalRules, input, current.controller.signal, manualRules).then(result => {
        current.pending--;
        if (!current.pending) backgroundRuns.delete(current);
        if (current.abandoned) return;
        const review: Judgment = rules.revision === sessionRules(ctx).revision
          ? { ...result, rulesRevision: rules.revision, delivered: false }
          : { operations: result.operations, identity: result.identity, durationMs: result.durationMs, usage: result.usage, rulesRevision: rules.revision, status: "superseded" };
        if (run === current) {
          current.judgments.push(review);
        } else if (ctx.sessionManager.getBranch().some(entry => entry.type === "custom" && entry.customType === REPORT_ENTRY && (entry.data as Report | undefined)?.judgeRunId === current.id)) {
          // The original report is immutable. Late reviews are associated with it
          // only while its branch is still active.
          pi.appendEntry(JUDGE_ENTRY, { runId: current.id, judgment: review });
        }
      }).catch(() => ctx.ui.notify("外部评审记录保存失败；主任务不受影响。", "warning"));
    }
  });

  pi.on("agent_before_settle", event => { if (run) run.errored = event.outcome === "error"; });
  pi.on("agent_settled", (event) => {
    const current = run;
    if (!current) return;
    const report = current.observer.finish(event.aborted, current.errored);
    if (event.aborted) current.controller.abort();
    if (current.judgments.length || current.pending) {
      report.judgeRunId = current.id;
      report.judgeRulesRevision = current.rulesRevision;
      report.judgments = [...current.judgments].sort((a, b) => a.operations - b.operations);
      report.judgePending = current.pending;
    }
    pi.appendEntry(REPORT_ENTRY, report);
    run = undefined;
    extensionInput = false;
  });
  function resetObservation() {
    for (const current of backgroundRuns) {
      current.abandoned = true;
      current.controller.abort();
    }
    backgroundRuns.clear();
    run = undefined;
    extensionInput = false;
    ruleState = undefined;
  }
  pi.on("session_start", resetObservation);
  pi.on("session_tree", resetObservation);

  pi.registerCommand("score", {
    description: "Show behavior scores, toggle feedback, or manage /score rules",
    handler: async (args, ctx) => {
      const input = args.trim();
      const rulesCommand = /^rules(?:\s+(\S+)(?:\s+([\s\S]*))?)?$/i.exec(input);
      if (rulesCommand) {
        const rules = refreshDirectory(ctx);
        const action = rulesCommand[1]?.toLowerCase();
        const value = rulesCommand[2]?.trim() ?? "";
        const usage = "用法：/score rules | /score rules add <规则> | /score rules drop <ID> | /score rules reload";
        if ((!action || action === "help") && !value) {
          const list = rules.directory.map(rule => `- ${rule.id}：${rule.text}`).join("\n");
          const legacy = rules.legacy.map(rule => `- ${rule.id}：${rule.text}`).join("\n");
          ctx.ui.notify([
            `目录规则：${resolve(ctx.cwd, DIRECTORY_RULE_FILE)}`,
            list || "没有已确认的目录规则。",
            ...(legacy ? ["旧会话规则（仅当前分支，未迁入目录）：", legacy] : []),
            ...(directoryState?.notice ? [directoryState.notice] : []),
            usage,
          ].join("\n"), "info");
          return;
        }
        try {
          if (action === "reload" && !value) {
            const snapshot = directoryStore.update(ctx.cwd);
            setDirectory(ctx, snapshot);
            ctx.ui.notify(`已载入 ${snapshot.rules.length} 条目录规则；同目录会话从下一次正常模型请求采用。`, "info");
          } else if (action === "add") {
            if (!validRuleText(value)) throw new Error(`规则须为不含控制字符的单行文本（1–${SESSION_RULE_TEXT_LIMIT} 字符）。`);
            let id = "";
            let duplicate = false;
            const snapshot = directoryStore.update(ctx.cwd, active => {
              const existing = active.find(rule => rule.text === value);
              if (existing) {
                id = existing.id;
                duplicate = true;
                return active;
              }
              if (active.length >= SESSION_RULE_LIMIT) throw new Error(`最多保留 ${SESSION_RULE_LIMIT} 条有效目录规则；请先撤销不需要的规则。`);
              id = newSessionRuleId(new Set([...rules.known, ...active.map(rule => rule.id)]));
              return [...active, { id, text: value }];
            });
            setDirectory(ctx, snapshot);
            ctx.ui.notify(duplicate ? `规则已存在：${id}。` :
              `已添加 ${id}。${feedbackEnabled(ctx) ? "从下一次模型请求起适用，不中断正在执行的操作。" : "规则已保存；本会话反馈已关闭。"}`, "info");
          } else if (action === "drop" || action === "revoke") {
            const id = value.toLowerCase();
            if (rules.directory.some(rule => rule.id === id)) {
              const snapshot = directoryStore.update(ctx.cwd, active => {
                if (!active.some(rule => rule.id === id)) throw new Error("目录规则已被其他会话撤销；用 /score rules 查看。");
                return active.filter(rule => rule.id !== id);
              });
              setDirectory(ctx, snapshot);
            } else if (rules.legacy.some(rule => rule.id === id)) {
              changeSessionRule(ctx, { operation: "drop", revision: randomUUID(), id });
            } else {
              throw new Error("没有找到此有效规则；用 /score rules 查看 ID。");
            }
            ctx.ui.notify(`已撤销 ${id}；后续请求不再注入该规则，不会撤回已经发出的请求。`, "info");
          } else {
            ctx.ui.notify(usage, "warning");
          }
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : "保存或加载目录规则失败。", "warning");
        }
        return;
      }
      const command = input.toLowerCase();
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
        ctx.ui.notify("用法：/score [on|off|rules]", "warning");
        return;
      }
      ctx.ui.notify(`反馈：${feedbackEnabled(ctx) ? "on" : "off"}\n${formatReport(history(ctx))}`, "info");
    },
  });
}
