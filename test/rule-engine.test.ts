import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { evaluateCondition, matchFirstRule, serializeArgumentValue } from "../src/rule-engine.ts";
import { validatePolicyDocument } from "../src/rule-schema.ts";
import type { ArgumentsRegexLeaf, CompiledRule, MatchContext } from "../src/types.ts";

const FIXTURES = join(import.meta.dirname, "fixtures");

function loadFixtureRules(name: string): readonly CompiledRule[] {
  const raw: unknown = parse(readFileSync(join(FIXTURES, name), "utf8"));
  const result = validatePolicyDocument(raw);
  assert.equal(result.ok, true, result.ok ? undefined : JSON.stringify(result.issues));
  return result.rules;
}

function ctx(toolName: string, input: Record<string, unknown> = {}): MatchContext {
  return { toolCallId: "call-1", toolName, input, mode: "tui" };
}

function wrapLeaf(leaf: Record<string, unknown>): Record<string, unknown> {
  return {
    "match-rule": {
      "test-rule": {
        desc: "测试规则",
        conditions: { operator: "AND", children: [leaf] },
        actions: [{ type: "allow_only", mcp_servers: ["intellij-index"], tools: ["ide_read_file"] }],
      },
    },
  };
}

function compileLeaf(leaf: Record<string, unknown>): ArgumentsRegexLeaf {
  const result = validatePolicyDocument(wrapLeaf(leaf));
  assert.equal(result.ok, true);
  const node = result.rules[0]!.conditions.children[0]!;
  assert.equal(node.kind, "leaf");
  return node as ArgumentsRegexLeaf;
}

test("示例规则：read 且 path 以 .jar 结尾时命中", () => {
  const rules = loadFixtureRules("valid-policy.yaml");
  assert.equal(rules.length, 1);
  const matched = matchFirstRule(rules, ctx("read", { path: "/repo/.m2/repository/com/example/lib/1.0/lib-1.0.jar" }));
  assert.equal(matched?.id, "java-dependency-jar-read");
});

test("示例规则：read 普通 .java 文件不命中", () => {
  const rules = loadFixtureRules("valid-policy.yaml");
  assert.equal(matchFirstRule(rules, ctx("read", { path: "src/main/java/App.java" })), undefined);
});

test("示例规则：工具名不同但参数以 .jar 结尾不命中", () => {
  const rules = loadFixtureRules("valid-policy.yaml");
  assert.equal(matchFirstRule(rules, ctx("write", { path: "lib.jar" })), undefined);
  assert.equal(matchFirstRule(rules, ctx("bash", { command: "cat lib.jar" })), undefined);
});

test("arguments_regex：field 指定的参数不存在时条件为 false（外层 NOT 为 true）", () => {
  const leaf = compileLeaf({ type: "arguments_regex", field: "path", pattern: "\\.jar$" });
  assert.equal(evaluateCondition(leaf, ctx("read", {})), false);
  assert.equal(evaluateCondition(leaf, ctx("read", { path: undefined })), false);
  assert.equal(
    evaluateCondition({ kind: "composite", operator: "NOT", children: [leaf] }, ctx("read", {})),
    true,
  );
});

test("arguments_regex：未配置 field 时对完整参数 JSON 匹配", () => {
  const leaf = compileLeaf({ type: "arguments_regex", pattern: '"path":"[^"]*\\.jar"' });
  assert.equal(evaluateCondition(leaf, ctx("read", { path: "a/b.jar", offset: 1 })), true);
  assert.equal(evaluateCondition(leaf, ctx("read", { path: "a/b.java" })), false);
});

