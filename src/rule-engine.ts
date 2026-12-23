import type {
  CompiledRule,
  CompositeCondition,
  ConditionNode,
  LeafCondition,
  MatchContext,
} from "./types.ts";

function safeJsonStringify(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? String(value) : serialized;
  } catch {
    // Circular structures or BigInt inside objects: fall back to a non-throwing string form.
    return String(value);
  }
}

/** Serialize an argument value according to Section 5.2 of the MVP design. */
export function serializeArgumentValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (value === null) return "null";
  return safeJsonStringify(value);
}

function evaluateLeaf(leaf: LeafCondition, context: MatchContext): boolean {
  if (leaf.type === "tool_name") {
    return context.toolName === leaf.value;
  }

  if (leaf.field !== undefined) {
    const input = context.input;
    if (typeof input !== "object" || input === null) return false;
    if (!Object.prototype.hasOwnProperty.call(input, leaf.field)) return false;
    const value = input[leaf.field];
    if (value === undefined) return false;
    return leaf.regex.test(serializeArgumentValue(value));
  }

  return leaf.regex.test(safeJsonStringify(context.input ?? {}));
}

/**
 * Evaluate a condition tree with short-circuit semantics and no side effects.
 * - AND stops at the first false child.
 * - OR stops at the first true child.
 * - NOT negates its single child.
 */
export function evaluateCondition(node: ConditionNode, context: MatchContext): boolean {
  if (node.kind === "leaf") {
    return evaluateLeaf(node, context);
  }
  return evaluateComposite(node, context);
}

function evaluateComposite(node: CompositeCondition, context: MatchContext): boolean {
  switch (node.operator) {
    case "AND":
      for (const child of node.children) {
        if (!evaluateCondition(child, context)) return false;
      }
      return true;
    case "OR":
      for (const child of node.children) {
        if (evaluateCondition(child, context)) return true;
      }
      return false;
    case "NOT":
      return !evaluateCondition(node.children[0]!, context);
  }
}

/** Evaluate rules in declaration order and return the first matching rule. */
export function matchFirstRule<T extends CompiledRule>(
  rules: readonly T[],
  context: MatchContext,
): T | undefined {
  for (const rule of rules) {
    if (evaluateCondition(rule.conditions, context)) return rule;
  }
  return undefined;
}
