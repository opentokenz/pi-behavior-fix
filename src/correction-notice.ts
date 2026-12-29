import { findingKey, formatJudgmentSnapshot, type Judgment } from "./judge.ts";

export type LiveCorrection = { prompt: string; review: Judgment; observedOperations: number };

const MAX_FINDINGS = 3;
const PAYLOAD_FIELDS = ["system", "instructions", "systemInstruction", "messages", "input", "contents"] as const;
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

export function confirmationsInPayload(payload: unknown, candidates: LiveCorrection[]): LiveCorrection[] {
  if (!payload || typeof payload !== "object") return [];
  const body = payload as Record<string, unknown>;
  const remaining = new Set(candidates);
  // Read only the serialized conversation, and stop early when all new findings match.
  let budget = 4096;
  function scan(value: unknown, depth: number): void {
    if (remaining.size === 0 || depth === 12 || budget-- <= 0) return;
    if (typeof value === "string") {
      for (const candidate of remaining) if (value.includes(candidate.prompt)) remaining.delete(candidate);
    } else if (Array.isArray(value)) {
      scan(value[0], depth + 1); // Providers may put the system head or its first text block here.
      for (let i = value.length - 1; i > 0 && remaining.size && budget > 0; i--) scan(value[i], depth + 1);
    } else if (value && typeof value === "object") {
      for (const child of Object.values(value)) {
        if (remaining.size === 0 || budget <= 0) break;
        scan(child, depth + 1);
      }
    }
  }
  for (const field of PAYLOAD_FIELDS) scan(body[field], 0);
  return candidates.filter(candidate => !remaining.has(candidate));
}

function brief(value: string, limit: number): string {
  const points = Array.from(value.replace(ANSI, "").replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim());
  return points.length > limit ? points.slice(0, limit - 1).join("") + "…" : points.join("");
}

function progressMessage(review: Judgment): string {
  const first = review.snapshot?.firstToolOperation;
  const range = first === undefined || first === review.operations
    ? `第 ${review.operations} 次实际操作`
    : `第 ${first}–${review.operations} 次实际操作`;
  return `${range}后没有向用户汇报进度，请及时汇报进度。`;
}

export function formatCorrectionNotice(corrections: LiveCorrection[]): string | undefined {
  const lines = ["[pi-behavior-fix] 已提醒模型纠偏（尚未确认修正）"];
  let shown = 0;
  let hidden = 0;
  for (const { review, observedOperations } of corrections) {
    const details = [];
    let progressOnly = true;
    for (const finding of review.findings ?? []) {
      if (findingKey(finding) === "check:progress") {
        if (shown++ >= MAX_FINDINGS) { hidden++; continue; }
        details.push(`- ${progressMessage(review)}`);
        continue;
      }
      const rule = brief(finding.rule, 48);
      const evidence = brief(finding.evidence, 110);
      const action = brief(finding.action, 110);
      if (!rule || !evidence || !action) continue;
      if (shown++ >= MAX_FINDINGS) { hidden++; continue; }
      progressOnly = false;
      details.push(`- 规则：${rule}；证据：${evidence}；请模型：${action}`);
    }
    if (details.length) {
      if (!progressOnly) lines.push(formatJudgmentSnapshot(review, { observedOperations }));
      lines.push(...details);
    }
  }
  if (lines.length === 1) return undefined;
  if (hidden) lines.push(`另有 ${hidden} 项纠偏，结算后可用 /b-fix status 查看。`);
  return lines.join("\n");
}
