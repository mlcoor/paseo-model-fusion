# paseo-model-router

Paseo 服务端插件（`id: paseo-model-router`），按角色把委派任务路由到不同模型，并通过看门狗监控活跃运行。当前已实现路由工具、状态持久化、生命周期 Hook、看门狗检测与设置页面。

## 目录结构

- `index.server.ts`：服务端组合根，注册配置与 hook，注入工具与看门狗依赖，管理生命周期。
- `index.client.tsx`：客户端入口，在 `Settings → Plugins → 模型路由` 注册设置页面。
- `client/views/RouterSettingsScreen.tsx`：设置页面，按角色配置 provider、model、modeId、thinkingOptionId，并编辑 `limits` 与 `watchdog`。
- `shared/settings.ts`：客户端与服务端共享的 v1 配置 schema、角色常量与默认值。
- `shared/role-options.ts`：角色下拉级联纯函数（provider/model 切换回退与自定义值保留）。
- `server/types.ts`：领域类型与标签常量（再导出共享角色类型）。
- `server/settings.ts`：再导出共享配置定义，保持服务端既有导入路径。
- `server/state-store.ts`：状态存储接口与原子文件实现。
- `server/policy.ts`：并发、审查与恢复升级策略纯函数。
- `server/prompts.ts`：委派提示词、告警文案与主控追加提示词。
- `server/cleanup.ts`：纯 git 核查与 `worktree list --porcelain` 解析。
- `server/tools.ts`：`route_delegate`、`route_review`、`route_resume`、`route_cleanup`、`route_status` 五个工具。
- `server/hooks.ts`：`agent.open.before`、`agent.turn.before`、`agent.turn.after`、`agent.close.after`、`agent.archive.after`。
- `server/watchdog.ts`：看门狗定时器、静默/超时/失败检测与告警发送。

## 工具契约

- `route_delegate`：`{ ticketId, role, title, prompt, baseBranch?, branchName? }`
- `route_review`：`{ ticketId, prompt }`
- `route_resume`：`{ ticketId, role, prompt, recreate?, approvedUpgrade?, targetModel?, targetProvider? }`
- `route_cleanup`：`{ ticketId, targetBranch, dryRun? }`
- `route_status`：`{ ticketId? }`

## 配置

配置由插件设置管理，包含 `limits`、`watchdog` 与 `roles` 三组；`roles` 支持只覆盖单个角色。可在 `Settings → Plugins → 模型路由` 中读取当前主机可用的 provider、模型、模式与思考档位并编辑保存，也支持恢复默认。状态文件位于 `~/.paseo/plugin-data/paseo-model-router/state.json`，插件不修改 `~/.paseo/config.json`。

## 开发

```bash
npm install
npm run typecheck
npm test
```

## 当前状态

Phase 1（工具、状态持久化、Hook）、Phase 2（看门狗）与 Phase 3（`route_cleanup` 安全回收）已实现并在 Paseo `0.21.6` 完成三端接入实测（Antigravity、Codex、Pi）：`forwardCompletion` 默认开启（自动向父主控排队转发末轮摘要，超过 3,500 字截断）；仅在 `request.purpose === "interactive"` 且非委派子会话时挂载工具。`route_cleanup` 会依次核查活跃任务、分支已合入、工作区干净，再归档工作区、清理已合入分支并更新工单。测试覆盖配置解析、文件存储并发与原子性、策略纯函数、提示词构造及真实 git 仓库回收场景。
