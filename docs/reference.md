# 工具契约、状态与配置参考

[返回 README](../README.md) · [架构与开发指南](./development.md)

本文档记录 `paseo-model-router` 的工单状态机、4 个路由工具的异步契约、备用模型（Fallback）回退策略，以及配置与指引注入机制。

## 工单状态语义

| 状态 | 含义 |
| --- | --- |
| `open` | 无运行中回合，待主控验收或发起下一步。 |
| `running` | 存在正在执行的 `research` / `plan` / `impl` 回合。 |
| `review` | 正在审查中，或审查回合刚结束待主控裁决或新派 `impl` 修复。 |
| `suspended` | 带 `impl` worktree 的工单审查轮次达上限，挂起待用户裁决（仅放行 `route_cleanup`）。 |
| `failed` | 最近一次委派回合失败且当前无其他活跃回合。 |
| `completed` | 仅由 `route_cleanup` 在完成交付回收后设置；原为 `suspended` 时仍保持 `suspended`。 |

状态转换集中由 `server/policy.ts` 的 `transitionTicketStatus` 表达：

| 事件 | 转换规则 |
| --- | --- |
| `turn_started` | `suspended` / `completed` 保持原状态；`review` 角色置 `review`；当前为 `review` 时仅 `impl` 回合转为 `running`，其他辅助角色保持 `review`；其余情况置 `running`（`failed` 工单再次委派或续聊恢复 `running`）。 |
| `turn_completed` | 清除 `ActiveRun` 后：有其他活跃 run 保持原状态（含 `review`）；无其他活跃时 `running` → `open`，`review` / `suspended` / `completed` 保持。 |
| `turn_failed` | 有其他活跃 run 保持原状态；`suspended` / `completed` 保持；否则 → `failed`。 |
| `turn_canceled` | 有其他活跃 run 保持原状态（含 `review`）；`suspended` / `completed` 保持；`running` → `open`。 |
| `agent_archived` | 有其他活跃 run 保持原状态（含 `review`）；无其他活跃且为 `running` 时转为 `open`，不将未清理工单标记为 `completed`。 |
| `review_exhausted` | → `suspended`。 |
| `cleaned_up` | `suspended` 保持 `suspended`，其余 → `completed`。 |

## 工具契约与异步语义

### 工具参数签名

- `route_delegate`：`{ ticketId, role, title?, prompt, baseBranch?, branchName?, sourceCwd?, useFallback?, approvedUpgrade?, targetModel?, targetProvider? }`
- `route_resume`：`{ agentId, prompt }`
- `route_cleanup`：`{ ticketId, targetBranch, dryRun? }`
- `route_status`：`{ ticketId?, scope?, includeCompleted? }`（`scope` 默认 `mine`，`includeCompleted` 默认 `false`）

### 异步派发与校验规则

- `route_delegate` 与 `route_resume` 均为异步操作：在创建或排队 agent 回合并将工单与 `ActiveRun` 原子落盘后立即返回，不等待模型输出或回合结束。主控通过完成回调（`agent.turn.after` 转发的末轮摘要）或 `route_status` 获取后续结果。
- `route_delegate` 接受全部 4 个角色（`research` / `plan` / `impl` / `review`），每次调用均创建全新子会话：
  - 新建工单时必须提供 `title`；工单已存在时可省略 `title`（沿用既有标题）。
  - 历史已结束会话（`Session`）不阻挡后续再次 `route_delegate`；所有冲突校验仅针对当前正在运行中的 `ActiveRun`。
  - 工作区解析：`impl` 复用 `ticket.workspaceId` 或基于 `sourceCwd ?? context.agent.cwd` 新建后台 worktree；`review` 优先使用 `ticket.workspaceId`，无 `impl` worktree 时回退至调用方当前工作区；`research` / `plan` 使用调用方当前工作区。
  - `useFallback: true` 不能与模型升级参数（`approvedUpgrade` / `targetModel` / `targetProvider`）同时传入；显式升级模型需同时传入 `approvedUpgrade: true` 与 `targetModel` 或 `targetProvider`。
- `route_resume` 按 `agentId` 从托管状态反查对应工单与会话并排队发送消息，拒绝以下调用：
  - `agentId` 不在已托管会话中；
  - 对应会话角色为 `review`（审查会话禁止续聊，统一通过 `route_delegate` 新派独立审查）；
  - 对应会话上一轮因输出截断（`max_output_tokens`，记录为 `lastFailureKind: "output_truncated"`）失败（禁止继续续聊膨胀上下文，需通过 `route_delegate` 新派干净子会话接手）；
  - 所属工单处于 `completed` 或 `suspended` 状态；
  - `impl` 续聊时同工单或同工作区存在运行中的 `review` 或另一运行中的 `impl`。
