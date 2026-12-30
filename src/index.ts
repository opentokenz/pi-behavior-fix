import { randomUUID } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { confirmationsInPayload, formatCorrectionNotice, NOTICE_ENTRY, type CorrectionNoticeData, type LiveCorrection } from "./correction-notice.ts";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
  evaluate, findingKey, formatJudgment, judgeUserRequest, JudgeWindow, sameIdentity,
  JUDGE_AFTER, JUDGE_DELIVERY_ENTRY, JUDGE_ENTRY, JUDGE_MAX_REVIEWS, JUDGE_TOKEN_BUDGET, REVIEW_ENTRY, SETTING_ENTRY, WINDOW,
  type Identity, type JudgeInput, type Judgment, type ReviewRecord,
} from "./judge.ts";
import { JudgeConfigStore, validJudgeModel, validJudgeThinking } from "./judge-config.ts";
import { Observer } from "./observer.ts";
import { formatRules, loadRulesConfig } from "./rule-config.ts";

const FEEDBACK_PREFIX = "[pi-behavior-fix｜行为反馈]\n以用户当前要求及既有授权为准，立即落实有证据支持、与当前任务相关且仍然存在的问题。已修正或不适用的问题直接跳过。修正完成后继续原任务，无需专门回应本反馈，也无需重新请求已有授权。不要扩大任务范围、重复处理同一问题，或为迎合评审增加无关操作。";
const JUDGE_MAX_IN_FLIGHT = 1;
const GLOBAL_CONTEXT_FILES = new Set(["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]);
type Mode = "on" | "off";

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
  rules: string;
  userRequest?: string;
  judgments: Judgment[];
  deliveredFindingKeys: Set<string>;
  noticeCandidates?: LiveCorrection[];
  noticeConfirmed?: LiveCorrection[];
  errored: boolean;
  feedbackEnabled: boolean;
  mode: Mode;
};

export default function (pi: ExtensionAPI) {
  pi.registerFlag("behavior-fix", { type: "string", default: "on", description: "Behavior correction feedback: on or off" });
  pi.registerFlag("behavior-judge-model", { type: "string", default: "same", description: "External evaluator: same, off, or provider/model-id" });
  pi.registerFlag("behavior-judge-thinking", { type: "string", default: "same", description: "Evaluator thinking: same, off, minimal, low, medium, high, xhigh, max" });
  pi.registerFlag("behavior-judge-after", { type: "string", default: String(JUDGE_AFTER), description: "Actual operations per external evaluation (positive integer)" });
  pi.registerFlag("behavior-judge-max-reviews", { type: "string", default: String(JUDGE_MAX_REVIEWS), description: "Maximum external evaluations per user run; 0 = unlimited" });
  pi.registerFlag("behavior-judge-token-budget", { type: "string", default: String(JUDGE_TOKEN_BUDGET), description: "Cumulative external-evaluator Token budget per user run; 0 = unlimited" });
  pi.registerEntryRenderer(NOTICE_ENTRY, (entry, _options, theme) => {
    const data = entry.data as Partial<CorrectionNoticeData> | undefined;
    if (data?.version !== 1 || typeof data.text !== "string" || !data.text) return undefined;
    const [title, ...details] = data.text.split("\n");
    const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    box.addChild(new Text(theme.bold(theme.fg("warning", title)), 0, 0));
    const body = details.join("\n");
    if (body) box.addChild(new Text(body, 0, 0));
    return box;
  });
  const judgeConfigStore = new JudgeConfigStore(getAgentDir());
  let run: RunSession | undefined;
  let extensionInput = false;
  const backgroundRuns = new Set<RunSession>();

  function openJudgeWindow(current: RunSession) {
    if (!current.judgeThreshold) return;
    current.judgeWindow = new JudgeWindow(current.judgeThreshold, current.observer.actualOperations, current.userRequest);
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
    current.pending++;
    current.judgeLaunched++;
    backgroundRuns.add(current);
    void evaluate(ctx, pi.getThinkingLevel(), current.judgeModel, current.judgeThinking, current.rules, input, current.controller.signal).then(result => {
      current.pending--;
      current.judgeTokens += result.usage?.totalTokens ?? 0;
      if (typeof result.costUsd === "number") current.judgeCostUsd += result.costUsd;
      if (!current.pending) backgroundRuns.delete(current);
      if (current.abandoned) return;
      const review: Judgment = { ...result, delivered: false };
      if (run === current) {
        current.judgments.push(review);
      } else if (ctx.sessionManager.getBranch().some(entry => entry.type === "custom" && entry.customType === REVIEW_ENTRY && (entry.data as ReviewRecord | undefined)?.judgeRunId === current.id)) {
        // The original review record is immutable. Late reviews are associated with it
        // only while its branch is still active.
        pi.appendEntry(JUDGE_ENTRY, { runId: current.id, judgment: review });
      }
      if (review.status !== "ok" && current.feedbackEnabled) {
        try { ctx.ui.notify(`外部评审未返回有效结果（${review.status}）；主任务不受影响，可用 /b-fix status 查看。`, "warning"); } catch { /* failure notice is best-effort */ }
      }
      if (run === current) drainJudgeQueue(current);
    }).catch(() => {
      try { ctx.ui.notify("外部评审记录保存失败；主任务不受影响。", "warning"); } catch { /* failure notice is best-effort */ }
    });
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
      if (entry.type !== "custom" || entry.customType !== REVIEW_ENTRY) return [];
      const record = entry.data as ReviewRecord | undefined;
      if (record?.version !== 1 || !record.identity || !record.metrics || record.outcome === undefined) return [];
      if (!sameIdentity(record.identity, model)) return [];
      if (!record.judgeRunId) return [record];
      const reviews = late.get(record.judgeRunId) ?? [];
      const delivered = deliveries.get(record.judgeRunId);
      if (!reviews.length && !delivered?.size) return [record];
      const judgments = [...(record.judgments ?? []), ...reviews].sort((a, b) => a.operations - b.operations)
        .map(review => delivered?.has(review.operations) ? { ...review, delivered: true } : review);
      return [{ ...record, judgments, judgePending: Math.max(0, (record.judgePending ?? 0) - reviews.length) }];
    }).slice(-WINDOW);
  }

  function behaviorMode(ctx: ExtensionContext): Mode {
    const setting = ctx.sessionManager.getBranch().filter(e => e.type === "custom" && e.customType === SETTING_ENTRY).at(-1);
    if (setting?.type === "custom" && typeof setting.data === "boolean") return setting.data ? "on" : "off";
    return String(pi.getFlag("behavior-fix") ?? "on").trim().toLowerCase() === "off" ? "off" : "on";
  }

  function feedbackEnabled(ctx: ExtensionContext) {
    return behaviorMode(ctx) === "on";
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
    if (event.messageType !== "user" || extensionInput) {
      extensionInput = false;
      return;
    }
    // Queued follow-ups can be part of the same unsettled user-initiated run.
    if (run) return;
    const judge = judgeSettings();
    const id = randomUUID();
    const mode = behaviorMode(ctx);
    const prompt = "prompt" in event && typeof event.prompt === "string" ? event.prompt : "";
    const userRequest = judgeUserRequest(prompt);
    run = {
      id,
      controller: new AbortController(),
      pending: 0,
      abandoned: false,
      observer: new Observer(identity(ctx)),
      judgeLaunched: 0,
      judgeTokens: 0,
      judgeCostUsd: 0,
      judgeSkippedBusy: 0,
      judgeSkippedBudget: 0,
      judgeModel: judge.model,
      judgeThinking: judge.thinking,
      rules: "",
      ...(userRequest ? { userRequest } : {}),
      judgments: [],
      deliveredFindingKeys: new Set(),
      errored: false,
      feedbackEnabled: mode === "on",
      mode,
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
      const ruleConfig = loadRulesConfig(agentDir, resolve(ctx.cwd));
      for (const issue of ruleConfig.issues) ctx.ui.notify(issue, "warning");
      // Use the actual loaded global context, not the full system prompt or project AGENTS.
      const globalContext = (event.systemPromptOptions.contextFiles ?? [])
        .filter(f => dirname(resolve(f.path)) === agentDir && GLOBAL_CONTEXT_FILES.has(basename(f.path)))
        .map(f => f.content).join("\n\n");
      current.rules = formatRules(globalContext, ruleConfig);
      const reports = history(ctx);
      current.previousRunId = reports.filter(report =>
        (report.judgePending && report.judgePending > 0) ||
        report.judgments?.some(review => review.status === "ok" && review.delivered === false && review.findings?.length)
      ).at(-1)?.judgeRunId;
    }
  });
  pi.on("message_end", ({ message }) => {
    const current = run;
    if (!current) return;
    if (message.role === "assistant") {
      current.observer.assistant(message);
      current.judgeWindow?.assistant(message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n"));
    } else if (message.role === "user") current.observer.userMessage();
  });

  pi.on("context_with_system", (event, ctx) => {
    const current = run;
    if (!current || current.mode === "off") return;
    current.noticeCandidates = undefined;
    current.noticeConfirmed = undefined;
    if (!current.judgeWindow) openJudgeWindow(current);
    const messages = [...event.messages];
    // Progress reminders still require a trailing tool result. Ready reviews do not.
    let index = messages.length - 1;
    while (index >= 0 && messages[index].role !== "toolResult") {
      const { role } = messages[index--];
      if (role === "user" || role === "assistant") { index = -1; break; }
    }
    const feedback: string[] = [];
    const progress = current.observer.progress;
    if (index >= 0 && progress.reminderDue) {
      feedback.push(`[进度提醒] 已连续执行 ${progress.calls} 次顶层工具调用，距上次可见进度（或任务开始）约 ${progress.secondsSinceUpdate} 秒。立即用用户的语言简要说明实际进展、已确认发现、当前问题和下一步，然后继续当前任务，不要只回复进度就停下。`);
      progress.reminderSent();
    }
    const ready = current.judgments.filter(review => review.status === "ok" && !review.delivered).sort((a, b) => a.operations - b.operations);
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
      const previous = history(ctx).find(record => record.judgeRunId === current.previousRunId);
      for (const review of previous?.judgments ?? []) {
        if (review.status !== "ok" || review.delivered !== false) continue;
        const text = formatJudgment(review, "history");
        if (!text) continue;
        feedback.push(text);
        pi.appendEntry(JUDGE_DELIVERY_ENTRY, { runId: current.previousRunId, operations: review.operations });
      }
    }
    if (!feedback.length) return undefined;
    const injected = `${FEEDBACK_PREFIX}\n\n${feedback.join("\n\n")}`;
    if (index >= 0) {
      const message = messages[index];
      if (message.role !== "toolResult") return;
      messages[index] = { ...message, content: [...message.content, { type: "text", text: "\n\n" + injected }] };
    } else {
      const userIndex = messages.at(-1)?.role === "user" ? messages.length - 1 : -1;
      if (userIndex < 0) return undefined;
      const message = messages[userIndex];
      if (message.role !== "user") return;
      const content = typeof message.content === "string"
        ? [{ type: "text" as const, text: message.content }]
        : message.content;
      messages[userIndex] = { ...message, content: [...content, { type: "text", text: "\n\n" + injected }] };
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
      if (notice) pi.appendEntry(NOTICE_ENTRY, { version: 1, text: notice } satisfies CorrectionNoticeData);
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
    current.judgeWindow.tool(event.toolName, event.isError, signature);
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

  pi.on("agent_before_settle", (event) => {
    const current = run;
    if (!current) return;
    current.errored = event.outcome === "error";
  });
  pi.on("agent_settled", (event) => {
    const current = run;
    if (!current) return;
    if (current.judgeQueued) { current.judgeQueued = undefined; current.judgeSkippedBusy++; }
    const record = current.observer.finish(event.aborted, current.errored);
    if (event.aborted) current.controller.abort();
    if (current.judgments.length || current.pending) {
      record.judgeRunId = current.id;
      record.judgments = [...current.judgments].sort((a, b) => a.operations - b.operations);
      record.judgePending = current.pending;
    }
    if (current.judgeThreshold !== undefined) {
      record.judgeGuard = {
        maxReviews: current.judgeMaxReviews ?? JUDGE_MAX_REVIEWS,
        tokenBudget: current.judgeTokenBudget ?? JUDGE_TOKEN_BUDGET,
        skippedBusy: current.judgeSkippedBusy,
        skippedBudget: current.judgeSkippedBudget,
      };
    }
    pi.appendEntry(REVIEW_ENTRY, record);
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

  function formatStatus(ctx: ExtensionContext) {
    const review = judgeSettings();
    const mode = behaviorMode(ctx);
    const records = history(ctx);
    const rules = loadRulesConfig(resolve(getAgentDir()), resolve(ctx.cwd));
    const lines = [
      `行为纠正反馈：${mode === "on" ? "开启" : "关闭"}`,
      `外部评审：${review.model}（thinking：${review.thinking}）`,
      `规则文件：全局 ${rules.global ? "已配置" : "未配置"}（${rules.paths.global}）；项目 ${rules.project ? "已配置" : "未配置"}（${rules.paths.project}）`,
    ];
    const record = records.at(-1);
    if (!record) return [...lines, "尚无会话评审记录。"].join("\n");
    lines.push(`最近一轮：${record.outcome}；操作 ${record.operations}（尝试 ${record.metrics.attempted}，错误 ${record.metrics.errors}，可见进度更新 ${record.metrics.visibleUpdates}）`);
    const judgments = record.judgments ?? [];
    if (!judgments.length) lines.push(record.judgePending ? `外部评审进行中：${record.judgePending}` : "外部评审：无结果（未到评审窗口或已关闭）");
    for (const review of judgments) {
      const result = review.status === "ok"
        ? `评分 ${review.score ?? "null"}${review.reason ? `：${review.reason}` : ""}`
        : `未返回有效结果（${review.status}）`;
      lines.push(`- 第 ${review.operations} 次操作后评审：${result}${review.delivered ? "" : "（未投递）"}`);
      for (const finding of review.findings ?? []) lines.push(`  · ${finding.rule}`);
    }
    if (record.judgePending) lines.push(`外部评审进行中：${record.judgePending}`);
    return lines.join("\n");
  }

  pi.registerCommand("b-fix", {
    description: "Show behavior-fix status, select review model, or toggle feedback",
    handler: async (args, ctx) => {
      const input = args.trim();
      const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(input);
      const action = match?.[1]?.toLowerCase() ?? "";
      const value = match?.[2]?.trim() ?? "";
      const usage = "用法：/b-fix [status | model | on | off]";
      if (action === "on" || action === "off") {
        if (value) {
          ctx.ui.notify(usage, "warning");
          return;
        }
        if (!ctx.isIdle()) {
          ctx.ui.notify("本轮执行结束后再切换行为纠正反馈。", "warning");
          return;
        }
        pi.appendEntry(SETTING_ENTRY, action === "on");
        ctx.ui.notify(action === "on" ? "行为纠正反馈、实时进度提醒和外部评审已开启（下次用户消息生效；评审可独立关闭）" : "行为纠正反馈、实时进度提醒和外部评审已关闭。", "info");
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
      if (action && !(action === "status" && !value)) {
        ctx.ui.notify(usage, "warning");
        return;
      }
      ctx.ui.notify(formatStatus(ctx), "info");
    },
  });
}
