# paseo-model-router

Paseo 服务端插件（`id: paseo-model-router`），按角色把委派任务路由到不同模型，并通过看门狗监控活跃运行。当前已实现路由工具、状态持久化、生命周期 Hook、看门狗检测与设置页面。

## 目录结构

- `index.server.ts`：服务端组合根，注册配置与 hook，注入工具与看门狗依赖，管理生命周期。
- `index.client.tsx`：客户端入口，在 `Settings → Plugins → 模型路由` 注册设置页面，注册 `/paseo-model-routing` 斜杠命令，并在输入框正上方注册「路由指引」外露胶囊开关（1 下直切）。
- `client/views/RouterSettingsScreen.tsx`：设置页面，按角色配置 provider、model、modeId、thinkingOptionId 与备用模型列表，并编辑 `instructionMode`、`limits` 与 `watchdog`。
- `shared/settings.ts`：客户端与服务端共享的 v1 配置 schema、角色常量与 `DEFAULT_ROUTER_SETTINGS` 默认值。
- `shared/instructions.ts`：路由指引的单一真相源，导出工具名、斜杠命令名、回报长度常量、`ROLE_CATALOG`、精简与完整编排指引、斜杠命令提示词构造与配置安全解析；不依赖 `server/` 或 Node 内置模块。
- `shared/role-options.ts`：角色下拉级联与备用模型列表纯函数（provider/model 切换回退、自定义值保留、添加/删除/上下移动）。
- `shared/quota.ts`：候选模型构建、下一个备用模型选择、额度/可用性错误识别与事前可用性判定纯函数。
- `server/types.ts`：领域类型、状态 schema 与标签常量（再导出共享角色类型）。
- `server/settings.ts`：再导出共享配置定义，保持服务端既有导入路径。
- `server/state-store.ts`：状态存储接口、Zod 校验与原子文件实现。
- `server/policy.ts`：并发、审查、恢复升级与工单状态转换策略纯函数。
- `server/prompts.ts`：委派提示词与告警文案；复用 `shared/instructions.ts` 的 `DELEGATED_TAIL` 与回报长度文本。
- `server/cleanup.ts`：纯 git 核查与 `worktree list --porcelain` 解析。
- `server/tools.ts`：`route_delegate`、`route_review`、`route_resume`、`route_status`、`route_cleanup` 五个工具。
- `server/hooks.ts`：`agent.open.before`、`agent.turn.before`、`agent.turn.after`、`agent.close.after`、`agent.archive.after`；完成回调与看门狗告警直接发送到 `run.parentAgentId`；`agent.open.before` 按 `instructionMode` 与会话 `paseo-model-router.full-guide` 覆写注入对应级别指引。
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
- `route_review`：`{ ticketId, prompt, recreate?, useFallback? }`（`useFallback` 需配合 `recreate: true`）
- `route_resume`：`{ ticketId, role, prompt, recreate?, approvedUpgrade?, targetModel?, targetProvider?, useFallback? }`
- `route_cleanup`：`{ ticketId, targetBranch, dryRun? }`
- `route_status`：`{ ticketId?, scope?, includeCompleted? }`（`scope` 默认 `mine`，`includeCompleted` 默认 `false`）

`route_delegate`、`route_review` 与 `route_resume` 都是异步派发/续办：工具在创建或排队 agent 回合并把工单与 `ActiveRun` 原子落盘后立即返回，不等待模型输出、审查结论或回合结束。主控通过完成回调（`agent.turn.after` 转发的末轮摘要）或 `route_status` 获取后续结果。`route_delegate` 的 `role` 仅接受 `research` / `plan` / `impl`，审查统一走 `route_review`。`route_delegate` 与 `route_resume` 均拒绝向 `completed` 或 `suspended` 工单派发，前者需使用新的 `ticketId`，后者需待用户裁决；`route_resume` 拒绝 `review` 角色、旧会话仍在运行时传 `recreate: true`、同工作区（`existingSession.workspaceId ?? ticket.workspaceId`）存在运行中 `review` 时的 `impl` 续办，以及同工单存在另一运行中 `impl` 的续办。创建 agent 后若状态写入失败，会先归档本次新建的 agent，再归档本次新建的工作区；补偿失败或工作区归档返回 `error` 时会在错误文本中附上残留的 `agentId` / `workspaceId`。

