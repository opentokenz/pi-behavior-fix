import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { addCheck, type Checks, type Identity, type Report } from "./score.ts";

type ToolStart = { toolCallId: string; toolName: string; args: unknown; parentToolCallId?: string };
type ToolEnd = { toolCallId: string; toolName: string; isError: boolean; durationMs?: number; parentToolCallId?: string };
type Pending = { name: string; builtin: boolean; path?: string; signature?: string; seen?: boolean; retry?: boolean; verification?: boolean; simpleCat?: boolean; batch: number };
type Assistant = { role: "assistant"; content: readonly { type: string; text?: string }[]; stopReason?: string; usage?: { totalTokens?: number; output?: number } };

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value) ?? "").digest("hex");
const isSimpleCat = (command: string) => /^\s*cat\s+(?:--\s+)?(?:[^\s"'|&;<>`$()\\-][^\s"'|&;<>`$()\\]*|"[^"$`]+"|'[^']+')\s*$/.test(command);
const isVerification = (command: string) => !/[|&;<>`$\n]/.test(command) && /^(?:npm\s+(?:run\s+)?(?:test|typecheck|lint|build)(?::[\w-]+)?|(?:pnpm|yarn)\s+(?:run\s+)?(?:test|typecheck|lint|build)(?::[\w-]+)?|node\s+--test|cargo\s+(?:test|check|clippy)|go\s+test|(?:python3?\s+-m\s+)?pytest|tsc\s+--noEmit|make\s+(?:test|check))(?:\s|$)/.test(command.trim());

export class Observer {
  private readonly startTime = Date.now();
  private readonly checks: Checks = {};
  private readonly pending = new Map<string, Pending>();
  private readonly known = new Set<string>();
  private readonly failedEdits = new Map<string, { signature: string; reread: boolean }>();
  private readonly batchReads = new Set<string>();
  private readonly validations = new Map<string, boolean>();
  private batch = 0;
  private gap = 0;
  private maxGap = 0;
  private sawVisible = false;
  private firstToolVisible?: boolean;
  private attempted = 0;
  private executed = 0;
  private notExecuted = 0;
  private errors = 0;
  private visibleUpdates = 0;
  private tokens = 0;
  private outputTokens = 0;
  private knownMutations = 0;
  private lastStop?: string;

  readonly identity: Identity;
  private readonly cwd: string;
  private readonly builtins: ReadonlySet<string>;

  constructor(identity: Identity, cwd: string, builtins: ReadonlySet<string>) {
    this.identity = identity;
    this.cwd = cwd;
    this.builtins = builtins;
  }

  assistant(message: Assistant) {
    const visible = message.content.some(c => c.type === "text" && c.text?.trim());
    const continuing = message.content.some(c => c.type === "toolCall");
    if (continuing && this.gap >= 5) addCheck(this.checks, "progress", visible);
    if (visible) {
      this.gap = 0;
      this.sawVisible = true;
      if (continuing) this.visibleUpdates++;
    }
    this.batch++;
    this.batchReads.clear();
    this.lastStop = message.stopReason;
    this.tokens += message.usage?.totalTokens ?? 0;
    this.outputTokens += message.usage?.output ?? 0;
  }

  toolStart(event: ToolStart) {
    if (event.parentToolCallId) return;
    this.attempted++;
    const builtin = this.builtins.has(event.toolName);
    const info: Pending = { name: event.toolName, builtin, batch: this.batch };
    if (builtin && event.args && typeof event.args === "object") {
      const args = event.args as Record<string, unknown>;
      if (typeof args.path === "string" && ["read", "edit", "write"].includes(info.name)) {
        const path = args.path.startsWith("~/") ? resolve(homedir(), args.path.slice(2)) : resolve(this.cwd, args.path);
        info.path = path;
        info.signature = digest({ ...args, path });
        if (info.name === "edit") {
          info.seen = this.known.has(path);
          const failed = this.failedEdits.get(path);
          if (failed?.signature === info.signature) info.retry = failed.reread;
        }
      }
      if (info.name === "bash" && typeof args.command === "string") {
        info.simpleCat = isSimpleCat(args.command);
        info.verification = isVerification(args.command);
        if (info.verification) info.signature = digest(args.command.trim());
      }
    }
    this.pending.set(event.toolCallId, info);
  }

  toolEnd(event: ToolEnd) {
    if (event.parentToolCallId) return;
    const info = this.pending.get(event.toolCallId);
    if (!info) return;
    this.pending.delete(event.toolCallId);
    // Pi exposes durationMs only for actual execution, not blocked/invalid calls.
    if (event.durationMs === undefined) { this.notExecuted++; return; }
    this.executed++;
    this.firstToolVisible ??= this.sawVisible;
    this.maxGap = Math.max(this.maxGap, ++this.gap);
    if (event.isError) this.errors++;
    if (!info.builtin) return;

    if (info.name === "read" && info.path && info.signature && !event.isError) {
      this.known.add(info.path);
      const failed = this.failedEdits.get(info.path);
      if (failed) failed.reread = true;
      addCheck(this.checks, "inspect", true);
      const key = `${info.batch}:${info.signature}`;
      addCheck(this.checks, "duplicateRead", !this.batchReads.has(key));
      this.batchReads.add(key);
    }
    if (info.name === "edit" && info.path && info.signature) {
      addCheck(this.checks, "editRead", Boolean(info.seen));
      if (info.retry !== undefined) addCheck(this.checks, "retry", info.retry);
      if (event.isError) this.failedEdits.set(info.path, { signature: info.signature, reread: false });
      else this.failedEdits.delete(info.path);
    }
    if ((info.name === "edit" || info.name === "write") && info.path && !event.isError) {
      this.known.add(info.path);
      this.knownMutations++;
      this.validations.clear();
    }
    if (info.simpleCat) addCheck(this.checks, "inspect", false);
    if (info.verification && info.signature) this.validations.set(info.signature, !event.isError);
    else if (info.name === "bash" && !info.simpleCat && !event.isError) {
      // Arbitrary shell commands may mutate files; retain no proof of subsequent verification.
      this.validations.clear();
    }
  }

  finish(aborted: boolean, errored = false): Report {
    const checks: Checks = Object.fromEntries(Object.entries(this.checks).map(([key, count]) => [key, { ...count }]));
    if (this.executed >= 5) addCheck(checks, "opening", Boolean(this.firstToolVisible));
    for (const success of this.validations.values()) addCheck(checks, "verification", success);
    return {
      version: 1,
      identity: this.identity,
      timestamp: Date.now(),
      outcome: aborted || this.lastStop === "aborted" ? "aborted" : errored || this.lastStop === "error" ? "error" : "completed",
      checks,
      metrics: { attempted: this.attempted, executed: this.executed, notExecuted: this.notExecuted, errors: this.errors, maxGap: this.maxGap, visibleUpdates: this.visibleUpdates, durationMs: Date.now() - this.startTime, tokens: this.tokens, outputTokens: this.outputTokens, knownMutations: this.knownMutations },
    };
  }
}
