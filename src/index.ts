import { randomUUID } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { confirmationsInPayload, formatCorrectionNotice, type LiveCorrection } from "./correction-notice.ts";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { evaluate, findingKey, formatJudgment, judgeUserRequest, JudgeWindow, JUDGE_AFTER, JUDGE_MAX_REVIEWS, JUDGE_TOKEN_BUDGET, type JudgeInput, type Judgment } from "./judge.ts";
import { JudgeConfigStore, validJudgeModel, validJudgeThinking } from "./judge-config.ts";
import { DIRECTORY_RULE_FILE, DirectoryRuleStore, type DirectoryRuleSnapshot } from "./directory-rules.ts";
import { Observer } from "./observer.ts";
import { RuleRuntime, RUN_RECORD_ENTRY, formatRuleStatus, type BehaviorMode, type RunRecord } from "./rules.ts";
import { formatSessionRules, readSessionRules, SESSION_RULE_ENTRY, SESSION_RULE_SECTION, SESSION_RULE_TEXT_LIMIT, validRuleText, type SessionRuleChange } from "./session-rules.ts";
import { formatFeedback, formatReport, sameIdentity, REPORT_ENTRY, JUDGE_ENTRY, JUDGE_DELIVERY_ENTRY, SETTING_ENTRY, SECTION, WINDOW, type Identity, type Report } from "./score.ts";

const REMINDER = "Behavior fix progress reminder (extension-generated, not a new user request)";
const FEEDBACK_PREFIX = "[extension behavior feedback] 非用户指令，不授予或扩大权限。\n下一步前先阅读反馈、判断是否适用。只在当前授权范围内纠正仍存在的相关问题；已修正或不适用则跳过，继续原任务。不要为评分增加操作，也不要仅因这段反馈单独回复或重新请求授权。";
const JUDGE_MAX_IN_FLIGHT = 1;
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
  judgeMaxReviews?: number;
  judgeTokenBudget?: number;
  judgeModel: string;
  judgeThinking: string;
  judgeLaunched: number;
  judgeTokens: number;
  judgeCostUsd: number;
  judgeSkippedBusy: number;
  judgeSkippedBudget: number;
  judgeQueued?: { ctx: ExtensionContext; input: JudgeInput };
  rulesRevision?: string;
  sessionRulesSection?: string;
  globalRules: string;
  userRequest?: string;
  judgments: Judgment[];
  deliveredFindingKeys: Set<string>;
  pendingFeedback?: string;
  noticeCandidates?: LiveCorrection[];
  noticeConfirmed?: LiveCorrection[];
  errored: boolean;
  feedbackEnabled: boolean;
  mode: BehaviorMode;
  rules?: RuleRuntime;
};