test("arguments_regex：字符串直接匹配，数字/布尔转字符串，null/对象/数组 JSON 序列化", () => {
  assert.equal(serializeArgumentValue("abc"), "abc");
  assert.equal(serializeArgumentValue(42), "42");
  assert.equal(serializeArgumentValue(true), "true");
  assert.equal(serializeArgumentValue(null), "null");
  assert.equal(serializeArgumentValue({ a: 1 }), '{"a":1}');
  assert.equal(serializeArgumentValue(["x", 2]), '["x",2]');

  const numLeaf = compileLeaf({ type: "arguments_regex", field: "code", pattern: "^500$" });
  assert.equal(evaluateCondition(numLeaf, ctx("http", { code: 500 })), true);

  const boolLeaf = compileLeaf({ type: "arguments_regex", field: "flag", pattern: "^true$" });
  assert.equal(evaluateCondition(boolLeaf, ctx("http", { flag: true })), true);

  const objLeaf = compileLeaf({ type: "arguments_regex", field: "opts", pattern: '"recursive":true' });
  assert.equal(evaluateCondition(objLeaf, ctx("fs", { opts: { recursive: true } })), true);
});

test("AND：包含一个 false 时结果为 false，并在首个 false 处短路", () => {
  let secondEvaluated = false;
  const first = compileLeaf({ type: "arguments_regex", field: "path", pattern: "\\.class$" });
  const second = compileLeaf({ type: "arguments_regex", field: "path", pattern: "\\.jar$" });
  const originalTest = second.regex.test.bind(second.regex);
  second.regex.test = (s: string) => {
    secondEvaluated = true;
    return originalTest(s);
  };
  const andNode = { kind: "composite" as const, operator: "AND" as const, children: [first, second] };
  assert.equal(evaluateCondition(andNode, ctx("read", { path: "Foo.java" })), false);
  assert.equal(secondEvaluated, false, "AND 必须在首个 false 处短路");
});

test("AND：全部为 true 时结果为 true", () => {
  const rules = loadFixtureRules("valid-policy.yaml");
  assert.equal(evaluateCondition(rules[0]!.conditions, ctx("read", { path: "a.jar" })), true);
});

test("OR：任一子条件为 true 时结果为 true，并在首个 true 处短路", () => {
  let secondEvaluated = false;
  const first = compileLeaf({ type: "arguments_regex", field: "path", pattern: "\\.jar$" });
  const second = compileLeaf({ type: "arguments_regex", field: "path", pattern: "\\.class$" });
  const originalTest = second.regex.test.bind(second.regex);
  second.regex.test = (s: string) => {
    secondEvaluated = true;
    return originalTest(s);
  };
  const orNode = { kind: "composite" as const, operator: "OR" as const, children: [first, second] };
  assert.equal(evaluateCondition(orNode, ctx("read", { path: "a.jar" })), true);
  assert.equal(secondEvaluated, false, "OR 必须在首个 true 处短路");
});

test("OR：全部为 false 时结果为 false", () => {
  const a = compileLeaf({ type: "arguments_regex", field: "path", pattern: "\\.jar$" });
  const b = compileLeaf({ type: "arguments_regex", field: "path", pattern: "\\.class$" });
  assert.equal(evaluateCondition({ kind: "composite", operator: "OR", children: [a, b] }, ctx("read", { path: "a.txt" })), false);
});

test("NOT：子条件为 true 时结果为 false，子条件为 false 时结果为 true", () => {
  const leaf = compileLeaf({ type: "arguments_regex", field: "path", pattern: "\\.jar$" });
  const notNode = { kind: "composite" as const, operator: "NOT" as const, children: [leaf] };
  assert.equal(evaluateCondition(notNode, ctx("read", { path: "a.jar" })), false);
  assert.equal(evaluateCondition(notNode, ctx("read", { path: "a.java" })), true);
});

test("多层 AND / OR / NOT 嵌套：匹配 .jar/.class 但排除 test-fixtures", () => {
  const rules = loadFixtureRules("nested-conditions.yaml");
  const jarRule = rules[0]!;
  assert.equal(evaluateCondition(jarRule.conditions, ctx("read", { path: "repo/lib/a.jar" })), true);
  assert.equal(evaluateCondition(jarRule.conditions, ctx("read", { path: "repo/build/Foo.class" })), true);
  assert.equal(evaluateCondition(jarRule.conditions, ctx("read", { path: "repo/test-fixtures/Foo.class" })), false);
  assert.equal(evaluateCondition(jarRule.conditions, ctx("read", { path: "repo/src/Foo.java" })), false);
});

