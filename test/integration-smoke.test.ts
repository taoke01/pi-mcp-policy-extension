import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "node:test";

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PI_CLI = resolve(PKG_ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const EXTENSION_ENTRY = join(PKG_ROOT, "src/index.ts");
const HARNESS_ENTRY = join(PKG_ROOT, "test/integration/pi-harness.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface SmokeReport {
  modelTurns: number;
  sawBlockReason: boolean;
  sawRoutingFailure: boolean;
  sawExecutionStopInstruction: boolean;
  replacementExecutions: number;
  finalText: string;
  toolResults: { toolName: string; isError: boolean; text: string }[];
  auditEvents: string[];
}

function policyYaml(server: string, tool: string): string {
  return [
    "match-rule:",
    "  java-dependency-jar-read:",
    "    desc: 读取 Java 依赖包时，优先改用 IDEA Index MCP",
    "    conditions:",
    "      operator: AND",
    "      children:",
    "        - type: tool_name",
    "          operator: equals",
    "          value: read",
    "        - type: arguments_regex",
    "          field: path",
    "          pattern: '\\.jar$'",
    "    actions:",
    "      - type: allow_only",
    `        mcp_servers: [${server}]`,
    `        tools: [${tool}]`,
    "      - type: on_failure",
    "        strategy: stop_and_ask_user",
    "",
  ].join("\n");
}

async function runScenario(mode: "success" | "routing-failure" | "execution-failure" | "invalid-config" | "self-target", cliMode: "--mode" | "-p", globalOnly = false) {
  const cwd = makeTempDir(`pi-policy-e2e-${mode}-`);
  const agentDir = makeTempDir("pi-policy-agent-");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  const yaml = mode === "invalid-config"
    ? "match-rule:\n  bad:\n    desc: bad\n    conditions:\n      operator: AND\n      children:\n        - type: arguments_regex\n          pattern: '[unclosed'\n    actions:\n      - type: allow_only\n        mcp_servers: [s]\n"
    : mode === "self-target"
      ? policyYaml("intellij-index", "ide_read_file").replace(/\s+- type: tool_name\n\s+operator: equals\n\s+value: read/, "        - type: arguments_regex\n          pattern: 'App'")
      : policyYaml("intellij-index", "ide_read_file");
  writeFileSync(join(globalOnly ? agentDir : join(cwd, ".pi"), "mcp-policy.yaml"), yaml, "utf8");
  const reportPath = join(cwd, "report.json");

  const args = [
    PI_CLI,
    "--no-session",
    "--approve",
    "--no-mcp",
    "-e", EXTENSION_ENTRY,
    "-e", HARNESS_ENTRY,
    "--model", "policy-mock/mock-model",
    ...(cliMode === "--mode" ? ["--mode", "json"] : []),
    "-p", "读取依赖类",
  ];

  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        POLICY_SMOKE_MODE: mode,
        POLICY_SMOKE_REPORT: reportPath,
        MSYS_NO_PATHCONV: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Pi scenario ${mode} timed out. stdout=${stdout}\nstderr=${stderr}`));
    }, 45_000);
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });

  assert.equal(result.code, 0, `Pi exited with ${result.code}.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  const report: SmokeReport = JSON.parse(readFileSync(reportPath, "utf8"));
  return { report, stdout: result.stdout, stderr: result.stderr };
}

test("Pi 真实进程集成（JSON 模式）：read .jar 被阻断 -> 改用允许的 MCP -> 成功清理状态", { timeout: 60_000 }, async () => {
  const { report, stdout } = await runScenario("success", "--mode");
  assert.equal(report.sawBlockReason, true, "模型必须收到 read 阻断原因");
  assert.equal(report.replacementExecutions, 1, "替代 MCP 工具必须且仅执行一次");
  assert.equal(report.sawRoutingFailure, false);
  assert.equal(report.sawExecutionStopInstruction, false);
  assert.equal(report.finalText, "SMOKE_SUCCESS");
  assert.equal(report.modelTurns, 3);
  assert.deepEqual(report.auditEvents, [
    "config_loaded",
    "rule_matched",
    "call_blocked",
    "replacement_started",
    "replacement_succeeded",
    "policy_cleared",
  ]);
  assert.ok(stdout.includes("SMOKE_SUCCESS"));
});

test("Pi 真实进程集成（JSON 模式）：目标 MCP 不可用 -> 路由失败 -> stop_and_ask_user 终止重试且不挂起", { timeout: 60_000 }, async () => {
  const { report, stdout } = await runScenario("routing-failure", "--mode");
  assert.equal(report.modelTurns, 1, "路由失败返回 terminate: true 后不应再发起额外模型轮次");
  assert.equal(report.replacementExecutions, 0, "路由失败时不得执行不存在的替代工具");
  assert.ok(report.auditEvents.includes("rule_matched"));
  assert.ok(report.auditEvents.includes("call_blocked"));
  assert.ok(stdout.includes("没有可直接调用的替代目标"), "阻断结果中应包含路由失败诊断");
  assert.ok(stdout.includes("stop_and_ask_user"), "阻断结果中应包含停止重试指令");
});

test("Pi 真实进程集成（JSON 模式）：替代 MCP 执行失败 -> tool_result 注入停止指令 -> 等待用户", { timeout: 60_000 }, async () => {
  const { report } = await runScenario("execution-failure", "--mode");
  assert.equal(report.sawBlockReason, true);
  assert.equal(report.replacementExecutions, 1);
  assert.equal(report.sawExecutionStopInstruction, true, "返回给模型的 tool_result 必须包含 stop_and_ask_user 停止指令");
  assert.equal(report.finalText, "SMOKE_STOPPED_AFTER_EXECUTION_FAILURE");
  assert.ok(report.auditEvents.includes("replacement_failed"));
  assert.ok(report.auditEvents.includes("policy_cleared"));
});

test("Pi 真实进程集成（Print 模式）：非交互降级不调用 UI 且正常结束", { timeout: 60_000 }, async () => {
  const { report, stdout } = await runScenario("success", "-p");
  assert.equal(report.sawBlockReason, true);
  assert.equal(report.finalText, "SMOKE_SUCCESS");
  assert.ok(stdout.includes("SMOKE_SUCCESS"));
});

test("Pi 真实进程集成（JSON 模式）：配置无效 -> 可见告警且 fail-open 放行 read，stdout 保持合法 JSONL", { timeout: 60_000 }, async () => {
  const { report, stdout, stderr } = await runScenario("invalid-config", "--mode");
  assert.equal(report.sawBlockReason, false, "配置无效时不得阻断 read");
  assert.equal(report.replacementExecutions, 0);
  assert.equal(report.finalText, "SMOKE_FAIL_OPEN_READ_EXECUTED");
  assert.ok(report.auditEvents.includes("config_invalid"));
  assert.ok(stderr.includes("配置无效"), `stderr 应包含可见配置错误告警，实际: ${stderr}`);
  for (const line of stdout.split(/\r?\n/).filter((l) => l.trim().length > 0)) {
    assert.doesNotThrow(() => JSON.parse(line), `JSON 模式 stdout 出现非 JSON 行: ${line}`);
  }
});

test("Pi 真实进程集成（JSON 模式）：当前调用本身已是允许目标时直接放行，避免自我阻断循环", { timeout: 60_000 }, async () => {
  const { report } = await runScenario("self-target", "--mode");
  assert.equal(report.sawBlockReason, false);
  assert.equal(report.replacementExecutions, 1);
  assert.equal(report.finalText, "SMOKE_SELF_TARGET_ALLOWED");
  assert.ok(!report.auditEvents.includes("call_blocked"));
});

test("Pi 真实进程集成：仅 PI_CODING_AGENT_DIR 全局策略也能阻断并引导替代调用", { timeout: 60_000 }, async () => {
  const { report } = await runScenario("success", "--mode", true);
  assert.equal(report.sawBlockReason, true);
  assert.equal(report.replacementExecutions, 1);
  assert.equal(report.finalText, "SMOKE_SUCCESS");
});
