import type {
  AllowOnlyAction,
  CompiledRule,
  CompositeCondition,
  ConditionNode,
  ConfigIssue,
  FailureStrategy,
  LeafCondition,
  LogicalOperator,
  OnFailureAction,
} from "./types.ts";

const MAX_CONDITION_DEPTH = 32;
const ROOT_KEYS = ["match-rule"] as const;
const RULE_KEYS = ["desc", "conditions", "actions"] as const;
const COMPOSITE_KEYS = ["operator", "children"] as const;
const TOOL_NAME_KEYS = ["type", "operator", "value"] as const;
const ARGUMENTS_REGEX_KEYS = ["type", "field", "pattern"] as const;
const ALLOW_ONLY_KEYS = ["type", "mcp_servers", "tools"] as const;
const ON_FAILURE_KEYS = ["type", "strategy"] as const;
const LOGICAL_OPERATORS = new Set(["AND", "OR", "NOT"]);

export type ValidationResult =
  | { ok: true; rules: readonly CompiledRule[]; disabledIds: readonly string[] }
  | { ok: false; issues: readonly ConfigIssue[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  ruleId: string | undefined,
  issues: ConfigIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      issues.push({ path: `${path}.${key}`, ruleId, message: `未知字段 "${key}"` });
    }
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validateStringArray(
  value: unknown,
  path: string,
  ruleId: string,
  issues: ConfigIssue[],
): string[] | undefined {
  if (!Array.isArray(value)) {
    issues.push({ path, ruleId, message: "必须是字符串数组" });
    return undefined;
  }
  const result: string[] = [];
  let valid = true;
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (!isNonEmptyString(item)) {
      issues.push({ path: `${path}[${i}]`, ruleId, message: "必须是非空字符串" });
      valid = false;
    } else {
      result.push(item);
    }
  }
  return valid ? [...new Set(result)] : undefined;
}

function validateCondition(
  raw: unknown,
  path: string,
  ruleId: string,
  isRoot: boolean,
  depth: number,
  ancestors: Set<object>,
  issues: ConfigIssue[],
): ConditionNode | undefined {
  if (depth > MAX_CONDITION_DEPTH) {
    issues.push({ path, ruleId, message: `条件嵌套超过最大深度 ${MAX_CONDITION_DEPTH}` });
    return undefined;
  }
  if (!isPlainObject(raw)) {
    issues.push({ path, ruleId, message: "条件必须是对象" });
    return undefined;
  }
  if (ancestors.has(raw)) {
    issues.push({ path, ruleId, message: "条件树存在循环引用（请检查 YAML 锚点/别名）" });
    return undefined;
  }
  ancestors.add(raw);
  try {
    if (hasOwn(raw, "type")) {
      if (hasOwn(raw, "children")) {
        issues.push({
          path,
          ruleId,
          message: "组合节点不能包含 type，叶子节点不能包含 children",
        });
        return undefined;
      }
      if (isRoot) {
        issues.push({ path, ruleId, message: "根节点必须是组合节点（AND / OR / NOT）" });
      }

      const type = raw.type;
      if (type === "tool_name") {
        checkUnknownKeys(raw, TOOL_NAME_KEYS, path, ruleId, issues);
        if (raw.operator !== "equals") {
          issues.push({
            path: `${path}.operator`,
            ruleId,
            message: `tool_name 仅支持 operator: equals，收到 ${JSON.stringify(raw.operator)}`,
          });
          return undefined;
        }
        const value = raw.value;
        if (!isNonEmptyString(value)) {
          issues.push({ path: `${path}.value`, ruleId, message: "value 必须是非空字符串" });
          return undefined;
        }
        return Object.freeze({
          kind: "leaf",
          type: "tool_name",
          operator: "equals",
          value,
        });
      }

      if (type === "arguments_regex") {
        checkUnknownKeys(raw, ARGUMENTS_REGEX_KEYS, path, ruleId, issues);
        const pattern = raw.pattern;
        const field = raw.field;
        if (!isNonEmptyString(pattern)) {
          issues.push({ path: `${path}.pattern`, ruleId, message: "pattern 必须是非空字符串" });
          return undefined;
        }
        if (hasOwn(raw, "field") && !isNonEmptyString(field)) {
          issues.push({ path: `${path}.field`, ruleId, message: "field 必须是非空字符串（仅支持顶层参数）" });
          return undefined;
        }

        let regex: RegExp;
        try {
          // No "g" flag: precompiled regexes stay stateless across .test() calls.
          regex = new RegExp(pattern);
        } catch (error) {
          issues.push({
            path: `${path}.pattern`,
            ruleId,
            message: `非法正则 ${JSON.stringify(pattern)}: ${error instanceof Error ? error.message : String(error)}`,
          });
          return undefined;
        }

        const leaf: LeafCondition = Object.freeze({
          kind: "leaf",
          type: "arguments_regex",
          ...(typeof field === "string" ? { field } : {}),
          pattern,
          regex,
        });
        return leaf;
      }

      issues.push({
        path: `${path}.type`,
        ruleId,
        message: `未知条件类型 ${JSON.stringify(type)}（支持 tool_name / arguments_regex）`,
      });
      return undefined;
    }

    checkUnknownKeys(raw, COMPOSITE_KEYS, path, ruleId, issues);
    const operator = raw.operator;
    if (typeof operator !== "string" || !LOGICAL_OPERATORS.has(operator)) {
      issues.push({
        path: `${path}.operator`,
        ruleId,
        message: `未知组合 operator ${JSON.stringify(operator)}（支持 AND / OR / NOT）`,
      });
      return undefined;
    }
    if (!Array.isArray(raw.children)) {
      issues.push({ path: `${path}.children`, ruleId, message: "组合节点的 children 必须是数组" });
      return undefined;
    }

    const logical = operator as LogicalOperator;
    if ((logical === "AND" || logical === "OR") && raw.children.length === 0) {
      issues.push({ path: `${path}.children`, ruleId, message: `${logical} 的 children 至少包含一个子条件` });
      return undefined;
    }
    if (logical === "NOT" && raw.children.length !== 1) {
      issues.push({ path: `${path}.children`, ruleId, message: "NOT 的 children 必须且只能包含一个子条件" });
      return undefined;
    }

    const children: ConditionNode[] = [];
    let allValid = true;
    for (let i = 0; i < raw.children.length; i++) {
      const child = validateCondition(
        raw.children[i],
        `${path}.children[${i}]`,
        ruleId,
        false,
        depth + 1,
        ancestors,
        issues,
      );
      if (child) children.push(child);
      else allValid = false;
    }
    if (!allValid) return undefined;

    const composite: CompositeCondition = Object.freeze({
      kind: "composite",
      operator: logical,
      children: Object.freeze(children),
    });
    return composite;
  } finally {
    ancestors.delete(raw);
  }
}