test("校验失败：AND / OR 的 children 为空", () => {
  for (const operator of ["AND", "OR"]) {
    const result = validatePolicyDocument({
      "match-rule": {
        "empty-children": {
          desc: "空条件",
          conditions: { operator, children: [] },
          actions: [{ type: "allow_only", mcp_servers: ["s"] }],
        },
      },
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.ok(result.issues.some((i) => i.ruleId === "empty-children" && i.message.includes("至少包含一个")));
    }
  }
});

test("校验失败：NOT 没有子条件或有多个子条件", () => {
  const leaf = { type: "tool_name", operator: "equals", value: "read" };
  for (const children of [[], [leaf, leaf]]) {
    const result = validatePolicyDocument({
      "match-rule": {
        "bad-not": {
          desc: "非法 NOT",
          conditions: { operator: "NOT", children },
          actions: [{ type: "allow_only", mcp_servers: ["s"] }],
        },
      },
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.ok(result.issues.some((i) => i.ruleId === "bad-not" && i.message.includes("只能包含一个")));
    }
  }
});

test("校验失败：组合节点包含 type，或叶子节点包含 operator / children", () => {
  const leaf = { type: "tool_name", operator: "equals", value: "read" };
  const withType = validatePolicyDocument({
    "match-rule": {
      "composite-with-type": {
        desc: "组合节点带 type",
        conditions: { type: "tool_name", operator: "AND", children: [leaf] },
        actions: [{ type: "allow_only", mcp_servers: ["s"] }],
      },
    },
  });
  assert.equal(withType.ok, false);

  const withChildren = validatePolicyDocument(wrapLeaf({ type: "tool_name", operator: "equals", value: "read", children: [leaf] }));
  assert.equal(withChildren.ok, false);

  const leafWithOperatorChildren = validatePolicyDocument(wrapLeaf({ type: "arguments_regex", pattern: "a", operator: "equals", children: [] }));
  assert.equal(leafWithOperatorChildren.ok, false);

  const regexLeafWithOperator = validatePolicyDocument(wrapLeaf({ type: "arguments_regex", pattern: "a", operator: "equals" }));
  assert.equal(regexLeafWithOperator.ok, false);
});

test("校验失败：根节点不能是叶子条件", () => {
  const result = validatePolicyDocument({
    "match-rule": {
      "leaf-root": {
        desc: "叶子根节点",
        conditions: { type: "tool_name", operator: "equals", value: "read" },
        actions: [{ type: "allow_only", mcp_servers: ["s"] }],
      },
    },
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(result.issues.some((i) => i.message.includes("根节点必须是组合节点")));
});

test("校验失败：未知 operator 指出规则 ID", () => {
  const badLeafOp = validatePolicyDocument(wrapLeaf({ type: "tool_name", operator: "contains", value: "read" }));
  assert.equal(badLeafOp.ok, false);
  if (!badLeafOp.ok) {
    assert.ok(badLeafOp.issues.some((i) => i.ruleId === "test-rule" && i.message.includes("equals")));
  }

  const badCompositeOp = validatePolicyDocument({
    "match-rule": {
      "xor-rule": {
        desc: "XOR",
        conditions: { operator: "XOR", children: [{ type: "tool_name", operator: "equals", value: "read" }] },
        actions: [{ type: "allow_only", mcp_servers: ["s"] }],
      },
    },
  });
  assert.equal(badCompositeOp.ok, false);
  if (!badCompositeOp.ok) {
    assert.ok(badCompositeOp.issues.some((i) => i.ruleId === "xor-rule" && i.message.includes("XOR")));
  }
});

test("校验失败：非法正则指出规则 ID", () => {
  const result = validatePolicyDocument(wrapLeaf({ type: "arguments_regex", pattern: "[unclosed(" }));
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.ok(result.issues.some((i) => i.ruleId === "test-rule" && i.message.includes("非法正则")));
  }
});

test("校验失败：未知字段、无效动作组合与循环引用", () => {
  const unknownRoot = validatePolicyDocument({ "match-rules": {} });
  assert.equal(unknownRoot.ok, false);

  const unknownRuleKey = validatePolicyDocument({
    "match-rule": {
      r1: {
        desc: "x",
        conditions: { operator: "AND", children: [{ type: "tool_name", operator: "equals", value: "read" }] },
        actions: [{ type: "allow_only", mcp_servers: ["s"] }],
        priority: 1,
      },
    },
  });
  assert.equal(unknownRuleKey.ok, false);

  const noAllowOnly = validatePolicyDocument({
    "match-rule": {
      r1: {
        desc: "x",
        conditions: { operator: "AND", children: [{ type: "tool_name", operator: "equals", value: "read" }] },
        actions: [{ type: "on_failure", strategy: "stop_and_ask_user" }],
      },
    },
  });
  assert.equal(noAllowOnly.ok, false);

  const emptyAllowOnly = validatePolicyDocument({
    "match-rule": {
      r1: {
        desc: "x",
        conditions: { operator: "AND", children: [{ type: "tool_name", operator: "equals", value: "read" }] },
        actions: [{ type: "allow_only", mcp_servers: [], tools: [] }],
      },
    },
  });
  assert.equal(emptyAllowOnly.ok, false);

  const twoAllowOnly = validatePolicyDocument({
    "match-rule": {
      r1: {
        desc: "x",
        conditions: { operator: "AND", children: [{ type: "tool_name", operator: "equals", value: "read" }] },
        actions: [
          { type: "allow_only", mcp_servers: ["a"] },
          { type: "allow_only", mcp_servers: ["b"] },
        ],
      },
    },
  });
  assert.equal(twoAllowOnly.ok, false);

  const badStrategy = validatePolicyDocument({
    "match-rule": {
      r1: {
        desc: "x",
        conditions: { operator: "AND", children: [{ type: "tool_name", operator: "equals", value: "read" }] },
        actions: [{ type: "allow_only", mcp_servers: ["a"] }, { type: "on_failure", strategy: "allow_shell" }],
      },
    },
  });
  assert.equal(badStrategy.ok, false);

  const cyclic: Record<string, unknown> = { operator: "AND", children: [] };
  (cyclic.children as unknown[]).push(cyclic);
  const cyclicResult = validatePolicyDocument({
    "match-rule": {
      cyc: {
        desc: "循环",
        conditions: cyclic,
        actions: [{ type: "allow_only", mcp_servers: ["s"] }],
      },
    },
  });
  assert.equal(cyclicResult.ok, false);
  if (!cyclicResult.ok) assert.ok(cyclicResult.issues.some((i) => i.message.includes("循环引用")));
});

test("多规则按声明顺序求值，仅首条命中生效；空规则集返回 undefined", () => {
  const rules = loadFixtureRules("nested-conditions.yaml");
  const bothMatch = matchFirstRule(rules, ctx("bash", { command: "javap -c a.jar" }));
  assert.equal(bothMatch?.id, "block-javap-shell");

  const bothReadAndShell = validatePolicyDocument({
    "match-rule": {
      "first-rule": {
        desc: "第一条",
        conditions: { operator: "AND", children: [{ type: "tool_name", operator: "equals", value: "read" }] },
        actions: [{ type: "allow_only", mcp_servers: ["srv-a"], tools: ["t1"] }],
      },
      "second-rule": {
        desc: "第二条",
        conditions: { operator: "AND", children: [{ type: "arguments_regex", field: "path", pattern: "\\.jar$" }] },
        actions: [{ type: "allow_only", mcp_servers: ["srv-b"], tools: ["t2"] }],
      },
    },
  });
  assert.equal(bothReadAndShell.ok, true);
  if (bothReadAndShell.ok) {
    assert.equal(matchFirstRule(bothReadAndShell.rules, ctx("read", { path: "x.jar" }))?.id, "first-rule");
  }
  assert.equal(matchFirstRule([], ctx("read", { path: "x.jar" })), undefined);
});
