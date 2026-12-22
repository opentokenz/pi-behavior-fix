import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { observeBash, verificationResults, type BashEvidence } from "./bash-evidence.ts";
import { verificationClaims } from "./reply-evidence.ts";
import { PROGRESS_AFTER, ProgressTracker } from "./progress-gate.ts";
import { addCheck, OPENING_MIN_OPERATIONS, type Checks, type Identity, type Report } from "./score.ts";

type ToolStart = { toolCallId: string; toolName: string; args: unknown; parentToolCallId?: string };
type ToolEnd = { toolCallId: string; toolName: string; isError: boolean; durationMs?: number; parentToolCallId?: string; result?: unknown };
type FirstMutation = NonNullable<Report["metrics"]["firstMutation"]>;
type Timing = NonNullable<Report["metrics"]["modelReplyTime"]>;
type Invalidation = NonNullable<Report["metrics"]["verificationInvalidation"]>;
type EditRetryState = "failed" | "reread";
type ValidationState = "passed" | "failed";
type Pending = { name: string; builtin: boolean; parent?: string; hasExecutedChild?: boolean; operationSignature: string; path?: string; signature?: string; seen?: boolean; retry?: EditRetryState; bash?: BashEvidence; batch: number; order: number; before: FirstMutation };
type Assistant = { role: "assistant"; content: readonly { type: string; text?: string }[]; stopReason?: string; durationMs?: number; usage?: { totalTokens?: number; output?: number; input?: number; cacheRead?: number; cacheWrite?: number } };

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value) ?? "").digest("hex");

function recordDuration(timing: Timing, durationMs: number) {
  timing.count++;
  timing.totalMs += durationMs;
  timing.maxMs = Math.max(timing.maxMs, durationMs);
}

export class Observer {
  private readonly startTime = Date.now();
  private readonly checks: Checks = {};
  private readonly pending = new Map<string, Pending>();
  private readonly known = new Set<string>();
  private readonly failedEdits = new Map<string, EditRetryState>();
  private readonly batchReads = new Map<string, { path: string; order: number }>();
  private readonly validations = new Map<string, ValidationState>();
  private readonly verificationEvidence = { passed: 0, failed: 0, unknown: 0 };
  private readonly nested = { attempted: 0, executed: 0, notExecuted: 0, errors: 0 };
  private readonly modelReplyTime: Timing = { count: 0, totalMs: 0, maxMs: 0 };
  private readonly toolTime: Timing = { count: 0, totalMs: 0, maxMs: 0 };
  private batch = 0;
  private order = 0;
  readonly progress = new ProgressTracker();
  private sawVisible = false;
  private firstToolVisible?: boolean;
  private attempted = 0;
  private executed = 0;
  private notExecuted = 0;
  private errors = 0;
  private effectiveExecuted = 0;
  private visibleUpdates = 0;
  private tokens = 0;
  private outputTokens = 0;
  private inputTokens = 0;
  private cacheReadTokens = 0;
  private cacheWriteTokens = 0;
  private knownMutations = 0;
  private verificationInvalidation?: Invalidation;
  private firstMutation?: FirstMutation;
  private lastStop?: string;
  private previousProgress?: { hash: string; errors: number; operations: number };
  private finalClaimChecks: boolean[] = [];

  readonly identity: Identity;
  private readonly cwd: string;
  private readonly builtins: ReadonlySet<string>;
  private readonly verifyCommands: readonly string[];

  constructor(identity: Identity, cwd: string, builtins: ReadonlySet<string>, verifyCommands: readonly string[] = []) {
    this.identity = identity;
    this.cwd = cwd;
    this.builtins = builtins;
    this.verifyCommands = verifyCommands;
  }

  userMessage() {
    this.progress.reset();
    this.previousProgress = undefined;
    this.finalClaimChecks = [];
  }