- 资源回滚：创建 agent 后若状态写入失败，会先归档本次新建的 agent，再归档本次新建的工作区；补偿失败或工作区归档返回 `error` 时会在错误文本中附上残留的 `agentId` / `workspaceId`。

### 并发上限、工作区互斥与审查上限

- **分角色并发上限**：`limits.maxConcurrentByRole`（`research` / `plan` / `impl` / `review`）按主控（`parentAgentId`）和角色分别独立计数。
- **并发上限豁免**：`route_resume` 仅当目标 `agentId` 已处于运行中且 `parentAgentId` 等于调用方时跳过并发检查；其余新建或唤醒空闲会话均计入上限。
- **工作区互斥**：同工单或同工作区全局保持单 `impl` 写者独占与 `impl` / `review` 写审互斥；允许多个只读 `review` 会话在同一工作区并行运行。
- **worktree 审查轮次上限**：仅当 `role === "review"` 且工单拥有独立 `impl` worktree（`ticket.workspaceId !== undefined`）时，每次审查委派递增 `reviewRounds`；达到 `limits.maxReviewRounds` 时拒绝新审查并将工单置为不可解锁的 `suspended`（仅允许 `route_cleanup`）。在主工作区（无 `impl` worktree）直接发起的独立审查不受代码层上限拦截。

### `route_status` 过滤规则

- 省略 `ticketId` 时按 `scope`（默认 `mine`）与 `includeCompleted`（默认 `false`）过滤：
  - `mine` 只返回 `parentAgentId` 为当前主控的活跃运行，以及属于当前主控或仍有当前主控活跃运行的工单；
  - `all` 返回全部工单与活跃运行。
- 传入 `ticketId` 时精准返回该工单（含按 `agentId` 索引的全部会话记录）及其活跃运行，不做过滤。

## 备用模型（Fallback）机制

- **候选顺序与去重**：每个角色可配置有序的 `roleFallbacks`（默认全空）。候选列表由 `roles[role]` 后接 `roleFallbacks[role]` 组成，按 `provider::model::modeId::thinkingOptionId` 去重。
- **常规新派事前筛选与缓存**：未传 `useFallback: true` 时，`route_delegate` 始终从该角色的完整候选列表开始评估；多候选时读取 provider 快照与用量报告（`snapshot` 与 `listUsage` 各自 30 秒 TTL 缓存与独立 in-flight 复用），跳过被禁用、非 `ready` 或匹配窗口 `remainingPct <= limits.minRemainingQuotaPct` 的候选。
- **创建期顺延**：创建时若抛错且属于明确的额度、限流或不可用错误，则顺延下一个候选；普通断流或中断错误直接抛出。全部候选失败时，错误文本包含各候选的跳过或失败原因。
- **运行期回退（`useFallback: true`）**：`route_delegate(..., useFallback: true)` 查找该工单该角色最近一次会话（按 `createdAt`），跳过其已尝试过的模型（`triedProfiles` 与实际所用 `profile`），从剩余备用候选中顺延新派，无需 `approvedUpgrade: true`；首次委派或无剩余候选时报错提示。
- **失败转发提示**：`agent.turn.after` 的失败分支会基于回合错误与末轮摘要在会话记录中保存 `lastFailureKind` / `lastFailureMessage`（下轮成功后自动清除）。若识别到单步输出截断（`max_output_tokens`），记录 `lastFailureKind: "output_truncated"` 禁止继续 `route_resume`，并在转发消息末尾提示改用 `route_delegate({ ticketId, role, prompt: "..." })` 新派干净子会话并收窄范围（有未尝试备用候选时同时提示可附加 `useFallback: true`）；若识别到额度或可用性错误且该角色仍有未尝试备用候选，追加回退提示：`route_delegate({ ticketId, role, prompt: "...", useFallback: true })`。

## 配置与指引注入机制

### 配置结构与状态存储

配置由插件设置管理（范围 `host`，schema 版本 `v1`），可在 `Settings → Plugins → 模型路由` 编辑保存，支持读取当前主机可用的 provider、模型、模式与思考档位，以及恢复默认。包含以下五组字段：

