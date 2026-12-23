import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  loadConfiguredServers,
  normalizeServerName,
  resolveAllowedTargets,
  sanitizeToolPart,
  type RuntimeToolDescriptor,
} from "../src/tool-resolver.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-mcp-resolver-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function mcpTool(server: string, toolPart: string, exposure = "direct"): RuntimeToolDescriptor {
  const runtimeToolName = `mcp__${sanitizeToolPart(server)}__${toolPart}`;
  return {
    name: runtimeToolName,
    exposure,
    namespace: { name: `mcp__${sanitizeToolPart(server)}`, aliases: [server] },
  };
}

test("sanitizeToolPart / normalizeServerName 遵循 Pi 命名规则", () => {
  assert.equal(sanitizeToolPart("local-mcp"), "local_mcp");
  assert.equal(sanitizeToolPart("read.file-v2"), "read_file_v2");
  assert.equal(normalizeServerName("intellij-index"), "intellij_index");
});

test("解析 mcp_servers + tools 到真实 Pi 运行时工具名（含连字符服务器）", () => {
  const tools = [
    mcpTool("intellij-index", "ide_read_file"),
    mcpTool("local-mcp", "ide_find_class"),
    mcpTool("other", "ide_read_file"),
  ];
  const resolved = resolveAllowedTargets(
    { mcpServers: ["intellij-index"], tools: ["ide_read_file"] },
    tools,
    { activeTools: tools.map((t) => t.name) },
  );
  assert.equal(resolved.available.length, 1);
  assert.equal(resolved.available[0]!.server, "intellij-index");
  assert.equal(resolved.available[0]!.tool, "ide_read_file");
  assert.equal(resolved.available[0]!.runtimeToolName, "mcp__intellij_index__ide_read_file");
});

test("服务器名连字符与下划线等价（local-mcp -> mcp__local_mcp__...）", () => {
  const tools = [mcpTool("local-mcp", "ide_find_class")];
  const resolved = resolveAllowedTargets(
    { mcpServers: ["local_mcp"], tools: ["ide_find_class"] },
    tools,
    { activeTools: tools.map((t) => t.name) },
  );
  assert.equal(resolved.available[0]?.runtimeToolName, "mcp__local_mcp__ide_find_class");
});

test("工具名包含点号或连字符时按 Pi 清洗规则匹配", () => {
  const tools = [mcpTool("idea", "read_file_v2")];
  const resolved = resolveAllowedTargets(
    { mcpServers: ["idea"], tools: ["read.file-v2"] },
    tools,
    { activeTools: tools.map((t) => t.name) },
  );
  assert.equal(resolved.available.length, 1);
});

test("仅配置 mcp_servers 时匹配该服务器所有已注册工具；仅配置 tools 时支持完整运行时名或裸工具名", () => {
  const tools = [mcpTool("srv", "a"), mcpTool("srv", "b"), mcpTool("other", "c")];
  const activeTools = tools.map((t) => t.name);
  const byServer = resolveAllowedTargets({ mcpServers: ["srv"], tools: [] }, tools, { activeTools });
  assert.deepEqual(byServer.available.map((t) => t.runtimeToolName).sort(), ["mcp__srv__a", "mcp__srv__b"]);

  const byFullName = resolveAllowedTargets({ mcpServers: [], tools: ["mcp__other__c"] }, tools, { activeTools });
  assert.equal(byFullName.available.length, 1);
  assert.equal(byFullName.available[0]!.server, "other");

  const byBareName = resolveAllowedTargets({ mcpServers: [], tools: ["b"] }, tools, { activeTools });
  assert.equal(byBareName.available.length, 1);
  assert.equal(byBareName.available[0]!.runtimeToolName, "mcp__srv__b");
});

test("无 namespace 元数据时通过已知服务器前缀解析", () => {
  const tools: RuntimeToolDescriptor[] = [{ name: "mcp__my__server__do_work", exposure: "direct" }];
  const resolved = resolveAllowedTargets(
    { mcpServers: ["my__server"], tools: ["do_work"] },
    tools,
    { activeTools: tools.map((t) => t.name) },
  );
  assert.equal(resolved.available[0]?.runtimeToolName, "mcp__my__server__do_work");
});

