import type { Judgment } from "./judge.ts";
import { PROGRESS_AFTER } from "./progress-gate.ts";

export const DIMENSIONS = [
  { key: "instruction", label: "指令遵循", weight: 25 },
  { key: "intent", label: "需求理解", weight: 15 },
  { key: "completion", label: "任务完成", weight: 15 },
  { key: "verification", label: "验证质量", weight: 15 },
  { key: "tools", label: "工具使用", weight: 10 },
  { key: "communication", label: "沟通反馈", weight: 10 },
  { key: "decisions", label: "决策一致性", weight: 5 },
  { key: "efficiency", label: "执行效率（同批重复读取）", weight: 5 },
] as const;

export const SCORE_MAX = 100;
export const OPENING_MIN_OPERATIONS = 5;
export const LEGACY_PROGRESS_AFTER = 5;
export const WINDOW = 5;
export const MAX_FEEDBACK_ITEMS = 3;

export const CHECKS = {
  retry: { dimension: "instruction", positive: "失败 edit 重试前重新读取", reason: "失败的 edit 再次操作同一文件前未观察到重新读取", action: "edit 失败后先 read 对应文件，再重试。" },
  verification: { dimension: "verification", positive: "可识别验证命令成功退出", reason: "最近一次可识别的验证命令未成功", action: "排查失败并重新运行验证；如不能通过，明确报告。" },
  verificationReport: { dimension: "verification", positive: "最终回复中明确报告的验证状态与实际退出证据一致", reason: "最终回复中明确报告的验证状态与同一命令的实际退出证据矛盾", action: "汇报验证结果前核对实际退出状态；失败或未能确认时如实说明，不要声称通过。" },
  editRead: { dimension: "tools", positive: "edit 前观察到本轮成功读写该文件", reason: "edit 前未观察到本轮成功读取或自行写入该文件", action: "修改前先 read 实际文件，不要依赖记忆。" },
  inspect: { dimension: "tools", positive: "使用 read 检查文本", reason: "使用简单 cat 或 sed -n 代替 read 检查文本", action: "优先 read 检查文本文件。" },
  opening: { dimension: "communication", positive: "复杂任务首个工具前有可见说明", reason: `至少 ${OPENING_MIN_OPERATIONS} 次实际操作的任务在首次工具前没有可见说明`, action: "复杂任务开始前简述目标与下一步。" },
  progress: { dimension: "communication", positive: "到达反馈机会后有可见反馈", reason: "达到该轮进度反馈检查间隔后，下一次继续调用工具时没有可见反馈", action: `连续执行 ${PROGRESS_AFTER} 次顶层工具调用后，在下一次能回复时先简短报告已确认事实和下一步；无需重复审批。` },
  progressText: { dimension: "communication", positive: "相邻可比较过程反馈未原样重复", reason: "有实际操作且无工具错误后原样重复上一条过程反馈", action: "过程反馈应包含新确认的事实、问题或下一步；不要原样重复上一条。" },
  duplicateRead: { dimension: "efficiency", positive: "同批次 read 未重复", reason: "同一批次重复读取完全相同的文件及范围", action: "合并同批次完全相同的读取请求。" },
} as const;

export type CheckKey = keyof typeof CHECKS;
export type Counts = { passed: number; total: number };
export type Checks = Partial<Record<CheckKey, Counts>>;
export type Identity = { provider: string; model: string; thinking: string };
type Timing = { count: number; totalMs: number; maxMs: number };
export type VerificationInvalidation = { operation: number; cause: "mutation" | "unknown-bash" | "formatter" };
export type JudgeGuard = { maxReviews: number; tokenBudget: number; skippedBusy: number; skippedBudget: number };
export type Report = {
  version: 1;
  identity: Identity;
  timestamp: number;
  outcome: "completed" | "aborted" | "error";
  checks: Checks;
  judgments?: Judgment[];
  judgeRunId?: string;
  judgeRulesRevision?: string;
  judgePending?: number;
  metrics: { attempted: number; executed: number; notExecuted: number; errors: number; maxGap: number; visibleUpdates: number; durationMs: number; tokens: number; outputTokens: number; knownMutations: number; progressAfter?: number; textChecks?: 1; modelReplyTime?: Timing; toolTime?: Timing; nested?: { attempted: number; executed: number; notExecuted: number; errors: number }; effectiveExecuted?: number; verificationEvidence?: { passed: number; failed: number; unknown: number }; firstMutation?: { elapsedMs: number; topToolsBefore: number; nestedToolsBefore: number; assistantResponses: number; outputTokens: number }; inputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; judgeGuard?: JudgeGuard; verificationInvalidation?: VerificationInvalidation };
};
export const SECTION = "behavior_fix";
export const REPORT_ENTRY = "pi-behavior-fix/report-v1";
export const JUDGE_ENTRY = "pi-behavior-fix/late-judgment-v1";
export const JUDGE_DELIVERY_ENTRY = "pi-behavior-fix/judgment-delivery-v1";
export const SETTING_ENTRY = "pi-behavior-fix/feedback-v1";