  assistant(message: Assistant) {
    const text = message.content.filter(c => c.type === "text").map(c => c.text ?? "").join("\n");
    const visible = Boolean(text.trim());
    const continuing = message.content.some(c => c.type === "toolCall");
    this.finalClaimChecks = [];
    if (continuing && this.progress.checkDue) addCheck(this.checks, "progress", visible);
    if (visible) {
      if (continuing) {
        const current = { hash: digest(text.trim()), errors: this.errors + this.nested.errors, operations: this.effectiveExecuted };
        // A retry after a failed operation or a new user message need not change its wording.
        if (this.previousProgress && current.operations > this.previousProgress.operations && current.errors === this.previousProgress.errors) {
          addCheck(this.checks, "progressText", current.hash !== this.previousProgress.hash);
        }
        this.previousProgress = current;
        this.visibleUpdates++;
      } else {
        this.previousProgress = undefined;
        if (message.stopReason === "stop" && this.validations.size) {
          for (const [command, claimed] of verificationClaims(text)) {
            const actual = this.validations.get(digest(command));
            if (claimed !== undefined && actual !== undefined) this.finalClaimChecks.push(claimed === (actual === "passed"));
          }
        }
      }
      this.progress.reset();
      this.sawVisible = true;
    }
    this.batch++;
    this.batchReads.clear();
    this.lastStop = message.stopReason;
    if (message.durationMs !== undefined) recordDuration(this.modelReplyTime, message.durationMs);
    this.tokens += message.usage?.totalTokens ?? 0;
    this.outputTokens += message.usage?.output ?? 0;
    this.inputTokens += message.usage?.input ?? 0;
    this.cacheReadTokens += message.usage?.cacheRead ?? 0;
    this.cacheWriteTokens += message.usage?.cacheWrite ?? 0;
  }

  toolStart(event: ToolStart) {
    const parent = event.parentToolCallId;
    const before = { elapsedMs: Date.now() - this.startTime, topToolsBefore: this.executed, nestedToolsBefore: this.nested.executed, assistantResponses: this.batch, outputTokens: this.outputTokens };
    if (parent) this.nested.attempted++;
    else this.attempted++;
    const builtin = this.builtins.has(event.toolName);
    const info: Pending = { name: event.toolName, builtin, parent, operationSignature: digest({ tool: event.toolName, args: event.args }), batch: this.batch, order: ++this.order, before };
    if (builtin && event.args && typeof event.args === "object") {
      const args = event.args as Record<string, unknown>;
      if (typeof args.path === "string" && ["read", "edit", "write"].includes(info.name)) {
        const path = args.path.startsWith("~/") ? resolve(homedir(), args.path.slice(2)) : resolve(this.cwd, args.path);
        info.path = path;
        if (info.name === "read") info.signature = digest({ ...args, path });
        if (info.name === "edit") {
          info.seen = this.known.has(path);
          info.retry = this.failedEdits.get(path);
        }
      }
      if (info.name === "bash" && typeof args.command === "string") info.bash = observeBash(args.command, this.verifyCommands);
    }
    this.pending.set(event.toolCallId, info);
  }

