import { createHash } from "node:crypto";
import type { CompiledRule, PendingPolicy, ResolvedTarget } from "./types.ts";

export type PolicyClearReason =
  | "expired"
  | "agent_end"
  | "agent_settled"
  | "session_start"
  | "session_shutdown"
  | "manual"
  | "config_reloaded";

export interface PolicyStateOptions {
  /** Max time to wait for the agent's replacement call before pruning (default 120s). */
  awaitingTtlMs?: number;
  /** Max time to wait for an executing replacement's `tool_result` (default 300s). */
  executingTtlMs?: number;
  now?: () => number;
  onClear?: (pending: PendingPolicy, reason: PolicyClearReason) => void;
}

function stableSerialize(value: unknown, seen: WeakSet<object>): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return JSON.stringify(String(value));
    const json = JSON.stringify(value);
    return json === undefined ? JSON.stringify(String(value)) : json;
  }
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableSerialize(item, seen)).join(",")}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts = keys.map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key], seen)}`);
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

/** Irreversible, key-order-independent fingerprint of tool arguments (never stores raw params). */
export function fingerprintInput(input: Record<string, unknown>): string {
  const serialized = stableSerialize(input ?? {}, new WeakSet());
  return createHash("sha256").update(serialized, "utf8").digest("hex").slice(0, 16);
}

/**
 * In-memory, short-lived association between a blocked call and its replacement MCP call.
 * Entries are strictly correlated by `toolCallId` and never persisted across sessions.
 */
export class PolicyStateManager {
  private readonly awaitingTtlMs: number;
  private readonly executingTtlMs: number;
  private readonly now: () => number;
  private readonly onClear?: (pending: PendingPolicy, reason: PolicyClearReason) => void;
  private readonly entries = new Map<string, PendingPolicy>();

  constructor(options: PolicyStateOptions = {}) {
    this.awaitingTtlMs = options.awaitingTtlMs ?? 120_000;
    this.executingTtlMs = options.executingTtlMs ?? 300_000;
    this.now = options.now ?? Date.now;
    this.onClear = options.onClear;
  }

  size(): number {
    return this.entries.size;
  }

  list(): readonly PendingPolicy[] {
    return [...this.entries.values()];
  }

  /** Lazily prune expired entries (no background timers, safe for `/reload`). */
  pruneExpired(): number {
    const now = this.now();
    let pruned = 0;
    for (const [key, entry] of this.entries) {
      const ttl = entry.status === "awaiting_replacement" ? this.awaitingTtlMs : this.executingTtlMs;
      if (now - entry.updatedAt > ttl) {
        this.entries.delete(key);
        pruned++;
        this.onClear?.(entry, "expired");
      }
    }
    return pruned;
  }

  createPending(params: {
    rule: CompiledRule;
    toolCallId: string;
    toolName: string;
    input: Record<string, unknown>;
    targets: readonly ResolvedTarget[];
  }): PendingPolicy {
    this.pruneExpired();
    const now = this.now();
    const pending: PendingPolicy = {
      ruleId: params.rule.id,
      ruleDesc: params.rule.desc,
      originalToolCallId: params.toolCallId,
      originalToolName: params.toolName,
      inputFingerprint: fingerprintInput(params.input),
      allowedRuntimeTools: [...new Set(params.targets.map((t) => t.runtimeToolName))],
      targets: [...params.targets],
      failureStrategy: params.rule.onFailure.strategy,
      status: "awaiting_replacement",
      createdAt: now,
      updatedAt: now,
    };
    this.entries.set(params.toolCallId, pending);
    return pending;
  }

  /**
   * If `toolName` is an allowed replacement for an `awaiting_replacement` policy,
   * bind this `toolCallId` (FIFO when several calls were blocked in parallel) and allow it.
   */
  bindReplacement(toolCallId: string, toolName: string): PendingPolicy | undefined {
    this.pruneExpired();
    if (this.entries.size === 0) return undefined;

    let oldest: PendingPolicy | undefined;
    for (const entry of this.entries.values()) {
      if (entry.status !== "awaiting_replacement") continue;
      if (!entry.allowedRuntimeTools.includes(toolName)) continue;
      if (!oldest || entry.createdAt < oldest.createdAt) oldest = entry;
    }
    if (!oldest) return undefined;

    oldest.replacementToolCallId = toolCallId;
    oldest.replacementToolName = toolName;
    oldest.status = "executing_replacement";
    oldest.updatedAt = this.now();
    return oldest;
  }

  /** Remove and return the pending policy bound to this replacement `toolCallId`, if any. */
  takeReplacementResult(toolCallId: string): PendingPolicy | undefined {
    for (const [key, entry] of this.entries) {
      if (entry.replacementToolCallId === toolCallId) {
        this.entries.delete(key);
        return entry;
      }
    }
    return undefined;
  }

  clearAll(reason: PolicyClearReason): number {
    const count = this.entries.size;
    if (count === 0) return 0;
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) {
      this.onClear?.(entry, reason);
    }
    return count;
  }
}
