import { createHash } from "node:crypto";
import { PROGRESS_AFTER, ProgressTracker } from "./progress-gate.ts";
import type { Identity, ReviewRecord } from "./judge.ts";

type Assistant = {
  content: readonly { type: string; text?: string }[];
  stopReason?: string;
  usage?: { totalTokens?: number };
};
type ToolStart = { toolCallId: string; toolName: string; args: unknown; parentToolCallId?: string };
type ToolEnd = { toolCallId: string; toolName: string; isError: boolean; durationMs?: number; parentToolCallId?: string };
type Pending = { parent?: string; hasExecutedChild?: boolean; signature: string };

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value) ?? "").digest("hex");

export class Observer {
  readonly progress = new ProgressTracker();
  readonly identity: Identity;
  private readonly startTime = Date.now();
  private readonly pending = new Map<string, Pending>();
  private attempted = 0;
  private executed = 0;
  private notExecuted = 0;
  private errors = 0;
  private effectiveExecuted = 0;
  private visibleUpdates = 0;
  private tokens = 0;

  constructor(identity: Identity) {
    this.identity = identity;
  }

  userMessage() {
    this.progress.reset();
  }

  assistant(message: Assistant) {
    const visible = message.content.some(block => block.type === "text" && (block.text ?? "").trim());
    if (visible) {
      this.progress.reset();
      this.visibleUpdates++;
    }
    this.tokens += message.usage?.totalTokens ?? 0;
  }

  toolStart(event: ToolStart) {
    this.attempted++;
    this.pending.set(event.toolCallId, {
      ...(event.parentToolCallId ? { parent: event.parentToolCallId } : {}),
      signature: digest({ tool: event.toolName, args: event.args }),
    });
  }

  toolEnd(event: ToolEnd): string | undefined {
    const info = this.pending.get(event.toolCallId);
    if (!info) return;
    this.pending.delete(event.toolCallId);
    if (event.durationMs === undefined) {
      this.notExecuted++;
      return;
    }
    this.executed++;
    if (event.isError) this.errors++;
    if (info.parent) {
      const parent = this.pending.get(info.parent);
      if (parent) parent.hasExecutedChild = true;
    } else {
      this.progress.recordTool();
    }
    // Count real operations once, not both the codemode container and its children.
    const countedOperation = !info.hasExecutedChild;
    if (!countedOperation) return;
    this.effectiveExecuted++;
    return info.signature;
  }

  get actualOperations() {
    return this.effectiveExecuted;
  }

  finish(aborted: boolean, errored = false): ReviewRecord {
    const outcome = aborted ? "aborted" : errored ? "error" : "completed";
    return {
      version: 1,
      identity: this.identity,
      timestamp: Date.now(),
      outcome,
      operations: this.effectiveExecuted,
      metrics: {
        attempted: this.attempted,
        executed: this.executed,
        notExecuted: this.notExecuted,
        errors: this.errors,
        visibleUpdates: this.visibleUpdates,
        maxGap: this.progress.maxGap,
        durationMs: Date.now() - this.startTime,
        tokens: this.tokens,
      },
    };
  }
}

export { PROGRESS_AFTER };
