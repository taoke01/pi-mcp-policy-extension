import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AllowOnlyAction,
  IndirectTarget,
  ResolvedTarget,
  ResolveResult,
  UnavailableTarget,
} from "./types.ts";

/** Minimal structural shape of `pi.getAllTools()` entries used by the resolver. */
export interface RuntimeToolDescriptor {
  readonly name: string;
  readonly exposure?: string;
  readonly namespace?: {
    readonly name: string;
    readonly aliases?: readonly string[];
  };
}

export interface ConfiguredServerInfo {
  readonly name: string;
  readonly enabled: boolean;
  readonly exposure?: string;
  readonly source: string;
}

export type ConfiguredServerMap = ReadonlyMap<string, ConfiguredServerInfo>;

export interface PendingNamespaceDescriptor {
  readonly namespace: string;
}

export interface ToolResolverOptions {
  readonly activeTools: readonly string[];
  readonly configuredServers?: ConfiguredServerMap;
  readonly pendingNamespaces?: readonly PendingNamespaceDescriptor[];
}

export interface McpConfigPathsOptions {
  readonly cwd: string;
  readonly projectTrusted?: boolean;
  readonly homeDir?: string;
  readonly agentDir?: string;
  readonly configDirName?: string;
}

/** Replace every character other than letters, digits, and `_` with `_` (Pi MCP naming rule). */
export function sanitizeToolPart(name: string): string {
  return name.replace(/[^a-zA-Z0-9_]/g, "_");
}

/** Pi treats server names differing only in `-` and `_` as the same server. */
export function normalizeServerName(name: string): string {
  return sanitizeToolPart(name).replace(/-/g, "_");
}

export function getMcpConfigPaths(options: McpConfigPathsOptions): string[] {
  const home = options.homeDir ?? homedir();
  const agentDir = options.agentDir ?? join(home, options.configDirName ?? ".pi", "agent");
  const configDirName = options.configDirName ?? ".pi";
  return [
    join(home, ".config", "mcp", "mcp.json"),
    join(home, ".agents", "mcp.json"),
    join(home, ".agents", "mcp", "mcp.json"),
    join(agentDir, "mcp.json"),
    ...(options.projectTrusted === false ? [] : [
      join(options.cwd, ".mcp.json"),
      join(options.cwd, configDirName, "mcp.json"),
    ]),
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Best-effort read of `mcp.json` layers (lowest to highest precedence) for routing diagnostics.
 * Never throws; missing or malformed files are skipped so diagnostics never break tool handling.
 */
export function loadConfiguredServers(options: McpConfigPathsOptions): ConfiguredServerMap {
  const servers = new Map<string, ConfiguredServerInfo>();
  for (const filePath of getMcpConfigPaths(options)) {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) continue;
      for (const [name, entry] of Object.entries(parsed.mcpServers)) {
        if (!isRecord(entry)) continue;
        const key = normalizeServerName(name);
        const previous = servers.get(key);
        const enabled = typeof entry.enabled === "boolean" ? entry.enabled : (previous?.enabled ?? true);
        const exposure = typeof entry.exposure === "string" ? entry.exposure : previous?.exposure;
        servers.set(key, Object.freeze({ name, enabled, exposure, source: filePath }));
      }
    } catch {
      // Ignore malformed JSON here; Pi itself reports MCP config errors at startup.
    }
  }
  return servers;
}

interface IndexedTool {
  readonly descriptor: RuntimeToolDescriptor;
  readonly server?: string;
  readonly toolPart?: string;
}

function indexRuntimeTool(
  tool: RuntimeToolDescriptor,
  knownServers: readonly string[],
): IndexedTool {
  if (tool.namespace?.name.startsWith("mcp__")) {
    const server = tool.namespace.aliases?.[0] ?? tool.namespace.name.slice("mcp__".length);
    const prefix = `mcp__${sanitizeToolPart(server)}__`;
    return {
      descriptor: tool,
      server,
      toolPart: tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : undefined,
    };
  }
  if (tool.name.startsWith("mcp__")) {
    // Match the longest known server prefix first in case a server name itself contains `__`.
    const sorted = [...knownServers].sort((a, b) => b.length - a.length);
    for (const server of sorted) {
      const prefix = `mcp__${sanitizeToolPart(server)}__`;
      if (tool.name.startsWith(prefix)) {
        return { descriptor: tool, server, toolPart: tool.name.slice(prefix.length) };
      }
    }
    const match = /^mcp__(.+?)__(.+)$/.exec(tool.name);
    if (match) return { descriptor: tool, server: match[1], toolPart: match[2] };
  }
  return { descriptor: tool };
}

function describeNotDirectlyCallable(exposure: string, active: boolean): string | undefined {
  if (exposure === "hidden") return "工具暴露方式为 hidden（已隐藏，不可调用）";
  if (exposure === "model-only") return "工具暴露方式为 model-only（不可直接调用）";
  if (!active) {
    return `工具未在当前会话激活或未直接声明给模型（exposure: ${exposure}），模型当前无法直接调用（MVP 要求 direct 暴露且已激活）`;
  }
  return undefined;
}

/**
 * Resolve `mcp_servers + tools` against Pi's actually registered tools.
 * Only registered, non-hidden, currently active tools are returned in `available`.
 */