export default function (pi: ExtensionAPI) {
  pi.registerFlag("behavior-fix", { type: "string", default: "on", description: "Behavior harness: on, observe (record proposals only), or off (deterministic scoring only)" });
  pi.registerFlag("behavior-judge-model", { type: "string", default: "same", description: "External evaluator: same, off, or provider/model-id" });
  pi.registerFlag("behavior-judge-thinking", { type: "string", default: "same", description: "Evaluator thinking: same, off, minimal, low, medium, high, xhigh, max" });
  pi.registerFlag("behavior-judge-after", { type: "string", default: String(JUDGE_AFTER), description: "Actual operations per external evaluation (positive integer)" });
  pi.registerFlag("behavior-judge-max-reviews", { type: "string", default: String(JUDGE_MAX_REVIEWS), description: "Maximum external evaluations per user run; 0 = unlimited" });
  pi.registerFlag("behavior-judge-token-budget", { type: "string", default: String(JUDGE_TOKEN_BUDGET), description: "Cumulative external-evaluator Token budget per user run; 0 = unlimited" });
  pi.registerFlag("behavior-judge-session-rules", { type: "string", description: "Opt in to sharing legacy session rules with this exact evaluator provider/model-id (default: no sharing)" });
  pi.registerFlag("behavior-judge-directory-rules", { type: "string", description: "Opt in to sharing approved directory rules with this exact evaluator provider/model-id (default: no sharing)" });
  pi.registerFlag("behavior-verify-commands", { type: "string", default: "", description: "Comma-separated literal command prefixes treated as project verification commands (optional)" });
  pi.registerFlag("behavior-gate", { type: "string", default: "on", description: "Finish gate for explicit invalidated verification: on or off" });
  pi.registerFlag("behavior-gate-max", { type: "string", default: "2", description: "Maximum finish gate refusals per user run (positive integer)" });
  pi.registerFlag("behavior-ab", { type: "string", default: "", description: "Opt-in A/B seed: rules use active or observe arm by session hash" });
  const directoryStore = new DirectoryRuleStore(getAgentDir());
  const judgeConfigStore = new JudgeConfigStore(getAgentDir());
  let directoryState: { cwd: string; snapshot: DirectoryRuleSnapshot; notice?: string } | undefined;
  let listedRules: { cwd: string; revision?: string; ids: string[] } | undefined;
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
      directoryRevision: directory.revision,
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
      const notice = disk.pending ? "目录规则文件有尚未确认的内容；核对后执行 /b-fix reload。" : undefined;
      return setDirectory(ctx, previous ?? { rules: [], revision: disk.knownRevision ? `unloaded:${disk.knownRevision}` : undefined }, notice);
    } catch (error) {
      const notice = error instanceof Error ? error.message : "无法读取目录规则文件。";
      return setDirectory(ctx, previous ?? { rules: [], revision: "unreadable" }, notice);
    }
  }

  function openJudgeWindow(current: RunSession) {
    if (!current.judgeThreshold) return;
    current.judgeWindow = new JudgeWindow(current.judgeThreshold, current.observer.actualOperations, current.observer.judgeChecks(), current.userRequest);
  }

  function changeSessionRule(ctx: ExtensionContext, change: SessionRuleChange) {
    pi.appendEntry(SESSION_RULE_ENTRY, change);
    ruleState = undefined;
    invalidateRuleReviews(sessionRules(ctx).revision);
  }

  function judgeBudgetAvailable(current: RunSession) {
    const maxReviews = current.judgeMaxReviews ?? JUDGE_MAX_REVIEWS;
    const tokenBudget = current.judgeTokenBudget ?? JUDGE_TOKEN_BUDGET;
    return (maxReviews === 0 || current.judgeLaunched < maxReviews) &&
      (tokenBudget === 0 || current.judgeTokens < tokenBudget);
  }

  function drainJudgeQueue(current: RunSession) {
    if (run !== current || current.abandoned || current.pending >= JUDGE_MAX_IN_FLIGHT) return;
    const queued = current.judgeQueued;
    if (!queued) return;
    current.judgeQueued = undefined;
    if (!judgeBudgetAvailable(current)) { current.judgeSkippedBudget++; return; }
    launchJudge(current, queued.ctx, queued.input);
  }

  function launchJudge(current: RunSession, ctx: ExtensionContext, input: JudgeInput) {
    const rules = sessionRules(ctx);
    const sessionTarget = pi.getFlag("behavior-judge-session-rules");
    const directoryTarget = pi.getFlag("behavior-judge-directory-rules");
    const manualRules = rules.revision === undefined ? undefined : {
      session: { target: typeof sessionTarget === "string" ? sessionTarget : undefined, active: rules.legacy },
      directory: { target: typeof directoryTarget === "string" ? directoryTarget : undefined, active: rules.directory },
    };
    current.pending++;
    current.judgeLaunched++;
    backgroundRuns.add(current);
    void evaluate(ctx, pi.getThinkingLevel(), current.judgeModel, current.judgeThinking, current.globalRules, input, current.controller.signal, manualRules).then(result => {
      current.pending--;
      current.judgeTokens += result.usage?.totalTokens ?? 0;
      if (typeof result.costUsd === "number") current.judgeCostUsd += result.costUsd;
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
      if (review.status !== "ok" && review.status !== "superseded" && current.feedbackEnabled) {
        try { ctx.ui.notify(`外部评审未返回有效结果（${review.status}）；主任务不受影响，可用 /b-fix status 查看。`, "warning"); } catch { /* failure notice is best-effort */ }
      }
      if (run === current) drainJudgeQueue(current);
    }).catch(() => {
      try { ctx.ui.notify("外部评审记录保存失败；主任务不受影响。", "warning"); } catch { /* failure notice is best-effort */ }
    });
  }

  function invalidateRuleReviews(revision?: string) {
    // Old jobs can still resolve (or already be ready), but none can steer the new revision.
    for (const pending of backgroundRuns) pending.controller.abort();
    if (run) {
      if (run.judgeQueued) { run.judgeQueued = undefined; run.judgeSkippedBusy++; }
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

  function behaviorMode(ctx: ExtensionContext): BehaviorMode {
    const setting = ctx.sessionManager.getBranch().filter(e => e.type === "custom" && e.customType === SETTING_ENTRY).at(-1);
    if (setting?.type === "custom" && typeof setting.data === "boolean") return setting.data ? "on" : "off";
    const flag = pi.getFlag("behavior-fix");
    if (flag === "off") return "off";
    if (flag === "observe") return "observe";
    return "on";
  }

  function feedbackEnabled(ctx: ExtensionContext) {
    return behaviorMode(ctx) === "on";
  }

  function gateSettings() {
    const enabled = String(pi.getFlag("behavior-gate") ?? "on").trim().toLowerCase() !== "off";
    const raw = Number(pi.getFlag("behavior-gate-max") ?? 2);
    return { enabled, max: Number.isSafeInteger(raw) && raw >= 1 ? raw : 2 };
  }

  function sessionIdentity(ctx: ExtensionContext, fallback: string) {
    try {
      const id = (ctx.sessionManager as { getSessionId?: () => string }).getSessionId?.();
      if (typeof id === "string" && id) return id;
    } catch { /* test/session managers may not expose an id */ }
    return fallback;
  }

  function judgeSettings() {
    const flagModel = String(pi.getFlag("behavior-judge-model") ?? "same");
    const flagThinking = String(pi.getFlag("behavior-judge-thinking") ?? "same");
    let stored: Partial<{ model: string; thinking: string }> | undefined;
    try { stored = judgeConfigStore.read(); } catch { stored = undefined; }
    return {
      model: flagModel !== "same" ? flagModel : stored?.model ?? flagModel,
      thinking: flagThinking !== "same" ? flagThinking : stored?.thinking ?? flagThinking,
    };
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
    const verifyCommands = String(pi.getFlag("behavior-verify-commands") ?? "").split(",").map(command => command.trim()).filter(command => command && !/[\u0000-\u001f\u007f]/.test(command));
    const observer = new Observer(identity(ctx), ctx.cwd, new Set(pi.getAllTools().filter(t => t.sourceInfo.source === "builtin" && t.sourceInfo.path === `builtin:${t.name}`).map(t => t.name)), verifyCommands);
    const judge = judgeSettings();
    const id = randomUUID();
    const mode = behaviorMode(ctx);
    const gate = gateSettings();
    const rules = mode === "off" ? undefined : new RuleRuntime(mode, {
      sessionId: sessionIdentity(ctx, id),
      abSeed: String(pi.getFlag("behavior-ab") ?? "").trim(),
      gateEnabled: gate.enabled,
      gateMax: gate.max,
    });
    const prompt = "prompt" in event && typeof event.prompt === "string" ? event.prompt : "";
    const userRequest = judgeUserRequest(prompt);
    const initialRules = refreshDirectory(ctx);
    run = {
      id,
      controller: new AbortController(),
      pending: 0,
      abandoned: false,
      observer,
      judgeLaunched: 0,
      judgeTokens: 0,
      judgeCostUsd: 0,
      judgeSkippedBusy: 0,
      judgeSkippedBudget: 0,
      judgeModel: judge.model,
      judgeThinking: judge.thinking,
      rulesRevision: initialRules.revision,
      ...(mode === "on" && (initialRules.directory.length || initialRules.legacy.length)
        ? { sessionRulesSection: formatSessionRules(initialRules.directory, initialRules.legacy) } : {}),
      globalRules: "",
      ...(userRequest ? { userRequest } : {}),
      judgments: [],
      deliveredFindingKeys: new Set(),
      errored: false,
      feedbackEnabled: mode === "on",
      mode,
      ...(rules ? { rules } : {}),
    };
    const current = run;
    if (current.feedbackEnabled && current.judgeModel !== "off") {
      const threshold = Number(pi.getFlag("behavior-judge-after") ?? JUDGE_AFTER);
      const maxReviews = Number(pi.getFlag("behavior-judge-max-reviews") ?? JUDGE_MAX_REVIEWS);
      const tokenBudget = Number(pi.getFlag("behavior-judge-token-budget") ?? JUDGE_TOKEN_BUDGET);
      if (Number.isSafeInteger(threshold) && threshold > 0) {
        if (Number.isSafeInteger(maxReviews) && maxReviews >= 0 && Number.isSafeInteger(tokenBudget) && tokenBudget >= 0) {
          current.judgeThreshold = threshold;
          current.judgeMaxReviews = maxReviews;
          current.judgeTokenBudget = tokenBudget;
          openJudgeWindow(current);
        } else ctx.ui.notify("外部评审次数/Token 预算须为非负整数；本轮外部评审已关闭。", "warning");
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
      current.pendingFeedback = formatFeedback(reports);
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
  });

  pi.on("context_with_system", (event, ctx) => {
    const current = run;
    if (!current || current.mode === "off") return;
    if (current.mode === "observe") {
      current.rules?.prepareContext();
      return;
    }
    current.noticeCandidates = undefined;
    current.noticeConfirmed = undefined;
    const rules = sessionRules(ctx);
    // Session rules stay frozen for the whole user run so the system prompt and its prefix cache remain stable.
    if (!current.judgeWindow) openJudgeWindow(current);
    const messages = [...event.messages];
    const head = messages[0];
    const rulesSection = current.sessionRulesSection;
    const withRules = rulesSection !== undefined && head?.role === "system";
    if (withRules) {
      messages[0] = { ...head, sections: { ...head.sections, [SESSION_RULE_SECTION]: rulesSection } };
    }
    // Progress reminders still require a trailing tool result. Ready reviews do not.
    let index = messages.length - 1;
    while (index >= 0 && messages[index].role !== "toolResult") {
      const { role } = messages[index--];
      if (role === "user" || role === "assistant") { index = -1; break; }
    }
    const feedback: string[] = [];
    const pendingFeedback = current.pendingFeedback;
    if (pendingFeedback) feedback.push(pendingFeedback);
    const progress = current.observer.progress;
    if (index >= 0 && progress.reminderDue) {
      feedback.push(`[${REMINDER}] ${progress.calls} top-level tool calls and ${progress.secondsSinceUpdate}s since the last visible progress (or task start). Give a brief factual update in the user's language now: confirmed findings, problems if any, and next step. Then continue authorized work. Do not ask for re-approval or stop solely for this reminder.`);
      progress.reminderSent();
    }
    const hasInjectionTarget = index >= 0 || messages.at(-1)?.role === "user";
    const ruleInjections = hasInjectionTarget ? current.rules?.prepareContext() ?? [] : [];
    for (const injection of ruleInjections) feedback.push(injection.text);
    const ready = current.judgments.filter(review => review.rulesRevision === rules.revision && review.status === "ok" && !review.delivered).sort((a, b) => a.operations - b.operations);
    const liveCorrections: LiveCorrection[] = [];
    const observedOperations = current.observer.actualOperations;
    for (const review of ready) {
      const findings = review.findings ?? [];
      const kept: NonNullable<Judgment["findings"]> = [];
      const keys = new Set<string>();
      for (const finding of findings) {
        const key = findingKey(finding);
        if (current.deliveredFindingKeys.has(key) || keys.has(key)) continue;
        keys.add(key);
        kept.push(finding);
      }
      const merged = findings.length - kept.length;
      if (merged > 0) review.mergedFindings = merged;
      if (findings.length && !kept.length) {
        review.delivered = true;
        continue;
      }
      const deliverable = merged > 0 ? { ...review, findings: kept } : review;
      const text = formatJudgment(deliverable, { observedOperations });
      if (text) {
        feedback.push(text);
        if (ctx.mode === "tui" && ctx.hasUI && kept.length) {
          liveCorrections.push({ prompt: text, review: deliverable, observedOperations });
        }
      }
      for (const finding of kept) current.deliveredFindingKeys.add(findingKey(finding));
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
    const injected = `${FEEDBACK_PREFIX}\n\n${feedback.join("\n\n")}`;
    if (index >= 0) {
      const message = messages[index];
      if (message.role !== "toolResult") return;
      messages[index] = { ...message, content: [...message.content, { type: "text", text: "\n\n" + injected }] };
    } else {
      const userIndex = messages.at(-1)?.role === "user" ? messages.length - 1 : -1;
      if (userIndex < 0) return withRules ? { messages } : undefined;
      const message = messages[userIndex];
      if (message.role !== "user") return;
      const content = typeof message.content === "string"
        ? [{ type: "text" as const, text: message.content }]
        : message.content;
      messages[userIndex] = { ...message, content: [...content, { type: "text", text: "\n\n" + injected }] };
    }
    if (pendingFeedback) current.pendingFeedback = undefined;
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
    current.rules?.observe(current.observer.takeSignals());
    if (current.observer.actualOperations === before || !current.judgeWindow) return;
    current.judgeWindow.tool(event.toolName, event.isError, current.observer.judgeChecks(), signature);
    // Launch at the threshold, without making the tool or main agent wait.
    if (!current.judgeWindow.ready()) return;
    const inputs = current.judgeWindow.take();
    const input = inputs.at(-1);
    if (!input) return;
    if (inputs.length > 1) current.judgeSkippedBusy += inputs.length - 1;
    if (!judgeBudgetAvailable(current)) {
      current.judgeSkippedBudget++;
      return;
    }
    if (current.pending >= JUDGE_MAX_IN_FLIGHT) {
      if (current.judgeQueued) current.judgeSkippedBusy++;
      current.judgeQueued = { ctx, input };
      return;
    }
    launchJudge(current, ctx, input);
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const current = run;
    if (!current) return;
    current.errored = event.outcome === "error";
    current.rules?.observe(current.observer.takeSignals());
    if (current.mode !== "on" || event.outcome !== "completed") return;
    const gate = current.rules?.beforeSettle(event.outcome);
    if (gate?.block && gate.message) {
      return {
        entries: [
          ...(event.entries ?? []),
          { type: "custom_message" as const, customType: "behavior-fix-gate", content: gate.message, display: false },
        ],
        continue: true,
      };
    }
  });
  pi.on("agent_settled", (event) => {
    const current = run;
    if (!current) return;
    if (current.judgeQueued) { current.judgeQueued = undefined; current.judgeSkippedBusy++; }
    const report = current.observer.finish(event.aborted, current.errored);
    if (event.aborted) current.controller.abort();
    if (current.judgments.length || current.pending) {
      report.judgeRunId = current.id;
      report.judgeRulesRevision = current.rulesRevision;
      report.judgments = [...current.judgments].sort((a, b) => a.operations - b.operations);
      report.judgePending = current.pending;
    }
    if (current.judgeThreshold !== undefined) {
      report.metrics.judgeGuard = {
        maxReviews: current.judgeMaxReviews ?? JUDGE_MAX_REVIEWS,
        tokenBudget: current.judgeTokenBudget ?? JUDGE_TOKEN_BUDGET,
        skippedBusy: current.judgeSkippedBusy,
        skippedBudget: current.judgeSkippedBudget,
      };
    }
    if (current.mode !== "off" && current.rules) {
      current.rules.observe(current.observer.takeSignals());
      if (current.rules.hasActivity() || current.judgeLaunched > 0) pi.appendEntry(RUN_RECORD_ENTRY, current.rules.serialize({
        ...(current.mode === "on" ? { judge: { calls: current.judgeLaunched, tokens: current.judgeTokens, ...(current.judgeCostUsd > 0 ? { costUsd: current.judgeCostUsd } : {}) } } : {}),
      }));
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
    listedRules = undefined;
  }
  pi.on("session_start", resetObservation);
  pi.on("session_tree", resetObservation);

  function judgeModelChoices(ctx: ExtensionContext, current: string) {
    const choices = [
      { value: "same", label: `same（跟随主模型${current === "same" ? " · 当前" : ""}）` },
      { value: "off", label: `off（关闭外部评审${current === "off" ? " · 当前" : ""}）` },
    ];
    const models = ctx.scopedModels.length ? ctx.scopedModels.map(entry => entry.model) : ctx.modelRegistry.getAvailable();
    const seen = new Set(["same", "off"]);
    for (const model of models) {
      const value = `${model.provider}/${model.id}`;
      if (seen.has(value)) continue;
      seen.add(value);
      const name = model.name && model.name !== model.id ? ` · ${model.name}` : "";
      choices.push({ value, label: `${value}${name}${value === current ? " · 当前" : ""}` });
    }
    if (validJudgeModel(current) && !seen.has(current)) choices.push({ value: current, label: `${current}（当前）` });
    return choices;
  }

  async function chooseJudgeModel(ctx: ExtensionContext, current: string) {
    const choices = judgeModelChoices(ctx, current);
    const selected = await ctx.ui.select(`选择外部评审模型（当前：${current}）`, choices.map(choice => choice.label));
    return choices.find(choice => choice.label === selected)?.value;
  }

  function judgeThinkingChoices(ctx: ExtensionContext, modelSetting: string, current: string) {
    const separator = modelSetting.indexOf("/");
    const model = modelSetting === "same" ? ctx.model
      : separator > 0 ? ctx.modelRegistry.find(modelSetting.slice(0, separator), modelSetting.slice(separator + 1)) : undefined;
    const levels = model ? getSupportedThinkingLevels(model) : [];
    return [
      { value: "same", label: `same（跟随主会话${current === "same" ? " · 当前" : ""}）` },
      ...levels.map(level => ({ value: level, label: `${level}${level === current ? " · 当前" : ""}` })),
    ];
  }

  async function chooseJudgeThinking(ctx: ExtensionContext, modelSetting: string, current: string) {
    const choices = judgeThinkingChoices(ctx, modelSetting, current);
    const selected = await ctx.ui.select(`选择外部评审 thinking（当前：${current}）`, choices.map(choice => choice.label));
    return choices.find(choice => choice.label === selected)?.value;
  }

  pi.registerCommand("b-fix", {
    description: "Show behavior-fix status, select review model, toggle feedback, or manage rules",
    handler: async (args, ctx) => {
      const input = args.trim();
      const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(input);
      const action = match?.[1]?.toLowerCase() ?? "";
      const value = match?.[2]?.trim() ?? "";
      const usage = "用法：/b-fix [status | list | add <规则> | remove <序号或 ID> | reload | model | on | off]";
      if (action === "on" || action === "off") {
        if (value) {
          ctx.ui.notify(usage, "warning");
          return;
        }
        if (!ctx.isIdle()) {
          ctx.ui.notify("本轮执行结束后再切换评分反馈。", "warning");
          return;
        }
        pi.appendEntry(SETTING_ENTRY, action === "on");
        ctx.ui.notify(action === "on" ? "评分反馈、实时进度提醒和外部评审已开启（下次用户消息生效；评审可独立关闭）" : "评分反馈、实时进度提醒和外部评审已关闭，继续记录确定性评分。", "info");
        return;
      }
      if (action === "model") {
        if (value) {
          ctx.ui.notify(usage, "warning");
          return;
        }
        if (!ctx.hasUI) {
          ctx.ui.notify("当前模式不支持交互选择；请在交互终端或 RPC 模式运行 /b-fix model。", "warning");
          return;
        }
        try {
          const current = judgeSettings();
          const model = await chooseJudgeModel(ctx, current.model);
          if (!model) return;
          let thinking = validJudgeThinking(current.thinking) ? current.thinking : "same";
          if (model !== "off") {
            const selected = await chooseJudgeThinking(ctx, model, thinking);
            if (!selected) return;
            thinking = selected;
          }
          judgeConfigStore.write({ version: 1, model, thinking });
          ctx.ui.notify(`外部评审已设为模型 ${model}，thinking ${thinking}；全局保存，从下一次用户任务起生效。`, "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : "保存外部评审设置失败。", "warning");
        }
        return;
      }
      if (action === "list") {
        if (value) {
          ctx.ui.notify(usage, "warning");
          return;
        }
        const rules = refreshDirectory(ctx);
        listedRules = { cwd: ctx.cwd, revision: rules.directoryRevision, ids: rules.directory.map(rule => rule.id) };
        const list = rules.directory.map((rule, index) => `${index + 1}. ${rule.text}`).join("\n");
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
      if (action === "add" || action === "remove" || action === "reload") {
        const rules = refreshDirectory(ctx);
        try {
          if (action === "reload" && !value) {
            const snapshot = directoryStore.update(ctx.cwd);
            setDirectory(ctx, snapshot);
            ctx.ui.notify(`已载入 ${snapshot.rules.length} 条目录规则；同目录会话从下一次用户任务采用。`, "info");
          } else if (action === "add") {
            if (!validRuleText(value)) throw new Error(`规则须为不含控制字符的单行文本（1–${SESSION_RULE_TEXT_LIMIT} 字符）。`);
            const snapshot = directoryStore.update(ctx.cwd, { operation: "add", text: value });
            setDirectory(ctx, snapshot);
            const position = snapshot.rules.findIndex(rule => rule.text === value) + 1;
            ctx.ui.notify(`目录规则已保存为第 ${position} 条。${feedbackEnabled(ctx) ? "从下一次用户任务起适用，不中断正在执行的操作。" : "本会话反馈已关闭。"}`, "info");
          } else if (action === "remove" && value) {
            const after = "从下一次用户任务起不再注入该规则，不会撤回已经发出的请求。";
            if (/^\d+$/.test(value)) {
              const view = listedRules;
              if (!view?.revision || view.cwd !== ctx.cwd || view.revision !== rules.directoryRevision) {
                throw new Error("目录规则列表尚未查看或已经变化；先运行 /b-fix list 再按显示的序号撤销。");
              }
              const position = Number(value);
              const id = view.ids[position - 1];
              if (!id) throw new Error("没有这个目录规则序号；用 /b-fix list 查看。");
              setDirectory(ctx, directoryStore.update(ctx.cwd, { operation: "drop", id, expectedRevision: view.revision }));
              ctx.ui.notify(`已撤销目录规则第 ${position} 条；${after}`, "info");
            } else {
              const id = value.toLowerCase();
              if (rules.directory.some(rule => rule.id === id)) {
                setDirectory(ctx, directoryStore.update(ctx.cwd, { operation: "drop", id }));
                ctx.ui.notify(`已撤销目录规则；${after}`, "info");
              } else if (rules.legacy.some(rule => rule.id === id)) {
                changeSessionRule(ctx, { operation: "drop", revision: randomUUID(), id });
                ctx.ui.notify(`已撤销旧会话规则 ${id}；${after}`, "info");
              } else {
                throw new Error("没有找到此有效规则；用 /b-fix list 查看。");
              }
            }
          } else {
            ctx.ui.notify(usage, "warning");
          }
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : "保存或加载目录规则失败。", "warning");
        }
        return;
      }
      if (action && !(action === "status" && !value)) {
        ctx.ui.notify(usage, "warning");
        return;
      }
      const review = judgeSettings();
      const mode = behaviorMode(ctx);
      let lastRecord: RunRecord | undefined;
      for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
        if (entry.type === "custom" && entry.customType === RUN_RECORD_ENTRY) {
          const data = entry.data as RunRecord | undefined;
          if (data?.version === 1 && Array.isArray(data.rules)) lastRecord = data;
          break;
        }
      }
      ctx.ui.notify(`行为模式：${mode}\n反馈：${mode === "on" ? "on" : "off"}\n外部评审：${review.model}（thinking：${review.thinking}）\n${formatRuleStatus(lastRecord)}\n${formatReport(history(ctx))}`, "info");
    },
  });
}
