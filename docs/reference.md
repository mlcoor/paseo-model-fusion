# 工具契约、状态与配置参考

[返回 README](../README.md) · [架构与开发指南](./development.md)

本文档记录 `paseo-model-router` 的工单状态机、路由工具异步契约、备用模型（Fallback）回退策略，以及配置与指引注入机制。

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

### 工具参数签名

- `route_delegate`：`{ ticketId, role, title, prompt, baseBranch?, branchName?, sourceCwd? }`
- `route_review`：`{ ticketId, prompt, recreate?, useFallback? }`（`useFallback` 需配合 `recreate: true`）
- `route_resume`：`{ ticketId, role, prompt, recreate?, approvedUpgrade?, targetModel?, targetProvider?, useFallback? }`
- `route_cleanup`：`{ ticketId, targetBranch, dryRun? }`
- `route_status`：`{ ticketId?, scope?, includeCompleted? }`（`scope` 默认 `mine`，`includeCompleted` 默认 `false`）

### 异步派发与校验规则

- `route_delegate`、`route_review` 与 `route_resume` 均为异步派发或续办：工具在创建或排队 agent 回合并把工单与 `ActiveRun` 原子落盘后立即返回，不等待模型输出、审查结论或回合结束。主控通过完成回调（`agent.turn.after` 转发的末轮摘要）或 `route_status` 获取后续结果。
- `route_delegate` 的 `role` 仅接受 `research` / `plan` / `impl`，审查统一通过 `route_review` 发起。
- `route_delegate` 与 `route_resume` 均拒绝向 `completed` 或 `suspended` 工单派发：已完成工单需使用新的 `ticketId`，已挂起工单需待用户裁决。
- `route_resume` 拒绝以下调用：
  - 传入 `review` 角色；
  - 旧会话仍在运行时传入 `recreate: true`；
  - 同工作区（`existingSession.workspaceId ?? ticket.workspaceId`）存在运行中 `review` 时的 `impl` 续办；
  - 同工单存在另一运行中 `impl` 的续办。
- 资源回滚：创建 agent 后若状态写入失败，会先归档本次新建的 agent，再归档本次新建的工作区；补偿失败或工作区归档返回 `error` 时会在错误文本中附上残留的 `agentId` / `workspaceId`。

### 并发上限与豁免

- 并发上限（`maxConcurrentWriteReview`、`maxConcurrentResearch`）按主控（`parentAgentId`）分别计数；同工单与同工作区写审互斥保持全局生效。
- 并发上限豁免仅适用于复用调用方自身仍活跃的会话：
  - `route_resume` 仅在未传 `recreate: true` 且旧运行 `parentAgentId` 等于调用方时跳过上限检查，其他主控的活跃会话与任何新建或重建均计入上限；
  - `route_review` 仅复用本主控的活跃审查会话时跳过上限检查。

### `route_status` 过滤规则

- 省略 `ticketId` 时按 `scope`（默认 `mine`）与 `includeCompleted`（默认 `false`）过滤：
  - `mine` 只返回 `parentAgentId` 为当前主控的活跃运行，以及属于当前主控或仍有当前主控活跃运行的工单；
  - `all` 返回全部工单与活跃运行。
- 传入 `ticketId` 时精准返回该工单及其全部活跃运行，不做过滤。

## 备用模型（Fallback）机制

- **候选顺序与去重**：每个角色可配置有序的 `roleFallbacks`（默认全空）。候选列表由 `roles[role]` 后接 `roleFallbacks[role]` 组成，按 `provider::model::modeId::thinkingOptionId` 去重。
- **事前筛选与缓存**：创建 `route_delegate` 与首次 `route_review` 会话时，单候选直接创建；多候选时读取 provider 快照与用量报告（`snapshot` 与 `listUsage` 各自 30 秒 TTL 缓存与独立 in-flight 复用，单方读取失败只影响自身缓存），跳过被禁用、非 `ready` 或匹配窗口 `remainingPct <= limits.minRemainingQuotaPct` 的候选。
- **创建期顺延**：创建时若抛错且属于明确的额度、限流或不可用错误，则顺延下一个候选；普通断流或中断错误直接抛出。全部候选失败时，错误文本包含各候选的跳过或失败原因。
- **记录与返回字段**：实际使用的 `profile`、`fallbackUsed`、`fallbackReason` 与 `triedProfiles` 会写入 `TicketSession`，并在工具返回 JSON 中附带 `fallbackUsed` 与 `fallbackReason`。
- **`route_resume` 回退**：支持 `useFallback: true`（必须同时传 `recreate: true`），从该角色尚未尝试的候选中取下一个重建会话，无需 `approvedUpgrade: true`；若创建时再次遇到额度或可用性错误会继续顺延未尝试候选，无剩余候选时报错提示询问用户。
- **`route_review` 重建与回退**：支持 `recreate: true` 与 `useFallback: true`（后者需同时传 `recreate: true`，首次审查传入会被拒绝）。复用会话发送失败时提示传 `recreate: true` 重建；旧审查会话仍在运行时拒绝 `recreate: true`，需先停止旧会话。`recreate` 按原 `profile` 在工单工作区重建，`useFallback` 从未尝试的 review 候选重建，重建后清理旧会话的 `ActiveRun` 并照常递增 `reviewRounds`。校验顺序为：先查工单状态与写审互斥，再判断复审轮次是否需要挂起，最后校验单主控并发上限。
- **失败转发提示**：`agent.turn.after` 的失败转发分支若在末轮摘要中识别到额度或可用性错误且该角色仍有未尝试备用候选，会在转发消息末尾追加恢复提示：`research` / `plan` / `impl` 调用 `route_resume({ ..., recreate: true, useFallback: true })`，`review` 调用 `route_review({ ..., recreate: true, useFallback: true })`。