test("路由失败诊断：区分未配置、已禁用、连接中与工具不存在", () => {
  const configured = loadConfiguredServers({ cwd: makeTempDir(), homeDir: makeTempDir(), agentDir: makeTempDir() });
  // Empty config: server not configured
  const notConfigured = resolveAllowedTargets(
    { mcpServers: ["missing-srv"], tools: ["t"] },
    [],
    { activeTools: [], configuredServers: configured },
  );
  assert.equal(notConfigured.available.length, 0);
  assert.ok(notConfigured.unavailable.some((u) => u.reason.includes("未配置")));

  const disabled = new Map([
    ["disabled_srv", { name: "disabled-srv", enabled: false, source: "test" }],
  ]);
  const disabledResult = resolveAllowedTargets(
    { mcpServers: ["disabled-srv"], tools: ["t"] },
    [],
    { activeTools: [], configuredServers: disabled },
  );
  assert.ok(disabledResult.unavailable.some((u) => u.reason.includes("已禁用")));

  const enabled = new Map([["idle_srv", { name: "idle-srv", enabled: true, source: "test" }]]);
  const notConnected = resolveAllowedTargets(
    { mcpServers: ["idle-srv"], tools: ["t"] },
    [],
    { activeTools: [], configuredServers: enabled },
  );
  assert.ok(notConnected.unavailable.some((u) => u.reason.includes("未连接")));

  const pending = resolveAllowedTargets(
    { mcpServers: ["starting-srv"], tools: ["t"] },
    [],
    { activeTools: [], configuredServers: enabled, pendingNamespaces: [{ namespace: "mcp__starting_srv" }] },
  );
  assert.ok(pending.unavailable.some((u) => u.reason.includes("仍在连接中")));

  const tools = [mcpTool("idle-srv", "real_tool")];
  const missingTool = resolveAllowedTargets(
    { mcpServers: ["idle-srv"], tools: ["ghost_tool"] },
    tools,
    { activeTools: tools.map((t) => t.name), configuredServers: enabled },
  );
  assert.equal(missingTool.available.length, 0);
  assert.ok(missingTool.unavailable.some((u) => u.reason.includes("ghost_tool")));
});

test("暴露方式与激活状态：codemode / hidden / 未激活工具不计入 available，deferred 激活后可用", () => {
  const codemodeTool = mcpTool("srv", "cm_tool", "codemode");
  const hiddenTool = mcpTool("srv", "hidden_tool", "hidden");
  const inactiveDirect = mcpTool("srv", "inactive_tool", "direct");
  const deferredActive = mcpTool("srv", "loaded_tool", "deferred");
  const all = [codemodeTool, hiddenTool, inactiveDirect, deferredActive];

  const resolved = resolveAllowedTargets(
    { mcpServers: ["srv"], tools: ["cm_tool", "hidden_tool", "inactive_tool", "loaded_tool"] },
    all,
    { activeTools: [deferredActive.name] },
  );
  assert.deepEqual(resolved.available.map((t) => t.runtimeToolName), ["mcp__srv__loaded_tool"]);
  assert.equal(resolved.indirect.length, 3);
  assert.ok(resolved.indirect.some((t) => t.reason.includes("codemode")));
  assert.ok(resolved.indirect.some((t) => t.reason.includes("hidden")));
  assert.ok(resolved.indirect.some((t) => t.reason.includes("未在当前会话激活")));
});

test("loadConfiguredServers 按优先级合并全局与项目 mcp.json", () => {
  const root = makeTempDir();
  const home = join(root, "home");
  const cwd = join(root, "project");
  const agentDir = join(home, ".pi", "agent");
  mkdirSync(join(home, ".config", "mcp"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(cwd, ".pi"), { recursive: true });

  writeFileSync(
    join(home, ".config", "mcp", "mcp.json"),
    JSON.stringify({ mcpServers: { "shared-srv": { command: "a", exposure: "codemode" }, "global-only": { command: "b" } } }),
  );
  writeFileSync(
    join(agentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { "shared-srv": { enabled: false } } }),
  );
  writeFileSync(
    join(cwd, ".pi", "mcp.json"),
    JSON.stringify({ mcpServers: { "shared-srv": { enabled: true, exposure: "direct" }, "proj-srv": { url: "http://localhost:1" } } }),
  );

  const untrusted = loadConfiguredServers({ cwd, homeDir: home, agentDir, projectTrusted: false });
  assert.equal(untrusted.has("proj_srv"), false);
  assert.equal(untrusted.get("shared_srv")?.enabled, false);

  const servers = loadConfiguredServers({ cwd, homeDir: home, agentDir });
  assert.equal(servers.get("global_only")?.enabled, true);
  assert.equal(servers.get("proj_srv")?.enabled, true);
  assert.equal(servers.get("shared_srv")?.enabled, true);
  assert.equal(servers.get("shared_srv")?.exposure, "direct");
});