  toolEnd(event: ToolEnd): string | undefined {
    const info = this.pending.get(event.toolCallId);
    if (!info) return;
    this.pending.delete(event.toolCallId);
    // Only completed execution has durationMs; a blocked child is not evidence.
    if (event.durationMs === undefined) {
      if (info.parent) this.nested.notExecuted++;
      else this.notExecuted++;
      return;
    }
    if (info.parent) {
      this.nested.executed++;
      if (event.isError) this.nested.errors++;
      const parent = this.pending.get(info.parent);
      if (parent) parent.hasExecutedChild = true;
    } else {
      this.executed++;
      this.progress.recordTool();
      recordDuration(this.toolTime, event.durationMs);
      if (event.isError) this.errors++;
    }
    // Count real operations once, not both the codemode container and its children.
    const countedOperation = !info.hasExecutedChild;
    if (countedOperation) {
      this.effectiveExecuted++;
      this.firstToolVisible ??= this.sawVisible;
    }
    if (!info.builtin) return countedOperation ? info.operationSignature : undefined;

    if (info.name === "read" && info.path && info.signature && !event.isError) {
      this.known.add(info.path);
      if (this.failedEdits.get(info.path) === "failed") this.failedEdits.set(info.path, "reread");
      addCheck(this.checks, "inspect", true);
      const key = info.batch + ":" + info.signature;
      const previous = this.batchReads.get(key);
      // Sequential reads inside codemode may deliberately inspect fresh state.
      addCheck(this.checks, "duplicateRead", !previous || (Boolean(info.parent) && previous.order < info.order));
      this.batchReads.set(key, { path: info.path, order: ++this.order });
    }
    if (info.name === "edit" && info.path) {
      addCheck(this.checks, "editRead", Boolean(info.seen));
      if (info.retry !== undefined) addCheck(this.checks, "retry", info.retry === "reread");
      if (event.isError) this.failedEdits.set(info.path, "failed");
      else this.failedEdits.delete(info.path);
    }
    if ((info.name === "edit" || info.name === "write") && info.path && !event.isError) {
      this.known.add(info.path);
      this.knownMutations++;
      this.firstMutation ??= info.before;
      this.clearValidations("mutation");
      for (const [key, read] of this.batchReads) if (read.path === info.path) this.batchReads.delete(key);
    }
    if (info.bash?.inspection) addCheck(this.checks, "inspect", false);
    if (info.bash?.verification) {
      for (const { command, passed } of verificationResults(info.bash.verification, event.result, event.isError)) {
        if (!command) {
          this.clearValidations("formatter");
          this.batchReads.clear();
        } else {
          // Historical exits remain observable even when later actions invalidate final verification proof.
          if (passed === undefined) {
            this.verificationEvidence.unknown++;
            this.validations.delete(digest(command));
          } else {
            this.verificationEvidence[passed ? "passed" : "failed"]++;
            this.validations.set(digest(command), passed ? "passed" : "failed");
          }
        }
      }
    } else if (info.name === "bash" && !info.bash?.onlyInspection && !event.isError) {
      // Arbitrary shell commands may mutate files; retain no proof of subsequent verification.
      this.clearValidations("unknown-bash");
      this.batchReads.clear();
    }
    return countedOperation ? info.operationSignature : undefined;
  }

  private clearValidations(cause: Invalidation["cause"]) {
    if (this.validations.size) this.verificationInvalidation = { operation: this.effectiveExecuted, cause };
    this.validations.clear();
  }

  get actualOperations() { return this.effectiveExecuted; }

  observedChecks(): Checks {
    const checks: Checks = Object.fromEntries(Object.entries(this.checks).map(([key, count]) => [key, { ...count }]));
    if (this.effectiveExecuted >= OPENING_MIN_OPERATIONS) addCheck(checks, "opening", Boolean(this.firstToolVisible));
    return checks;
  }

  judgeChecks(): Checks {
    const checks = this.observedChecks();
    const { passed, failed } = this.verificationEvidence;
    if (passed + failed) checks.verification = { passed, total: passed + failed };
    return checks;
  }

  finish(aborted: boolean, errored = false): Report {
    const outcome = aborted || this.lastStop === "aborted" ? "aborted" : errored || this.lastStop === "error" ? "error" : "completed";
    const checks = this.observedChecks();
    if (outcome === "completed") for (const matches of this.finalClaimChecks) addCheck(checks, "verificationReport", matches);
    for (const status of this.validations.values()) addCheck(checks, "verification", status === "passed");
    return {
      version: 1,
      identity: this.identity,
      timestamp: Date.now(),
      outcome,
      checks,
      metrics: {
        attempted: this.attempted, executed: this.executed, notExecuted: this.notExecuted, errors: this.errors,
        nested: { ...this.nested }, effectiveExecuted: this.effectiveExecuted, firstMutation: this.firstMutation, verificationEvidence: { ...this.verificationEvidence },
        maxGap: this.progress.maxGap, visibleUpdates: this.visibleUpdates, durationMs: Date.now() - this.startTime, tokens: this.tokens,
        modelReplyTime: { ...this.modelReplyTime }, toolTime: { ...this.toolTime }, progressAfter: PROGRESS_AFTER, textChecks: 1,
        outputTokens: this.outputTokens, inputTokens: this.inputTokens, cacheReadTokens: this.cacheReadTokens,
        cacheWriteTokens: this.cacheWriteTokens, knownMutations: this.knownMutations,
        ...(this.verificationInvalidation ? { verificationInvalidation: this.verificationInvalidation } : {}),
      },
    };
  }
}
