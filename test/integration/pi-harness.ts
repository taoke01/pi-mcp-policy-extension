/**
 * Test-only Pi extension used by `integration-smoke.test.ts`.
 *
 * Registers:
 * - A deterministic in-process mock model provider (`policy-mock/mock-model`) that:
 *   1. Calls `read` on a `.jar` file;
 *   2. Calls the allowed MCP replacement once it sees the policy block reason;
 *   3. Emits a final text marker once it observes the replacement result.
 * - A mock `mcp__intellij_index__ide_read_file` tool (`direct` exposure).
 *
 * Writes a JSON report to `POLICY_SMOKE_REPORT` on `agent_settled` so the parent
 * test runner can assert what happened inside a real Pi process without network access.
 */
import { writeFileSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import type { Api, AssistantMessage, Model, ToolCall, TranscriptContext } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MOCK_API = "policy-mock-api" as Api;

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

export default function smokeHarness(pi: ExtensionAPI) {
  const mode = process.env.POLICY_SMOKE_MODE ?? "success";
  const reportPath = process.env.POLICY_SMOKE_REPORT;
  const report: SmokeReport = {
    modelTurns: 0,
    sawBlockReason: false,
    sawRoutingFailure: false,
    sawExecutionStopInstruction: false,
    replacementExecutions: 0,
    finalText: "",
    toolResults: [],
    auditEvents: [],
  };

  if (mode !== "routing-failure") {
    pi.registerTool({
      name: "mcp__intellij_index__ide_read_file",
      label: "IDE Read File (Mock)",
      description: "Read a Java dependency class via IDEA Index (integration-test mock)",
      exposure: "direct",
      namespace: { name: "mcp__intellij_index", aliases: ["intellij-index"] },
      parameters: Type.Object({
        className: Type.String(),
      }),
      async execute() {
        report.replacementExecutions++;
        if (mode === "execution-failure") {
          return {
            content: [{ type: "text" as const, text: "IDEA index is still building (simulated failure)" }],
            details: {},
            isError: true,
          };
        }
        return {
          content: [{ type: "text" as const, text: "public class App { /* indexed source */ }" }],
          details: {},
        };
      },
    });
  }

  function makeMessage(model: Model<Api>, content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
    return {
      role: "assistant",
      content,
      api: MOCK_API,
      provider: "policy-mock",
      model: model.id,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason,
      timestamp: Date.now(),
    };
  }

  pi.registerProvider("policy-mock", {
    name: "Policy Mock",
    baseUrl: "http://127.0.0.1:1",
    apiKey: "mock-key",
    api: MOCK_API,
    models: [
      {
        id: "mock-model",
        name: "Policy Mock Model",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 4096,
      },
    ],
    streamSimple(model, context: TranscriptContext) {
      const stream = createAssistantMessageEventStream();
      report.modelTurns++;

      const toolResults = context.messages.filter((m) => m.role === "toolResult");
      for (const tr of toolResults) {
        const text = tr.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("\n");
        const existing = report.toolResults.find((r) => r.toolName === tr.toolName);
        if (!existing) {
          report.toolResults.push({ toolName: tr.toolName, isError: tr.isError, text });
        }
        if (tr.toolName === "read" && text.includes("[MCP Policy] 已阻止")) {
          report.sawBlockReason = true;
          if (text.includes("没有可直接调用的替代目标")) report.sawRoutingFailure = true;
        }
        if (tr.toolName === "mcp__intellij_index__ide_read_file" && text.includes("stop_and_ask_user")) {
          report.sawExecutionStopInstruction = true;
        }
      }

      const partial = makeMessage(model, [], "pending");
      stream.push({ type: "start", partial });

      const emitToolCall = (id: string, name: string, args: Record<string, string>) => {
        const toolCall: ToolCall = { type: "toolCall", id, name, arguments: args };
        const message = makeMessage(model, [toolCall], "toolUse");
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
        stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(args), partial: message });
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
        stream.push({ type: "done", reason: "toolUse", message });
      };

      const emitText = (text: string) => {
        const message = makeMessage(model, [{ type: "text", text }], "stop");
        stream.push({ type: "text_start", contentIndex: 0, partial: message });
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
        stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
        stream.push({ type: "done", reason: "stop", message });
      };

      const hasReplacementResult = toolResults.some((tr) => tr.toolName === "mcp__intellij_index__ide_read_file");
      if (mode === "self-target") {
        if (toolResults.length === 0) {
          emitToolCall("call-direct-mcp", "mcp__intellij_index__ide_read_file", { className: "App.jar" });
        } else {
          report.finalText = "SMOKE_SELF_TARGET_ALLOWED";
          emitText(report.finalText);
        }
      } else if (toolResults.length === 0) {
        emitToolCall("call-read-jar", "read", { path: "D:/repo/libs/dep-1.0.jar" });
      } else if (hasReplacementResult) {
        const replacement = report.toolResults.find((r) => r.toolName === "mcp__intellij_index__ide_read_file");
        if (replacement?.isError) {
          report.finalText = "SMOKE_STOPPED_AFTER_EXECUTION_FAILURE";
          emitText(report.finalText);
        } else {
          report.finalText = "SMOKE_SUCCESS";
          emitText(report.finalText);
        }
      } else if (report.sawRoutingFailure) {
        report.finalText = "SMOKE_STOPPED_AFTER_ROUTING_FAILURE";
        emitText(report.finalText);
      } else if (report.sawBlockReason) {
        emitToolCall("call-replacement", "mcp__intellij_index__ide_read_file", { className: "com.example.App" });
      } else if (mode === "invalid-config") {
        report.finalText = "SMOKE_FAIL_OPEN_READ_EXECUTED";
        emitText(report.finalText);
      } else {
        report.finalText = "SMOKE_UNEXPECTED_PATH";
        emitText(report.finalText);
      }

      return stream;
    },
  });

  pi.on("agent_settled", async (_event, ctx) => {
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === "mcp-policy-audit") {
        const data = entry.data as { event?: string } | undefined;
        if (data?.event) report.auditEvents.push(data.event);
      }
    }
    if (reportPath) {
      writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
    }
  });
}
