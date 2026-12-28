import type { ObserverSignal } from "./observer.ts";
import { shortDigest } from "./repositories.ts";

export const RUN_RECORD_ENTRY = "pi-behavior-fix/run-v1";
export const RULE_TURN_BUDGET_BYTES = 4096;
const TRACE_LIMIT = 100;

export type BehaviorMode = "on" | "observe" | "off";
export type RuleId = "verify-invalidated" | "edit-mismatch" | "stuck-repair";
export type RuleArm = "active" | "observe";

export type RuleTrace = {
  kind: "trigger" | "delivered" | "proposed" | "suppressed" | "progress" | "resolved" | "unresolved" | "gate";
  rule?: RuleId;
  turn: number;
  repo?: string;
  operation?: number;
  reason?: string;
  bytes?: number;
  arm?: RuleArm;
  digest?: string;
  obligation?: string;
  text?: string;
};

export type RuleRecord = {
  id: RuleId;
  triggers: number;
  delivered: number;
  proposed: number;
  suppressed: number;
  resolved: number;
  unresolved: number;
};

export type RunRecord = {
  version: 1;
  timestamp: number;
  mode: BehaviorMode;
  session: string;
  ab?: { seedHash: string; arms: Partial<Record<RuleId, RuleArm>> };
  turns: number;
  operations: number;
  repositories: { count: number; git: number; nonGit: number };
  rules: RuleRecord[];
  trace: RuleTrace[];
  obligations: { id: string; rule: RuleId; state: "resolved" | "unresolved"; gate: boolean; arm?: RuleArm }[];
  gate: { enabled: boolean; max: number; refusals: number; blocked: boolean; lastMessage?: string };
  injection: { turns: number; delivered: number; bytes: number; dropped: number };
  judge?: { calls: number; tokens: number; costUsd?: number };
};

export type RuleInjection = {
  ruleId: RuleId;
  key: string;
  priority: number;
  text: string;
  bytes: number;
  obligationId: string;
};

type RuleConfig = {
  id: RuleId;
  priority: number;
  cooldownTurns: number;
  maxPerSession: number;
  gate: boolean;
};

export const RULES: readonly RuleConfig[] = [
  { id: "verify-invalidated", priority: 80, cooldownTurns: 0, maxPerSession: 3, gate: true },
  { id: "edit-mismatch", priority: 70, cooldownTurns: 2, maxPerSession: 3, gate: false },
  { id: "stuck-repair", priority: 60, cooldownTurns: 2, maxPerSession: 2, gate: false },
];

const RULE_BY_ID = new Map(RULES.map(rule => [rule.id, rule] as const));

type Candidate = {
  ruleId: RuleId;
  repoKey: string;
  dedupeKey: string;
  pathKey?: string;
  commands: string[];
  signature?: string;
  withinTurns?: number;
  gate: boolean;
  text: string;
  bytes: number;
};

type Obligation = {
  id: string;
  ruleId: RuleId;
  state: "open" | "resolved" | "unresolved";
  repoKey: string;
  dedupeKey: string;
  gate: boolean;
  arm?: RuleArm;
  commands: string[];
  pathKey?: string;
  deadlineTurn?: number;
  createdAtTurn: number;
  resolvedTurn?: number;
  resolution?: string;
};

type FailureState = {
  count: number;
  signatures: Map<string, number>;
  attempts: { command: string; signature: string }[];
};

export type RuleRuntimeOptions = {
  sessionId?: string;
  abSeed?: string;
  gateEnabled?: boolean;
  gateMax?: number;
};

function byteLength(text: string) {
  return Buffer.byteLength(text, "utf8");
}

