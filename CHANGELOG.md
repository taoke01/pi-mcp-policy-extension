# Changelog

## [0.2.0] - 2026-12-23

### Added

- `/mcp-policy init` 和 `add` 支持多轮 Agent 问答、逐项填写和 YAML 编辑。预览校验通过后可确认保存并重载。
- `/mcp-policy check` 检查磁盘策略和目标工具，`test` 模拟当前策略，不执行工具。
- 支持全局 `~/.pi/agent/mcp-policy.yaml`，项目可覆盖或禁用同名规则。`/mcp-policy status` 显示规则来源。
- 两层配置独立校验，未信任项目只使用全局策略。

## [0.1.1] - 2026-12-17

### Added

- 补充 `repository`、`bugs`、`homepage` 与作者信息，关联 GitHub 仓库。
- 添加 GitHub Actions 多平台 CI（Windows / Ubuntu / macOS，Node 22.19.0）。
- 添加中英双语说明文档（`README.md` 英文版与 `README.zh-CN.md` 中文版，支持互相切换）。

## [0.1.0] - 2026-12-17

### Added

- 在 `tool_call` 阶段依据项目本地 `.pi/mcp-policy.yaml` 对 MCP 工具调用进行执行前策略校验与阻断纠偏。
- 支持 `AND` / `OR` / `NOT` 多层嵌套条件树、正则预编译与首条命中规则求值。
- 自动解析真实可用的 MCP 替代目标（校验 `direct` 暴露方式与激活状态），并在路由失败时终止无效重试。
- 支持 TUI / RPC 交互确认与 Print / JSON 非交互降级，替代调用失败时注入停止指令并等待用户处理。
- 提供 `/mcp-policy status`、`/mcp-policy reload` 命令与低敏审计记录。