## 配置与指引注入机制

### 配置结构与状态存储

配置由插件设置管理（范围 `host`，schema 版本 `v1`），可在 `Settings → Plugins → 模型路由` 编辑保存，支持读取当前主机可用的 provider、模型、模式与思考档位，以及恢复默认。包含以下五组字段：

| 配置组 | 字段 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `autoInstructions` | `autoInstructions` | `true` | 是否在普通交互会话打开时自动注入路由编排指引 |
| `limits` | `maxConcurrentWriteReview` | `5` | 单主控同时活跃的实现与审查子会话上限 |
| `limits` | `maxConcurrentResearch` | `6` | 单主控同时活跃的只读调研子会话上限 |
| `limits` | `maxReviewRounds` | `2` | 复审轮数上限，超过后挂起工单 |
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

状态文件保存在 `~/.paseo/plugin-data/paseo-model-router/state.json`，插件不修改 `~/.paseo/config.json`。读取状态文件时使用 Zod `strictObject` 严格校验 v1 格式，未知字段会导致校验失败；`fallbackUsed`、`fallbackReason` 与 `triedProfiles` 为可选字段；文件损坏会直接报错并指出文件路径与字段原因，避免静默重置。

### 默认启用路由指引（`autoInstructions`）与输入框开关

`autoInstructions` 为布尔开关，默认开启（`true`）。交互会话（`agent.open.before` 中 `purpose === "interactive"` 且未带委派标签）打开时：

- 始终挂载 `route_delegate`、`route_review`、`route_resume`、`route_status`、`route_cleanup` 五个工具，与 `autoInstructions` 状态无关。
- 当请求声明 `capabilities.appendSystemPrompt` 时，由 `resolveInstructionsEnabled(settings.autoInstructions, request.metadata["paseo-model-router.instructions"])` 决定是否追加 `buildOrchestratorInstructions(settings)`：`true` 强制开启、`false` 强制关闭、`null` 或缺省沿用全局 `autoInstructions`。插件不改写 `config.systemPrompt`，也不使用已弃用的 `server.before`。
- 指引中的工具名、单主控并发上限、复审轮数、看门狗阈值与回报长度全部来自 `shared/instructions.ts` 常量与当前配置。

客户端 `index.client.tsx` 通过 `client.addComposerItem({ id: "routing-instructions-toggle", Component: RoutingInstructionsToggle })` 注册「路由指引」布尔开关（图标 `Route`），覆盖 `agent`、`draft` 与 `new-workspace` 三种上下文且不受附件限制。点击仅写入 `metadata["paseo-model-router.instructions"]`（与全局默认一致时写 `null` 清除覆写，不一致时写 `true` / `false`），不调用 `reload()`，零重启等待：新建草稿页与新建工作区页切好后发送首条消息即生效；已有会话中如需立刻注入可调用 `/paseo-model-routing`。委派子会话隐藏该开关；返回的清理函数同时释放设置页面、斜杠命令与输入框开关三项注册。

### 斜杠命令 `/paseo-model-routing`

客户端通过 `client.addSlashCommand` 注册 `name: ROUTER_SLASH_COMMAND_NAME`（`paseo-model-routing`）、`context: "agent"`。执行时通过 `rpc(settingsRpc(routerSettings.id).read, {})` 读取当前主机配置，读取失败或返回值无效时回退 `DEFAULT_ROUTER_SETTINGS`（`try/catch` 中记录 `console.warn`），再调用 `paseo.agents.ref(agent.id).send(buildSlashCommandPrompt(settings, args), { activeTurnBehavior: "queue" })`。`args` 非空时拼为路由指引加任务说明，为空时追加一句“请简短确认已加载模型路由指引，并等待下一步任务”。

已知限制：`addSlashCommand` 仅在已有会话且无附件时可用；新会话草稿与带附件场景使用输入框「路由指引」开关。命令名需避免与外部同名 Skill 冲突。
