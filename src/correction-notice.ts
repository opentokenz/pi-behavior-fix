import { findingKey, type Judgment } from "./judge.ts";

export type LiveCorrection = { prompt: string; review: Judgment; observedOperations: number };
export const NOTICE_ENTRY = "pi-behavior-fix/notice-v1";
export type CorrectionNoticeData = { version: 1; text: string };

const MAX_FINDINGS = 3;
const ISSUE_LIMIT = 80;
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
  const details: string[] = [];
  let total = 0;
  for (const { review } of corrections) {
    for (const finding of review.findings ?? []) {
      const issue = findingKey(finding) === "progress"
        ? progressMessage(review)
        : brief(finding.rule, ISSUE_LIMIT);
      if (!issue) continue;
      total++;
      if (details.length >= MAX_FINDINGS) continue;
      details.push(`- ${issue}`);
    }
  }
  if (!details.length) return undefined;
  const lines = ["[pi-behavior-fix] 已向模型发送行为反馈（尚未确认修正）", `触发了 ${total} 个问题：`, ...details];
  const hidden = total - details.length;
  if (hidden) lines.push(`另有 ${hidden} 项问题，结算后可用 /b-fix status 查看。`);
  return lines.join("\n");
}