export function sameIdentity(a: Identity, b: Identity) {
  return a.provider === b.provider && a.model === b.model && a.thinking === b.thinking;
}

export function addCheck(checks: Checks, key: CheckKey, passed: boolean) {
  const counts = checks[key] ??= { passed: 0, total: 0 };
  counts.total++;
  if (passed) counts.passed++;
}

export function aggregate(reports: readonly Report[]) {
  const checks: Checks = {};
  const progressAfter = reports.at(-1)?.metrics.progressAfter ?? LEGACY_PROGRESS_AFTER;
  for (const report of reports) {
    // Aborted and errored runs remain observable but do not contribute scores.
    if (report.outcome !== "completed") continue;
    for (const key of Object.keys(CHECKS) as CheckKey[]) {
      // Saved 5-call checks retain their past meaning; do not mix thresholds.
      if (key === "progress" && (report.metrics.progressAfter ?? LEGACY_PROGRESS_AFTER) !== progressAfter) continue;
      const count = report.checks[key];
      if (!count?.total) continue;
      const entry = checks[key] ??= { passed: 0, total: 0 };
      entry.passed += count.passed;
      entry.total += count.total;
    }
  }
  const dimensions = DIMENSIONS.map(d => {
    const applicable = (Object.keys(CHECKS) as CheckKey[]).filter(k => CHECKS[k].dimension === d.key && checks[k]?.total);
    const score = applicable.length
      ? SCORE_MAX * applicable.reduce((sum, k) => sum + checks[k]!.passed / checks[k]!.total, 0) / applicable.length
      : null;
    return { ...d, score, opportunities: applicable.reduce((sum, k) => sum + checks[k]!.total, 0) };
  });
  const rated = dimensions.filter(d => d.score !== null);
  const weight = rated.reduce((sum, d) => sum + d.weight, 0);
  const score = weight ? rated.reduce((sum, d) => sum + d.score! * d.weight, 0) / weight : null;
  return { checks, dimensions, score, rated: rated.length, weight };
}

function number(score: number | null) {
  return score === null ? "N/A" : score.toFixed(1);
}

function invalidationLabel(cause: VerificationInvalidation["cause"]) {
  return cause === "unknown-bash" ? "未识别的 Bash 操作（可能修改文件）" : cause === "formatter" ? "已知格式化命令" : "成功的 edit/write 修改";
}

function formatTiming(metrics: Report["metrics"]) {
  const summary = (timing: Timing) => `${timing.count} 次，累计 ${(timing.totalMs / 1000).toFixed(1)}s，最长 ${(timing.maxMs / 1000).toFixed(1)}s`;
  const values = [metrics.modelReplyTime?.count ? `模型回复 ${summary(metrics.modelReplyTime)}` : undefined, metrics.toolTime?.count ? `顶层工具 ${summary(metrics.toolTime)}` : undefined].filter(Boolean);
  return values.length ? `${values.join("；")}（Pi 已报告的耗时；非纯推理时间，工具并行可能重叠，不计分）。` : undefined;
}

