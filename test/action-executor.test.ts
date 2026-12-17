import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildBlockReason,
  buildRoutingFailureBlockReason,
  extractResultErrorSummary,
} from "../src/action-executor.ts";
import { AuditRecorder, AUDIT_ENTRY_TYPE } from "../src/audit.ts";
import {
  handleStopAndAskUser,
  POLICY_STATUS_KEY,
  type FailureUiContext,
} from "../src/failure-handler.ts";
import { PolicyStateManager } from "../src/policy-state.ts";
import type { AuditEntryData, CompiledRule, ResolvedTarget, RunMode } from "../src/types.ts";

const rule: CompiledRule = Object.freeze({
  id: "java-dependency-jar-read",
  desc: "读取 Java 依赖包时，优先改用 IDEA Index MCP",
  conditions: Object.freeze({
    kind: "composite",
    operator: "AND",
    children: Object.freeze([
      Object.freeze({ kind: "leaf", type: "tool_name", operator: "equals", value: "read" }),
    ]),
  }),
  allowOnly: Object.freeze({
    type: "allow_only",
    mcpServers: Object.freeze(["intellij-index"]),
    tools: Object.freeze(["ide_read_file"]),
  }),
  onFailure: Object.freeze({ type: "on_failure", strategy: "stop_and_ask_user" }),
});

const target: ResolvedTarget = Object.freeze({
  server: "intellij-index",
  tool: "ide_read_file",
  runtimeToolName: "mcp__intellij_index__ide_read_file",
  exposure: "direct",
  active: true,
});

function makeUi(mode: RunMode, hasUI: boolean) {
  const notifications: { message: string; level?: string }[] = [];
  const statuses = new Map<string, string | undefined>();
  const ctx: FailureUiContext = {
    mode,
    hasUI,
    ui: {
      notify(message, level) {
        notifications.push({ message, level });
      },
      setStatus(key, text) {
        statuses.set(key, text);
      },
    },
  };
  return { ctx, notifications, statuses };
}

function makeAudit() {
  const entries: { customType: string; data: AuditEntryData }[] = [];
  const audit = new AuditRecorder(
    {
      appendEntry(customType, data) {
        entries.push({ customType, data: data as AuditEntryData });
      },
    },
    { now: () => new Date("2026-12-17T12:00:00.000Z") },
  );
  return { audit, entries };
}

test("阻断原因模板符合设计文档 5.6，仅包含已验证可用目标", () => {
  const reason = buildBlockReason({ rule, originalToolName: "read", targets: [target] });
  assert.ok(reason.startsWith("[MCP Policy] 已阻止不符合项目工具使用约定的调用。"));
  assert.ok(reason.includes("规则：java-dependency-jar-read"));
  assert.ok(reason.includes("说明：读取 Java 依赖包时，优先改用 IDEA Index MCP"));
  assert.ok(reason.includes("原工具：read"));
  assert.ok(reason.includes("- intellij-index / ide_read_file（Pi 实际工具名：mcp__intellij_index__ide_read_file）"));
  assert.ok(reason.includes("不要重复调用刚被阻止的工具，也不要默认改为 Shell 反编译。"));
  assert.ok(reason.includes("如果目标 MCP 不可用或返回内容不足，停止本次自动重试并等待用户决定。"));
});

test("路由失败阻断原因包含诊断信息与停止指令", () => {
  const reason = buildRoutingFailureBlockReason({
    rule,
    originalToolName: "read",
    diagnostics: '- MCP 服务器 "intellij-index" 未配置',
    stopInstruction: "已停止本次受控操作的自动纠偏和重试，等待用户指示。",
  });
  assert.ok(reason.includes("没有可直接调用的替代目标"));
  assert.ok(reason.includes('MCP 服务器 "intellij-index" 未配置'));
  assert.ok(reason.includes("等待用户指示"));
});

test("extractResultErrorSummary 仅提取文本并压缩长度", () => {
  const longText = `Error: ${"x".repeat(1000)}\n\nfailed`;
  const summary = extractResultErrorSummary([
    { type: "image" },
    { type: "text", text: longText },
  ]);
  assert.ok(summary.length <= 300);
  assert.ok(summary.startsWith("Error: xxx"));
  assert.ok(!summary.includes("\n"));
  assert.equal(extractResultErrorSummary([]), "目标工具返回执行错误（无内容）");
});

