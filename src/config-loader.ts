import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { validatePolicyDocument } from "./rule-schema.ts";
import type { ConfigIssue, PolicySnapshot } from "./types.ts";

export interface ConfigLoaderOptions {
  /** Pi's project config directory name (`CONFIG_DIR_NAME`, defaults to `.pi`). */
  configDirName?: string;
  /** Policy file name inside the config directory (defaults to `mcp-policy.yaml`). */
  fileName?: string;
  now?: () => number;
}

function formatYamlError(error: unknown): string {
  if (error instanceof Error) {
    // yaml's YAMLParseError appends a multi-line code frame to `message`; keep the first line concise.
    return error.message.split("\n")[0] ?? error.message;
  }
  return String(error);
}

function freezeSnapshot(snapshot: PolicySnapshot): PolicySnapshot {
  return Object.freeze(snapshot);
}

/**
 * Reads `<cwd>/<configDirName>/mcp-policy.yaml` and produces immutable snapshots.
 * Never throws: unreadable or invalid files produce an `invalid` snapshot (visible fail-open).
 */
export class ConfigLoader {
  private readonly configDirName: string;
  private readonly fileName: string;
  private readonly now: () => number;
  private snapshot: PolicySnapshot;

  constructor(options: ConfigLoaderOptions = {}) {
    this.configDirName = options.configDirName ?? ".pi";
    this.fileName = options.fileName ?? "mcp-policy.yaml";
    this.now = options.now ?? Date.now;
    this.snapshot = freezeSnapshot({
      status: "disabled",
      configPath: "",
      loadedAt: this.now(),
      rules: [],
      errors: [],
    });
  }

  getConfigPath(cwd: string): string {
    return join(cwd, this.configDirName, this.fileName);
  }

  getSnapshot(): PolicySnapshot {
    return this.snapshot;
  }

  /** Mark policy as disabled without reading disk (e.g. untrusted project). */
  setDisabled(configPath = ""): PolicySnapshot {
    this.snapshot = freezeSnapshot({
      status: "disabled",
      configPath,
      loadedAt: this.now(),
      rules: [],
      errors: [],
    });
    return this.snapshot;
  }

  load(cwd: string): PolicySnapshot {
    const configPath = this.getConfigPath(cwd);
    const loadedAt = this.now();

    let text: string;
    try {
      text = readFileSync(configPath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        this.snapshot = freezeSnapshot({
          status: "disabled",
          configPath,
          loadedAt,
          rules: [],
          errors: [],
        });
        return this.snapshot;
      }
      this.snapshot = freezeSnapshot({
        status: "invalid",
        configPath,
        loadedAt,
        rules: [],
        errors: Object.freeze([
          Object.freeze({
            path: configPath,
            message: `无法读取配置文件: ${error instanceof Error ? error.message : String(error)}`,
          }),
        ]),
      });
      return this.snapshot;
    }

    if (text.trim().length === 0) {
      this.snapshot = freezeSnapshot({
        status: "valid",
        configPath,
        loadedAt,
        rules: Object.freeze([]),
        errors: [],
      });
      return this.snapshot;
    }

    let data: unknown;
    try {
      const doc = parseDocument(text, { uniqueKeys: true, strict: true });
      if (doc.errors.length > 0) {
        const errors: ConfigIssue[] = doc.errors.map((err) => {
          const line = err.linePos?.[0]?.line;
          const col = err.linePos?.[0]?.col;
          const where = line !== undefined ? `第 ${line} 行${col !== undefined ? `:${col}` : ""}` : configPath;
          return Object.freeze({
            path: where,
            message: `YAML 解析失败: ${formatYamlError(err)}`,
          });
        });
        this.snapshot = freezeSnapshot({
          status: "invalid",
          configPath,
          loadedAt,
          rules: [],
          errors: Object.freeze(errors),
        });
        return this.snapshot;
      }
      data = doc.toJS({ maxAliasCount: 100 });
      if (data === null || data === undefined) {
        // Comment-only or empty YAML document (e.g. `---`).
        this.snapshot = freezeSnapshot({
          status: "valid",
          configPath,
          loadedAt,
          rules: Object.freeze([]),
          errors: [],
        });
        return this.snapshot;
      }
    } catch (error) {
      this.snapshot = freezeSnapshot({
        status: "invalid",
        configPath,
        loadedAt,
        rules: [],
        errors: Object.freeze([
          Object.freeze({ path: configPath, message: `YAML 解析失败: ${formatYamlError(error)}` }),
        ]),
      });
      return this.snapshot;
    }

    const result = validatePolicyDocument(data);
    if (!result.ok) {
      this.snapshot = freezeSnapshot({
        status: "invalid",
        configPath,
        loadedAt,
        rules: [],
        errors: Object.freeze([...result.issues]),
      });
      return this.snapshot;
    }

    this.snapshot = freezeSnapshot({
      status: "valid",
      configPath,
      loadedAt,
      rules: result.rules,
      errors: [],
    });
    return this.snapshot;
  }
}