并发上限豁免仅适用于复用调用方自己仍活跃的会话：`route_resume` 仅在未传 `recreate: true` 且旧运行 `parentAgentId` 等于调用方时跳过上限检查，其他主控的活跃会话与任何新建/重建都要计数；`route_review` 同理，仅复用本主控的活跃审查会话时跳过。

`route_status` 省略 `ticketId` 时按 `scope`（默认 `mine`）与 `includeCompleted`（默认 `false`）过滤：`mine` 只返回 `parentAgentId` 为当前主控的活跃运行，以及属于当前主控或仍有当前主控活跃运行的工单；`all` 返回全部。传入 `ticketId` 时精准返回该工单及其全部活跃运行，不做过滤。

### 备用模型（Fallback）

- 每个角色可配置有序的 `roleFallbacks`（默认全空），候选顺序为 `roles[role]` 后接 `roleFallbacks[role]`，按 `provider::model::modeId::thinkingOptionId` 去重。
- 创建 `route_delegate` 与首次 `route_review` 会话时，单候选直接创建；多候选时读取 provider 快照与用量报告（`snapshot` 与 `listUsage` 各自 30 秒 TTL 缓存与独立 in-flight 复用，单方读取失败只影响自身缓存），跳过被禁用、非 `ready` 或匹配窗口 `remainingPct <= limits.minRemainingQuotaPct` 的候选；创建时若抛错且属于明确的额度/限流/不可用错误，则顺延下一个候选，普通断流或中断错误直接抛出。全部候选失败时错误文本包含各候选的跳过或失败原因。
- 实际使用的 `profile`、`fallbackUsed`、`fallbackReason` 与 `triedProfiles` 会写入 `TicketSession` 并在工具返回 JSON 中附带 `fallbackUsed` 与 `fallbackReason`。
- `route_resume` 支持 `useFallback: true`（必须同时传 `recreate: true`），从该角色尚未尝试的候选中取下一个重建会话，无需 `approvedUpgrade: true`；若创建时再次遇到额度/可用性错误会继续顺延未尝试候选，无剩余候选时报错提示询问用户。
- `route_review` 支持 `recreate: true` 与 `useFallback: true`（后者需同时传 `recreate: true`，首次审查传入会被拒绝）：复用会话发送失败时提示传 `recreate: true` 重建；旧审查会话仍在运行时拒绝 `recreate: true`，需先停止旧会话；`recreate` 按原 `profile` 在工单工作区重建，`useFallback` 从未尝试的 review 候选重建，重建后清理旧会话的 `ActiveRun` 并照常递增 `reviewRounds`。校验顺序为先查工单状态与写审互斥，再判断复审轮次是否需要挂起，最后校验单主控并发上限。
- `agent.turn.after` 的失败转发分支若在末轮摘要中识别到额度/可用性错误且该角色仍有未尝试备用候选，会在转发消息末尾追加恢复提示：`research` / `plan` / `impl` 调用 `route_resume({ ..., recreate: true, useFallback: true })`，`review` 调用 `route_review({ ..., recreate: true, useFallback: true })`。

## 配置

配置由插件设置管理，包含 `instructionMode`、`limits`、`watchdog`、`roles` 与 `roleFallbacks` 五组；并发上限（`maxConcurrentWriteReview`、`maxConcurrentResearch`）按主控（`parentAgentId`）分别计数，同工单与同工作区写审互斥保持全局生效；`roles` 支持只覆盖单个角色，`roleFallbacks` 的 4 个角色字段各自默认空数组并支持局部覆盖。`limits.minRemainingQuotaPct` 范围为 0–100（默认 0），`remainingPct <= minRemainingQuotaPct` 视为耗尽并触发回退，0 表示仅在 0% 耗尽时回退。可在 `Settings → Plugins → 模型路由` 中读取当前主机可用的 provider、模型、模式与思考档位并编辑保存，也可配置配额回退阈值与各角色备用模型列表（添加、上移、下移、删除），并支持恢复默认。状态文件位于 `~/.paseo/plugin-data/paseo-model-router/state.json`，插件不修改 `~/.paseo/config.json`。状态文件读取时使用 Zod `strictObject` 严格校验 v1 格式，未知字段会导致校验失败；`fallbackUsed`、`fallbackReason` 与 `triedProfiles` 为可选字段；损坏文件会报错并给出文件路径与字段原因，不会静默重置。

### 路由指引注入级别（`instructionMode`）

`instructionMode` 支持 `off`、`compact`（默认）、`full` 三档。交互会话（`agent.open.before` 中 `purpose === "interactive"` 且未带委派标签）打开时：

