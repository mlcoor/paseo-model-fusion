# paseo-model-router

Paseo 服务端插件（`id: paseo-model-router`），按角色把委派任务路由到不同模型，并通过看门狗监控活跃运行。当前已实现路由工具、状态持久化、生命周期 Hook、看门狗检测与设置页面。

## 目录结构

- `index.server.ts`：服务端组合根，注册配置与 hook，注入工具与看门狗依赖，管理生命周期。
- `index.client.tsx`：客户端入口，在 `Settings → Plugins → 模型路由` 注册设置页面，并注册 `/paseo-model-routing` 斜杠命令。
- `client/views/RouterSettingsScreen.tsx`：设置页面，按角色配置 provider、model、modeId、thinkingOptionId 与备用模型列表，并编辑 `autoInstructions`、`limits`、`watchdog` 与 `contextHandoff`。
- `shared/settings.ts`：客户端与服务端共享的 v1 配置 schema、角色常量与 `DEFAULT_ROUTER_SETTINGS` 默认值。
- `shared/instructions.ts`：路由指引的单一真相源，导出工具名、斜杠命令名、回报长度常量、`ROLE_CATALOG`、精简与完整编排指引、斜杠命令提示词构造与配置安全解析；不依赖 `server/` 或 Node 内置模块。
- `shared/role-options.ts`：角色下拉级联与备用模型列表纯函数（provider/model 切换回退、自定义值保留、添加/删除/上下移动）。
- `shared/quota.ts`：候选模型构建、下一个备用模型选择、额度/可用性错误识别与事前可用性判定纯函数。
- `shared/handoff.ts`：主控交接链路解析、环路校验、上下文占比计算与 handoff 提醒冷却判定纯函数。
- `server/types.ts`：领域类型、状态 schema 与标签常量（再导出共享角色类型）。
- `server/settings.ts`：再导出共享配置定义，保持服务端既有导入路径。
- `server/state-store.ts`：状态存储接口、Zod 校验与原子文件实现。
- `server/policy.ts`：并发、审查、恢复升级与工单状态转换策略纯函数。
- `server/prompts.ts`：委派提示词、告警文案与交接提示词；复用 `shared/instructions.ts` 的 `DELEGATED_TAIL` 与回报长度文本。
- `server/cleanup.ts`：纯 git 核查与 `worktree list --porcelain` 解析。
- `server/tools.ts`：`route_delegate`、`route_review`、`route_resume`、`route_cleanup`、`route_status`、`route_handoff` 六个工具。
- `server/hooks.ts`：`agent.open.before`、`agent.turn.before`、`agent.turn.after`、`agent.close.after`、`agent.archive.after`；转发回调与看门狗告警按 `orchestratorForwardMap` 解析最新主控，主控达阈值时发送桌面通知，子会话达阈值时在完成摘要附带续办提醒。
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
- `route_resume`：`{ ticketId, role, prompt, recreate?, approvedUpgrade?, targetModel?, targetProvider?, useFallback? }`
- `route_cleanup`：`{ ticketId, targetBranch, dryRun? }`
- `route_status`：`{ ticketId? }`
- `route_handoff`：`{ briefing, title?, targetProvider?, targetModel?, targetModeId?, targetThinkingOptionId? }`

`route_delegate`、`route_review` 与 `route_resume` 都是异步派发/续办：工具在创建或排队 agent 回合并把工单与 `ActiveRun` 原子落盘后立即返回，不等待模型输出、审查结论或回合结束。主控通过完成回调（`agent.turn.after` 转发的末轮摘要）或 `route_status` 获取后续结果。`route_delegate` 拒绝向 `completed` 或 `suspended` 工单派发新任务，前者需使用新的 `ticketId`，后者需待用户裁决。创建 agent 后若状态写入失败，会先归档本次新建的 agent，再归档本次新建的工作区；补偿失败或工作区归档返回 `error` 时会在错误文本中附上残留的 `agentId` / `workspaceId`。

### 备用模型（Fallback）

