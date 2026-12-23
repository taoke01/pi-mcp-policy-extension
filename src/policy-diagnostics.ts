import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchFirstRule } from "./rule-engine.ts";
import { formatRoutingDiagnostics } from "./tool-resolver.ts";
import type { CompiledRule, PolicySnapshot, ResolveResult } from "./types.ts";

export type ResolveRule = (rule: CompiledRule) => ResolveResult;

export function describeTargets(result: ResolveResult) {
  const available = result.available.map(t => t.runtimeToolName);
  const summary = available.length ? "可调用：" + available.join(", ") : "无可用目标，命中后将停止并询问";
  return result.indirect.length || result.unavailable.length
    ? summary + "\n" + formatRoutingDiagnostics(result) : summary;
}

export function checkPolicy(snapshot: PolicySnapshot, resolve: ResolveRule) {
  const lines = [
    "磁盘策略检查（未重载）",
    "全局：" + snapshot.globalPath,
    "项目：" + (snapshot.projectTrusted ? snapshot.configPath : "未信任，已跳过"),
    ...snapshot.errors.map(e => e.path + " — " + e.message),
    ...snapshot.disabledIds.map(id => "项目已禁用：" + id),
  ];
  let warning = !snapshot.rules.length;
  if (!snapshot.rules.length) lines.push("无有效规则，可用 /mcp-policy init 创建");
  for (const rule of snapshot.rules) {
    const result = resolve(rule);
    if (!result.available.length || result.indirect.length || result.unavailable.length) warning = true;
    lines.push("[" + rule.source + "] " + rule.id + " · " + describeTargets(result));
  }
  return { message: lines.join("\n"), level: snapshot.errors.length ? "error" as const :
    warning ? "warning" as const : "info" as const };
}

export async function testPolicy(ctx: ExtensionContext, snapshot: PolicySnapshot, resolve: ResolveRule, args: string) {
  const usage = '用法：/mcp-policy test <工具名> <JSON 对象>，省略参数对象时使用 {}';
  let [, toolName, json] = /^(\S+)(?:\s+([\s\S]+))?$/.exec(args) ?? [];
  if (!toolName) {
    if (!ctx.hasUI) throw new Error(usage);
    const name = await ctx.ui.input("模拟调用的工具名");
    if (!name?.trim()) return;
    toolName = name.trim();
    const input = await ctx.ui.editor("模拟参数（JSON 对象，不执行工具）", "{}");
    if (input === undefined) return;
    json = input;
  }
  let input;
  try {
    input = JSON.parse(json ?? "{}");
  } catch {
    throw new Error("参数 JSON 无效。" + usage);
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error(usage);
  const rule = matchFirstRule(snapshot.rules, { toolCallId: "simulation", mode: ctx.mode, toolName, input });
  const prefix = "模拟当前已加载策略（未执行工具）" + (snapshot.errors.length ? "，部分配置无效，请运行 check" : "") + "\n";
  if (!rule) return prefix + "未命中，放行 " + toolName;
  const targets = resolve(rule);
  const outcome = targets.available.some(t => t.runtimeToolName === toolName)
    ? "已是允许目标，放行" : targets.available.length ? "阻断并要求改用替代工具" : "阻断并停止";
  return prefix + "[" + rule.source + "] " + rule.id + " · " + outcome + "\n" + describeTargets(targets);
}
