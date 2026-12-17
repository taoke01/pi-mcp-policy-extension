import {
  CONFIG_DIR_NAME,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  buildBlockReason,
  buildRoutingFailureBlockReason,
  extractResultErrorSummary,
  summarizeTargets,
} from "./action-executor.ts";
import { AuditRecorder } from "./audit.ts";
import { ConfigLoader } from "./config-loader.ts";
import {
  handleStopAndAskUser,
  POLICY_STATUS_KEY,
  type FailureUiContext,
} from "./failure-handler.ts";
import { fingerprintInput, PolicyStateManager } from "./policy-state.ts";
import { matchFirstRule } from "./rule-engine.ts";
import {
  loadConfiguredServers,
  resolveAllowedTargets,
  formatRoutingDiagnostics,
  type ConfiguredServerMap,
} from "./tool-resolver.ts";
import type { MatchContext, PolicySnapshot } from "./types.ts";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toFailureUi(ctx: ExtensionContext): FailureUiContext {
  return { mode: ctx.mode, hasUI: ctx.hasUI, ui: ctx.ui };
}

export default function mcpPolicyExtension(pi: ExtensionAPI) {
  const configLoader = new ConfigLoader({ configDirName: CONFIG_DIR_NAME });
  const audit = new AuditRecorder(pi);
  let awaitingUserDecision = false;

  const stateManager = new PolicyStateManager({
    onClear: (pending, reason) => {
      audit.record("policy_cleared", {
        ruleId: pending.ruleId,
        originalToolCallId: pending.originalToolCallId,
        replacementToolCallId: pending.replacementToolCallId,
        reason,
      });
    },
  });

  function setStatus(ctx: ExtensionContext, text: string | undefined): void {
    if (!ctx.hasUI) return;
    try {
      ctx.ui.setStatus(POLICY_STATUS_KEY, text);
    } catch {
      // Status bar updates are best-effort.
    }
  }

  function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
    if (ctx.hasUI) {
      try {
        ctx.ui.notify(message, level);
        return;
      } catch {
        // Fall through to stdout for non-UI modes.
      }
    }
    if (ctx.mode === "json") {
      // Never write non-JSON lines to stdout in JSON mode (stdout is the JSONL event channel).
      console.error(message);
    } else if (ctx.mode === "print") {
      console.log(message);
    }
  }

  function restoreBaseStatus(ctx: ExtensionContext): void {
    if (awaitingUserDecision) return;
    const snapshot = configLoader.getSnapshot();
    if (snapshot.status === "invalid") {
      setStatus(ctx, "⚠ MCP Policy: 配置无效（fail-open）");
    } else if (snapshot.status === "valid" && snapshot.rules.length > 0) {
      setStatus(ctx, `MCP Policy: ${snapshot.rules.length} 条规则生效中`);
    } else {
      setStatus(ctx, undefined);
    }
  }

  function applySnapshot(ctx: ExtensionContext, snapshot: PolicySnapshot, announce: boolean): void {
    if (snapshot.status === "disabled") {
      if (announce) {
        audit.record("config_loaded", { configPath: snapshot.configPath, ruleCount: 0, outcome: "disabled" });
      }
      restoreBaseStatus(ctx);
      return;
    }

    if (snapshot.status === "invalid") {
      audit.record("config_invalid", {
        configPath: snapshot.configPath,
        errors: snapshot.errors.map((e) => ({ path: e.path, ruleId: e.ruleId, message: e.message })),
      });
      setStatus(ctx, "⚠ MCP Policy: 配置无效（fail-open）");
      if (announce) {
        const details = snapshot.errors
          .map((e) => `- ${e.path}${e.ruleId ? ` [${e.ruleId}]` : ""}: ${e.message}`)
          .join("\n");
        notify(
          ctx,
          `[MCP Policy] 配置无效，所有规则未生效（按可见 fail-open 放行）：\n${snapshot.configPath}\n${details}`,
          "error",
        );
      }
      return;
    }

    audit.record("config_loaded", { configPath: snapshot.configPath, ruleCount: snapshot.rules.length });
    restoreBaseStatus(ctx);
    if (announce && snapshot.rules.length > 0) {
      notify(ctx, `[MCP Policy] 已加载 ${snapshot.rules.length} 条工具策略规则。`, "info");
    }
  }

  function loadProjectPolicy(ctx: ExtensionContext, announce: boolean): PolicySnapshot {
    if (!ctx.isProjectTrusted()) {
      const snapshot = configLoader.setDisabled(configLoader.getConfigPath(ctx.cwd));
      setStatus(ctx, undefined);
      return snapshot;
    }
    const snapshot = configLoader.load(ctx.cwd);
    applySnapshot(ctx, snapshot, announce);
    return snapshot;
  }

  function collectConfiguredServers(cwd: string): ConfiguredServerMap {
    const merged = new Map(
      loadConfiguredServers({
        cwd,
        agentDir: getAgentDir(),
        configDirName: CONFIG_DIR_NAME,
      }),
    );
    try {
      for (const server of pi.getMcpServers()) {
        const key = server.name.replace(/[^a-zA-Z0-9_]/g, "_").replace(/-/g, "_");
        if (!merged.has(key)) {
          merged.set(
            key,
            Object.freeze({
              name: server.name,
              enabled: server.config.enabled ?? true,
              exposure: server.config.exposure,
              source: `extension:${server.extensionPath}`,
            }),
          );
        }
      }
    } catch {
      // Ignore registry read failures; file-based config still provides diagnostics.
    }
    return merged;
  }

  pi.on("session_start", async (_event, ctx) => {
    stateManager.clearAll("session_start");
    awaitingUserDecision = false;
    loadProjectPolicy(ctx, true);
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    awaitingUserDecision = false;
    restoreBaseStatus(ctx);
  });

  pi.on("tool_call", async (event, ctx) => {
    try {
      const snapshot = configLoader.getSnapshot();
      if (snapshot.status !== "valid") return undefined;

      // 1. Allow and bind an explicitly permitted replacement call for an earlier blocked call.
      const bound = stateManager.bindReplacement(event.toolCallId, event.toolName);
      if (bound) {
        audit.record("replacement_started", {
          ruleId: bound.ruleId,
          originalToolCallId: bound.originalToolCallId,
          replacementToolCallId: event.toolCallId,
          toolName: event.toolName,
        });
        setStatus(ctx, `MCP Policy: 正在执行替代工具 ${event.toolName}`);
        return undefined;
      }

      if (snapshot.rules.length === 0) return undefined;

      // 2. Evaluate rules in YAML declaration order; first match wins.
      const matchCtx: MatchContext = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: (event.input ?? {}) as Record<string, unknown>,
        mode: ctx.mode,
        ...(event.parentToolCallId !== undefined ? { parentToolCallId: event.parentToolCallId } : {}),
      };
      const rule = matchFirstRule(snapshot.rules, matchCtx);
      if (!rule) return undefined;

      audit.record("rule_matched", {
        ruleId: rule.id,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        inputFingerprint: fingerprintInput(matchCtx.input),
      });

      // 3. Resolve allowed MCP servers / tools against Pi's live tool registry.
      const pendingNamespaces = pi
        .getPendingNamespaces()
        .map((p) => ({ namespace: p.namespace.name }));
      const resolved = resolveAllowedTargets(rule.allowOnly, pi.getAllTools(), {
        activeTools: pi.getActiveTools(),
        configuredServers: collectConfiguredServers(ctx.cwd),
        pendingNamespaces,
      });

      // Section 5.5: If the current call is already an allowed target, let it through
      // instead of blocking it into a self-referential correction loop.
      if (resolved.available.some((t) => t.runtimeToolName === event.toolName)) {
        return undefined;
      }

      if (resolved.available.length > 0) {
        stateManager.createPending({
          rule,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          input: matchCtx.input,
          targets: resolved.available,
        });
        audit.record("call_blocked", {
          ruleId: rule.id,
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          allowedTargets: resolved.available.map((t) => ({
            server: t.server,
            tool: t.tool,
            runtimeToolName: t.runtimeToolName,
          })),
          outcome: "blocked_with_replacement",
        });
        setStatus(ctx, `MCP Policy: 已阻断 ${event.toolName}，等待 ${rule.id} 替代调用`);
        return {
          block: true,
          reason: buildBlockReason({
            rule,
            originalToolName: event.toolName,
            targets: resolved.available,
          }),
        };
      }

      // 4. Routing failure: still block the violating call, then run on_failure (never fail-open here).
      const diagnostics = formatRoutingDiagnostics(resolved);
      const failure = handleStopAndAskUser(
        {
          details: {
            stage: "routing",
            ruleId: rule.id,
            ruleDesc: rule.desc,
            originalToolName: event.toolName,
            targetSummary: `servers=[${rule.allowOnly.mcpServers.join(", ")}] tools=[${rule.allowOnly.tools.join(", ")}]`,
            errorSummary: diagnostics,
          },
          ctx: toFailureUi(ctx),
        },
        audit,
      );
      awaitingUserDecision = true;
      audit.record("call_blocked", {
        ruleId: rule.id,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        outcome: "routing_failed",
      });
      return {
        block: true,
        reason: buildRoutingFailureBlockReason({
          rule,
          originalToolName: event.toolName,
          diagnostics,
          stopInstruction: failure.modelInstruction,
        }),
        terminate: true,
      };
    } catch (error) {
      // Visible fail-open for unexpected internal errors: never throw out of the event handler.
      awaitingUserDecision = false;
      notify(ctx, `[MCP Policy] 内部异常，已按 fail-open 放行当前调用：${errorMessage(error)}`, "error");
      setStatus(ctx, "⚠ MCP Policy: 内部异常（已放行）");
      return undefined;
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    try {
      const pending = stateManager.takeReplacementResult(event.toolCallId);
      if (!pending) return undefined;

      if (!event.isError) {
        audit.record("replacement_succeeded", {
          ruleId: pending.ruleId,
          originalToolCallId: pending.originalToolCallId,
          replacementToolCallId: event.toolCallId,
          toolName: event.toolName,
        });
        audit.record("policy_cleared", {
          ruleId: pending.ruleId,
          originalToolCallId: pending.originalToolCallId,
          replacementToolCallId: event.toolCallId,
          reason: "replacement_succeeded",
        });
        restoreBaseStatus(ctx);
        return undefined;
      }

      const failure = handleStopAndAskUser(
        {
          details: {
            stage: "execution",
            ruleId: pending.ruleId,
            ruleDesc: pending.ruleDesc,
            originalToolName: pending.originalToolName,
            targetSummary: summarizeTargets(pending.targets),
            errorSummary: extractResultErrorSummary(event.content),
          },
          ctx: toFailureUi(ctx),
          pending,
        },
        audit,
      );
      awaitingUserDecision = true;

      // Modify the tool result returned to the model so the next turn stops controlled retries.
      return {
        content: [{ type: "text" as const, text: failure.modelInstruction }, ...event.content],
        ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
      };
    } catch (error) {
      notify(ctx, `[MCP Policy] 处理替代工具结果时发生内部异常：${errorMessage(error)}`, "error");
      return undefined;
    }
  });

  pi.on("agent_end", async (_event, ctx) => {
    stateManager.clearAll("agent_end");
    restoreBaseStatus(ctx);
  });

  pi.on("agent_settled", async (_event, ctx) => {
    stateManager.clearAll("agent_settled");
    restoreBaseStatus(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    stateManager.clearAll("session_shutdown");
    setStatus(ctx, undefined);
  });

  pi.registerCommand("mcp-policy", {
    description: "查看或重载 MCP 工具策略（用法: /mcp-policy [status|reload|clear]）",
    getArgumentCompletions: (prefix) => {
      const items = [
        { value: "status", label: "status - 查看策略状态与最近审计" },
        { value: "reload", label: "reload - 重新加载 mcp-policy.yaml 并清理旧状态" },
        { value: "clear", label: "clear - 清理当前短期替代调用状态" },
      ];
      return items.filter((item) => item.value.startsWith(prefix.trim()));
    },
    handler: async (args, ctx) => {
      const sub = args.trim().split(/\s+/)[0] || "status";
      if (sub === "reload") {
        stateManager.clearAll("config_reloaded");
        awaitingUserDecision = false;
        loadProjectPolicy(ctx, true);
        return;
      }
      if (sub === "clear") {
        const count = stateManager.clearAll("manual");
        notify(ctx, `[MCP Policy] 已清理 ${count} 条短期策略状态。`, "info");
        restoreBaseStatus(ctx);
        return;
      }

      const snapshot = configLoader.getSnapshot();
      const lines: string[] = ["[MCP Policy] 状态", `配置路径：${snapshot.configPath || "(未加载)"}`];
      if (snapshot.status === "disabled") {
        lines.push("状态：未启用（配置文件不存在，全部放行）");
      } else if (snapshot.status === "invalid") {
        lines.push("状态：配置无效（可见 fail-open，规则未生效）");
        for (const issue of snapshot.errors) {
          lines.push(`  - ${issue.path}${issue.ruleId ? ` [${issue.ruleId}]` : ""}: ${issue.message}`);
        }
      } else {
        lines.push(`状态：生效中（${snapshot.rules.length} 条规则）`);
        for (const rule of snapshot.rules) {
          lines.push(`  - ${rule.id}: ${rule.desc}`);
        }
      }
      lines.push(`短期状态：${stateManager.size()} 条等待/执行中的替代调用`);
      const recent = audit.getRecent(8);
      if (recent.length > 0) {
        lines.push("最近审计：");
        for (const entry of recent) {
          const rule = typeof entry.ruleId === "string" ? ` ${entry.ruleId}` : "";
          const tool = typeof entry.toolName === "string" ? ` ${entry.toolName}` : "";
          const reason = typeof entry.reason === "string" ? ` (${entry.reason})` : "";
          lines.push(`  - ${entry.timestamp} ${entry.event}${rule}${tool}${reason}`);
        }
      }
      notify(ctx, lines.join("\n"), snapshot.status === "invalid" ? "error" : "info");
    },
  });
}