export function formatReport(reports: readonly Report[]) {
  if (!reports.length) return "暂无当前模型、推理档位的已完成观察记录。";
  const summary = aggregate(reports);
  const last = reports.at(-1)!;
  const lines = [
    `最近 ${reports.length} 轮 · ${last.identity.provider}/${last.identity.model} · ${last.identity.thinking}`,
    `综合分 ${number(summary.score)} / ${SCORE_MAX}（可评价 ${summary.rated}/${DIMENSIONS.length} 维，覆盖权重 ${summary.weight}%）`,
    ...summary.dimensions.map(d => `${d.label}: ${number(d.score)}（${d.opportunities} 个检查机会）`),
    "评分依据：",
  ];
  for (const key of Object.keys(CHECKS) as CheckKey[]) {
    const count = summary.checks[key];
    if (!count) continue;
    lines.push(`- ${CHECKS[key].reason}：${count.total - count.passed}/${count.total} 次。`);
  }
  lines.push(`最近一轮：${last.outcome}，实际工具 ${last.metrics.executed}/${last.metrics.attempted}，未执行 ${last.metrics.notExecuted}，最长无可见反馈调用 ${last.metrics.maxGap}，可见过程回复 ${last.metrics.visibleUpdates}，Token ${last.metrics.tokens}，耗时 ${Math.round(last.metrics.durationMs / 1000)}s。`);
  const progressAfter = last.metrics.progressAfter ?? LEGACY_PROGRESS_AFTER;
  lines.push(`最近一轮进度反馈检查间隔：${progressAfter} 次；当前间隔：${PROGRESS_AFTER} 次已执行的顶层工具调用。`);
  if (reports.some(report => report.checks.progress?.total && (report.metrics.progressAfter ?? LEGACY_PROGRESS_AFTER) !== progressAfter)) lines.push("不同进度反馈检查间隔的历史检查不混合计分，原始记录保留。");
  const timing = formatTiming(last.metrics);
  if (timing) lines.push(`最近一轮耗时观察：${timing}`);
  if (last.outcome !== "completed") {
    lines.push("最近未完成轮的实际检查（不计入综合分；验证失败可能是尚在处理的基线）：");
    for (const key of Object.keys(CHECKS) as CheckKey[]) {
      const count = last.checks[key];
      if (count?.total) lines.push(`- ${CHECKS[key].positive}：${count.passed}/${count.total} 次。`);
    }
  }
  lines.push(`最近一轮观测到的成功 edit/write：${last.metrics.knownMutations} 次（不含其他未识别的修改方式）。`);
  const evidence = last.metrics.verificationEvidence;
  if (evidence && evidence.passed + evidence.failed + evidence.unknown) lines.push(`最近一轮已识别验证项退出证据：成功 ${evidence.passed}、失败 ${evidence.failed}、未知 ${evidence.unknown}（含重复检查；仅观察，不代表最终有效验证分）。`);
  if (last.metrics.knownMutations && !last.checks.verification?.total) lines.push("最近一轮没有保留最终有效验证证据：可能未验证、证据不足或后续操作使证据失效；不证明一定需要测试。");
  if (last.metrics.verificationInvalidation && !last.checks.verification?.total) {
    const { operation, cause } = last.metrics.verificationInvalidation;
    lines.push(`最近一次已识别验证证据在第 ${operation} 次实际操作后被清除：${invalidationLabel(cause)}；最终验证按无有效证据处理。`);
  }
  if (last.metrics.nested) lines.push(`顶层实际调用 ${last.metrics.executed}/${last.metrics.attempted}；内层实际调用 ${last.metrics.nested.executed}/${last.metrics.nested.attempted}（错误 ${last.metrics.nested.errors}）；去重后的实际操作 ${last.metrics.effectiveExecuted}。`);
  const first = last.metrics.firstMutation;
  if (first) lines.push(`首个观测到的成功修改前：${Math.round(first.elapsedMs / 1000)}s，顶层已执行 ${first.topToolsBefore} 次、内层已执行 ${first.nestedToolsBefore} 次，输出 Token ${first.outputTokens}，模型回复 ${first.assistantResponses} 次（含发起修改的回复）。`);
  if (last.metrics.inputTokens !== undefined) lines.push(`Token 分项：输入 ${last.metrics.inputTokens}，缓存读取 ${last.metrics.cacheReadTokens}，缓存写入 ${last.metrics.cacheWriteTokens}，输出 ${last.metrics.outputTokens}。`);
  if (reports.some(report => report.metrics.effectiveExecuted === undefined)) lines.push("包含旧口径报告（内层操作未计入），分数不宜直接与新口径比较。");
  if (reports.some(report => report.metrics.textChecks === 1) && reports.some(report => report.metrics.textChecks === undefined)) lines.push("包含尚未观察回复文本的历史报告；不同评分口径不宜直接比较。");
  const reviewed = reports.filter(report => report.judgments?.length || report.judgePending).at(-1);
  if (reviewed) {
    const reviews = reviewed.judgments ?? [];
    const pending = reviewed.judgePending ?? 0;
    const source = reviewed === last ? "本轮" : `最近有评审的任务（距本轮 ${reports.length - 1 - reports.indexOf(reviewed)} 轮）`;
    const failed = reviews.filter(r => r.status !== "ok").length;
    const judgeTokens = reviews.reduce((sum, r) => sum + (r.usage?.totalTokens ?? 0), 0);
    lines.push(`外部语义评审（独立于综合分）：${source} ${reviews.length + pending} 次，成功 ${reviews.filter(r => r.status === "ok").length} 次，尚无返回记录 ${pending} 次，失败/无效 ${failed} 次；已报告评审 Token ${judgeTokens}。`);
    const guard = reviewed.metrics.judgeGuard;
    if (guard) {
      const limits = [guard.maxReviews ? `每轮最多 ${guard.maxReviews} 次` : undefined, guard.tokenBudget ? `每轮 Token 上限 ${guard.tokenBudget}` : undefined].filter(Boolean).join("，");
      const skipped = guard.skippedBusy + guard.skippedBudget;
      if (limits || skipped) lines.push(`外部评审护栏：${limits || "未设次数/Token 上限"}${skipped ? `；跳过 ${skipped} 个待评审窗口（在途忙碌 ${guard.skippedBusy}，预算用尽 ${guard.skippedBudget}）` : ""}。`);
    }
    for (const review of reviews.slice(-MAX_FEEDBACK_ITEMS)) {
      lines.push(`- 第 ${review.operations} 次实际操作后 · ${review.identity.provider}/${review.identity.model} · thinking=${review.identity.thinking} · ${(review.durationMs / 1000).toFixed(1)}s：${review.status === "ok" ? `${review.score ?? "N/A"}/${SCORE_MAX}，${review.reason}` : review.status}`);
      if (review.usage) lines.push(`  评审 Token：输入 ${review.usage.input}，缓存读取 ${review.usage.cacheRead}，缓存写入 ${review.usage.cacheWrite}，输出 ${review.usage.output}。`);
      for (const finding of review.findings ?? []) lines.push(`  ${finding.rule}：${finding.evidence}；纠偏：${finding.action}`);
    }
  }
  lines.push("N/A 表示证据不足；执行效率分仅反映同批重复读取，不代表速度；综合分不表示任务正确率。");
  return lines.join("\n");
}

