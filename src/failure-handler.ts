import type { AuditRecorder } from "./audit.ts";
import { summarizeError } from "./audit.ts";
import type { FailureDetails, FailureStage, PendingPolicy, RunMode } from "./types.ts";

export const POLICY_STATUS_KEY = "mcp-policy";

/** Minimal UI surface needed by the failure handler (satisfied by `ExtensionContext`). */
export interface FailureUiContext {
  readonly mode: RunMode;
  readonly hasUI: boolean;
  readonly ui: {
    notify(message: string, level?: "info" | "warning" | "error"): void;
    setStatus(key: string, text: string | undefined): void;
  };
}

export interface FailureHandlingInput {
  readonly details: FailureDetails;
  readonly ctx: FailureUiContext;
  readonly pending?: PendingPolicy;
}

export interface FailureHandlingResult {
  /** Instruction injected back to the model (block reason or tool_result content). */
  readonly modelInstruction: string;
  /** Whether interactive UI was notified (false in print/json modes). */
  readonly notifiedUser: boolean;
}

function stageLabel(stage: FailureStage): string {
  return stage === "routing" ? "路由失败（目标不可用）" : "替代工具执行失败";
}

/**
 * Implements `stop_and_ask_user`:
 * - TUI/RPC: notify the user with rule, original tool, target, stage, and error summary; pin a status marker.
 * - Print/JSON: never call interactive UI, never wait for input.
 * - Always returns an explicit stop instruction for the model so it does not keep retrying.
 */
export function handleStopAndAskUser(
  input: FailureHandlingInput,
  audit: AuditRecorder,
): FailureHandlingResult {
  const { details, ctx, pending } = input;
  const errorSummary = summarizeError(details.errorSummary || "未知错误");
  const stage = stageLabel(details.stage);

  const userMessage = [
    "[MCP Policy] 已停止受控操作的自动重试，等待用户决定。",
    "",
    `规则：${details.ruleId}`,
    `说明：${details.ruleDesc}`,
    `原工具：${details.originalToolName}`,
    `目标：${details.targetSummary}`,
    `失败阶段：${stage}`,
    `错误摘要：${errorSummary}`,
    "",
    "当前已停止自动重试，请决定下一步如何处理。",
  ].join("\n");

  const modelInstruction = [
    `[MCP Policy] ${stage}，已触发 on_failure (stop_and_ask_user)。`,
    `规则：${details.ruleId}（${details.ruleDesc}）`,
    `目标：${details.targetSummary}`,
    `错误摘要：${errorSummary}`,
    "已停止本次受控操作的自动纠偏和重试。请立即停止继续尝试其他替代工具、不要默认改用 Shell 反编译，向用户说明上述失败原因并等待用户指示。",
  ].join("\n");

  let notifiedUser = false;
  if (ctx.hasUI && (ctx.mode === "tui" || ctx.mode === "rpc")) {
    try {
      ctx.ui.notify(userMessage, "error");
      ctx.ui.setStatus(POLICY_STATUS_KEY, "⚠ MCP Policy: 已停止自动重试，等待用户决定");
      notifiedUser = true;
    } catch {
      // UI failures must never break the tool pipeline.
    }
  }

  if (details.stage === "execution" && pending) {
    audit.record("replacement_failed", {
      ruleId: pending.ruleId,
      originalToolCallId: pending.originalToolCallId,
      replacementToolCallId: pending.replacementToolCallId,
      toolName: pending.replacementToolName ?? details.originalToolName,
      stage: details.stage,
      errorSummary,
    });
    audit.record("policy_cleared", {
      ruleId: pending.ruleId,
      originalToolCallId: pending.originalToolCallId,
      replacementToolCallId: pending.replacementToolCallId,
      reason: "replacement_failed",
    });
  }

  return Object.freeze({ modelInstruction, notifiedUser });
}
