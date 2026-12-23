import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { validatePolicyDocument } from "./rule-schema.ts";
import type { CompiledRule, ConfigIssue, PolicyScope, PolicySnapshot } from "./types.ts";

export interface ConfigLoaderOptions {
  /** Pi's project config directory name (`CONFIG_DIR_NAME`, defaults to `.pi`). */
  configDirName?: string;
  /** Policy file name inside the config directory (defaults to `mcp-policy.yaml`). */
  fileName?: string;
  agentDir?: string;
  now?: () => number;
}

function formatYamlError(error: unknown): string {
  if (error instanceof Error) {
    // yaml's YAMLParseError appends a multi-line code frame to `message`; keep the first line concise.
    return error.message.split("\n")[0] ?? error.message;
  }
  return String(error);
}

interface Layer {
  rules: readonly CompiledRule[];
  disabledIds: readonly string[];
}

function readLayer(path: string, scope: PolicyScope, errors: ConfigIssue[]): Layer | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      errors.push({ path, message: `无法读取配置文件: ${String(error)}` });
    }
    return;
  }

  try {
    const doc = parseDocument(text, { uniqueKeys: true, strict: true });
    if (doc.errors.length) {
      for (const error of doc.errors) {
        const pos = error.linePos?.[0];
        errors.push({
          path,
          message: `YAML 解析失败: ${pos ? `第 ${pos.line} 行:${pos.col} ` : ""}${formatYamlError(error)}`,
        });
      }
      return;
    }
    const result = validatePolicyDocument(doc.toJS({ maxAliasCount: 100 }) ?? {}, scope === "project");
    if (result.ok) return result;
    for (const issue of result.issues) {
      errors.push({ ...issue, path, message: `${issue.path}: ${issue.message}` });
    }
  } catch (error) {
    errors.push({ path, message: `YAML 解析失败: ${formatYamlError(error)}` });
  }
}

function withSource(rules: readonly CompiledRule[], source: PolicyScope) {
  return rules.map((rule) => Object.freeze({ ...rule, source }));
}

export class ConfigLoader {
  private readonly configDirName: string;
  private readonly fileName: string;
  private readonly globalPath?: string;
  private readonly now: () => number;
  private snapshot: PolicySnapshot;

  constructor(options: ConfigLoaderOptions = {}) {
    this.configDirName = options.configDirName ?? ".pi";
    this.fileName = options.fileName ?? "mcp-policy.yaml";
    this.globalPath = options.agentDir && join(options.agentDir, this.fileName);
    this.now = options.now ?? Date.now;
    this.snapshot = Object.freeze({
      status: "disabled", configPath: "", projectTrusted: false, loadedAt: this.now(),
      rules: Object.freeze([]), disabledIds: Object.freeze([]), errors: Object.freeze([]),
    });
  }

  getConfigPath(cwd: string): string {
    return join(cwd, this.configDirName, this.fileName);
  }

  getSnapshot(): PolicySnapshot {
    return this.snapshot;
  }

  load(cwd: string, projectTrusted = true): PolicySnapshot {
    const configPath = this.getConfigPath(cwd);
    const errors: ConfigIssue[] = [];
    const global = this.globalPath ? readLayer(this.globalPath, "global", errors) : undefined;
    const project = projectTrusted ? readLayer(configPath, "project", errors) : undefined;
    const disabledIds = project?.disabledIds ?? Object.freeze([]);
    const local = project?.rules ?? [];
    const shadowed = new Set([...disabledIds, ...local.map((rule) => rule.id)]);
    const inherited = global?.rules.filter((rule) => !shadowed.has(rule.id)) ?? [];
    const rules = Object.freeze([...withSource(local, "project"), ...withSource(inherited, "global")]);
    const status = errors.length ? (rules.length ? "partial" : "invalid") : (global || project ? "valid" : "disabled");
    this.snapshot = Object.freeze({
      status, configPath, globalPath: this.globalPath, projectTrusted, loadedAt: this.now(),
      rules, disabledIds, errors: Object.freeze(errors.map((issue) => Object.freeze(issue))),
    });
    return this.snapshot;
  }
}
