# 工具契约、状态与配置参考

[返回 README](../README.md) · [架构与开发指南](./development.md)

本文档记录 `paseo-model-fusion` 的工单状态机、协作与编排工具的异步契约、备用模型（Fallback）回退策略，以及配置与指引注入机制。

## 工单状态语义

| 状态 | 含义 |
| --- | --- |
| `open` | 无运行中回合，待主控验收或发起下一步。 |
| `running` | 存在正在执行的 `research` / `plan` / `impl` 回合。 |
| `review` | 正在审查中，或审查回合刚结束待主控裁决或新派 `impl` 修复。 |
| `suspended` | 历史保留挂起态（仅放行 `fusion_cleanup`）。 |
| `failed` | 最近一次委派回合失败且当前无其他活跃回合。 |
| `completed` | 通过面板或 `fusion_cleanup` 完成资源回收后设置；原为 `suspended` 时仍保持 `suspended`。 |

状态转换集中由 `server/policy.ts` 的 `transitionTicketStatus` 表达：

| 事件 | 转换规则 |
| --- | --- |
| `turn_started` | `suspended` / `completed` 保持原状态；`review` 角色置 `review`；当前为 `review` 时仅 `impl` 回合转为 `running`，其他辅助角色保持 `review`；其余情况置 `running`（`failed` 工单再次委派或发送消息恢复 `running`）。 |
| `turn_completed` | 清除 `ActiveRun` 后：有其他活跃 run 保持原状态（含 `review`）；无其他活跃时 `running` → `open`，`review` / `suspended` / `completed` 保持。 |
| `turn_failed` | 有其他活跃 run 保持原状态；`suspended` / `completed` 保持；否则 → `failed`。 |
| `turn_canceled` | 有其他活跃 run 保持原状态（含 `review`）；`suspended` / `completed` 保持；`running` → `open`。 |
| `agent_archived` | 有其他活跃 run 保持原状态（含 `review`）；无其他活跃且为 `running` 时转为 `open`，不将未清理工单标记为 `completed`。 |
| `cleaned_up` | `suspended` 保持 `suspended`，其余 → `completed`。 |

## 工具契约与异步语义

### 工具参数签名

- `fusion_delegate`：`{ ticketId, role, title?, prompt, handoff?, acceptance?, checkpoint?, reviewScope?, workspaceId?, baseBranch?, branchName?, sourceCwd?, useFallback?, approvedUpgrade?, targetModel?, targetProvider?, manual? }`（`handoff` 上限 1,500 字，`acceptance` 上限 500 字，`checkpoint` 上限 400 字且仅限 `impl`，`reviewScope: "checkpoint" | "full"` 仅限 `review`，`workspaceId` 仅限 `impl` 显式复用同仓库已有独立 worktree 且不能与 `baseBranch`/`branchName` 同时传入）
- `fusion_steer`：`{ agentId, text, ticketId?, mode?, eventId?, manual? }`
- `fusion_cleanup`：`{ ticketId, dryRun? }`。所属主控仅在用户明确要求清理时调用，`dryRun: true` 只做预检。共享工作区工单仅核验并归档本票已停止的子会话；独立工作区工单先核验并归档同票留在共享工作区中的空闲子会话，通过工作区干净检查后归档 worktree 并保留分支。清理成功后自动滚动保留最近 100 张已清理且无 `cleanupPending` 的历史工单，避免 `state.json` 无限增长。单次回合结束只释放运行占位，保留后续协作、审查和修复所需的资源。
- `fusion_status`：`{ ticketId?, includeCompleted?, compact?, modeOnly?, includeInstructions? }`（`includeCompleted` 与 `compact` 默认 `false`）

### Fusion 双向协作

