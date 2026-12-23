**English** | [简体中文](./README.zh-CN.md)

# pi-mcp-policy-extension

[![CI](https://github.com/taoke01/pi-mcp-policy-extension/actions/workflows/ci.yml/badge.svg)](https://github.com/taoke01/pi-mcp-policy-extension/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@tao_k/pi-mcp-policy-extension)](https://www.npmjs.com/package/@tao_k/pi-mcp-policy-extension)

A **pre-execution MCP tool policy fallback extension** for the Pi coding agent (MVP v0.2).

When system prompts fail to prevent high-cost tool calls, this extension evaluates global and project policy rules at the `tool_call` stage (before the tool actually executes), blocks clear violations, and returns real, callable MCP replacement targets along with failure-handling instructions to the model.

> **Core positioning**: System prompts handle "choosing the right tool from the start" (soft routing); the extension handles "pre-execution correction" (hard fallback). Calls that do not match any rule follow Pi's normal flow with zero additional model turns.

---

## 1. Requirements

| Item | Requirement |
| --- | --- |
| Pi (`@earendil-works/pi-coding-agent`) | `>= 1.10.0` (type-checked and integration-tested against real Pi `1.10.0` processes) |
| Node.js | `>= 22.19.0` (cross-platform: Windows / Linux / macOS, covered by CI on all three) |
| Config format | YAML (parsed with `yaml`; `uniqueKeys: true` rejects duplicate rule IDs) |
| Target MCP exposure | `"exposure": "direct"` recommended (directly callable by the model; see [Known Limitations](#8-known-limitations-and-semantic-boundaries)) |

---

## 2. Installation & Project Layout

### 2.1 Install via Pi Package Manager (Recommended)

**Local path** (clone the repository first):

```bash
git clone https://github.com/taoke01/pi-mcp-policy-extension.git
cd pi-mcp-policy-extension
npm install

# Global install (writes to ~/.pi/agent/settings.json; available in all projects)
pi install .

# Or install as a project-local package in a target project (writes to .pi/settings.json)
pi install -l /path/to/pi-mcp-policy-extension
```

> Local installs reference the source directory in place (no copying, no automatic `npm install`), so run `npm install` first. Run `/reload` inside Pi after editing code to hot-reload. You can also try it once without saving settings via `pi -e /path/to/pi-mcp-policy-extension`.

**From npm**:

```bash
pi install npm:@tao_k/pi-mcp-policy-extension
```

**From Git** (Pi clones the repository and installs production dependencies automatically):

```bash
pi install git:github.com/taoke01/pi-mcp-policy-extension@v0.2.0
```

### 2.2 Project-Local Deployment

```text
<project-root>/
├── .pi/
│   ├── extensions/
│   │   └── pi-mcp-policy-extension/
│   │       ├── package.json      # Declares the pi.extensions entry point
│   │       └── index.ts          # Re-exports the extension entry from the package root
│   └── mcp-policy.yaml           # Policy rules for the current project
└── pi-mcp-policy-extension/      # Extension source package
    ├── package.json              # Declares pi.extensions, the pi-package keyword, and dependencies
    ├── README.md / README.zh-CN.md # English / Simplified Chinese documentation
    ├── CHANGELOG.md              # Package changelog (shown by Pi after updates)
    ├── LICENSE
    ├── src/
    │   ├── index.ts              # Extension entry point and event registration
    │   ├── config-loader.ts      # YAML loading, snapshot caching, and reload
    │   ├── rule-schema.ts        # Config types, strict validation, and regex precompilation
    │   ├── rule-engine.ts        # Condition tree evaluation (AND / OR / NOT short-circuiting)
    │   ├── tool-resolver.ts      # Real MCP tool name resolution and availability checks
    │   ├── action-executor.ts    # Block-reason templates and error summaries
    │   ├── failure-handler.ts    # stop_and_ask_user and run-mode adaptation
    │   ├── policy-state.ts       # Short-lived replacement state and TTL cleanup
    │   ├── audit.ts              # Privacy-preserving audit records
    │   └── types.ts
    └── test/                     # Unit tests + real Pi subprocess integration tests
```

Install dependencies (on first setup or when upgrading `yaml`):

```bash
cd pi-mcp-policy-extension
npm install
```

> **Project trust**: `.pi/extensions/`, `.pi/settings.json`, and `.pi/mcp-policy.yaml` are loaded only after the project is trusted. Confirm the trust prompt in interactive mode, or pass `--approve` (`-a`) for one-shot non-interactive runs. Project policies are never read in untrusted projects.

### 2.3 Manual Global Directory Deployment

Copy the entire `pi-mcp-policy-extension/` directory to `~/.pi/agent/extensions/pi-mcp-policy-extension/` and run `npm install` inside it.

---

## 3. Prerequisites (Using IDEA Index as an Example)

1. The target Java project is open in IDEA, with dependency resolution and indexing complete;
2. The target MCP server (e.g., `intellij-index` / `local-mcp` / `idea`) is configured in `mcp.json` and connected;
3. The target tool is configured with an exposure mode directly callable by the model, for example:

   ```json
   {
     "mcpServers": {
       "intellij-index": {
         "url": "http://127.0.0.1:29170/index-mcp/streamable-http",
         "exposure": "direct"
       }
     }
   }
   ```

4. **Verified content granularity**: Confirm that the tool actually returns the content your task needs (symbols, method signatures, Sources JAR source code, or decompiled implementations). "IDEA can index the class" does not mean "the MCP can return the full method body";
5. Your system prompt already states a positive routing preference (e.g., "Prefer IDEA Index MCP when inspecting third-party dependency classes").

---

## 4. Global and project configuration

Save the full example in Section 4.1 to `~/.pi/agent/mcp-policy.yaml` to reuse it across projects. If you set `PI_CODING_AGENT_DIR`, place the file in that directory. The project file `.pi/mcp-policy.yaml` is optional.

- Project rules run first, followed by remaining global rules. The first match wins in declaration order within each file.
- A project rule replaces the entire global rule with the same ID, even when the new conditions do not match.
- Untrusted projects use global rules only. Each file is validated independently. An invalid file triggers a warning and leaves the other file in effect.
- Run `/mcp-policy reload` after edits, then `/mcp-policy status` to see paths, rule sources and disabled IDs.

To disable a global rule in one project, put the following in the project file. Only project files accept this form, and `enabled: false` must appear alone.

```yaml
match-rule:
  java-dependency-jar-read:
    enabled: false
```

### 4.1 Full Example

```yaml
match-rule:
  java-dependency-jar-read:
    desc: Prefer IDEA Index MCP when reading Java dependency JARs
    conditions:
      operator: AND
      children:
        - type: tool_name
          operator: equals
          value: read
        - type: arguments_regex
          field: path
          pattern: '\.jar$'
    actions:
      - type: allow_only
        mcp_servers:
          - intellij-index
        tools:
          - ide_read_file
      - type: on_failure
        strategy: stop_and_ask_user
```

### 4.2 Field Constraints

| Field | Constraint |
| --- | --- |
| `match-rule` | Map of rule ID to rule object; rule IDs must be unique, non-empty, and have no leading/trailing whitespace |
| `desc` | Required non-empty string, used in block reasons and user notifications |
| `conditions` | Required; **the root node must be a composite node** (`AND` / `OR` / `NOT`), not a leaf condition |
| `AND` / `OR` | `children` must contain at least 1 child; short-circuits on the first `false` / `true` |
| `NOT` | `children` must contain exactly 1 child; negates the child's result |
| `tool_name` | Leaf condition; `operator` only supports `equals`, matching Pi's exact tool name |
| `arguments_regex` | Leaf condition; `pattern` is a JavaScript regex (precompiled at load time); optional `field` matches **top-level arguments only** |
| Composite/leaf exclusivity | Composite nodes cannot contain `type`; leaf nodes cannot contain `children`; any unknown field is a config error |
| `actions` | Must contain exactly 1 `allow_only`; may contain at most 1 `on_failure` |
| `allow_only` | At least one non-empty array among `mcp_servers` / `tools`; supports `-`/`_` equivalent server names and full runtime tool names |
| `on_failure` | `strategy` only supports `stop_and_ask_user` (used by default when omitted) |

### 4.3 Evaluation Rules

- Multiple rules are evaluated in YAML declaration order; **the first matching rule wins** (no intersection across rules);
- When `field` is set: if the field is missing (or `undefined`), the leaf evaluates to `false`; strings are matched directly; numbers and booleans are converted to strings; `null`, objects, and arrays are JSON-serialized before matching;
- When `field` is omitted: matches against the JSON serialization of the entire tool input;
- If the current call already targets an allowed tool of that rule, it is allowed immediately to avoid self-blocking loops.

### 4.4 Advanced Examples

**Match `.jar` or `.class`, but exclude the `test-fixtures/` directory:**

```yaml
match-rule:
  java-dependency-class-or-jar:
    desc: Use IDEA Index for dependency bytecode reads (excluding test fixtures)
    conditions:
      operator: AND
      children:
        - type: tool_name
          operator: equals
          value: read
        - operator: OR
          children:
            - type: arguments_regex
              field: path
              pattern: '\.jar$'
            - type: arguments_regex
              field: path
              pattern: '\.class$'
        - operator: NOT
          children:
            - type: arguments_regex
              field: path
              pattern: '(^|[/\\])test-fixtures[/\\]'
    actions:
      - type: allow_only
        mcp_servers: [intellij-index]
        tools: [ide_read_file]
      - type: on_failure
        strategy: stop_and_ask_user
```

> **Note**: If the field is missing, `arguments_regex` evaluates to `false`, so an outer `NOT` becomes `true`. When using `NOT` exclusions, ensure the field always exists on the target tool or combine it with other required conditions to avoid over-matching.

**Restrict Shell calls to `javap` (verify high confidence via audit logs first to avoid false positives):**

```yaml
  block-javap-shell:
    desc: Disallow decompiling dependency classes via Shell javap
    conditions:
      operator: AND
      children:
        - type: tool_name
          operator: equals
          value: bash
        - type: arguments_regex
          field: command
          pattern: '\bjavap\b'
    actions:
      - type: allow_only
        mcp_servers: [intellij-index]
        tools: [ide_read_file]
      - type: on_failure
        strategy: stop_and_ask_user
```

---

## 5. Daily Usage & Commands

| Command | Description |
| --- | --- |
| `/reload` | Reloads Pi's extension runtime, re-reads both policy files, and clears old short-lived state |
| `/mcp-policy` or `/mcp-policy status` | Shows the config path, rule status, short-lived state count, and recent audit events |
| `/mcp-policy reload` | Reloads both policy files (without restarting the extension runtime) and clears old state |
| `/mcp-policy clear` | Manually clears all pending/executing short-lived replacement states |
| `/mcp-policy init` | Choose a scope and create a first rule. Asks before appending to an existing configuration |
| `/mcp-policy add` | Append one rule, rejecting duplicate IDs in the same file |
| `/mcp-policy check` | Validate both files on disk and check target availability without reloading |
| `/mcp-policy test [tool] [JSON object]` | Simulate first-match routing with loaded rules without running tools or changing pending state |

**Agent-assisted setup**

Run `/mcp-policy init`, choose project or global scope, then choose the Agent option. Only global scope is available in untrusted projects.
Ask a question or describe a policy. Follow up to refine the draft or open the full YAML editor.
Pi's current model receives the wizard conversation, draft, validation issues, scope, rule IDs and active tool names. Omit secrets.
The wizard validates one rule at a time and writes only after you confirm saving and reloading.
The manual form and YAML editor work without a model. Neither requires a preset.

Try `/mcp-policy test bash {"command":"rg TODO src"}` or use `/mcp-policy test` for interactive input.
After manual edits, run `/mcp-policy check`, then `/mcp-policy reload` before testing.
The check uses Pi's tool registry and activation state without contacting remote servers.

**Normal correction flow:**

1. Agent calls the target MCP directly: no rule matched; zero extension intervention, zero extra turns;
2. Agent calls `read('.../dep.jar')`: a rule matches; the original `read` is blocked before execution, returning a correction message containing real runtime tool names (e.g., `mcp__intellij_index__ide_read_file`);
3. Agent switches to an allowed MCP tool: the extension allows it and binds short-lived state by `toolCallId`;
4. Replacement succeeds: state is cleared and correction ends. Replacement fails or target is unavailable: enters `stop_and_ask_user`.

---

## 6. Failure Handling & Fallback Strategy

This MVP uses **visible fail-open** for **configuration and internal errors**, and **never silently allows calls that match a violation rule**:

| Scenario | Behavior | TUI / RPC | Print / JSON |
| --- | --- | --- | --- |
| Both files missing / blank | Allowed normally, no error | Suggests `/mcp-policy init` when no files are found | No output |
| Config exists but is invalid (syntax / duplicate ID / invalid regex / schema error) | Skip the invalid file and keep valid rules from the other file | One clear error + persistent `⚠ Invalid config` status | Clear error on stderr, never hangs |
| Routing failure (MCP unconfigured / disabled / disconnected / tool missing / not `direct`) | **Still blocks the original call**, runs `stop_and_ask_user` with `terminate: true` | Notifies rule, target, stage, and error summary; status marks waiting for user | Block reason includes diagnostics and stop instruction; no UI calls |
| Replacement tool fails (`tool_result.isError`) | Clears state and prepends a "stop controlled retries and wait for user" instruction to `tool_result.content` | Notifies user + status marks waiting for user | Modified tool result carries a clear stop reason; no UI calls |
| Internal extension exception | Caught, visible warning emitted, current call allowed; never throws uncaught errors onto the event bus | Error notification + status badge | Warning on stderr |

> `stop` means **stopping automatic correction and retries for this controlled operation**—it does not kill the Pi process or call `ctx.abort()` on unrelated parallel tools. The MVP never falls back to allowing command-line decompilation automatically.

---

## 7. Observability & Privacy

Writes session entries via `pi.appendEntry("mcp-policy-audit", data)` (not included in the LLM context), covering:

- `config_loaded`: config path and rule count;
- `config_invalid`: config error summary (path, rule ID, reason);
- `rule_matched`: rule ID, original tool name, `toolCallId`, input fingerprint;
- `call_blocked`: rule ID, original tool name, allowed targets (server / tool / runtimeToolName);
- `replacement_started` / `replacement_succeeded` / `replacement_failed`: replacement correlation and brief error summary (≤ 300 chars);
- `policy_cleared`: clear reason (success, failure, timeout, `agent_end`, `agent_settled`, session switch/shutdown, reload, manual clear).

**Never recorded by default**: full tool arguments, full shell commands, file contents, full MCP responses, request headers, or environment variables. Argument correlation stores only a truncated SHA-256 fingerprint (16 hex chars) of the key-sorted JSON.

---

## 8. Known Limitations and Semantic Boundaries

1. **Not a security sandbox**: `allow_only` is an allowed set inside the correction prompt, not a session-wide tool whitelist; regexes cannot prevent every obfuscation, encoding, or alternative-tool bypass;
2. **Blocks only, never proxies**: The MVP does not rewrite tool names, map arguments, or call MCP servers in the background—the Agent keeps task context and performs the switch itself;
3. **Exposure affects success**: Tools exposed as `codemode` by default are not declared directly to the model. If a target tool is not exposed as `direct` and active, this extension treats it as "not directly callable" and triggers a routing failure rather than hallucinating a tool name;
4. **Indirect Codemode calls**: The first release does not guarantee full policy correlation for indirect MCP calls made inside Codemode scripts;
5. **Top-level `field` only**: No nested paths, JSONPath, or shell AST parsing; shell rules are prone to false positives—observe audit logs before adding new ones;
6. **Parallel calls**: Multiple parallel tool calls in one assistant message are not automatically grouped into one "operation"; replacement results are correlated only by explicit `toolCallId` (multiple pending entries bind FIFO);
7. **Non-persistent state**: In-memory short-lived state (default 120s TTL while awaiting replacement, 300s TTL while executing) is cleared on agent run end, session switch, reload, or shutdown, and is not restored with sessions.

---

## 9. Troubleshooting

| Symptom | Steps |
| --- | --- |
| Changes to `.pi/mcp-policy.yaml` not taking effect | Run `/reload` or `/mcp-policy reload`; run `/mcp-policy status` to check for invalid config or untrusted project |
| `MCP server "..." is not configured` | Check server names in `~/.pi/agent/mcp.json`, `.mcp.json`, and `.pi/mcp.json`; note `local-mcp` registers as `mcp__local_mcp__...` in Pi (this extension treats `-` and `_` as equivalent) |
| `Tool is not active in the current session or not directly declared to the model` | Set `"exposure": "direct"` (or `"toolExposure": { "<tool>": "direct" }`) for the server/tool in `mcp.json`, then `/reload` |
| `MCP server is not connected or has not registered any tools yet` | Run `/mcp` in the TUI to check connection status and stderr logs (`~/.pi/agent/mcp.log`), and ensure the server is running |
| `Tool "..." not found` | Verify exact tool names with `pi mcp list` or `/mcp`; if sanitization collisions occurred (hash suffix), put the full Pi runtime tool name in `tools` |
| Rule unexpectedly matches normal calls | Check for overly broad `arguments_regex` patterns or missing `field` (which matches the entire JSON); narrow the regex and add `NOT` exclusions |

---

## 10. Testing & Verification

```bash
cd pi-mcp-policy-extension
npm run typecheck   # tsc --noEmit against real @earendil-works/pi-coding-agent types
npm test            # Node built-in test runner: unit tests + real Pi subprocess integration tests
```

Current coverage

- **Command and writer tests** cover follow-up questions, manual entry, confirmation, write conflicts, checks and simulations.

- **Unit tests (54)**: Leaf conditions and argument-type serialization, nested `AND`/`OR`/`NOT` short-circuiting, root/empty `children`/multiple `NOT` children/unknown fields/unknown operators/invalid regex/duplicate IDs/circular refs/invalid action combinations, first-match rule ordering, missing/invalid config fallback, MCP name sanitization and multi-layer `mcp.json` merging, `direct`/`codemode`/`deferred`/`hidden`/inactive discrimination, FIFO state binding and TTL cleanup, fingerprint irreversibility, TUI/RPC and Print/JSON failure handling, audit field allowlist and exception isolation;
- **Real Pi subprocess integration tests (7, using a built-in mock provider—no network or API key required)**:
  1. `read` on `.jar` blocked before execution → Agent switches to allowed MCP → state correlated and cleared;
  2. Target MCP unregistered → routing-failure block + `terminate`, no extra model turns, no hang;
  3. Replacement MCP returns error → `tool_result` stop instruction injected → Agent stops retrying and waits for user;
  4. Print mode non-interactive fallback completes normally;
  5. Invalid config → visible warning + fail-open allow, stdout stays pure JSONL in JSON mode;
  6. Current call already targets an allowed tool → allowed directly, avoiding self-blocking loops.
  7. Global policy alone blocks the original call and guides a successful replacement.

> When verifying in a real Java project, follow Section 3 to confirm the target MCP is connected, `direct`-exposed, and returns sufficient content granularity before manually testing a "read third-party dependency class" task.

---

## 11. License

[MIT](./LICENSE) © taoke01