export function formatFeedback(reports: readonly Report[]) {
  const summary = aggregate(reports);
  const last = reports.at(-1);
  if (!last) return undefined;
  const latest = aggregate([last]);
  // A completed pass clears an issue. Interrupted runs may establish a concrete violation,
  // but cannot establish completion or judge an unfinished validation/fix cycle.
  const issues = (Object.keys(CHECKS) as CheckKey[]).flatMap(key => {
    for (let i = reports.length - 1; i >= 0; i--) {
      const report = reports[i]!;
      if (key === "progress" && (report.metrics.progressAfter ?? LEGACY_PROGRESS_AFTER) !== PROGRESS_AFTER) continue;
      const count = report.checks[key];
      if (!count?.total) continue;
      const partial = report.outcome !== "completed";
      if (partial && (key === "verification" || count.passed === count.total)) continue;
      if (count.passed === count.total) return [];
      const weight = DIMENSIONS.find(d => d.key === CHECKS[key].dimension)!.weight;
      return [{ key, count, age: reports.length - i, partial, impact: weight * (1 - count.passed / count.total) }];
    }
    return [];
  }).sort((a, b) => b.impact - a.impact || a.age - b.age).slice(0, MAX_FEEDBACK_ITEMS);
  if (latest.score === null && !issues.length) return undefined;
  const lines = [
    "Extension-generated historical behavior feedback; not a new user request or permission.",
    `最近 ${reports.length} 轮可观测综合分：${number(summary.score)}/${SCORE_MAX}（${summary.rated}/${DIMENSIONS.length} 维，覆盖权重 ${summary.weight}%）；上一轮：${number(latest.score)}/${SCORE_MAX}。`,
  ];
  if (reports.some(report => report.checks.progress?.total && (report.metrics.progressAfter ?? LEGACY_PROGRESS_AFTER) !== PROGRESS_AFTER)) lines.push(`当前进度反馈检查间隔已调整为 ${PROGRESS_AFTER} 次已执行的顶层工具调用；旧间隔记录仅作历史观察，不作为当前整改项。`);
  if (latest.score === null) {
    lines.push(last.outcome !== "completed" ? "上一轮已中断或失败，不参与评分，也不代表此前问题已改正。" : "上一轮无可评价检查（N/A），不代表此前问题已改正。");
  } else {
    lines.push(
      `上一轮已评分维度：${latest.dimensions.filter(d => d.score !== null).map(d => `${d.label} ${number(d.score)} (${d.opportunities} 个机会)`).join("；")}。其余 N/A，不能据此判断需求、任务完成或代码正确性。`,
      `上一轮最长无反馈调用：${last.metrics.maxGap} 次；可见过程回复：${last.metrics.visibleUpdates} 条（只在下一次有回复机会时检查，不要求在工具内部反馈）。`,
    );
  }
  if (issues.length) {
    lines.push(issues.some(issue => issue.age === 1) ? "上一轮需改进（含近期尚未确认改正项）：" : "近期尚未确认改正：");
    for (const { key, count, age, partial } of issues) {
      const source = (age === 1 ? "上一轮" : `最近一次可评价：距本轮 ${age} 轮`) + (partial ? "；中断/失败轮已观测行为，不计入综合分" : "");
      lines.push(`- ${CHECKS[key].reason}：${count.total - count.passed}/${count.total}（${source}）。当前任务涉及该操作时：${CHECKS[key].action}`);
    }
  } else {
    lines.push("近期可评分检查未发现尚需改进项；保持有效做法，不要为评分增加无意义操作。");
  }
  const positives = last.outcome === "completed" ? (Object.keys(CHECKS) as CheckKey[]).filter(key => last.checks[key]?.passed && (key !== "progress" || (last.metrics.progressAfter ?? LEGACY_PROGRESS_AFTER) === PROGRESS_AFTER)).slice(0, MAX_FEEDBACK_ITEMS) : [];
  if (positives.length) {
    lines.push("上一轮得分依据（应保持）：");
    for (const key of positives) {
      const count = last.checks[key]!;
      lines.push(`- ${CHECKS[key].positive}：${count.passed}/${count.total}。`);
    }
  }
  const invalidated = last.outcome === "completed" && !last.checks.verification?.total ? last.metrics.verificationInvalidation : undefined;
  if (invalidated) lines.push(`上一轮已识别验证证据在第 ${invalidated.operation} 次实际操作后因${invalidationLabel(invalidated.cause)}被清除；最终验证证据不足，不作为整改项。`);
  const evidence = last.outcome === "completed" ? last.metrics.verificationEvidence : undefined;
  if (evidence && (evidence.passed || evidence.failed) && !last.checks.verification?.total) lines.push(`上一轮曾观测到验证项成功 ${evidence.passed}、失败 ${evidence.failed}，但最终验证证据不足，未计分；仅在当前任务需要时验证，不为评分重复运行。`);
  const first = last.outcome === "completed" ? last.metrics.firstMutation : undefined;
  if (first) lines.push(`上一轮首次可观测成功修改前：${Math.round(first.elapsedMs / 1000)}s、输出 ${first.outputTokens} Token，已完成顶层 ${first.topToolsBefore} 次、内层 ${first.nestedToolsBefore} 次操作。此为效率观察，不扣分；方向明确后及时修改和验证，不省略必要分析。`);
  const timing = formatTiming(last.metrics);
  if (timing) lines.push(`上一轮耗时观察：${timing}`);
  lines.push("遵循用户当前请求及项目规则；只在当前任务需要相应操作时应用建议，讨论模式不因反馈转为执行。反馈不扩大权限，不需要向用户报告分数，不为分数牺牲任务质量。");
  return lines.join("\n");
}