- 始终挂载 `route_delegate`、`route_review`、`route_resume`、`route_status`、`route_cleanup` 五个工具，与 `instructionMode` 无关。
- 当请求声明 `capabilities.appendSystemPrompt` 时，由 `resolveEffectiveInstructionMode(settings.instructionMode, request.metadata["paseo-model-router.full-guide"])` 决定注入内容：`true` 覆写为 `full`，`false` 覆写为 `off`，缺省或 `null` 沿用全局 `instructionMode`。`full` 追加 `buildFullOrchestratorInstructions(settings)`，`compact` 追加 `buildCompactOrchestratorInstructions(settings)`，`off` 不追加。不改写 `config.systemPrompt`，也不使用已弃用的 `server.before`。
- 指引中的工具名、单主控并发上限、复审轮数与回报长度全部来自 `shared/instructions.ts` 常量与当前配置。

将全局 `instructionMode` 设为 `full` 后，新建草稿页与带附件发送也会自动生效；设为 `off` 或 `compact` 时，可随时点击会话输入框正上方的「路由指引」胶囊 1 下切换，或执行 `/paseo-model-routing`。胶囊按实际生效级别显示「路由指引：完整 / 精简 / 关」。

### 斜杠命令 `/paseo-model-routing`

客户端通过 `client.addSlashCommand` 注册 `name: ROUTER_SLASH_COMMAND_NAME`（`paseo-model-routing`）、`context: "agent"`。执行时用 `rpc(settingsRpc(routerSettings.id).read, {})` 读取当前主机配置，读取失败或返回值无效时回退 `DEFAULT_ROUTER_SETTINGS`（`try/catch` 中 `console.warn`），再调用 `paseo.agents.ref(agent.id).send(buildSlashCommandPrompt(settings, args), { activeTurnBehavior: "queue" })`。`args` 非空时拼为完整指引加任务说明，为空时追加一句“请简短确认已加载模型路由指引，并等待下一步任务”。

- 已知限制：`addSlashCommand` 只在已有会话中可用，新会话草稿或带附件时不在命令面板中显示；草稿页与带附件场景可通过设置页将 `instructionMode` 设为 `full` 默认生效。命令名需避免与外部同名 Skill 冲突。

### 输入框上方「路由指引」胶囊开关

`index.client.tsx` 通过 `client.addComposerPillItem({ id: "routing-guide-pill", title: "路由指引", Component: RoutingGuidePill })` 在已创建会话的输入框正上方注册 `ComposerPill`（图标 `Route`，按生效级别显示「路由指引：完整 / 精简 / 关」），桌面端与手机端均 1 下直接切换，无需进入溢出子菜单。点击时通过 `setMetadata` 更新 `paseo-model-router.full-guide`：会话空闲时立即调用 `reload()` 重新运行 `agent.open.before` 使切换即时生效，并以「路由指引已切换为：完整 / 精简 / 关闭」提示；会话正在运行回合时保留当前回合不中断，提示已保存、待下次重开会话生效。委派子会话（metadata 已带 `paseo-model-router.delegated`）不显示该胶囊。返回的清理函数同时释放设置页面、斜杠命令与胶囊三项注册。

## 开发

```bash
npm install
npm run typecheck
npm test
```

## 当前状态

Phase 1（工具、状态持久化、Hook）、Phase 2（看门狗）、Phase 3（`route_cleanup` 安全回收）与 Phase 4（按角色 fallback 策略与设置页备用模型列表）已实现并在 Paseo `0.21.6` 完成三端接入实测（Antigravity、Codex、Pi）：并发上限按主控 `parentAgentId` 分别计数；`forwardCompletion` 默认开启（自动向父主控排队转发末轮摘要，超过 3,500 字截断）；仅在 `request.purpose === "interactive"` 且非委派子会话时挂载工具；会话支持 `appendSystemPrompt` 时按 `instructionMode` 与 `paseo-model-router.full-guide` 覆写注入完整或精简指引；输入框上方胶囊支持桌面端与手机端 1 下直切。`route_cleanup` 会依次核查活跃任务、分支已合入、工作区干净，再归档工作区、清理已合入分支并更新工单。测试覆盖配置解析、文件存储校验/并发/原子性、策略纯函数、备用模型与配额判定纯函数、提示词构造、路由指引随配置动态生成及真实 git 仓库回收场景。
