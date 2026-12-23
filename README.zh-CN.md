[English](./README.md) | **简体中文**

# pi-mcp-policy-extension

[![CI](https://github.com/taoke01/pi-mcp-policy-extension/actions/workflows/ci.yml/badge.svg)](https://github.com/taoke01/pi-mcp-policy-extension/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@tao_k/pi-mcp-policy-extension)](https://www.npmjs.com/package/@tao_k/pi-mcp-policy-extension)

Pi Agent 的 **MCP 工具策略兜底扩展**（MVP v0.2 实现）。

当系统提示词未能阻止高成本工具调用时，本扩展在 `tool_call` 阶段（工具实际执行前）依据全局和项目级策略 识别明确违例，阻断原调用，并向模型返回真实可用的 MCP 替代目标与失败降级要求。

> **核心定位**：系统提示词负责“一开始选对”（软路由），Extension 只负责“执行前纠偏”（硬兜底）。未命中规则的调用完全沿用 Pi 原流程，不增加任何模型轮次。

---

## 1. 支持版本与运行环境

| 项目 | 要求 |
| --- | --- |
| Pi (`@earendil-works/pi-coding-agent`) | `>= 1.10.0`（已在 `1.10.0` 上完成类型检查与真实进程集成测试） |
| Node.js | `>= 22.19.0`（跨平台支持 Windows / Linux / macOS，CI 覆盖三大平台） |
| 配置格式 | YAML（使用 `yaml` 解析，`uniqueKeys: true` 拒绝重复规则 ID） |
| 目标 MCP 暴露方式 | 推荐 `"exposure": "direct"`（模型可直接调用；见[已知限制](#8-已知限制与语义边界)） |

---

## 2. 安装与目录结构

### 2.1 通过 Pi 包管理器安装（推荐）

**本地路径安装**（克隆仓库后指向本地目录）：

```bash
git clone https://github.com/taoke01/pi-mcp-policy-extension.git
cd pi-mcp-policy-extension
npm install

# 全局安装（写入 ~/.pi/agent/settings.json，所有项目可用）
pi install .

# 或在目标业务项目中安装为项目级包（写入该项目的 .pi/settings.json）
pi install -l /path/to/pi-mcp-policy-extension
```

> 本地安装直接引用源码目录（不复制文件、不自动执行 `npm install`），需先执行 `npm install`；修改代码后在 Pi 中执行 `/reload` 即可热重载。也可用 `pi -e /path/to/pi-mcp-policy-extension` 临时试用（不写入配置）。

**npm 安装**：

```bash
pi install npm:@tao_k/pi-mcp-policy-extension
```

**Git 安装**（Pi 自动克隆仓库并安装生产依赖）：

```bash
pi install git:github.com/taoke01/pi-mcp-policy-extension@v0.2.0
```

### 2.2 随业务项目本地部署

```text
<项目根目录>/
├── .pi/
│   ├── extensions/
│   │   └── pi-mcp-policy-extension/
│   │       ├── package.json      # 声明 pi.extensions 入口
│   │       └── index.ts          # 转发导出根目录扩展入口
│   └── mcp-policy.yaml           # 当前项目的策略规则
└── pi-mcp-policy-extension/      # 扩展源码包
    ├── package.json              # 包含 pi.extensions、pi-package 关键字与依赖声明
    ├── README.md / README.zh-CN.md # 英文 / 中文说明文档
    ├── CHANGELOG.md              # 包更新日志（Pi 更新后自动展示）
    ├── LICENSE
    ├── src/
    │   ├── index.ts              # 扩展入口与事件注册
    │   ├── config-loader.ts      # YAML 读取、快照缓存与重载
    │   ├── rule-schema.ts        # 配置类型、严格校验与正则预编译
    │   ├── rule-engine.ts        # 条件树求值（AND / OR / NOT 短路）
    │   ├── tool-resolver.ts      # MCP 真实工具名解析与可用性检查
    │   ├── action-executor.ts    # 阻断原因模板与错误摘要
    │   ├── failure-handler.ts    # stop_and_ask_user 与运行模式适配
    │   ├── policy-state.ts       # 短期替代调用状态与 TTL 清理
    │   ├── audit.ts              # 低敏审计记录
    │   └── types.ts
    └── test/                     # 单元测试 + 真实 Pi 进程集成测试
```

安装依赖（首次或升级 `yaml` 时）：

```bash
cd pi-mcp-policy-extension
npm install
```

> **项目信任**：`.pi/extensions/`、`.pi/settings.json` 与 `.pi/mcp-policy.yaml` 仅在项目被信任后加载。交互模式按提示信任即可；非交互单次运行可加 `--approve`（或 `-a`）。未信任项目中扩展不会读取项目策略。

### 2.3 手动全局目录部署

将整个 `pi-mcp-policy-extension/` 复制到 `~/.pi/agent/extensions/pi-mcp-policy-extension/` 并在其中执行 `npm install`。

---

## 3. 前置条件（以 IDEA Index 场景为例）

1. IDEA 已打开目标 Java 项目，依赖解析与索引已完成；
2. 目标 MCP（如 `intellij-index` / `local-mcp` / `idea`）已在 `mcp.json` 中配置且连接正常；
3. 目标工具已配置为模型可直接调用的暴露方式，例如：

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

4. **已验证内容粒度**：确认该工具确实能返回任务所需内容（符号、方法签名、Sources JAR 源码或反编译实现）。“IDEA 能索引类”不等于“MCP 能返回完整方法实现”；
5. 系统提示词中已包含正向路由偏好（例如“查看第三方依赖类优先使用 IDEA Index MCP”）。

---

## 4. 全局与项目配置

将第 4.1 节的完整示例保存到 `~/.pi/agent/mcp-policy.yaml` 即可跨项目复用。若设置了 `PI_CODING_AGENT_DIR`，请把文件放在该目录下。项目配置 `.pi/mcp-policy.yaml` 可选。

- 先匹配项目规则，再匹配剩余全局规则。每层按声明顺序匹配，首条命中生效。
- 项目中的同名规则会完整替换全局规则，即使新条件未命中也不会回退到同名全局规则。
- 未信任项目只使用全局策略。两份文件独立校验，错误文件会触发告警，另一份仍然生效。
- 修改后执行 `/mcp-policy reload`，再用 `/mcp-policy status` 查看路径、规则来源及禁用列表。

若只想在当前项目禁用一条全局规则，在项目文件中写入以下内容。该写法仅限项目，`enabled: false` 必须单独使用。

```yaml
match-rule:
  java-dependency-jar-read:
    enabled: false
```

### 4.1 完整示例

```yaml
match-rule:
  java-dependency-jar-read:
    desc: 读取 Java 依赖包时，优先改用 IDEA Index MCP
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

### 4.2 字段约束

| 字段 | 约束 |
| --- | --- |
| `match-rule` | 规则 ID 到规则对象的映射；规则 ID 必须唯一、非空、无首尾空白 |
| `desc` | 必填非空字符串，用于阻断原因和用户提示 |
| `conditions` | 必填，**根节点必须是组合节点**（`AND` / `OR` / `NOT`），不能是叶子条件 |
| `AND` / `OR` | `children` 至少包含 1 个子条件；遇到首个 `false` / `true` 短路 |
| `NOT` | `children` 必须且只能包含 1 个子条件，对子条件结果取反 |
| `tool_name` | 叶子条件，`operator` 仅支持 `equals`，精确匹配 Pi 实际工具名 |
| `arguments_regex` | 叶子条件，`pattern` 为 JavaScript 正则（加载时预编译）；可选 `field` 仅匹配**顶层参数** |
| 组合/叶子互斥 | 组合节点不能含 `type`；叶子节点不能含 `children`；任何未知字段均视为配置错误 |
| `actions` | 必须包含且仅包含 1 个 `allow_only`；最多包含 1 个 `on_failure` |
| `allow_only` | `mcp_servers` / `tools` 至少配置一个非空数组；支持 `-` 与 `_` 等价的服务器名及完整运行时工具名 |
| `on_failure` | `strategy` 仅支持 `stop_and_ask_user`（省略时默认使用该策略） |

### 4.3 求值规则

- 多条规则按 YAML 声明顺序求值，**首条命中规则生效**，不对多条规则求交集；
- 配置 `field` 时：字段不存在（或为 `undefined`）则叶子条件为 `false`；字符串直接匹配；数字、布尔转字符串；`null`、对象、数组使用 JSON 序列化后匹配；
- 未配置 `field` 时：对完整工具参数的 JSON 序列化结果匹配；
- 当前调用本身已是该规则的允许目标时直接放行，避免自我阻断循环。

### 4.4 进阶示例

**匹配 `.jar` 或 `.class`，但排除 `test-fixtures/` 目录：**

```yaml
match-rule:
  java-dependency-class-or-jar:
    desc: 依赖字节码读取改用 IDEA Index（排除测试夹具）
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

> **注意**：若字段不存在，`arguments_regex` 为 `false`，外层 `NOT` 会得到 `true`。使用 `NOT` 排除模式时，请确保该字段在目标工具中必然存在，或与其他必要条件组合，避免扩大命中范围。

**限制 Shell 调用 `javap`（需先通过审计确认高置信度，避免过宽误拦）：**

```yaml
  block-javap-shell:
    desc: 禁止通过 Shell 调用 javap 反编译依赖类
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

## 5. 日常使用与命令

| 操作 | 说明 |
| --- | --- |
| `/reload` | 重载 Pi 扩展运行时并重新读取两层策略，同时清理旧短期状态 |
| `/mcp-policy` 或 `/mcp-policy status` | 查看配置路径、规则状态、短期状态数量与最近审计事件 |
| `/mcp-policy reload` | 重新加载全局与项目策略（不重启整个扩展运行时），并清理旧状态 |
| `/mcp-policy clear` | 手动清理当前所有等待/执行中的替代调用短期状态 |
| `/mcp-policy init` | 选择作用域并创建第一条规则。文件已有内容时会先询问是否追加 |
| `/mcp-policy add` | 追加一条规则，保留已有规则。同一文件内的重复 ID 会被拒绝 |
| `/mcp-policy check` | 读取磁盘上的两层配置，检查格式和目标工具可用性，保持会话策略不变 |
| `/mcp-policy test [工具名] [JSON 对象]` | 模拟当前已加载策略的首次匹配和路由，不调用工具，不改变待处理状态 |

**让 Agent 帮你写规则**

运行 `/mcp-policy init`，选择项目或全局，再选「向 Agent 提问或描述需求」。未信任的项目只提供全局选项。
可以先问「如何限制 bash 搜索，又不影响其他命令？」，再补充需要匹配的参数和允许使用的 MCP 工具。
Agent 使用 Pi 当前模型，能看到本次向导的问答、草稿、校验问题、作用域、规则 ID 和激活工具名。请勿输入密钥。
可随时继续追问、要求修改或打开完整 YAML 编辑。选择「保存并重载」并确认后才会写入。
逐项填写和直接编辑 YAML 均无需模型。向导每次添加一条规则，不提供预设模板。

例如，运行 `/mcp-policy test bash {"command":"rg TODO src"}` 查看模拟结果。仅输入 `/mcp-policy test` 会逐步询问工具名和参数。
手动改文件后可先用 `check` 检查，再执行 `/mcp-policy reload` 和 `test`。检查依据当前工具注册和激活状态，不探测远端服务。

**正常纠偏流程：**

1. Agent 直接调用目标 MCP：未命中规则，Extension 零干预、零额外轮次；
2. Agent 调用 `read('.../dep.jar')`：命中规则，原 `read` 在执行前被阻断，返回包含真实运行时工具名（如 `mcp__intellij_index__ide_read_file`）的纠正说明；
3. Agent 改用允许的 MCP 工具：Extension 放行并通过 `toolCallId` 绑定短期状态；
4. 替代成功：清理状态，本次纠偏结束；替代失败或目标不可用：进入 `stop_and_ask_user`。

---

## 6. 失败处理与降级策略

本 MVP 对**配置与内部异常**采用**可见的 fail-open**，对**已命中规则的违例调用**绝不静默放行：

| 场景 | 行为 | TUI / RPC | Print / JSON |
| --- | --- | --- | --- |
| 两层配置均不存在 / 空白 | 正常放行，不报错 | 未找到配置文件时提示 `/mcp-policy init` | 无输出 |
| 配置存在但无效（语法/重复 ID/非法正则/结构错误） | 跳过无效文件，保留另一层有效规则 | 显示一次明确错误 + 状态区保留 `⚠ 配置无效` | stderr 输出明确错误，不挂起 |
| 路由失败（MCP 未配置/禁用/未连接/工具不存在/未 direct 暴露） | **仍阻断原调用**，执行 `stop_and_ask_user`，`terminate: true` 停止本轮 | 通知规则、目标、阶段与错误摘要，状态区标记等待用户 | 阻断原因中包含诊断与停止指令，不调用 UI |
| 替代工具执行失败（`tool_result.isError`） | 清理状态，在返回给模型的 `tool_result.content` 前注入“停止受控重试并等待用户”指令 | 通知用户 + 状态区标记等待用户 | 修改后的工具结果携带明确停止原因，不调用 UI |
| 扩展内部异常 | 捕获异常，可见告警并放行当前调用，绝不向事件总线抛出未捕获异常 | 错误通知 + 状态区标记 | stderr 告警 |

> `stop` 的含义是**停止本次受控操作的自动纠偏和重试**，不是关闭 Pi 进程，也不会调用 `ctx.abort()` 中断无关并行工具。MVP 不会自动放行命令行反编译作为降级路径。

---

## 7. 可观测性与隐私

通过 `pi.appendEntry("mcp-policy-audit", data)` 写入会话条目（不参与 LLM 上下文），包含以下事件：

- `config_loaded`：配置路径、规则数量；
- `config_invalid`：配置错误摘要（路径、规则 ID、原因）；
- `rule_matched`：规则 ID、原工具名、`toolCallId`、参数指纹；
- `call_blocked`：规则 ID、原工具名、允许目标（server / tool / runtimeToolName）；
- `replacement_started` / `replacement_succeeded` / `replacement_failed`：替代调用关联与简短错误摘要（≤ 300 字符）；
- `policy_cleared`：清理原因（成功、失败、超时、`agent_end`、`agent_settled`、会话切换/关闭、重载、手动清理）。

**默认不记录**：完整工具参数、完整 Shell 命令、文件内容、MCP 返回全文、请求头或环境变量。参数关联仅保存 key 排序后 JSON 的 SHA-256 截断指纹（16 位十六进制）。

---

## 8. 已知限制与语义边界

1. **不是安全沙箱**：`allow_only` 是纠偏提示中的允许集合，不是会话级工具白名单；正则无法防止所有改写、编码或替代工具绕过；
2. **仅阻断不代调**：MVP 不修改工具名、不做参数映射、不后台代调 MCP，由 Agent 保留任务上下文完成切换；
3. **工具暴露方式影响成功率**：默认 `codemode` 暴露的工具未直接声明给模型。若目标工具未以 `direct` 暴露且激活，本扩展会将其判定为“不可直接调用”并进入路由失败，而不是向模型编造工具名；
4. **Codemode 间接调用**：首版不承诺 Codemode 脚本内间接 MCP 调用的完整策略关联；
5. **`field` 仅支持顶层参数**：不支持嵌套路径、JSONPath 或 Shell 语法树解析；Shell 规则容易误判，新增前请先观察审计；
6. **并行调用限制**：同一模型响应中的多个并行调用不自动归并为同一“操作”，替代结果仅按明确的 `toolCallId` 关联（多个等待项按 FIFO 绑定）；
7. **状态不持久化**：内存短期状态（等待替代默认 120s TTL，执行中默认 300s TTL），在 Agent Run 结束、会话切换、重载或关闭时清理，会话恢复后不延续旧状态。

---

## 9. 故障排查

| 现象 | 排查步骤 |
| --- | --- |
| 修改 `.pi/mcp-policy.yaml` 后未生效 | 执行 `/reload` 或 `/mcp-policy reload`；用 `/mcp-policy status` 检查是否提示配置无效或项目未信任 |
| 提示 `MCP 服务器 "..." 未配置` | 检查 `~/.pi/agent/mcp.json`、`.mcp.json`、`.pi/mcp.json` 中的服务器名；注意 `local-mcp` 在 Pi 中注册为 `mcp__local_mcp__...`（本扩展已兼容 `-`/`_` 等价） |
| 提示 `工具未在当前会话激活或未直接声明给模型` | 在 `mcp.json` 中为该服务器或工具设置 `"exposure": "direct"`（或 `"toolExposure": { "<tool>": "direct" }`），然后 `/reload` |
| 提示 `MCP 服务器未连接或尚未注册任何工具` | 在 TUI 中执行 `/mcp` 查看连接状态与 stderr 日志（`~/.pi/agent/mcp.log`），确认服务已启动 |
| 提示 `未找到工具 "..."` | 用 `pi mcp list` 或 `/mcp` 核对真实工具名；若存在名称清洗冲突（带 hash 后缀），可直接在 `tools` 中填写完整 Pi 运行时工具名 |
| 规则意外命中正常调用 | 检查是否对 `arguments_regex` 使用了过宽表达式，或未配置 `field` 导致匹配了整个 JSON；收窄正则并补充 `NOT` 排除条件 |

---

## 10. 测试与验收

```bash
cd pi-mcp-policy-extension
npm run typecheck   # 基于 @earendil-works/pi-coding-agent 真实类型的 tsc --noEmit
npm test            # Node 内置 test runner：单元测试 + 真实 Pi 子进程集成测试
```

当前测试覆盖

- **命令和配置写入测试**覆盖多轮问答、手动添加、保存确认、文件冲突、检查和模拟调用。

- **单元测试（54 个）**：叶子条件与各参数类型序列化、`AND`/`OR`/`NOT` 多层嵌套与短路验证、根节点/空 `children`/多 `NOT` 子节点/未知字段/未知 operator/非法正则/重复 ID/循环引用/无效动作组合校验、多规则首条命中、缺失与无效配置降级、MCP 命名清洗与多层级 `mcp.json` 合并、`direct`/`codemode`/`deferred`/`hidden`/未激活状态判别、状态 FIFO 绑定与 TTL 清理、指纹不可逆性、TUI/RPC 与 Print/JSON 失败处理、审计字段白名单与异常隔离；
- **真实 Pi 进程集成测试（7 个，使用内置 mock provider，无需网络/API Key）**：
  1. `read` 读取 `.jar` 在实际执行前被阻断 → Agent 改用允许的 MCP → 成功关联并清理状态；
  2. 目标 MCP 未注册 → 路由失败阻断并 `terminate`，不发起多余模型轮次、不挂起；
  3. 替代 MCP 返回错误 → `tool_result` 注入停止指令 → Agent 停止自动重试并等待用户；
  4. Print 模式非交互降级正常完成；
  5. 配置无效 → 可见告警并 fail-open 放行，JSON 模式 stdout 保持纯 JSONL；
  6. 当前调用本身已是允许目标 → 直接放行，避免自我阻断循环。
  7. 仅配置全局策略时，仍可阻断原调用并完成替代调用。

> 在真实 Java 项目中验收时，请按第 3 节确认目标 MCP 已连接、`direct` 暴露且返回内容粒度满足需求后，再执行“读取第三方依赖类”任务进行人工确认。

---

## 11. 许可证

[MIT](./LICENSE) © taoke01
