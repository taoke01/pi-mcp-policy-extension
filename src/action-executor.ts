import { summarizeError } from "./audit.ts";
import type { CompiledRule, ResolvedTarget } from "./types.ts";

export interface BlockReasonInput {
  readonly rule: CompiledRule;
  readonly originalToolName: string;
  readonly targets: readonly ResolvedTarget[];
}

/** Section 5.6 block reason template. Only verified, directly callable targets are listed. */
export function buildBlockReason(input: BlockReasonInput): string {
  const targetLines = input.targets
    .map((t) => `- ${t.server} / ${t.tool}（Pi 实际工具名：${t.runtimeToolName}）`)
    .join("\n");

  return [
    "[MCP Policy] 已阻止不符合项目工具使用约定的调用。",
    "",
    `规则：${input.rule.id}`,
    `说明：${input.rule.desc}`,
    `原工具：${input.originalToolName}`,
    "",
    "请保留当前查询目标，改用以下已验证可用的工具：",
    targetLines,
    "",
    "不要重复调用刚被阻止的工具，也不要默认改为 Shell 反编译。",
    "如果目标 MCP 不可用或返回内容不足，停止本次自动重试并等待用户决定。",
  ].join("\n");
}

/** Block reason when no allowed target is currently callable (routing failure). */
export function buildRoutingFailureBlockReason(params: {
  rule: CompiledRule;
  originalToolName: string;
  diagnostics: string;
  stopInstruction: string;
}): string {
  return [
    "[MCP Policy] 已阻止不符合项目工具使用约定的调用，但当前没有可直接调用的替代目标。",
    "",
    `规则：${params.rule.id}`,
    `说明：${params.rule.desc}`,
    `原工具：${params.originalToolName}`,
    "",
    "目标解析诊断：",
    params.diagnostics,
    "",
    params.stopInstruction,
  ].join("\n");
}

export function summarizeTargets(targets: readonly ResolvedTarget[]): string {
  if (targets.length === 0) return "(无可用目标)";
  return targets.map((t) => `${t.server}/${t.tool} (${t.runtimeToolName})`).join(", ");
}

/** Extract a short, low-sensitivity error summary from a failed tool result's content blocks. */
export function extractResultErrorSummary(
  content: readonly { type: string; text?: string }[] | undefined,
): string {
  if (!content || content.length === 0) return "目标工具返回执行错误（无内容）";
  const texts = content
    .filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text);
  if (texts.length === 0) return "目标工具返回执行错误（非文本错误结果）";
  return summarizeError(texts.join(" "));
}
