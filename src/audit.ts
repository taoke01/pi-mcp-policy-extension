import type { AuditEntryData, AuditEventType, ResolvedTarget } from "./types.ts";

export const AUDIT_ENTRY_TYPE = "mcp-policy-audit";

/** Fields permitted in audit entries. Raw tool arguments, commands, and MCP payloads are excluded. */
export interface AuditFields {
  configPath?: string;
  ruleCount?: number;
  errors?: readonly { path: string; ruleId?: string; message: string }[];
  ruleId?: string;
  toolName?: string;
  originalToolName?: string;
  toolCallId?: string;
  originalToolCallId?: string;
  replacementToolCallId?: string;
  inputFingerprint?: string;
  allowedTargets?: readonly Pick<ResolvedTarget, "server" | "tool" | "runtimeToolName">[];
  stage?: string;
  errorSummary?: string;
  reason?: string;
  outcome?: string;
  clearedCount?: number;
}

export interface AuditSink {
  appendEntry(customType: string, data?: unknown): void;
}

const ALLOWED_KEYS: readonly (keyof AuditFields)[] = [
  "configPath",
  "ruleCount",
  "errors",
  "ruleId",
  "toolName",
  "originalToolName",
  "toolCallId",
  "originalToolCallId",
  "replacementToolCallId",
  "inputFingerprint",
  "allowedTargets",
  "stage",
  "errorSummary",
  "reason",
  "outcome",
  "clearedCount",
];

const MAX_ERROR_SUMMARY_LENGTH = 300;

/** Keep error summaries short and single-purpose (no full MCP responses or file contents). */
export function summarizeError(text: string, maxLength = MAX_ERROR_SUMMARY_LENGTH): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLength) return compact;
  return `${compact.slice(0, maxLength - 1)}…`;
}

/**
 * Records privacy-preserving policy decisions as Pi session entries (`mcp-policy-audit`).
 * Never throws and never records raw tool arguments, shell commands, or MCP result bodies.
 */
export class AuditRecorder {
  private readonly sink: AuditSink;
  private readonly now: () => Date;
  private readonly maxRecent: number;
  private readonly recent: AuditEntryData[] = [];

  constructor(sink: AuditSink, options: { now?: () => Date; maxRecent?: number } = {}) {
    this.sink = sink;
    this.now = options.now ?? (() => new Date());
    this.maxRecent = options.maxRecent ?? 50;
  }

  record(event: AuditEventType, fields: AuditFields = {}): AuditEntryData {
    const data: Record<string, unknown> = {
      event,
      timestamp: this.now().toISOString(),
    };
    for (const key of ALLOWED_KEYS) {
      if (fields[key] !== undefined) {
        data[key] = fields[key];
      }
    }
    const entry = Object.freeze(data) as AuditEntryData;
    this.recent.push(entry);
    if (this.recent.length > this.maxRecent) {
      this.recent.splice(0, this.recent.length - this.maxRecent);
    }
    try {
      this.sink.appendEntry(AUDIT_ENTRY_TYPE, entry);
    } catch {
      // Auditing must never interfere with tool execution or session teardown.
    }
    return entry;
  }

  getRecent(limit = 10): readonly AuditEntryData[] {
    return this.recent.slice(-limit);
  }
}