- 子会话用 `fusion_report({ kind, summary, evidence?, eventId? })` 提交成果 `result` 或异议 `objection`。`summary` 上限与指引回报长度一致（3,500 字），单次回报正文与证据完整保留；同一会话多次提交成果时按提交顺序拼接，超过 4,500 字保留开头并附截断提示，避免丢失关键结论。成果正文在内存中暂存，回合结束时按 `forwardCompletion` 转发一次，并在转发消息中明确标注 `fusion_report` 来源（`（附 fusion_report 成果回报）` 与 `[fusion_report 成果回报]`）。插件重载丢失暂存正文时回退到终稿。回合异常取消或失败时，若此前已成功提交 `fusion_report`，在开启 `forwardCompletion` 时仍会在取消/失败通知中附带 `[已提交的 fusion_report 成果]`，且不参与失败分类。异议单独排队通知。
- 搭档用 `fusion_ask_lead({ kind?, question, options?, recommendation?, eventId? })` 提交阻塞裁决（`kind: "decision"`，默认）或中途检查点交审（`kind: "checkpoint"`）后结束当前回合。每个搭档最多一个待决项；`decision` 待决未结清前禁止派发同票 `review`，`checkpoint` 待决在无活跃写者时允许主控先派发只读 `review(reviewScope: "checkpoint")` 复核当前 worktree，再通过 `fusion_steer` 放行并自动结清检查点。不再设每票 8 次唤醒上限，保留单会话 1 个待决与每票 256 条事件上限。文本回退不改变权限或限制。
- 主控用 `fusion_steer({ agentId, text, ticketId?, mode?, eventId?, manual? })` 向已有子会话发送续接指令、追问、补充指导或答复待决问题。`ticketId` 可省略（按 `agentId` 自动定位）；`eventId` 可省略（自动生成，需要幂等重试时显式复用原编号）；默认 `queue`，运行中可请求 `steer`，实际生效回合依宿主和 Provider 而定。若该会话存在待决请示，消息投递成功后自动结清该待决项；发送失败时回滚待决状态与预算并直接返回错误，不冻结整票。每票最多 256 条事件。协作文件只保存事件摘要、引用和状态。

### 看门狗告警与协作提醒

- **权限等待告警（`permission_waiting`）**：巡检在获取活跃 Agent 快照时同步检测 `attentionReason === "permission"` 或 `pendingPermissions` 非空的子会话；等待达到 `pollIntervalMinutes` 即向主控发出快速告警并提示调用 `list_pending_permissions`，受 `alertCooldownMinutes` 冷却控制。
- **静默、超时与重复读取**：活跃运行在每次巡检时记录时间线末条记录时间作为静默基准，消除首次采样延迟；达到 `silenceTimeoutMinutes` 触发 `silence_timeout`，达到 `maxTurnMinutes` 触发 `turn_timeout`。实现回合达到单轮时限一半后，巡检复用现有时间线查询，最多检查最近 24 条记录，连续至少 8 次读取且其中至少 2 次重复时提醒主控核对一次。
- **待决协作提醒**：待裁决请示持续达到 `silenceTimeoutMinutes` 后，按票合并提醒主控使用 `fusion_steer` 答复，每次状态变化至多提醒一次，沿用 `alertCooldownMinutes`。停轮等待不作为运行静默。

### 异步派发与校验规则

- `fusion_delegate` 与 `fusion_steer` 均为异步操作：在创建或排队 agent 回合并将工单与 `ActiveRun` 原子落盘后立即返回，不等待模型输出或回合结束。主控通过完成回调（`agent.turn.after` 转发的末轮摘要）或 `fusion_status` 获取后续结果。
- `fusion_delegate` 接受全部 4 个角色（`research` / `plan` / `impl` / `review`），每次调用均创建全新子会话：
  - 新建工单时必须提供 `title`；工单已存在时可省略 `title`（沿用既有标题）。
  - 历史已结束会话（`Session`）不阻挡后续再次 `fusion_delegate`；所有冲突校验仅针对当前正在运行中的 `ActiveRun`。
  - 工作区解析：`impl` 复用 `ticket.workspaceId`，或通过显式传入的同仓库已有 worktree `workspaceId` 直接复用（允许含未提交 WIP 改动，多工单共享同一 worktree 时清理前序工单仅归档其会话并保留 worktree，直至最后一张引用工单清理时才归档），否则基于 `sourceCwd ?? context.agent.cwd` 新建后台 worktree；`review` 优先使用 `ticket.workspaceId`，无 `impl` worktree 时回退至调用方当前工作区；`research` / `plan` 使用调用方当前工作区。
  - `useFallback: true` 不能与模型升级参数（`approvedUpgrade` / `targetModel` / `targetProvider`）同时传入；显式升级模型需同时传入 `approvedUpgrade: true` 与 `targetModel` 或 `targetProvider`。
- `fusion_steer` 按 `agentId` 从托管状态反查对应工单与会话并发送消息，仅执行必要的安全与资源校验：
  - `agentId` 不在已托管会话中或 `ticketId` 不匹配；
  - 所属工单处于 `completed` 或 `suspended` 状态；
  - 同工单或同工作区存在写审互斥冲突或并发 `impl` 写入冲突；
  - 唤醒空闲会话超出该角色的并发上限。
  复用已有会话还是新派会话（包括 `review` 追问或 `max_output_tokens` 截断后的续接）均由主控自主决定。
- 资源回滚：创建 agent 后若状态写入失败，会先归档本次新建的 agent，再归档本次新建的工作区；补偿失败或工作区归档返回 `error` 时会在错误文本中附上残留的 `agentId` / `workspaceId`。

### 并发上限与工作区互斥

