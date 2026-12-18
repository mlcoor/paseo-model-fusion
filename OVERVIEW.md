# 模型路由

`paseo-model-router` 是 Paseo 的服务端插件，按角色把委派任务路由到不同模型，并对活跃运行做看门狗监控。当前已实现 Phase 1（路由工具、状态持久化、Hook）、Phase 2（看门狗）与 Phase 3（`route_cleanup` 安全回收），并提供设置页面与基础单元测试。

## 模块结构

| 模块 | 职责 |
| --- | --- |
| `index.server.ts` | 服务端组合根：注册配置、创建状态存储/工具/看门狗、挂载 hook，返回统一清理函数 |
| `index.client.tsx` | 客户端入口：向 Paseo 注册“模型路由”设置页面 |
| `client/views/RouterSettingsScreen.tsx` | 设置页面：4 个角色的 provider/model/modeId/thinkingOptionId 级联配置，以及 `limits`、`watchdog` 编辑、保存与恢复默认 |
| `shared/settings.ts` | 客户端与服务端共享的 v1 配置 schema、角色常量、`RoleProfile` 与默认值 |
| `shared/role-options.ts` | 角色下拉选项与级联回退纯函数 |
| `server/types.ts` | 领域类型与常量：角色、工单、会话、活跃运行、状态、告警类型、标签键 |
| `server/settings.ts` | 再导出共享配置定义，兼容服务端既有导入路径 |
| `server/state-store.ts` | `RouterStateStore` 接口与原子文件存储实现（目录自动创建、串行队列） |
| `server/policy.ts` | 纯函数策略：并发分桶、委派/审查校验、恢复 Profile 锁定与升级确认 |
| `server/prompts.ts` | 委派提示词、看门狗告警与主控追加提示词 |
| `server/cleanup.ts` | 纯 git 核查：分支/合入/干净检查、worktree 列表解析与 `branch -d` |
| `server/tools.ts` | `createRouterTools(deps)` 工厂，提供 5 个路由工具 |
| `server/hooks.ts` | 5 个生命周期 hook：注入工具、维护活跃运行、转发完成通知、归档状态 |
| `server/watchdog.ts` | `RouterWatchdog`：定时检测静默/超时/连续失败，冷却告警与降级通知 |

## 工具契约

| 工具 | 入参 |
| --- | --- |
| `route_delegate` | `ticketId`、`role`、`title`、`prompt`、可选 `baseBranch`、`branchName` |
| `route_review` | `ticketId`、`prompt` |
| `route_resume` | `ticketId`、`role`、`prompt`、可选 `recreate`、`approvedUpgrade`、`targetModel`、`targetProvider` |
| `route_cleanup` | `ticketId`、`targetBranch`、可选 `dryRun`（默认 `false`） |
| `route_status` | 可选 `ticketId` |

## 配置项

- `limits`：`maxConcurrentWriteReview`（5）、`maxConcurrentResearch`（6）、`maxReviewRounds`（2）
- `watchdog`：`enabled`（true）、`pollIntervalMinutes`（2）、`silenceTimeoutMinutes`（20）、`maxTurnMinutes`（120）、`maxConsecutiveFailures`（3）、`alertCooldownMinutes`（30）、`forwardCompletion`（true）
- `roles`：`research`、`plan`、`impl`、`review` 各自的 `provider`、`model`、可选 `modeId`、`thinkingOptionId`、`features`

插件状态保存在 `~/.paseo/plugin-data/paseo-model-router/state.json`，不自动修改 `~/.paseo/config.json`。设置页面位于 `Settings → Plugins → 模型路由`，可读取当前主机的 provider/模型/模式/思考档位目录，按角色级联配置并保存或恢复默认。

## 开发与测试

```bash
npm install
npm run typecheck
npm test
```

## 当前状态与后续计划

Phase 1、Phase 2 与 Phase 3 已完成：`route_cleanup` 依次核查工单与工作区活跃任务、分支已合入目标 ref、工作区无未提交/未跟踪文件，随后归档工作区、核实 worktree 已移除并用 `git branch -d` 清理临时分支，最后更新工单状态与 `cleanedAt`；`dryRun` 仅执行全部核查。已通过基础测试、真实 git 仓库回收测试及 Paseo `0.21.6` 三端实测。后续计划：精简路由 Skill。