test("TUI / RPC 模式：执行失败时通知用户、保留状态区标记、写入模型停止指令并记录审计", () => {
  for (const mode of ["tui", "rpc"] as const) {
    const { ctx, notifications, statuses } = makeUi(mode, true);
    const { audit, entries } = makeAudit();
    const manager = new PolicyStateManager();
    const pending = manager.createPending({
      rule,
      toolCallId: "orig-1",
      toolName: "read",
      input: { path: "a.jar" },
      targets: [target],
    });
    manager.bindReplacement("rep-1", target.runtimeToolName);
    const taken = manager.takeReplacementResult("rep-1")!;

    const result = handleStopAndAskUser(
      {
        details: {
          stage: "execution",
          ruleId: rule.id,
          ruleDesc: rule.desc,
          originalToolName: "read",
          targetSummary: `${target.server}/${target.tool}`,
          errorSummary: "Connection refused: 127.0.0.1:63342",
        },
        ctx,
        pending: taken,
      },
      audit,
    );

    assert.equal(result.notifiedUser, true);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]!.level, "error");
    assert.ok(notifications[0]!.message.includes("java-dependency-jar-read"));
    assert.ok(notifications[0]!.message.includes("原工具：read"));
    assert.ok(notifications[0]!.message.includes("intellij-index/ide_read_file"));
    assert.ok(notifications[0]!.message.includes("替代工具执行失败"));
    assert.ok(notifications[0]!.message.includes("Connection refused"));
    assert.ok(notifications[0]!.message.includes("已停止自动重试，请决定下一步"));
    assert.equal(statuses.get(POLICY_STATUS_KEY), "⚠ MCP Policy: 已停止自动重试，等待用户决定");
    assert.ok(result.modelInstruction.includes("stop_and_ask_user"));
    assert.ok(result.modelInstruction.includes("等待用户指示"));

    const eventNames = entries.map((e) => e.data.event);
    assert.deepEqual(eventNames, ["replacement_failed", "policy_cleared"]);
    assert.equal(entries[0]!.customType, AUDIT_ENTRY_TYPE);
  }
});

test("Print / JSON 模式：不调用任何交互 UI、不挂起，直接返回明确停止原因", () => {
  for (const mode of ["print", "json"] as const) {
    const { ctx, notifications, statuses } = makeUi(mode, false);
    const { audit } = makeAudit();
    const result = handleStopAndAskUser(
      {
        details: {
          stage: "routing",
          ruleId: rule.id,
          ruleDesc: rule.desc,
          originalToolName: "read",
          targetSummary: "intellij-index/ide_read_file",
          errorSummary: "MCP 服务器未配置",
        },
        ctx,
      },
      audit,
    );
    assert.equal(result.notifiedUser, false);
    assert.equal(notifications.length, 0);
    assert.equal(statuses.size, 0);
    assert.ok(result.modelInstruction.includes("已停止本次受控操作的自动纠偏和重试"));
  }
});

test("审计隐私：丢弃非白名单字段（原始参数/命令/返回全文），appendEntry 异常不影响流程", () => {
  const stored: unknown[] = [];
  const audit = new AuditRecorder({
    appendEntry(_type, data) {
      stored.push(data);
      throw new Error("session disk full");
    },
  });
  const unsafe = {
    ruleId: "r1",
    toolName: "bash",
    input: { command: "cat /etc/passwd", token: "secret-token" },
    command: "rm -rf /",
    content: "full mcp response",
  };
  assert.doesNotThrow(() => audit.record("rule_matched", unsafe));
  assert.equal(stored.length, 1);
  const serialized = JSON.stringify(stored[0]);
  assert.ok(!serialized.includes("secret-token"));
  assert.ok(!serialized.includes("/etc/passwd"));
  assert.ok(!serialized.includes("rm -rf"));
  assert.ok(!serialized.includes("full mcp response"));
  assert.ok(serialized.includes("rule_matched"));
});

test("端到端状态流转：阻断 -> 替代调用放行 -> 成功清理状态", () => {
  const { audit, entries } = makeAudit();
  const manager = new PolicyStateManager({
    onClear: (pending, reason) => audit.record("policy_cleared", { ruleId: pending.ruleId, reason }),
  });
  const blockedReason = buildBlockReason({ rule, originalToolName: "read", targets: [target] });
  assert.ok(blockedReason.length > 0);
  manager.createPending({ rule, toolCallId: "orig-1", toolName: "read", input: { path: "a.jar" }, targets: [target] });
  audit.record("call_blocked", { ruleId: rule.id, toolName: "read", toolCallId: "orig-1" });

  const bound = manager.bindReplacement("rep-1", target.runtimeToolName);
  assert.ok(bound);
  audit.record("replacement_started", { ruleId: rule.id, replacementToolCallId: "rep-1", toolName: target.runtimeToolName });

  const done = manager.takeReplacementResult("rep-1");
  assert.equal(done?.status, "executing_replacement");
  audit.record("replacement_succeeded", { ruleId: rule.id, replacementToolCallId: "rep-1" });
  audit.record("policy_cleared", { ruleId: rule.id, reason: "replacement_succeeded" });

  assert.equal(manager.size(), 0);
  assert.deepEqual(entries.map((e) => e.data.event), [
    "call_blocked",
    "replacement_started",
    "replacement_succeeded",
    "policy_cleared",
  ]);
});
