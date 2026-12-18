# 模型路由

`paseo-model-router` 是 Paseo 的服务端插件，用于按角色把委派任务分发给不同模型，并对活跃运行做看门狗监控。当前版本只搭建完整骨架，业务逻辑尚未实现。

## 模块结构

| 模块 | 职责 |
| --- | --- |
| `index.server.ts` | 组合根：注册配置、创建状态存储与看门狗、挂载 hook，返回统一清理函数 |
| `server/types.ts` | 领域类型与常量：角色、工单、活跃运行、状态、告警类型、标签键 |
| `server/settings.ts` | 基于 `defineSettings` 与 Zod 的 v1 配置定义 |
| `server/state-store.ts` | `RouterStateStore` 接口与文件存储骨架 |
| `server/prompts.ts` | 委派提示词、看门狗告警与主控追加提示词 |
| `server/tools.ts` | 4 个 agent 工具的 Zod 入参与占位执行 |
| `server/hooks.ts` | 5 个生命周期 hook 的骨架注册与统一释放 |
| `server/watchdog.ts` | `RouterWatchdog` 接口与定时器骨架 |

## 工具契约

| 工具 | 入参 |
| --- | --- |
| `route_delegate` | `ticketId`、`role`、`title`、`prompt`、可选 `baseBranch`、`branchName` |
| `route_review` | `ticketId`、`prompt` |
| `route_resume` | `ticketId`、`role`、`prompt`、可选 `recreate`、`approvedUpgrade`、`targetModel` |
| `route_status` | 可选 `ticketId` |

## 配置项

- `limits`：`maxConcurrentWriteReview`（5）、`maxConcurrentResearch`（6）、`maxReviewRounds`（2）
- `watchdog`：`enabled`（true）、`pollIntervalMinutes`（2）、`silenceTimeoutMinutes`（20）、`maxTurnMinutes`（60）、`maxConsecutiveFailures`（3）、`alertCooldownMinutes`（30）
- `roles`：`research`、`plan`、`impl`、`review` 各自的 `provider`、`model`、可选 `modeId`、`thinkingOptionId`、`features`

## 当前状态与计划

当前所有工具执行均返回未实现错误，状态存储方法抛出 `notImplemented`，看门狗 `tick` 与 hook 事件体为 TODO 占位。后续按阶段实现：状态持久化、委派与恢复流程、审查回合控制、看门狗检测与告警、端到端测试。