- 每个角色可配置有序的 `roleFallbacks`（默认全空），候选顺序为 `roles[role]` 后接 `roleFallbacks[role]`，按 `provider::model::modeId::thinkingOptionId` 去重。
- 创建 `route_delegate` 与首次 `route_review` 会话时，先读取一次 provider 快照与用量报告，跳过被禁用、非 `ready` 或匹配窗口 `remainingPct <= limits.minRemainingQuotaPct` 的候选；创建时若抛错且属于明确的额度/限流/不可用错误，则顺延下一个候选，普通断流或中断错误直接抛出。全部候选失败时错误文本包含各候选的跳过或失败原因。
- 实际使用的 `profile`、`fallbackUsed`、`fallbackReason` 与 `triedProfiles` 会写入 `TicketSession` 并在工具返回 JSON 中附带 `fallbackUsed` 与 `fallbackReason`。
- `route_resume` 支持 `useFallback: true`（必须同时传 `recreate: true`），从该角色尚未尝试的候选中取下一个重建会话，无需 `approvedUpgrade: true`；若创建时再次遇到额度/可用性错误会继续顺延未尝试候选，无剩余候选时报错提示询问用户。
- `agent.turn.after` 的失败转发分支若在末轮摘要中识别到额度/可用性错误且该角色仍有未尝试备用候选，会在转发消息末尾追加调用 `route_resume({ ..., recreate: true, useFallback: true })` 的提示。

### 上下文 Handoff

- 主控在 `agent.turn.after` 完成且上下文占比达到 `contextHandoff.thresholds.orchestrator`（默认 80%，`0` 表示禁用）时，仅发送桌面通知（标题 `paseo-model-router 上下文提醒`），提示当前用量与阈值，可选择依赖 Provider 原生压缩、新开会话，或显式要求主控调用 `route_handoff({ briefing })`；不会向主控注入消息、自动唤醒或自动交接。通知仅在参与路由的主控（存在活跃子运行、未完成工单归属或继任映射，且尚未移交）上触发，并在 `cooldownMinutes`（默认 10）内至多发送一次。主控提醒受 Paseo 通知状态影响：仅在 `sent` 或 `deduplicated` 时消耗冷却；窗口聚焦导致 `suppressed`、限流 `rate_limited` 或发送异常时，会按 CAS 校验回滚冷却占位以便后续重试（慢失败不会覆盖后续通知写入的新时间戳）。
- 已通过 `route_handoff` 移交的旧主控（`orchestratorForwardMap` 中已存在）不再收到重复通知。子会话完成回合后在转发摘要末尾按各自角色阈值（`research` / `plan` / `impl` / `review`，默认 80%，`0` 表示禁用）附带 `route_resume(..., recreate: true)` 续办提醒。
- `route_handoff` 仅在用户明确要求交接时调用，工具描述已禁止自动触发。它读取当前主控快照并在同一工作区通过 `paseo.workspaces.ref(workspaceId).agents.create(...)` 创建独立新主控（省略 `parent`、不写 `delegated` 标签），再原子更新 `state.json` 的 `orchestratorForwardMap`、`activeRuns.parentAgentId` 以及指向原主控链路的未完成工单 `orchestratorAgentId`，使后续子会话回调与看门狗告警自动转给新主控，并在结果中返回重定向的 `redirectedActiveRuns` 数量。交接简报快照只包含未完成工单，不包含历史 `completed` 工单；交接成功后发送 `paseo-model-router 已创建接手主控` 桌面通知（含旧/新 `agentId` 与重定向活跃运行数）。该完成通知仅在 `sent` 时确认送达，返回 `suppressed` / `deduplicated` / `rate_limited` 时记录告警日志，发送异常时记录错误日志；通知未送达均不触发交接状态回滚，交接结果保留。
- 与 Paseo 原生行为隔离：不调用 `detach()`，不修改 `paseo.parent-agent-id` 标签，不修改 `finish-subscriptions.json`，不拦截原生 `create_agent` 或 `/paseo-handoff`，也不归档旧主控或其工作区；旧主控需手动归档，UI 上已运行的 Subagents 轨道仍留在旧主控下。

## 配置

