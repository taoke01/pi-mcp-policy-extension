import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";
import { appendRule, savePolicy } from "../src/config-writer.ts";

const target = "mcp__docs__lookup";
const yaml = `match-rule:
  search:
    desc: route search
    conditions:
      operator: AND
      children:
        - { type: tool_name, operator: equals, value: bash }
        - { type: arguments_regex, field: command, pattern: '^rg ' }
    actions:
      - { type: allow_only, tools: [mcp__docs__lookup] }
`;

function harness(t: TestContext, trusted = true) {
  const cwd = mkdtempSync(join(tmpdir(), "policy-commands-"));
  const global = join(cwd, "agent");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = global;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(cwd, { recursive: true, force: true });
  });
  let run!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  const log: string[] = [];
  const selections: number[] = [];
  const inputs: string[] = [];
  const replies: string[] = [];
  const requests: string[] = [];
  const active = ["bash", target];
  extension({
    on() {}, appendEntry() {},
    registerCommand(_name: string, cmd: {handler: typeof run}) { run = cmd.handler; },
    getAllTools: () => [{ name: "bash" }, { name: target }],
    getActiveTools: () => active, getPendingNamespaces: () => [], getMcpServers: () => [],
  } as unknown as ExtensionAPI);
  const ui = {
    notify(message: string) { log.push(message); },
    setStatus() {},
    select(title: string, options: string[]) {
      log.push(title, options.join("|"));
      return options[selections.shift() ?? -1];
    },
    input: () => inputs.shift(), editor: () => inputs.shift(), confirm: () => inputs.shift() === "yes",
  };
  const ctx = {
    cwd, hasUI: true, mode: "tui", ui, isProjectTrusted: () => trusted,
    model: { id: "mock" },
    modelRegistry: {
      complete(_model: unknown, request: {messages: {content: string}[]}) {
        requests.push(request.messages[0].content);
        return { content: [{ type: "text", text: replies.shift() }], stopReason: "stop" };
      },
    },
  } as unknown as ExtensionCommandContext;
  return { log, selections, inputs, replies, requests, active, ctx, cmd: (s: string) => run(s, ctx),
    project: join(cwd, ".pi", "mcp-policy.yaml"), global: join(global, "mcp-policy.yaml") };
}

test("init: Agent asks follow-up, revises invalid draft and reloads after confirmation", async t => {
  const h = harness(t);
  h.selections.push(0, 0, 0, 0, 2);
  h.inputs.push("如何限制搜索？", "只限制 rg", "修正", "yes");
  h.replies.push("要限制哪些命令？", "```yaml\nmatch-rule: {}\n```", "已修正\n```yaml\n" + yaml + "```");
  await h.cmd("init");
  assert.match(h.requests[1], /要限制哪些命令/);
  assert.match(h.requests[2], /仅提供一条/);
  assert.match(h.requests[2], /mcp__docs__lookup/);
  assert.match(readFileSync(h.project, "utf8"), /search/);
  await h.cmd('test bash {"command": "rg abc"}');
  assert.match(h.log.at(-1)!, /search · 阻断并要求改用/);
  await h.cmd('test bash {"command":"ls"}');
  assert.match(h.log.at(-1)!, /未命中/);
  await h.cmd("test bash []");
  assert.match(h.log.at(-1)!, /JSON 对象/);
  h.active.pop();
  await h.cmd("check");
  assert.match(h.log.at(-1)!, /无可用目标/);
  h.inputs.push("bash", '{"command":"rg abc"}');
  await h.cmd("test");
  assert.match(h.log.at(-1)!, /阻断并停止/);
  writeFileSync(h.project, "broken: [");
  await h.cmd("check");
  assert.match(h.log.at(-1)!, /YAML 解析失败/);
  await h.cmd('test bash {"command":"rg abc"}');
  assert.match(h.log.at(-1)!, /search/);
});

test("add: manual form, untrusted project uses global only, cancel leaves file untouched", async t => {
  const h = harness(t, false);
  h.selections.push(0, 1, 0, 0, 2);
  h.inputs.push("manual", "all bash", "", "yes");
  await h.cmd("add");
  assert.ok(!existsSync(h.project));
  const before = readFileSync(h.global, "utf8");
  assert.match(before, /manual/);
  h.selections.push(0, 2, 2);
  h.inputs.push(yaml, "no");
  await h.cmd("add");
  assert.equal(readFileSync(h.global, "utf8"), before);
  h.selections.push(0, 2, 2);
  h.inputs.push(yaml, "yes");
  await h.cmd("add");
  assert.match(readFileSync(h.global, "utf8"), /search/);
  await h.cmd('test bash {"command":"rg abc"}');
  assert.match(h.log.at(-1)!, /global.*manual/);
});

test("writer preserves comments and disabled rules, rejects conflicts, bad regex and stale edits", t => {
  const h = harness(t);
  const original = "# keep\nmatch-rule:\n  disabled: {enabled: false}\n";
  const merged = appendRule(original, "project", yaml);
  assert.match(merged.text, /# keep/);
  assert.match(merged.text, /enabled: false/);
  assert.throws(() => appendRule(merged.text, "project", yaml), /同名/);
  assert.throws(() => appendRule(original, "project", yaml.replace("search:", "disabled:")), /同名/);
  assert.throws(() => appendRule(original, "project", yaml.replace("^rg ", "[")), /正则/);
  assert.throws(() => appendRule("bad: 1", "project", yaml));
  savePolicy(h.project, undefined, original);
  assert.throws(() => savePolicy(h.project, "stale", merged.text), /其他操作/);
  assert.equal(readFileSync(h.project, "utf8"), original);
});