export function redactAbsolutePaths(text: string) {
  return text
    .replace(/(["'])(?:[A-Za-z]:[\\/]|~?\/)[^"']*\1/g, "$1<path>$1")
    .replace(/(^|[\s"'`(=])(?:[A-Za-z]:[\\/]|~?\/)[^\s"'`)]*/g, "$1<path>")
    .replace(/(^|[\s"'`])(-[A-Za-z])\/[^\s"'`)]*/g, "$1$2<path>");
}

function recordText(text: string, limit = 800) {
  const cleaned = redactAbsolutePaths(text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim());
  return cleaned.length > limit ? `${cleaned.slice(0, limit - 1)}…` : cleaned;
}

function cleanCommand(command: string) {
  return command.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

function cleanList(commands: string[]) {
  return [...new Set(commands.map(cleanCommand).filter(Boolean))];
}

const EDIT_MISMATCH_TEXT =
  "上一次 edit 未成功应用。先重新 read 目标文件，核对当前内容与目标位置，再重试编辑；不要凭旧记忆重复相同的编辑。";

function verifyInvalidatedText(commands: string[]) {
  const list = cleanList(commands).map(command => `\`${command}\``).join("、");
  return `验证状态已因明确的文件改动或格式化失效：此前已通过的验证 ${list} 需要重新运行；只需重跑同一条验证命令并确认通过。`;
}

function stuckRepairText(state: FailureState, sameSignatureCount: number) {
  const attempts = state.attempts
    .map(attempt => `\`${attempt.command}\`（失败签名 ${attempt.signature}）`)
    .join("；");
  return `已连续 ${state.count} 次验证失败（最近签名重复 ${sameSignatureCount} 次）：${attempts}。停止在原有假设周围继续小修小补；重新阅读相关约束与失败断言，核对所有失败与曾通过检查共同要求的不变量，然后尝试一个实质不同的修复。`;
}

export class RuleRuntime {
  readonly mode: BehaviorMode;
  private readonly sessionHash: string;
  private readonly abSeed: string;
  private readonly gateEnabled: boolean;
  private readonly gateMax: number;
  private readonly arms = new Map<RuleId, RuleArm>();
  private readonly stats = new Map<RuleId, RuleRecord>();
  private readonly traceLog: RuleTrace[] = [];
  private readonly repositories = new Map<string, "git" | "non-git">();
  private readonly pending: Candidate[] = [];
  private readonly obligations = new Map<string, Obligation>();
  private readonly lastEmittedTurn = new Map<RuleId, number>();
  private readonly emittedCounts = new Map<RuleId, number>();
  private readonly failures = new Map<string, FailureState>();
  private readonly gateStates = new Map<string, Set<string>>();
  private readonly unresolvedCounted = new Set<string>();
  private turn = 0;
  private operations = 0;
  private obligationSequence = 0;
  private turnBytes = 0;
  private lastGateMessage: string | undefined;
  private injectedTurns = 0;
  private injectedCount = 0;
  private injectedBytes = 0;
  private budgetDropped = 0;
  private gateRefusals = 0;
  private gateBlocked = false;
  private traceOmitted = 0;

  constructor(mode: BehaviorMode, options: RuleRuntimeOptions = {}) {
    this.mode = mode;
    this.sessionHash = shortDigest(options.sessionId || "anonymous", 16);
    this.abSeed = options.abSeed ?? "";
    this.gateEnabled = options.gateEnabled !== false;
    this.gateMax = Number.isFinite(options.gateMax) && (options.gateMax ?? 0) >= 1 ? Math.floor(options.gateMax as number) : 2;
    for (const rule of RULES) {
      this.stats.set(rule.id, { id: rule.id, triggers: 0, delivered: 0, proposed: 0, suppressed: 0, resolved: 0, unresolved: 0 });
    }
    if (this.abSeed) for (const rule of RULES) {
      const arm = this.armFor(rule.id);
      if (!this.arms.has(rule.id)) this.arms.set(rule.id, arm);
    }
  }

  armFor(ruleId: RuleId): RuleArm {
    if (this.mode === "observe") return "observe";
    const existing = this.arms.get(ruleId);
    if (existing) return existing;
    if (!this.abSeed) return "active";
    const value = parseInt(shortDigest(`${this.abSeed}\0${this.sessionHash}\0${ruleId}`, 8), 16);
    const arm: RuleArm = value % 2 === 0 ? "active" : "observe";
    this.arms.set(ruleId, arm);
    return arm;
  }

  private stat(ruleId: RuleId) {
    return this.stats.get(ruleId)!;
  }

  private trace(entry: Omit<RuleTrace, "turn">) {
    if (this.traceLog.length >= TRACE_LIMIT) {
      this.traceOmitted++;
      return;
    }
    this.traceLog.push({ ...entry, turn: this.turn });
  }

  observe(signals: ObserverSignal[]) {
    for (const signal of signals) {
      this.operations = Math.max(this.operations, signal.operation);
      this.repositories.set(signal.repo.key, signal.repo.kind);
      switch (signal.type) {
        case "mutation":
          this.onMutation(signal);
          break;
        case "edit-mismatch":
          this.onEditMismatch(signal);
          break;
        case "validation":
          this.onValidation(signal);
          break;
        case "invalidated":
          this.onInvalidated(signal);
          break;
      }
    }
  }

  private addCandidate(next: Candidate) {
    const existing = this.pending.find(candidate => candidate.ruleId === next.ruleId && candidate.dedupeKey === next.dedupeKey);
    if (existing) {
      if (next.ruleId === "verify-invalidated") {
        existing.commands = cleanList([...existing.commands, ...next.commands]);
        existing.text = verifyInvalidatedText(existing.commands);
        existing.bytes = byteLength(existing.text);
      } else {
        existing.text = next.text;
        existing.bytes = next.bytes;
        existing.commands = next.commands;
        existing.signature = next.signature;
        existing.withinTurns = next.withinTurns;
        existing.gate = next.gate;
      }
      return;
    }
    this.pending.push(next);
  }

  private candidateFor(ruleId: RuleId, repoKey: string, dedupeKey: string, text: string, extra: Partial<Candidate> = {}) {
    const rule = RULE_BY_ID.get(ruleId)!;
    const candidate: Candidate = {
      ruleId,
      repoKey,
      dedupeKey,
      commands: [],
      gate: rule.gate && this.gateEnabled,
      text,
      bytes: byteLength(text),
      ...extra,
    };
    this.addCandidate(candidate);
    this.trace({ kind: "trigger", rule: ruleId, repo: repoKey, reason: extra.signature ? "failure_signature" : "signal", ...(extra.pathKey ? { digest: extra.pathKey } : {}) });
  }

  private openObligations(ruleId: RuleId, repoKey?: string) {
    return [...this.obligations.values()].filter(
      obligation => obligation.state === "open" && obligation.ruleId === ruleId && (repoKey === undefined || obligation.repoKey === repoKey),
    );
  }

  private dropPending(ruleId: RuleId, predicate: (candidate: Candidate) => boolean, reason: string) {
    for (let index = this.pending.length - 1; index >= 0; index--) {
      const candidate = this.pending[index];
      if (candidate.ruleId === ruleId && predicate(candidate)) {
        this.pending.splice(index, 1);
        this.stat(ruleId).suppressed++;
        this.trace({ kind: "suppressed", rule: ruleId, repo: candidate.repoKey, reason });
      }
    }
  }

  private resolve(obligation: Obligation, resolution: string) {
    if (obligation.state !== "open") return;
    this.clearGateState(obligation.id);
    obligation.state = "resolved";
    obligation.resolution = resolution;
    obligation.resolvedTurn = this.turn;
    this.stat(obligation.ruleId).resolved++;
    this.trace({ kind: "resolved", rule: obligation.ruleId, repo: obligation.repoKey, reason: resolution, obligation: obligation.id, ...(obligation.arm ? { arm: obligation.arm } : {}) });
  }

  private markUnresolved(obligation: Obligation, reason: string) {
    if (obligation.state !== "open" || this.unresolvedCounted.has(obligation.id)) return;
    this.clearGateState(obligation.id);
    obligation.state = "unresolved";
    obligation.resolution = reason;
    this.unresolvedCounted.add(obligation.id);
    this.stat(obligation.ruleId).unresolved++;
    this.trace({ kind: "unresolved", rule: obligation.ruleId, repo: obligation.repoKey, reason, obligation: obligation.id, ...(obligation.arm ? { arm: obligation.arm } : {}) });
  }

  private clearGateState(obligationId: string) {
    for (const [state, ids] of this.gateStates) {
      if (ids.has(obligationId)) this.gateStates.delete(state);
    }
  }

  private expireObligations() {
    for (const obligation of this.obligations.values()) {
      if (obligation.state !== "open" || obligation.deadlineTurn === undefined) continue;
      if (this.turn > obligation.deadlineTurn) this.markUnresolved(obligation, "deadline");
    }
  }

  private onMutation(signal: Extract<ObserverSignal, { type: "mutation" }>) {
    const pathKey = shortDigest(signal.path, 12);
    for (const obligation of this.openObligations("edit-mismatch", signal.repo.key)) {
      if (obligation.pathKey !== pathKey) continue;
      if (obligation.deadlineTurn !== undefined && this.turn > obligation.deadlineTurn) {
        this.markUnresolved(obligation, "deadline");
      } else {
        this.resolve(obligation, "edit_succeeded");
      }
    }
    this.dropPending(
      "edit-mismatch",
      candidate => candidate.repoKey === signal.repo.key && candidate.pathKey === pathKey,
      "resolved_before_delivery",
    );
  }

  private onEditMismatch(signal: Extract<ObserverSignal, { type: "edit-mismatch" }>) {
    const pathKey = shortDigest(signal.path, 12);
    const dedupeKey = `${signal.repo.key}:${pathKey}`;
    this.stat("edit-mismatch").triggers++;
    this.candidateFor("edit-mismatch", signal.repo.key, dedupeKey, EDIT_MISMATCH_TEXT, {
      pathKey,
      commands: [],
      withinTurns: 3,
    });
  }

  private onInvalidated(signal: Extract<ObserverSignal, { type: "invalidated" }>) {
    const commands = cleanList(signal.commands);
    if (!commands.length) return;
    this.stat("verify-invalidated").triggers++;
    const open = this.openObligations("verify-invalidated", signal.repo.key);
    if (open.length) {
      const obligation = open[0];
      obligation.commands = cleanList([...obligation.commands, ...commands]);
      this.clearGateState(obligation.id);
      this.trace({ kind: "suppressed", rule: "verify-invalidated", repo: signal.repo.key, reason: "open_obligation", operation: signal.operation });
      return;
    }
    this.candidateFor("verify-invalidated", signal.repo.key, signal.repo.key, verifyInvalidatedText(commands), {
      commands,
    });
  }

  private onValidation(signal: Extract<ObserverSignal, { type: "validation" }>) {
    const command = cleanCommand(signal.command);
    if (signal.passed === true) {
      this.failures.delete(signal.repo.key);
      for (const obligation of this.openObligations("stuck-repair", signal.repo.key)) {
        this.resolve(obligation, "validation_passed");
      }
      this.dropPending("stuck-repair", candidate => candidate.repoKey === signal.repo.key, "resolved_before_delivery");
      for (const obligation of this.openObligations("verify-invalidated", signal.repo.key)) {
        if (!obligation.commands.includes(command)) continue;
        const remaining = obligation.commands.filter(item => item !== command);
        if (!remaining.length) {
          this.resolve(obligation, "validation_passed");
        } else {
          obligation.commands = remaining;
          this.clearGateState(obligation.id);
          this.trace({
            kind: "progress",
            rule: "verify-invalidated",
            repo: obligation.repoKey,
            reason: "validation_passed",
            obligation: obligation.id,
            ...(obligation.arm ? { arm: obligation.arm } : {}),
            digest: shortDigest(command, 12),
          });
        }
      }
      for (let index = this.pending.length - 1; index >= 0; index--) {
        const candidate = this.pending[index];
        if (candidate.ruleId !== "verify-invalidated" || candidate.repoKey !== signal.repo.key || !candidate.commands.includes(command)) continue;
        const remaining = candidate.commands.filter(item => item !== command);
        if (!remaining.length) {
          this.pending.splice(index, 1);
          this.stat("verify-invalidated").suppressed++;
          this.trace({ kind: "suppressed", rule: "verify-invalidated", repo: candidate.repoKey, reason: "resolved_before_delivery" });
        } else {
          candidate.commands = remaining;
          candidate.text = verifyInvalidatedText(remaining);
          candidate.bytes = byteLength(candidate.text);
        }
      }
      return;
    }
    if (signal.passed !== false) return;

    const state = this.failures.get(signal.repo.key) ?? { count: 0, signatures: new Map<string, number>(), attempts: [] };
    const signature = shortDigest(signal.signature ?? `${command}:${this.turn}`, 16);
    state.count++;
    const sameSignatureCount = (state.signatures.get(signature) ?? 0) + 1;
    state.signatures.set(signature, sameSignatureCount);
    state.attempts.push({ command, signature: signature.slice(0, 8) });
    if (state.attempts.length > 4) state.attempts.shift();
    this.failures.set(signal.repo.key, state);

    if (state.count >= 3 || sameSignatureCount >= 2) {
      this.stat("stuck-repair").triggers++;
      const dedupeKey = `${signal.repo.key}:${signature.slice(0, 12)}`;
      this.candidateFor("stuck-repair", signal.repo.key, dedupeKey, stuckRepairText(state, sameSignatureCount), {
        commands: [command],
        signature,
      });
    }
  }

  prepareContext(): RuleInjection[] {
    this.turn++;
    this.turnBytes = 0;
    this.expireObligations();
    const injections: RuleInjection[] = [];
    const candidates = this.pending.splice(0, this.pending.length);
    candidates.sort((left, right) => {
      const priority = RULE_BY_ID.get(right.ruleId)!.priority - RULE_BY_ID.get(left.ruleId)!.priority;
      return priority || left.ruleId.localeCompare(right.ruleId);
    });

    for (const candidate of candidates) {
      const rule = RULE_BY_ID.get(candidate.ruleId)!;
      const stats = this.stat(candidate.ruleId);
      const open = this.openObligations(candidate.ruleId).find(
        obligation => obligation.dedupeKey === candidate.dedupeKey || (candidate.ruleId === "stuck-repair" && obligation.repoKey === candidate.repoKey),
      );
      if (open) {
        stats.suppressed++;
        this.trace({ kind: "suppressed", rule: candidate.ruleId, repo: candidate.repoKey, reason: "open_obligation" });
        continue;
      }
      const lastTurn = this.lastEmittedTurn.get(candidate.ruleId);
      if (lastTurn !== undefined && rule.cooldownTurns > 0 && this.turn - lastTurn <= rule.cooldownTurns) {
        stats.suppressed++;
        this.trace({ kind: "suppressed", rule: candidate.ruleId, repo: candidate.repoKey, reason: "cooldown" });
        continue;
      }
      const emitted = this.emittedCounts.get(candidate.ruleId) ?? 0;
      if (emitted >= rule.maxPerSession) {
        stats.suppressed++;
        this.trace({ kind: "suppressed", rule: candidate.ruleId, repo: candidate.repoKey, reason: "session_limit" });
        continue;
      }
      const arm = this.armFor(candidate.ruleId);
      const digest = shortDigest(candidate.text, 12);
      if (arm === "observe") {
        stats.proposed++;
        this.trace({
          kind: "proposed",
          rule: candidate.ruleId,
          repo: candidate.repoKey,
          reason: "observe",
          bytes: 0,
          arm,
          digest,
          text: recordText(candidate.text),
        });
        continue;
      }
      if (candidate.bytes > RULE_TURN_BUDGET_BYTES - this.turnBytes) {
        stats.suppressed++;
        this.budgetDropped++;
        this.trace({ kind: "suppressed", rule: candidate.ruleId, repo: candidate.repoKey, reason: "turn_budget" });
        continue;
      }
      this.lastEmittedTurn.set(candidate.ruleId, this.turn);
      this.emittedCounts.set(candidate.ruleId, emitted + 1);
      this.turnBytes += candidate.bytes;

      this.obligationSequence++;
      const obligationId = `${candidate.ruleId}-${this.obligationSequence}`;
      const obligation: Obligation = {
        id: obligationId,
        ruleId: candidate.ruleId,
        state: "open",
        repoKey: candidate.repoKey,
        dedupeKey: candidate.dedupeKey,
        gate: candidate.gate,
        arm,
        commands: [...candidate.commands],
        createdAtTurn: this.turn,
        ...(candidate.pathKey ? { pathKey: candidate.pathKey } : {}),
        ...(candidate.withinTurns !== undefined ? { deadlineTurn: this.turn + candidate.withinTurns } : {}),
      };
      this.obligations.set(obligationId, obligation);
      stats.delivered++;
      this.injectedBytes += candidate.bytes;
      this.injectedCount++;
      this.trace({
        kind: "delivered",
        rule: candidate.ruleId,
        repo: candidate.repoKey,
        bytes: candidate.bytes,
        arm,
        digest,
        obligation: obligationId,
        text: recordText(candidate.text),
      });
      injections.push({
        ruleId: candidate.ruleId,
        key: candidate.dedupeKey,
        priority: rule.priority,
        text: candidate.text,
        bytes: candidate.bytes,
        obligationId,
      });
    }

    if (injections.length) this.injectedTurns++;
    return injections;
  }

  beforeSettle(outcome: string): { block: boolean; message?: string } {
    if (outcome !== "completed" || !this.gateEnabled) return { block: false };
    const open = [...this.obligations.values()].filter(obligation => obligation.state === "open" && obligation.gate);
    if (!open.length) return { block: false };
    if (this.gateRefusals >= this.gateMax) {
      this.trace({ kind: "gate", rule: "verify-invalidated", reason: "session_limit" });
      return { block: false };
    }
    const material = open
      .map(obligation => `${obligation.id}:${obligation.repoKey}:${obligation.ruleId}:${[...obligation.commands].sort().join("|")}`)
      .sort()
      .join(";");
    const stateHash = shortDigest(material, 16);
    if (this.gateStates.has(stateHash)) {
      this.trace({ kind: "gate", rule: "verify-invalidated", reason: "unresolved_state_limit" });
      return { block: false };
    }
    const commands = cleanList(open.flatMap(obligation => obligation.commands));
    const message =
      commands.length > 0
        ? `[behavior-fix 完成门禁] 同一仓库此前已通过的验证因之后的明确改动而失效，且尚未重新通过：${commands.map(command => `\`${command}\``).join("、")}。请先重新运行并确认同一条验证命令通过，再结束任务；不要用其他验证或推测代替。`
        : "[behavior-fix 完成门禁] 仍有此前明确要求且尚未完成的验证事项；请先完成后再结束任务。";
    this.gateStates.set(stateHash, new Set(open.map(obligation => obligation.id)));
    this.gateRefusals++;
    this.gateBlocked = true;
    const text = recordText(message);
    this.lastGateMessage = text;
    this.trace({
      kind: "gate",
      rule: "verify-invalidated",
      reason: "refused",
      bytes: byteLength(message),
      digest: shortDigest(message, 12),
      text,
      ...(open[0]?.arm ? { arm: open[0].arm } : {}),
    });
    return { block: true, message };
  }

  hasActivity() {
    return this.traceLog.length > 0 || this.traceOmitted > 0 || this.gateRefusals > 0 || this.injectedCount > 0 ||
      [...this.stats.values()].some(rule => rule.triggers > 0 || rule.delivered > 0 || rule.proposed > 0 || rule.suppressed > 0 || rule.resolved > 0 || rule.unresolved > 0);
  }

  serialize(extra: { judge?: { calls: number; tokens: number; costUsd?: number } } = {}): RunRecord {
    const obligations = [...this.obligations.values()].map(obligation => {
      if (obligation.state === "open") {
        const reason = obligation.deadlineTurn !== undefined && this.turn > obligation.deadlineTurn ? "deadline" : "open_at_finish";
        this.markUnresolved(obligation, reason);
      }
      return { id: obligation.id, rule: obligation.ruleId, state: obligation.state as "resolved" | "unresolved", gate: obligation.gate, ...(obligation.arm ? { arm: obligation.arm } : {}) };
    });
    const repos = [...this.repositories.values()];
    return {
      version: 1,
      timestamp: Date.now(),
      mode: this.mode,
      session: this.sessionHash,
      ...(this.abSeed ? { ab: { seedHash: shortDigest(this.abSeed, 12), arms: Object.fromEntries(this.arms) } } : {}),
      turns: this.turn,
      operations: this.operations,
      repositories: {
        count: repos.length,
        git: repos.filter(kind => kind === "git").length,
        nonGit: repos.filter(kind => kind === "non-git").length,
      },
      rules: RULES.map(rule => ({ ...this.stat(rule.id) })),
      trace: [...this.traceLog],
      obligations,
      gate: {
        enabled: this.gateEnabled,
        max: this.gateMax,
        refusals: this.gateRefusals,
        blocked: this.gateBlocked,
        ...(this.lastGateMessage ? { lastMessage: this.lastGateMessage } : {}),
      },
      injection: { turns: this.injectedTurns, delivered: this.injectedCount, bytes: this.injectedBytes, dropped: this.budgetDropped },
      ...(extra.judge ? { judge: extra.judge } : {}),
    };
  }
}

export function formatRuleStatus(record?: RunRecord) {
  if (!record) return "规则记录：暂无";
  const rules = record.rules.reduce(
    (total, rule) => ({
      triggers: total.triggers + rule.triggers,
      delivered: total.delivered + rule.delivered,
      proposed: total.proposed + rule.proposed,
      suppressed: total.suppressed + rule.suppressed,
    }),
    { triggers: 0, delivered: 0, proposed: 0, suppressed: 0 },
  );
  const gate = record.gate.enabled ? `${record.gate.refusals} 次` : "已关闭";
  const ab = record.ab ? `，A/B 种子 ${record.ab.seedHash}` : "";
  const judge = record.judge
    ? `；外评 ${record.judge.calls} 次/${record.judge.tokens} tokens${record.judge.costUsd !== undefined ? `（成本 ${record.judge.costUsd.toFixed(4)}）` : ""}`
    : "";
  return `规则记录（${record.mode}${ab}）：触发 ${rules.triggers} 次，投递 ${rules.delivered} 条/${record.injection.bytes} 字节（拟投递 ${rules.proposed} 条，抑制 ${rules.suppressed} 条），门禁拒绝 ${gate}；仓库 ${record.repositories.count}（Git ${record.repositories.git}/非 Git ${record.repositories.nonGit}）${judge}`;
}