function validateRule(
  id: string,
  raw: unknown,
  path: string,
  issues: ConfigIssue[],
): CompiledRule | undefined {
  if (!isPlainObject(raw)) {
    issues.push({ path, ruleId: id, message: "规则必须是对象" });
    return undefined;
  }
  checkUnknownKeys(raw, RULE_KEYS, path, id, issues);

  if (!isNonEmptyString(raw.desc)) {
    issues.push({ path: `${path}.desc`, ruleId: id, message: "desc 必须是非空字符串" });
  }

  let conditions: CompositeCondition | undefined;
  if (!hasOwn(raw, "conditions")) {
    issues.push({ path: `${path}.conditions`, ruleId: id, message: "缺少 conditions" });
  } else {
    const node = validateCondition(
      raw.conditions,
      `${path}.conditions`,
      id,
      true,
      1,
      new Set(),
      issues,
    );
    if (node?.kind === "composite") conditions = node;
  }

  let allowOnly: AllowOnlyAction | undefined;
  let onFailure: OnFailureAction | undefined;
  if (!hasOwn(raw, "actions") || !Array.isArray(raw.actions) || raw.actions.length === 0) {
    issues.push({ path: `${path}.actions`, ruleId: id, message: "actions 必须是非空数组" });
  } else {
    let allowCount = 0;
    let failureCount = 0;
    for (let i = 0; i < raw.actions.length; i++) {
      const action = raw.actions[i];
      const actionPath = `${path}.actions[${i}]`;
      if (!isPlainObject(action)) {
        issues.push({ path: actionPath, ruleId: id, message: "动作必须是对象" });
        continue;
      }
      if (action.type === "allow_only") {
        allowCount++;
        checkUnknownKeys(action, ALLOW_ONLY_KEYS, actionPath, id, issues);
        const hasServers = hasOwn(action, "mcp_servers");
        const hasTools = hasOwn(action, "tools");
        const mcpServers = hasServers
          ? validateStringArray(action.mcp_servers, `${actionPath}.mcp_servers`, id, issues)
          : [];
        const tools = hasTools
          ? validateStringArray(action.tools, `${actionPath}.tools`, id, issues)
          : [];
        if ((hasServers && !mcpServers) || (hasTools && !tools)) continue;
        if ((!mcpServers || mcpServers.length === 0) && (!tools || tools.length === 0)) {
          issues.push({
            path: actionPath,
            ruleId: id,
            message: "allow_only 必须至少配置一个非空 mcp_servers 或 tools",
          });
          continue;
        }
        if (allowCount > 1) {
          issues.push({ path: actionPath, ruleId: id, message: "每个规则最多只能配置一个 allow_only 动作" });
          continue;
        }
        allowOnly = Object.freeze({
          type: "allow_only",
          mcpServers: Object.freeze(mcpServers ?? []),
          tools: Object.freeze(tools ?? []),
        });
      } else if (action.type === "on_failure") {
        failureCount++;
        checkUnknownKeys(action, ON_FAILURE_KEYS, actionPath, id, issues);
        if (action.strategy !== "stop_and_ask_user") {
          issues.push({
            path: `${actionPath}.strategy`,
            ruleId: id,
            message: `不支持的失败策略 ${JSON.stringify(action.strategy)}（MVP 仅支持 stop_and_ask_user）`,
          });
          continue;
        }
        if (failureCount > 1) {
          issues.push({ path: actionPath, ruleId: id, message: "每个规则最多只能配置一个 on_failure 动作" });
          continue;
        }
        onFailure = Object.freeze({ type: "on_failure", strategy: "stop_and_ask_user" });
      } else {
        issues.push({
          path: `${actionPath}.type`,
          ruleId: id,
          message: `未知动作类型 ${JSON.stringify(action.type)}（支持 allow_only / on_failure）`,
        });
      }
    }
    if (allowCount === 0) {
      issues.push({ path: `${path}.actions`, ruleId: id, message: "actions 必须包含一个 allow_only 动作" });
    }
  }

  if (!conditions || !allowOnly || !isNonEmptyString(raw.desc)) return undefined;

  return Object.freeze({
    id,
    desc: raw.desc,
    conditions,
    allowOnly,
    onFailure: onFailure ?? Object.freeze({ type: "on_failure", strategy: "stop_and_ask_user" as FailureStrategy }),
  });
}

