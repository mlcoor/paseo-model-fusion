# paseo-model-router

Paseo 服务端插件（`id: paseo-model-router`），按角色把委派任务路由到不同模型，并通过看门狗监控活跃运行。当前已实现路由工具、状态持久化、生命周期 Hook、看门狗检测与设置页面。

## 目录结构

- `index.server.ts`：服务端组合根，注册配置与 hook，注入工具与看门狗依赖，管理生命周期。
- `index.client.tsx`：客户端入口，在 `Settings → Plugins → 模型路由` 注册设置页面。
- `client/views/RouterSettingsScreen.tsx`：设置页面，按角色配置 provider、model、modeId、thinkingOptionId，并编辑 `limits` 与 `watchdog`。
- `shared/settings.ts`：客户端与服务端共享的 v1 配置 schema、角色常量与默认值。
- `shared/role-options.ts`：角色下拉级联纯函数（provider/model 切换回退与自定义值保留）。
- `server/types.ts`：领域类型、状态 schema 与标签常量（再导出共享角色类型）。
- `server/settings.ts`：再导出共享配置定义，保持服务端既有导入路径。
- `server/state-store.ts`：状态存储接口、Zod 校验与原子文件实现。
- `server/policy.ts`：并发、审查、恢复升级与工单状态转换策略纯函数。
- `server/prompts.ts`：委派提示词、告警文案与主控追加提示词。
- `server/cleanup.ts`：纯 git 核查与 `worktree list --porcelain` 解析。
- `server/tools.ts`：`route_delegate`、`route_review`、`route_resume`、`route_cleanup`、`route_status` 五个工具。
- `server/hooks.ts`：`agent.open.before`、`agent.turn.before`、`agent.turn.after`、`agent.close.after`、`agent.archive.after`。
- `server/watchdog.ts`：看门狗定时器、静默/超时/失败检测与告警发送。

## 工单状态语义

| 状态 | 含义 |
| --- | --- |
| `open` | 无运行中回合，待主控验收或发起下一步。 |
| `running` | 存在正在执行的 `research` / `plan` / `impl` 回合。 |
| `review` | 正在审查中，或审查回合刚结束待主控裁决/续办修复。 |
| `suspended` | 复审达上限，挂起待用户裁决。 |
| `failed` | 最近一次委派回合失败且当前无其他活跃回合。 |
| `completed` | 仅由 `route_cleanup` 在完成交付回收后设置；原为 `suspended` 时仍保持 `suspended`。 |

状态转换集中由 `server/policy.ts` 的 `transitionTicketStatus` 表达：

| 事件 | 转换规则 |
| --- | --- |
| `turn_started` | `suspended` / `completed` 保持原状态；`review` 角色置 `review`；当前为 `review` 时仅 `impl` 回合转为 `running`，其他辅助角色保持 `review`；其余情况置 `running`（`failed` 工单再次委派/续办恢复 `running`）。 |
| `turn_completed` | 清除 `ActiveRun` 后：有其他活跃 run 保持原状态（含 `review`）；无其他活跃时 `running` → `open`，`review` / `suspended` / `completed` 保持。 |
| `turn_failed` | 有其他活跃 run 保持原状态；`suspended` / `completed` 保持；否则 → `failed`。 |
| `turn_canceled` | 有其他活跃 run 保持原状态（含 `review`）；`suspended` / `completed` 保持；`running` → `open`。 |
| `agent_archived` | 有其他活跃 run 保持原状态（含 `review`）；无其他活跃且为 `running` 时转为 `open`，不将未清理工单标记为 `completed`。 |
| `review_exhausted` | → `suspended`。 |
| `cleaned_up` | `suspended` 保持 `suspended`，其余 → `completed`。 |

## 工具契约与异步语义

- `route_delegate`：`{ ticketId, role, title, prompt, baseBranch?, branchName?, sourceCwd? }`
- `route_review`：`{ ticketId, prompt }`
- `route_resume`：`{ ticketId, role, prompt, recreate?, approvedUpgrade?, targetModel?, targetProvider? }`
- `route_cleanup`：`{ ticketId, targetBranch, dryRun? }`
- `route_status`：`{ ticketId? }`

`route_delegate`、`route_review` 与 `route_resume` 都是异步派发/续办：工具在创建或排队 agent 回合并把工单与 `ActiveRun` 原子落盘后立即返回，不等待模型输出、审查结论或回合结束。主控通过完成回调（`agent.turn.after` 转发的末轮摘要）或 `route_status` 获取后续结果。`route_delegate` 拒绝向 `completed` 或 `suspended` 工单派发新任务，前者需使用新的 `ticketId`，后者需待用户裁决。创建 agent 后若状态写入失败，会先归档本次新建的 agent，再归档本次新建的工作区；补偿失败或工作区归档返回 `error` 时会在错误文本中附上残留的 `agentId` / `workspaceId`。

## 配置

配置由插件设置管理，包含 `limits`、`watchdog` 与 `roles` 三组；`roles` 支持只覆盖单个角色。可在 `Settings → Plugins → 模型路由` 中读取当前主机可用的 provider、模型、模式与思考档位并编辑保存，也支持恢复默认。状态文件位于 `~/.paseo/plugin-data/paseo-model-router/state.json`，插件不修改 `~/.paseo/config.json`。状态文件读取时使用 Zod schema 严格校验 v1 格式，损坏文件会报错并给出文件路径与字段原因，不会静默重置。

## 开发

```bash
npm install
npm run typecheck
npm test
```

## 当前状态

Phase 1（工具、状态持久化、Hook）、Phase 2（看门狗）与 Phase 3（`route_cleanup` 安全回收）已实现并在 Paseo `0.21.6` 完成三端接入实测（Antigravity、Codex、Pi）：`forwardCompletion` 默认开启（自动向父主控排队转发末轮摘要，超过 3,500 字截断）；仅在 `request.purpose === "interactive"` 且非委派子会话时挂载工具。`route_cleanup` 会依次核查活跃任务、分支已合入、工作区干净，再归档工作区、清理已合入分支并更新工单。测试覆盖配置解析、文件存储校验/并发/原子性、策略纯函数、提示词构造及真实 git 仓库回收场景。