export function resolveAllowedTargets(
  request: Pick<AllowOnlyAction, "mcpServers" | "tools">,
  runtimeTools: readonly RuntimeToolDescriptor[],
  options: ToolResolverOptions,
): ResolveResult {
  const requestedServers = [...new Set(request.mcpServers.map(normalizeServerName))];
  const requestedServerSet = new Set(requestedServers);
  const requestedTools = [...new Set(request.tools)];
  const requestedToolSet = new Set(requestedTools);
  const sanitizedRequestedTools = new Set(requestedTools.map(sanitizeToolPart));
  const activeSet = new Set(options.activeTools);

  const knownServers = [
    ...request.mcpServers,
    ...(options.configuredServers ? [...options.configuredServers.values()].map((s) => s.name) : []),
    ...(options.pendingNamespaces ?? []).map((p) => p.namespace.replace(/^mcp__/, "")),
  ];

  const available: ResolvedTarget[] = [];
  const indirect: IndirectTarget[] = [];
  const seenRuntimeNames = new Set<string>();
  const matchedServers = new Set<string>();
  const matchedToolEntries = new Set<string>();

  for (const tool of runtimeTools) {
    if (seenRuntimeNames.has(tool.name)) continue;
    const indexed = indexRuntimeTool(tool, knownServers);
    const serverKey = indexed.server !== undefined ? normalizeServerName(indexed.server) : undefined;

    let matched = false;
    if (requestedServers.length > 0) {
      if (serverKey !== undefined && requestedServerSet.has(serverKey)) {
        if (requestedTools.length === 0) {
          matched = true;
        } else if (requestedToolSet.has(tool.name)) {
          matched = true;
          matchedToolEntries.add(tool.name);
        } else if (indexed.toolPart !== undefined && sanitizedRequestedTools.has(indexed.toolPart)) {
          matched = true;
          for (const entry of requestedTools) {
            if (sanitizeToolPart(entry) === indexed.toolPart) matchedToolEntries.add(entry);
          }
        }
      }
    } else if (requestedTools.length > 0) {
      if (requestedToolSet.has(tool.name)) {
        matched = true;
        matchedToolEntries.add(tool.name);
      } else if (indexed.toolPart !== undefined && sanitizedRequestedTools.has(indexed.toolPart)) {
        matched = true;
        for (const entry of requestedTools) {
          if (sanitizeToolPart(entry) === indexed.toolPart) matchedToolEntries.add(entry);
        }
      }
    }

    if (!matched) continue;
    seenRuntimeNames.add(tool.name);
    if (serverKey !== undefined && indexed.server !== undefined) matchedServers.add(serverKey);

    const server = indexed.server ?? "(unknown)";
    const toolLabel = indexed.toolPart ?? tool.name;
    const exposure = tool.exposure ?? "direct";
    const active = activeSet.has(tool.name);
    const notCallableReason = describeNotDirectlyCallable(exposure, active);

    if (notCallableReason === undefined) {
      available.push(
        Object.freeze({ server, tool: toolLabel, runtimeToolName: tool.name, exposure, active }),
      );
    } else {
      indirect.push(
        Object.freeze({
          server,
          tool: toolLabel,
          runtimeToolName: tool.name,
          exposure,
          active,
          reason: notCallableReason,
        }),
      );
    }
  }

  const unavailable: UnavailableTarget[] = [];
  const pendingKeys = new Set(
    (options.pendingNamespaces ?? []).map((p) => normalizeServerName(p.namespace.replace(/^mcp__/, ""))),
  );

  for (const requestedServer of request.mcpServers) {
    const key = normalizeServerName(requestedServer);
    if (matchedServers.has(key)) continue;
    const info = options.configuredServers?.get(key);
    if (!info && !pendingKeys.has(key)) {
      unavailable.push(
        Object.freeze({ server: requestedServer, reason: `MCP 服务器 "${requestedServer}" 未配置` }),
      );
    } else if (info && !info.enabled) {
      unavailable.push(
        Object.freeze({
          server: requestedServer,
          reason: `MCP 服务器 "${requestedServer}" 已禁用 (enabled: false，配置来源: ${info.source})`,
        }),
      );
    } else if (pendingKeys.has(key)) {
      unavailable.push(
        Object.freeze({ server: requestedServer, reason: `MCP 服务器 "${requestedServer}" 仍在连接中` }),
      );
    } else {
      unavailable.push(
        Object.freeze({
          server: requestedServer,
          reason: `MCP 服务器 "${requestedServer}" 未连接或尚未注册任何工具`,
        }),
      );
    }
  }

  for (const entry of requestedTools) {
    if (matchedToolEntries.has(entry)) continue;
    // If the entry is a full runtime name for a server outside `mcp_servers`, it was intentionally filtered out.
    if (entry.startsWith("mcp__") && requestedServers.length > 0) {
      const belongsToRequested = requestedServers.some((s) => entry.startsWith(`mcp__${sanitizeToolPart(s)}__`));
      if (!belongsToRequested) continue;
    }
    unavailable.push(
      Object.freeze({
        tool: entry,
        reason: `未在已注册的 MCP 工具中找到 "${entry}"（目标服务器可能未连接或工具名不存在）`,
      }),
    );
  }

  return Object.freeze({
    available: Object.freeze(available),
    indirect: Object.freeze(indirect),
    unavailable: Object.freeze(unavailable),
  });
}

/** Build a concise, user/model-readable summary of why no target is directly callable. */
export function formatRoutingDiagnostics(resolved: ResolveResult): string {
  const lines: string[] = [];
  for (const target of resolved.indirect) {
    lines.push(`- ${target.server}/${target.tool}（${target.runtimeToolName}）：${target.reason}`);
  }
  for (const item of resolved.unavailable) {
    lines.push(`- ${item.reason}`);
  }
  if (lines.length === 0) {
    lines.push("- 未解析到任何已验证可用的目标工具");
  }
  return lines.join("\n");
}
