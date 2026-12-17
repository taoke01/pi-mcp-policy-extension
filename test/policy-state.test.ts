import assert from "node:assert/strict";
import { test } from "node:test";
import { fingerprintInput, PolicyStateManager } from "../src/policy-state.ts";
import type { CompiledRule, ResolvedTarget } from "../src/types.ts";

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
  allowOnly: Object.freeze({ type: "allow_only", mcpServers: Object.freeze(["intellij-index"]), tools: Object.freeze(["ide_read_file"]) }),
  onFailure: Object.freeze({ type: "on_failure", strategy: "stop_and_ask_user" }),
});

const targets: readonly ResolvedTarget[] = [
  Object.freeze({
    server: "intellij-index",
    tool: "ide_read_file",
    runtimeToolName: "mcp__intellij_index__ide_read_file",
    exposure: "direct",
    active: true,
  }),
];

test("inputFingerprint：键顺序无关、不可逆且不包含原始敏感参数", () => {
  const a = fingerprintInput({ path: "/secret/token.txt", token: "sk-live-1234567890", nested: { b: 2, a: 1 } });
  const b = fingerprintInput({ nested: { a: 1, b: 2 }, token: "sk-live-1234567890", path: "/secret/token.txt" });
  const c = fingerprintInput({ path: "/secret/other.txt", token: "sk-live-1234567890", nested: { a: 1, b: 2 } });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.ok(!a.includes("sk-live"));

  const cyclic: Record<string, unknown> = { name: "root" };
  cyclic.self = cyclic;
  assert.match(fingerprintInput(cyclic), /^[0-9a-f]{16}$/);
});

test("替代调用绑定：仅允许目标工具被绑定，结果关联后状态被清理", () => {
  const cleared: string[] = [];
  const manager = new PolicyStateManager({ onClear: (_p, reason) => cleared.push(reason) });
  manager.createPending({
    rule,
    toolCallId: "orig-1",
    toolName: "read",
    input: { path: "a.jar" },
    targets,
  });
  assert.equal(manager.size(), 1);

  assert.equal(manager.bindReplacement("rep-x", "read"), undefined);
  const bound = manager.bindReplacement("rep-1", "mcp__intellij_index__ide_read_file");
  assert.equal(bound?.originalToolCallId, "orig-1");
  assert.equal(bound?.status, "executing_replacement");
  assert.equal(manager.bindReplacement("rep-2", "mcp__intellij_index__ide_read_file"), undefined);

  const taken = manager.takeReplacementResult("rep-1");
  assert.equal(taken?.ruleId, "java-dependency-jar-read");
  assert.equal(manager.size(), 0);
  assert.equal(manager.takeReplacementResult("rep-1"), undefined);
});

test("并行阻断场景：按 FIFO 绑定替代调用，不依赖同批操作归并", () => {
  const manager = new PolicyStateManager();
  manager.createPending({ rule, toolCallId: "orig-1", toolName: "read", input: { path: "1.jar" }, targets });
  manager.createPending({ rule, toolCallId: "orig-2", toolName: "read", input: { path: "2.jar" }, targets });

  const first = manager.bindReplacement("rep-1", "mcp__intellij_index__ide_read_file");
  const second = manager.bindReplacement("rep-2", "mcp__intellij_index__ide_read_file");
  assert.equal(first?.originalToolCallId, "orig-1");
  assert.equal(second?.originalToolCallId, "orig-2");
});

test("短生命周期清理：awaiting_replacement 超时清理，executing_replacement 使用更长 TTL", () => {
  let now = 1_000;
  const cleared: string[] = [];
  const manager = new PolicyStateManager({
    awaitingTtlMs: 100,
    executingTtlMs: 500,
    now: () => now,
    onClear: (_p, reason) => cleared.push(reason),
  });

  manager.createPending({ rule, toolCallId: "orig-executing", toolName: "read", input: {}, targets });
  manager.bindReplacement("rep-executing", "mcp__intellij_index__ide_read_file");
  manager.createPending({ rule, toolCallId: "orig-awaiting", toolName: "read", input: {}, targets });

  now += 130; // orig-awaiting is 130ms old (expired > 100ms), orig-executing is 130ms old (< 500ms)
  assert.equal(manager.pruneExpired(), 1);
  assert.deepEqual(cleared, ["expired"]);
  assert.equal(manager.size(), 1);

  now += 400; // orig-executing is now 530ms old in executing state (> 500ms)
  assert.equal(manager.pruneExpired(), 1);
  assert.equal(manager.size(), 0);
});

test("clearAll 清理全部状态并触发审计回调", () => {
  const cleared: string[] = [];
  const manager = new PolicyStateManager({ onClear: (_p, reason) => cleared.push(reason) });
  manager.createPending({ rule, toolCallId: "orig-1", toolName: "read", input: {}, targets });
  manager.createPending({ rule, toolCallId: "orig-2", toolName: "read", input: {}, targets });
  assert.equal(manager.clearAll("agent_end"), 2);
  assert.equal(manager.size(), 0);
  assert.deepEqual(cleared, ["agent_end", "agent_end"]);
});
