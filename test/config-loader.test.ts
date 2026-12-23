import assert from "node:assert/strict";
import { copyFileSync, readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { ConfigLoader } from "../src/config-loader.ts";
import { matchFirstRule } from "../src/rule-engine.ts";

const FIXTURES = join(import.meta.dirname, "fixtures");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-mcp-policy-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function writePolicy(cwd: string, content: string, configDir = ".pi"): string {
  const dir = join(cwd, configDir);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, "mcp-policy.yaml");
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

test("配置不存在：返回 disabled 空规则集，不报错", () => {
  const cwd = makeTempDir();
  const loader = new ConfigLoader();
  const snapshot = loader.load(cwd);
  assert.equal(snapshot.status, "disabled");
  assert.equal(snapshot.rules.length, 0);
  assert.equal(snapshot.errors.length, 0);
  assert.equal(snapshot.configPath, join(cwd, ".pi", "mcp-policy.yaml"));
});

test("有效配置：加载示例规则并预编译正则，快照不可变", () => {
  const cwd = makeTempDir();
  const dest = writePolicy(cwd, "");
  copyFileSync(join(FIXTURES, "valid-policy.yaml"), dest);
  const loader = new ConfigLoader();
  const snapshot = loader.load(cwd);
  assert.equal(snapshot.status, "valid");
  assert.equal(snapshot.rules.length, 1);
  assert.equal(snapshot.rules[0]!.id, "java-dependency-jar-read");
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.rules), true);
  assert.equal(Object.isFrozen(snapshot.rules[0]), true);

  const leaf = snapshot.rules[0]!.conditions.children[1]!;
  assert.equal(leaf.kind, "leaf");
  if (leaf.kind === "leaf" && leaf.type === "arguments_regex") {
    assert.ok(leaf.regex instanceof RegExp);
  }
  assert.equal(matchFirstRule(snapshot.rules, { toolCallId: "1", toolName: "read", input: { path: "a.jar" }, mode: "tui" })?.id, "java-dependency-jar-read");
});

test("空文件：视为有效 0 条规则", () => {
  const cwd = makeTempDir();
  writePolicy(cwd, "   \n# only comments\n");
  const snapshot = new ConfigLoader().load(cwd);
  assert.equal(snapshot.status, "valid");
  assert.equal(snapshot.rules.length, 0);
});

test("YAML 语法错误：返回 invalid 并给出明确诊断", () => {
  const cwd = makeTempDir();
  const dest = writePolicy(cwd, "");
  copyFileSync(join(FIXTURES, "invalid-syntax.yaml"), dest);
  const snapshot = new ConfigLoader().load(cwd);
  assert.equal(snapshot.status, "invalid");
  assert.equal(snapshot.rules.length, 0);
  assert.ok(snapshot.errors.length > 0);
  assert.ok(snapshot.errors.some((e) => e.message.includes("YAML 解析失败")));
});

test("重复规则 ID：YAML uniqueKeys 校验拒绝并返回 invalid", () => {
  const cwd = makeTempDir();
  const dest = writePolicy(cwd, "");
  copyFileSync(join(FIXTURES, "duplicate-rule-id.yaml"), dest);
  const snapshot = new ConfigLoader().load(cwd);
  assert.equal(snapshot.status, "invalid");
  assert.ok(snapshot.errors.length > 0);
  assert.ok(snapshot.errors.some((e) => /unique|重复/i.test(e.message)));
});

test("非法正则：配置加载失败并指出规则 ID", () => {
  const cwd = makeTempDir();
  const dest = writePolicy(cwd, "");
  copyFileSync(join(FIXTURES, "invalid-regex.yaml"), dest);
  const snapshot = new ConfigLoader().load(cwd);
  assert.equal(snapshot.status, "invalid");
  assert.ok(snapshot.errors.some((e) => e.ruleId === "invalid-regex-rule" && e.message.includes("非法正则")));
});

test("多层嵌套条件 fixture 可正常加载", () => {
  const cwd = makeTempDir();
  const dest = writePolicy(cwd, "");
  copyFileSync(join(FIXTURES, "nested-conditions.yaml"), dest);
  const snapshot = new ConfigLoader().load(cwd);
  assert.equal(snapshot.status, "valid");
  assert.equal(snapshot.rules.length, 2);
});

