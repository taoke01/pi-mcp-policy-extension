/**
 * Shared types for pi-mcp-policy-extension.
 *
 * This module is type-only at runtime so pure modules (rule engine, schema,
 * state, executor) stay independent from the Pi host package.
 */

export type RunMode = "tui" | "rpc" | "json" | "print";

/** Unified, side-effect-free matching context built from a `tool_call` event. */
export interface MatchContext {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  mode: RunMode;
  parentToolCallId?: string;
}

export type LogicalOperator = "AND" | "OR" | "NOT";
export type LeafOperator = "equals";
export type FailureStrategy = "stop_and_ask_user";

export interface ToolNameLeaf {
  readonly kind: "leaf";
  readonly type: "tool_name";
  readonly operator: "equals";
  readonly value: string;
}

export interface ArgumentsRegexLeaf {
  readonly kind: "leaf";
  readonly type: "arguments_regex";
  /** Optional top-level argument key. When omitted, the whole input JSON is matched. */
  readonly field?: string;
  readonly pattern: string;
  /** Precompiled at config load time. Never constructed per tool call. */
  readonly regex: RegExp;
}

export type LeafCondition = ToolNameLeaf | ArgumentsRegexLeaf;

export interface CompositeCondition {
  readonly kind: "composite";
  readonly operator: LogicalOperator;
  readonly children: readonly ConditionNode[];
}

export type ConditionNode = LeafCondition | CompositeCondition;

export interface AllowOnlyAction {
  readonly type: "allow_only";
  readonly mcpServers: readonly string[];
  readonly tools: readonly string[];
}

export interface OnFailureAction {
  readonly type: "on_failure";
  readonly strategy: FailureStrategy;
}

/** Validated, immutable rule with precompiled regular expressions. */
export interface CompiledRule {
  readonly id: string;
  readonly desc: string;
  /** MVP requires the root condition to be a composite node (AND / OR / NOT). */
  readonly conditions: CompositeCondition;
  readonly allowOnly: AllowOnlyAction;
  readonly onFailure: OnFailureAction;
}

export interface ConfigIssue {
  /** YAML path, e.g. `match-rule.java-dependency-jar-read.conditions.children[0]`. */
  readonly path: string;
  readonly ruleId?: string;
  readonly message: string;
}

export type PolicySnapshot =
  | {
      readonly status: "disabled";
      readonly configPath: string;
      readonly loadedAt: number;
      readonly rules: readonly [];
      readonly errors: readonly [];
    }
  | {
      readonly status: "valid";
      readonly configPath: string;
      readonly loadedAt: number;
      readonly rules: readonly CompiledRule[];
      readonly errors: readonly [];
    }
  | {
      readonly status: "invalid";
      readonly configPath: string;
      readonly loadedAt: number;
      readonly rules: readonly [];
      readonly errors: readonly ConfigIssue[];
    };

/** A configured target that is registered in Pi and directly callable by the model right now. */
export interface ResolvedTarget {
  readonly server: string;
  readonly tool: string;
  readonly runtimeToolName: string;
  readonly exposure: string;
  readonly active: boolean;
}

/** A registered tool that exists in Pi but is not directly callable by the model right now. */
export interface IndirectTarget {
  readonly server: string;
  readonly tool: string;
  readonly runtimeToolName: string;
  readonly exposure: string;
  readonly active: boolean;
  readonly reason: string;
}

export interface UnavailableTarget {
  readonly server?: string;
  readonly tool?: string;
  readonly reason: string;
}

export interface ResolveResult {
  /** Verified, directly callable targets. Only these are shown as callable in block reasons. */
  readonly available: readonly ResolvedTarget[];
  /** Registered but not directly exposed/active (e.g. codemode / deferred / inactive direct). */
  readonly indirect: readonly IndirectTarget[];
  /** Configured targets that could not be resolved to any registered tool. */
  readonly unavailable: readonly UnavailableTarget[];
}

/** Minimal short-lived state linking a blocked call to its replacement MCP call. */
export interface PendingPolicy {
  readonly ruleId: string;
  readonly ruleDesc: string;
  readonly originalToolCallId: string;
  readonly originalToolName: string;
  readonly inputFingerprint: string;
  readonly allowedRuntimeTools: readonly string[];
  readonly targets: readonly ResolvedTarget[];
  readonly failureStrategy: FailureStrategy;
  replacementToolCallId?: string;
  replacementToolName?: string;
  status: "awaiting_replacement" | "executing_replacement";
  readonly createdAt: number;
  updatedAt: number;
}

export type AuditEventType =
  | "config_loaded"
  | "config_invalid"
  | "rule_matched"
  | "call_blocked"
  | "replacement_started"
  | "replacement_succeeded"
  | "replacement_failed"
  | "policy_cleared";

export interface AuditEntryData {
  readonly event: AuditEventType;
  readonly timestamp: string;
  readonly [key: string]: unknown;
}

export type FailureStage = "routing" | "execution";

export interface FailureDetails {
  readonly stage: FailureStage;
  readonly ruleId: string;
  readonly ruleDesc: string;
  readonly originalToolName: string;
  readonly targetSummary: string;
  readonly errorSummary: string;
}