| 配置组 | 字段 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `autoInstructions` | `autoInstructions` | `true` | 是否在普通交互会话打开时自动注入路由编排指引 |
| `limits` | `maxConcurrentByRole.research` | `6` | 单主控同时活跃的调研子会话上限 |
| `limits` | `maxConcurrentByRole.plan` | `3` | 单主控同时活跃的规划子会话上限 |
| `limits` | `maxConcurrentByRole.impl` | `5` | 单主控同时活跃的实现子会话上限 |
| `limits` | `maxConcurrentByRole.review` | `5` | 单主控同时活跃的审查子会话上限 |
| `limits` | `maxReviewRounds` | `2` | 单个 `impl` worktree 的审查轮数上限，达到后挂起工单 |
| `limits` | `minRemainingQuotaPct` | `0` | 配额回退阈值（0–100），剩余配额 `<=` 该值视为耗尽 |
| `watchdog` | `enabled` | `true` | 是否启用看门狗巡检 |
| `watchdog` | `pollIntervalMinutes` | `2` | 看门狗巡检间隔（分钟） |
| `watchdog` | `silenceTimeoutMinutes` | `20` | 静默超时告警阈值（分钟） |
| `watchdog` | `maxTurnMinutes` | `120` | 单轮最长运行告警阈值（分钟） |
| `watchdog` | `maxConsecutiveFailures` | `3` | 连续失败告警阈值 |
| `watchdog` | `alertCooldownMinutes` | `30` | 同一告警的冷却窗口（分钟） |
| `watchdog` | `forwardCompletion` | `true` | 是否向父主控自动转发子会话末轮摘要（超过 3,500 字截断） |
| `roles` | `research` / `plan` / `impl` / `review` | 内置示例 profile | 各角色主配置，支持只覆盖单个角色 |
| `roleFallbacks` | `research` / `plan` / `impl` / `review` | 各默认 `[]` | 各角色有序备用模型列表，支持局部覆盖 |

状态文件保存在 `~/.paseo/plugin-data/paseo-model-router/state.json`，插件不修改 `~/.paseo/config.json`。状态格式为 `version: 1`（工单下 `sessions` 按 `agentId` 索引并记录 `role` 与 `createdAt`），读取时使用 Zod `strictObject` 严格校验，未知版本或损坏文件会直接报错并保留原文件不覆盖。

### 默认启用路由指引（`autoInstructions`）与输入框开关

`autoInstructions` 为布尔开关，默认开启（`true`）。交互会话（`agent.open.before` 中 `purpose === "interactive"` 且未带委派标签）打开时：

- 始终挂载 `route_delegate`、`route_resume`、`route_status`、`route_cleanup` 四个工具，与 `autoInstructions` 状态无关。
- 当请求声明 `capabilities.appendSystemPrompt` 时，由 `resolveInstructionsEnabled(settings.autoInstructions, request.metadata["paseo-model-router.instructions"])` 决定是否追加 `buildOrchestratorInstructions(settings)`：`true` 强制开启、`false` 强制关闭、`null` 或缺省沿用全局 `autoInstructions`。插件不改写 `config.systemPrompt`，也不使用已弃用的 `server.before`。
- 指引中的工具名、分角色并发上限、审查轮数、看门狗阈值与回报长度全部来自 `shared/instructions.ts` 常量与当前配置。

客户端 `index.client.tsx` 通过 `client.addComposerItem({ id: "routing-instructions-toggle", Component: RoutingInstructionsToggle })` 注册「路由指引」布尔开关（图标 `Route`），覆盖 `agent`、`draft` 与 `new-workspace` 三种上下文且不受附件限制。点击仅写入 `metadata["paseo-model-router.instructions"]`（与全局默认一致时写 `null` 清除覆写，不一致时写 `true` / `false`），不调用 `reload()`，零重启等待：新建草稿页与新建工作区页切好后发送首条消息即生效；已有会话中如需立刻注入可调用 `/paseo-model-routing`。委派子会话隐藏该开关；返回的清理函数同时释放设置页面、斜杠命令与输入框开关三项注册。

### 斜杠命令 `/paseo-model-routing`

客户端通过 `client.addSlashCommand` 注册 `name: ROUTER_SLASH_COMMAND_NAME`（`paseo-model-routing`）、`context: "agent"`。执行时通过 `rpc(settingsRpc(routerSettings.id).read, {})` 读取当前主机配置，读取失败或返回值无效时回退 `DEFAULT_ROUTER_SETTINGS`（`try/catch` 中记录 `console.warn`），再调用 `paseo.agents.ref(agent.id).send(buildSlashCommandPrompt(settings, args), { activeTurnBehavior: "queue" })`。`args` 非空时拼为路由指引加任务说明，为空时追加一句“请简短确认已加载模型路由指引，并等待下一步任务”。

已知限制：`addSlashCommand` 仅在已有会话且无附件时可用；新会话草稿与带附件场景使用输入框「路由指引」开关。命令名需避免与外部同名 Skill 冲突。