- **分角色并发上限**：`limits.maxConcurrentByRole`（`research` / `plan` / `impl` / `review`）按主控（`parentAgentId`）和角色分别独立计数。
- **并发上限豁免**：`fusion_steer` 仅当目标 `agentId` 已处于运行中且 `parentAgentId` 等于调用方时跳过并发检查；其余新建或唤醒空闲会话均计入上限。
- **工作区互斥**：同工单或同工作区全局保持单 `impl` 写者独占与 `impl` / `review` 写审互斥；单个实现 worktree 同时只允许一个审查。不同 worktree 和主工作区的独立审查仍可并行。
- 常规只做一轮审查，普通修复由主控核验差异与测试，需要再次审查时由主控自行决定，插件不设审查轮次硬上限。

### `fusion_status` 过滤规则

- 省略 `ticketId` 时返回当前主控所属的工单（`tickets`）、活跃运行（`activeRuns`）、按 `updatedAt` 倒序排列的精简结构化概览（`summary`，含 `ticketId`、`title`、`status`、`branchName`、`activeAgentIds`、`latestSession`、`openPendingCount`）以及各工单的 `collaboration` 摘要，按 `includeCompleted`（默认 `false`）过滤已清理工单。
- 传入 `ticketId` 时精准返回该工单（含按 `agentId` 索引的全部会话记录）、活跃运行与完整 `collaboration` 状态，仅所属主控可查。
- 传入 `compact: true` 时返回精简视图：单票仅返回工单摘要（`latestSession` 含 `lastFailureKind` / `lastFailureMessage`）、活跃运行与待决摘要；列表仅返回 `summary`、`activeRuns` 与 `collaboration`，省略完整历史会话字典。

## 备用模型（Fallback）机制

- **候选顺序与去重**：每个角色可配置有序的 `roleFallbacks`（默认全空）。候选列表由 `roles[role]` 后接 `roleFallbacks[role]` 组成，按 `provider::model::modeId::thinkingOptionId` 去重。
- **常规新派事前筛选与缓存**：未传 `useFallback: true` 时，`fusion_delegate` 始终从该角色的完整候选列表开始评估；多候选时读取 provider 快照与用量报告（`snapshot` 与 `listUsage` 各自 30 秒 TTL 缓存与独立 in-flight 复用），跳过被禁用、非 `ready` 或匹配窗口 `remainingPct <= limits.minRemainingQuotaPct` 的候选。
- **创建期顺延**：创建时若抛错且属于明确的额度、限流或不可用错误，则顺延下一个候选；普通断流或中断错误直接抛出。全部候选失败时，错误文本包含各候选的跳过或失败原因。
- **运行期回退（`useFallback: true`）**：`fusion_delegate(..., useFallback: true)` 查找该工单该角色最近一次会话（按 `createdAt`），跳过其已尝试过的模型（`triedProfiles` 与实际所用 `profile`），从剩余备用候选中顺延新派，无需 `approvedUpgrade: true`；首次委派或无剩余候选时报错提示。
- **失败转发提示**：`agent.turn.after` 的失败分支会基于回合错误与末轮摘要在会话记录中保存 `lastFailureKind` / `lastFailureMessage`（下轮成功后自动清除）。若识别到输入上下文溢出（`context_overflow`，如 `prompt is too long`），转发消息提示保留当前 worktree 修改并同票调用 `fusion_delegate` 附 `handoff` 开新会话接续；若识别到单步输出截断（`output_truncated`，如 `max_output_tokens`），转发消息记录截断事实（存在未尝试备用候选时附 `useFallback: true` 切换调用）；若识别到额度或可用性错误且该角色仍有未尝试备用候选，追加回退提示：`fusion_delegate({ ticketId, role, prompt: "...", useFallback: true })`。

## 配置与指引注入机制

### 配置结构与状态存储

配置由插件设置管理（范围 `host`，schema 版本 `v1`），可在 `Settings → Plugins → 模型协作` 编辑保存，支持读取当前主机可用的 provider、模型、模式与思考档位，以及恢复默认。包含以下五组字段：