配置由插件设置管理，包含 `autoInstructions`、`limits`、`watchdog`、`roles`、`roleFallbacks` 与 `contextHandoff` 六组；`roles` 支持只覆盖单个角色，`roleFallbacks` 的 4 个角色字段各自默认空数组并支持局部覆盖，`contextHandoff` 的 `enabled` 默认开启、`cooldownMinutes` 默认 10，5 个角色阈值默认均为 80 且支持 0–100 局部覆盖（0 表示该角色禁用）。`limits.minRemainingQuotaPct` 范围为 0–100（默认 0），`remainingPct <= minRemainingQuotaPct` 视为耗尽并触发回退，0 表示仅在 0% 耗尽时回退。可在 `Settings → Plugins → 模型路由` 中读取当前主机可用的 provider、模型、模式与思考档位并编辑保存，也可配置配额回退阈值、各角色备用模型列表（添加、上移、下移、删除）与上下文 Handoff 开关、冷却和角色阈值，并支持恢复默认。状态文件位于 `~/.paseo/plugin-data/paseo-model-router/state.json`，插件不修改 `~/.paseo/config.json`。状态文件读取时使用 Zod schema 严格校验 v1 格式，新增的 `fallbackUsed`、`fallbackReason`、`triedProfiles` 及工单 `orchestratorAgentId` 均为可选字段，兼容既有 v1 状态文件；损坏文件会报错并给出文件路径与字段原因，不会静默重置。

### 自动注入路由指引

`autoInstructions` 默认 `true`，保持 `version: 1` 不变，旧 v1 配置省略该字段时按 `true` 解析。交互会话（`agent.open.before` 中 `purpose === "interactive"` 且未带委派标签）打开时：

- 只要会话可写，就挂载 `route_delegate`、`route_review`、`route_resume`、`route_status`、`route_cleanup`、`route_handoff` 六个工具，与 `autoInstructions` 无关。
- 当 `autoInstructions` 为 `true` 且请求声明 `capabilities.appendSystemPrompt` 时，把 `buildCompactOrchestratorInstructions(settings)` 追加到 `appendSystemPrompt`；不改写 `config.systemPrompt`，也不使用已弃用的 `server.before`。
- 精简指引中的工具名、并发上限、复审轮数、上下文阈值与回报长度全部来自 `shared/instructions.ts` 常量与当前配置；主控上下文阈值说明仅在 `contextHandoff.enabled` 时出现。

关闭 `autoInstructions` 后仍保留路由工具，可随时执行 `/paseo-model-routing` 按需注入完整指引。

### 斜杠命令 `/paseo-model-routing`

客户端通过 `client.addSlashCommand` 注册 `name: ROUTER_SLASH_COMMAND_NAME`（`paseo-model-routing`）、`context: "agent"`。执行时用 `rpc(settingsRpc(routerSettings.id).read, {})` 读取当前主机配置，读取失败或返回值无效时回退 `DEFAULT_ROUTER_SETTINGS`（`try/catch` 中 `console.warn`），再调用 `paseo.agents.ref(agent.id).send(buildSlashCommandPrompt(settings, args))`。`args` 非空时拼为完整指引加任务说明，为空时追加一句“请简短确认已加载模型路由指引，并等待下一步任务”。

- 已知限制：`addSlashCommand` 只在已有会话中可用，新会话草稿或带附件时不在命令面板中显示；命令名需避免与外部同名 Skill 冲突（例如 `~/.config/magpie/library/skills` 下的同名技能），冲突时先确认实际命中的来源。

## 开发

```bash
npm install
npm run typecheck
npm test
```

## 当前状态

Phase 1（工具、状态持久化、Hook）、Phase 2（看门狗）、Phase 3（`route_cleanup` 安全回收）与 Phase 4（按角色 fallback 策略与设置页备用模型列表）已实现并在 Paseo `0.21.6` 完成三端接入实测（Antigravity、Codex、Pi）：`forwardCompletion` 默认开启（自动向父主控排队转发末轮摘要，超过 3,500 字截断）；仅在 `request.purpose === "interactive"` 且非委派子会话时挂载工具，并在 `autoInstructions` 开启且支持 `appendSystemPrompt` 时追加精简路由指引。`route_cleanup` 会依次核查活跃任务、分支已合入、工作区干净，再归档工作区、清理已合入分支并更新工单。测试覆盖配置解析、文件存储校验/并发/原子性、策略纯函数、备用模型与配额判定纯函数、提示词构造、路由指引随配置动态生成及真实 git 仓库回收场景。
