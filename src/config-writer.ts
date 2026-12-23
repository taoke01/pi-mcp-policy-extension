import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isMap, parseDocument, stringify, type Document } from "yaml";
import { validatePolicyDocument } from "./rule-schema.ts";
import type { PolicyScope } from "./types.ts";

export function readPolicyText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function parsePolicy(text: string, project: boolean) {
  const doc = parseDocument(text, { uniqueKeys: true, strict: true });
  if (doc.errors.length) throw doc.errors[0];
  const raw = doc.toJS({ maxAliasCount: 100 }) ?? {};
  const result = validatePolicyDocument(raw, project);
  if (!result.ok) throw new Error(result.issues.map(i => i.path + " " + i.message).join("\n"));
  return { doc, raw, rules: result.rules, disabled: result.disabledIds };
}

export function appendRule(original: string | undefined, scope: PolicyScope, draft: string) {
  const base = parsePolicy(original ?? "", scope === "project");
  const addition = parsePolicy(draft, false);
  const rule = addition.rules[0];
  if (!rule || addition.rules.length !== 1) throw new Error("请在 match-rule 下提供且仅提供一条新规则");
  const doc: Document = base.doc;
  if (doc.hasIn(["match-rule", rule.id])) throw new Error("当前文件已有同名规则，请修改 ID：" + rule.id);
  if (doc.toJS() == null) doc.contents = doc.createNode({});
  if (!isMap(doc.get("match-rule", true))) doc.set("match-rule", doc.createNode({}));
  doc.setIn(["match-rule", rule.id], doc.createNode(addition.raw["match-rule"][rule.id]));
  const text = doc.toString({ lineWidth: 0 });
  const merged = parsePolicy(text, scope === "project");
  if (merged.rules.length !== base.rules.length + 1 || merged.disabled.length !== base.disabled.length) {
    throw new Error("无法安全合并策略");
  }
  return { text, rule, preview: stringify(addition.raw) };
}

export function savePolicy(path: string, original: string | undefined, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  if (original === undefined) {
    writeFileSync(path, text, { flag: "wx", mode: 0o600 });
    return;
  }
  const temp = path + "." + randomUUID() + ".tmp";
  writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
  try {
    if (readPolicyText(path) !== original) throw new Error("配置已被其他操作修改，请重新打开向导");
    renameSync(temp, path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}
