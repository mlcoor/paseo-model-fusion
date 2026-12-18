# 模型路由

`paseo-model-router` 是 Paseo 的服务端插件，按角色把委派任务路由到不同模型，并对活跃运行做看门狗监控。当前已实现 Phase 1（路由工具、状态持久化、Hook）与 Phase 2（看门狗），并提供基础单元测试。

## 模块结构

| 模块 | 职责 |
| --- | --- |
| `index.server.ts` | 组合根：注册配置、创建状态存储/工具/看门狗、挂载 hook，返回统一清理函数 |
| `server/types.ts` | 领域类型与常量：角色、工单、会话、活跃运行、状态、告警类型、标签键 |
| `server/settings.ts` | 基于 `defineSettings` 与 Zod 的 v1 配置定义，支持单角色局部覆盖 |
| `server/state-store.ts` | `RouterStateStore` 接口与原子文件存储实现（目录自动创建、串行队列） |
| `server/policy.ts` | 纯函数策略：并发分桶、委派/审查校验、恢复 Profile 锁定与升级确认 |
| `server/prompts.ts` | 委派提示词、看门狗告警与主控追加提示词 |
| `server/tools.ts` | `createRouterTools(deps)` 工厂，提供 4 个路由工具 |
| `server/hooks.ts` | 5 个生命周期 hook：注入工具、维护活跃运行、转发完成通知、归档状态 |
| `server/watchdog.ts` | `RouterWatchdog`：定时检测静默/超时/连续失败，冷却告警与降级通知 |

## 工具契约

| 工具 | 入参 |
| --- | --- |
| `route_delegate` | `ticketId`、`role`、`title`、`prompt`、可选 `baseBranch`、`branchName` |
| `route_review` | `ticketId`、`prompt` |
| `route_resume` | `ticketId`、`role`、`prompt`、可选 `recreate`、`approvedUpgrade`、`targetModel`、`targetProvider` |
| `route_status` | 可选 `ticketId` |

## 配置项

- `limits`：`maxConcurrentWriteReview`（5）、`maxConcurrentResearch`（6）、`maxReviewRounds`（2）
- `watchdog`：`enabled`（true）、`pollIntervalMinutes`（2）、`silenceTimeoutMinutes`（20）、`maxTurnMinutes`（60）、`maxConsecutiveFailures`（3）、`alertCooldownMinutes`（30）、`forwardCompletion`（true）
- `roles`：`research`、`plan`、`impl`、`review` 各自的 `provider`、`model`、可选 `modeId`、`thinkingOptionId`、`features`

插件状态保存在 `~/.paseo/plugin-data/paseo-model-router/state.json`，不自动修改 `~/.paseo/config.json`。

## 开发与测试

```bash
npm install
npm run typecheck
npm test
```

## 当前状态与后续计划

Phase 1 与 Phase 2 已完成并通过基础测试及 Paseo `0.21.6` 接入实测（Antigravity 与 Codex 均已验证工具与指令注入及完成摘要自动转发；Pi 的 `codemode` 未暴露插件注入工具，需后续跟进）。后续计划：补充 `route_cleanup`（Phase 3）及精简路由 Skill。