test("重载：修改规则后新快照生效，无效修改转为 invalid", () => {
  const cwd = makeTempDir();
  const validYaml = [
    "match-rule:",
    "  rule-v1:",
    "    desc: v1",
    "    conditions:",
    "      operator: AND",
    "      children:",
    "        - type: tool_name",
    "          operator: equals",
    "          value: read",
    "    actions:",
    "      - type: allow_only",
    "        mcp_servers: [srv]",
    "        tools: [tool_a]",
  ].join("\n");
  writePolicy(cwd, validYaml);
  const loader = new ConfigLoader();
  assert.equal(loader.load(cwd).status, "valid");
  assert.equal(loader.getSnapshot().rules[0]!.id, "rule-v1");

  writePolicy(cwd, "match-rule:\n  bad:\n    desc: [unclosed\n");
  assert.equal(loader.load(cwd).status, "invalid");

  writePolicy(cwd, validYaml.replace("rule-v1", "rule-v2").replace("tool_a", "tool_b"));
  const reloaded = loader.load(cwd);
  assert.equal(reloaded.status, "valid");
  assert.equal(reloaded.rules[0]!.id, "rule-v2");
});

test("支持自定义 configDirName", () => {
  const cwd = makeTempDir();
  writePolicy(cwd, "", ".custom-pi");
  copyFileSync(join(FIXTURES, "valid-policy.yaml"), join(cwd, ".custom-pi", "mcp-policy.yaml"));
  const loader = new ConfigLoader({ configDirName: ".custom-pi" });
  const snapshot = loader.load(cwd);
  assert.equal(snapshot.status, "valid");
  assert.equal(snapshot.configPath, join(cwd, ".custom-pi", "mcp-policy.yaml"));
});

test("循环 YAML 别名不会导致栈溢出或挂起", () => {
  const cwd = makeTempDir();
  writePolicy(
    cwd,
    [
      "match-rule:",
      "  alias-cycle:",
      "    desc: 循环别名",
      "    conditions: &cond",
      "      operator: AND",
      "      children:",
      "        - *cond",
      "    actions:",
      "      - type: allow_only",
      "        mcp_servers: [srv]",
    ].join("\n"),
  );
  const snapshot = new ConfigLoader().load(cwd);
  assert.equal(snapshot.status, "invalid");
});

function policy(...ids: string[]): string {
  const fixture = readFileSync(join(FIXTURES, "valid-policy.yaml"), "utf8").split("match-rule:")[1]!;
  return "match-rule:" + ids.map((id) => fixture.replace("java-dependency-jar-read", id)).join("\n");
}

test("全局规则可跨项目复用，重载后项目优先、同名替换、禁用指定 ID", () => {
  const cwd = makeTempDir();
  const agentDir = makeTempDir();
  const loader = new ConfigLoader({ agentDir });
  writePolicy(agentDir, policy("a", "b", "c", "d"), ".");
  assert.equal(loader.load(cwd).rules.length, 4);
  writePolicy(cwd, policy("local", "b") + "\n  c: { enabled: false }");
  const snapshot = loader.load(cwd);
  assert.deepEqual(snapshot.rules.map((r) => [r.id, r.source]), [
    ["local", "project"], ["b", "project"], ["a", "global"], ["d", "global"],
  ]);
  assert.deepEqual(snapshot.disabledIds, ["c"]);
  assert.equal(loader.load(makeTempDir()).rules.length, 4);
  writePolicy(agentDir, policy("new"), ".");
  assert.deepEqual(loader.load(cwd).rules.map((r) => r.id), ["local", "b", "new"]);
});

test("未信任项目跳过项目策略，仍执行全局规则", () => {
  const cwd = makeTempDir();
  const agentDir = makeTempDir();
  writePolicy(agentDir, policy("a"), ".");
  writePolicy(cwd, "match-rule: { a: { enabled: false } }");
  const loader = new ConfigLoader({ agentDir });
  assert.equal(loader.load(cwd).rules.length, 0);
  assert.equal(loader.load(cwd, false).rules[0]?.source, "global");
  writePolicy(cwd, "[bad");
  assert.equal(loader.load(cwd, false).status, "valid");
});

test("两层独立校验，禁用标记只能单独用于项目", () => {
  const cwd = makeTempDir();
  const agentDir = makeTempDir();
  const loader = new ConfigLoader({ agentDir });
  const path = writePolicy(agentDir, "match-rule: { a: { enabled: false } }", ".");
  writePolicy(cwd, policy("local"));
  const partial = loader.load(cwd);
  assert.equal(partial.status, "partial");
  assert.equal(partial.errors[0]?.path, path);
  assert.equal(partial.rules[0]?.source, "project");
  writePolicy(cwd, "match-rule: { a: { enabled: false, desc: bad } }");
  assert.equal(loader.load(cwd).status, "invalid");
  writePolicy(agentDir, policy("a"), ".");
  assert.equal(loader.load(cwd).rules[0]?.source, "global");
});