/**
 * Validate parsed YAML data and build an immutable rule snapshot with precompiled regexes.
 * Collects all structural errors instead of stopping at the first one.
 */
export function validatePolicyDocument(raw: unknown, allowDisable = false): ValidationResult {
  const issues: ConfigIssue[] = [];
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      issues: [{ path: "<root>", message: "配置文件根节点必须是对象（包含 match-rule 映射）" }],
    };
  }
  checkUnknownKeys(raw, ROOT_KEYS, "<root>", undefined, issues);

  if (!hasOwn(raw, "match-rule") || raw["match-rule"] === null || raw["match-rule"] === undefined) {
    return issues.length > 0 ? { ok: false, issues } : { ok: true, rules: Object.freeze([]), disabledIds: Object.freeze([]) };
  }

  const matchRule = raw["match-rule"];
  if (!isPlainObject(matchRule)) {
    issues.push({ path: "match-rule", message: "match-rule 必须是规则 ID 到规则对象的映射" });
    return { ok: false, issues };
  }

  const disabledIds: string[] = [];
  const seenIds = new Set<string>();
  const rules: CompiledRule[] = [];
  for (const [rawId, ruleRaw] of Object.entries(matchRule)) {
    const path = `match-rule.${rawId}`;
    if (!isNonEmptyString(rawId) || rawId !== rawId.trim() || /[\x00-\x1f]/.test(rawId)) {
      issues.push({ path, message: `非法规则 ID ${JSON.stringify(rawId)}（不能为空、首尾空白或控制字符）` });
      continue;
    }
    if (seenIds.has(rawId)) {
      issues.push({ path, ruleId: rawId, message: `重复的规则 ID "${rawId}"` });
      continue;
    }
    seenIds.add(rawId);
    if (allowDisable && isPlainObject(ruleRaw) && ruleRaw.enabled === false) {
      checkUnknownKeys(ruleRaw, ["enabled"], path, rawId, issues);
      disabledIds.push(rawId);
      continue;
    }
    const rule = validateRule(rawId, ruleRaw, path, issues);
    if (rule) rules.push(rule);
  }

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, rules: Object.freeze(rules), disabledIds: Object.freeze(disabledIds) };
}