| 配置组 | 字段 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `autoInstructions` | `autoInstructions` | `true` | 是否在普通交互会话打开时自动注入协作编排指引 |
| `limits` | `maxConcurrentByRole.research` | `6` | 单主控同时活跃的调研子会话上限 |
| `limits` | `maxConcurrentByRole.plan` | `3` | 单主控同时活跃的规划子会话上限 |
| `limits` | `maxConcurrentByRole.impl` | `5` | 单主控同时活跃的实现子会话上限 |
| `limits` | `maxConcurrentByRole.review` | `5` | 单主控同时活跃的审查子会话上限 |
| `limits` | `minRemainingQuotaPct` | `0` | 配额回退阈值（0–100），剩余配额 `<=` 该值视为耗尽 |
| `watchdog` | `enabled` | `true` | 是否启用看门狗巡检 |
| `watchdog` | `pollIntervalMinutes` | `2` | 看门狗巡检间隔（分钟） |
| `watchdog` | `silenceTimeoutMinutes` | `20` | 静默超时告警阈值（分钟） |
| `watchdog` | `maxTurnMinutes` | `120` | 单轮最长运行告警阈值（分钟） |
| `watchdog` | `maxConsecutiveFailures` | `3` | 连续失败告警阈值 |
| `watchdog` | `alertCooldownMinutes` | `30` | 同一告警的冷却窗口（分钟） |
| `watchdog` | `forwardCompletion` | `true` | 是否向父主控自动转发子会话末轮摘要（超过 3,500 字截断）；`fusion_report` 成果会明确标注来源，取消/失败前已提交的成果也会附带转发 |
| `roles` | `research` / `plan` / `impl` / `review` | 内置示例 profile | 各角色主配置，支持只覆盖单个角色 |
| `roleFallbacks` | `research` / `plan` / `impl` / `review` | 各默认 `[]` | 各角色有序备用模型列表，支持局部覆盖 |

状态文件保存在 `~/.paseo/plugin-data/paseo-model-fusion/state.json` 与 `fusion-state.json`，插件不修改 `~/.paseo/config.json`。状态格式为 `version: 1`，读取时使用 Zod `strictObject` 严格校验，未知版本或损坏文件会直接报错并保留原文件不覆盖。

### 默认启用协作指引（`autoInstructions`）与输入框开关

`autoInstructions` 为布尔开关，默认开启（`true`）。交互会话（`agent.open.before` 中 `purpose === "interactive"` 且未带委派标签）打开时：

- 始终挂载 `fusion_delegate`、`fusion_status`、`fusion_cleanup`、`fusion_steer` 四个工具，与 `autoInstructions` 状态无关。
- 当请求声明 `capabilities.appendSystemPrompt` 时，由 `resolveInstructionsEnabled(settings.autoInstructions, request.metadata["paseo-model-fusion.instructions"])` 决定是否追加 `buildOrchestratorInstructions(settings)`：`true` 强制开启、`false` 强制关闭、`null` 或缺省沿用全局 `autoInstructions`。插件不改写 `config.systemPrompt`，也不使用已弃用的 `server.before`。
- 指引中的工具名、分角色并发上限、看门狗阈值与回报长度全部来自 `shared/instructions.ts` 常量与当前配置。

输入框「Fusion 协作」开关提供「开启（默认，高亮）」与「关闭（不高亮）」两档，点击直接切换。切回全局默认档时清除会话元数据覆盖，委派子会话隐藏开关。所有新派工单（包括关闭状态下用户显式要求传 `manual: true` 手动派发的工单）统一按 Fusion 协作模型运行。

已有会话切档保存后，`fusion_delegate` 与 `fusion_steer` 在执行前校验调用者的当前状态。关闭时拒绝自动派发和发送；仅当用户明确要求手动委派或指导时，主控才可传 `manual: true`。该参数由主控声明，插件无法独立验证用户意图。

切档后输入框为下一条消息附加「同步协作指引」提醒。提醒可移除，连续切换共用一条，附件不携带具体档位或授权。主控用 `fusion_status({ modeOnly: true })` 查询当前状态，无需读取工单。开启后缺少指引时可加 `includeInstructions: true` 获取全文。关闭时仅返回简短说明，解除本插件的自动委派与等待要求。普通回合无需轮询。

切档不重启会话、不改写历史系统提示，也不单独发消息。移除提醒后，模型可能仍引用历史指引，工具校验继续生效。缓存命中由模型服务决定。

### 斜杠命令 `/paseo-model-fusion`

客户端通过 `client.addSlashCommand` 注册 `name: ROUTER_SLASH_COMMAND_NAME`（`paseo-model-fusion`）、`context: "agent"`。执行时通过 `rpc(settingsRpc(routerSettings.id).read, {})` 读取当前主机配置，读取失败或返回值无效时回退 `DEFAULT_ROUTER_SETTINGS`（`try/catch` 中记录 `console.warn`），再调用 `paseo.agents.ref(agent.id).send(buildSlashCommandPrompt(settings, args), { activeTurnBehavior: "queue" })`。`args` 非空时拼为协作指引加任务说明，为空时追加一句“请简短确认已加载模型协作指引，并等待下一步任务”。

已知限制：`addSlashCommand` 仅在已有会话且无附件时可用；新会话草稿与带附件场景使用输入框「Fusion 协作」开关。命令名需避免与外部同名 Skill 冲突。
