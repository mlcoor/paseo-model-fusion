# Fusion P0 能力验证与访问边界

配套 [设计规格](fusion-design.zh-CN.md) 与 [实施计划](fusion-plan.zh-CN.md)。本文记录 SDK 0.21.6 的订阅者访问边界、P1 可用的客户端数据源、降级方案，以及截至 2026-12-21 的 P0 验证矩阵。宿主版本为 Paseo 0.22.1，SDK 为 `@getpaseo/plugin`、`@getpaseo/client`、`@getpaseo/protocol` 0.21.6。P0 的验证范围限于静态契约、已知隔离日志与未测项说明，不包含新起的宿主实测。

## 订阅者访问边界

`PluginSubscriptionContext` 只提供 `paseo`、`push` 与 `signal`（`@getpaseo/plugin/dist/server/contracts.d.ts:15`）。`PluginSubscriptionContract` 只有 `name`、`input`、`event`（`@getpaseo/plugin/dist/rpc.d.ts:21`），`PluginSubscribeOptions` 只有 `signal` 与 `onClosed`（同文件第 48 行）。SDK 没有向服务端处理器传递订阅者 `clientId`、连接会话、已授权工作区或父会话范围。

宿主在 `plugin.rpc.subscribe.request` 中只校验 `pluginId`、`method`、`input`，随后创建订阅并把事件包装成带随机 `subscriptionId` 的 `plugin.rpc.event` 发回当前连接。`subscriptionId` 只在单次连接内寻址，不能作为可信身份；客户端传入的父 ID、工作区 ID、标签和筛选器都可伪造，不能用于服务端授权判断。

因此 SDK 0.21.6 下无法由插件服务端建立“跨客户端按主控/工作区授权”的聚合推送。P1 必须关闭服务端聚合订阅，改为客户端本地投影；服务端只保留无订阅者数据的读取与生命周期逻辑。

## P1 可用的客户端接口

客户端插件上下文持有宿主连接状态与实体快照，P1 可以在每个客户端本地生成活动视图，无需服务端下发全量数据。下表接口以真实 SDK 暴露为准，授权过滤由宿主与客户端连接状态决定，插件侧不做额外授权判断：

| 能力 | 接口 | 用途与边界 |
|---|---|---|
| 会话快照 | `useAgents()`、`useAgent()`（`@getpaseo/plugin/client`） | 返回当前客户端连接可见的 `PluginAgentSnapshot`，包含 `status`、`parentAgent`、`parentAgentId`、`workspace`、`metadata`、`labels`、`requiresAttention`、`attentionReason`、`updatedAt`。 |
| 工作区快照 | `useWorkspaces()`、`useWorkspace()` | 区分 `checkout` 与 `worktree`，提供 `parentWorkspace`、`directory`、`metadata`，用于绑定票与独立 worktree。 |
| 实时时间线 | `paseo.agents.ref(agentId).timeline.subscribe(handler)` | 接收当前客户端连接可见的该会话实时事件；`ready` 前缓冲，重连后 `subscription_restored` 不自动补齐历史。 |
| 有界补读 | `paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit, wholeTurns: true, projection: "projected" })` | 返回 `entries`、`epoch`、`seqStart`、`seqEnd`、`gap`、`staleCursor`、`reset`、`retirements`，用于补读尾页与校正快照。 |
| 会话更新 | `paseo.agents.subscribe(handler)` / `paseo.agents.list({ subscribe: {} })` | 获取 `agent_update`，包括运行态、待授权与会话新增/归档变化。 |
| 生命周期钩子 | `agent.turn.before`、`agent.turn.after`、`agent.permission.before`、`agent.permission.after`、`agent.archive.after` | 仅在真实会话事件发生时触发，用于本地增量校正与资源释放；不能替代持续订阅。 |
| 低频卡片 | `paseo.agents.ref(agentId).timeline.append(...)` | 仅在当前会话内追加插件时间线条目；活动条不依赖该能力。 |

P1 的 `ActivityTracker` 应直接消费上述客户端接口，按 `(ticketId, sessionGeneration, agentId, turnId, callId)` 归并；界面只显示白名单投影字段，不显示原始命令、参数、输出、错误、路径或权限正文。服务端不提供 `fusion.activity` 订阅，也不把客户端筛选器当作授权依据。

## 降级方案

| 场景 | 降级行为 |
|---|---|
| 无法证明服务端订阅者隔离 | 关闭聚合推送，保留宿主原生会话入口与客户端本地投影；不向客户端下发全量会话。 |
| 无客户端连接 | 停止推送与客户端监听；服务端只保留持久化路由状态，不启动轮询。 |
| 时间线缺口或 `gap=true` | 以最新 `refetch` 快照替换受影响窗口，并标记“历史不完整”；不伪造缺失步骤。 |
| `subscription_restored` | 重新补读尾页并按 `epoch/seq` 去重；无法比较游标时只保留最新窗口。 |
| `replacement` / `rewind` | 分别重建该会话窗口或撤销 `[retireFromSeq, seq)` 条目；迟到事件不得恢复旧回合状态。 |
| 运行中投递无法确认即时生效 | 只开放 queue；Provider 不支持或 queue 不可靠时关闭下行指导，沿用终稿文本。 |
| 无法安全挂载工具或首轮不可用 | 关闭子会话工具，保留原派发路径与终稿阅读。 |
| 多写者未排除 | 关闭持久化协作；不确定投递记为 unknown 并等待人工核对，不重发。 |

## P0 验证矩阵

以下矩阵区分已完成的静态契约核对、隔离宿主最小探针，以及仍需付费模型或额外隔离环境才能完成的项。所有条目均可复测；未通过或未验证的能力不得带入 P1/P2 对应路径。

| 日期 | 版本组合 | 来源 | 用例 | 预期 | 实际 | 脱敏证据位置 | 结论 | 复测条件 |
|---|---|---|---|---|---|---|---|---|
| 2026-12-21 | Paseo 0.22.1 / SDK 0.21.6 | 静态契约 | 订阅者身份与授权范围 | 服务端上下文可证明订阅者身份与工作区范围 | `PluginSubscriptionContext` 仅含 `paseo/push/signal`，订阅契约无身份字段；宿主只按 `pluginId/method/input` 路由 | `node_modules/@getpaseo/plugin/dist/server/contracts.d.ts:15`、`node_modules/@getpaseo/plugin/dist/rpc.d.ts:21`、宿主 `app.asar` 中 `subscribePluginRpc` | 阻断服务端聚合流；P1 改用客户端本地投影 | SDK 增加可信订阅者身份或宿主授权范围字段后复测 |
| 2026-12-21 | Paseo 0.22.1 / SDK 0.21.6 | 隔离 Daemon | 隔离启动与端口独占 | `PASEO_HOME` 指向工作树 `.tmp/home`，仅监听 `127.0.0.1:33723` | 5 次启动均成功；4 次监听 `127.0.0.1:33723`，首次因未隔离端口 `6767` 被占用退出；最终已正常停止 | `scripts/fusion-probes/.tmp/logs/daemon-boot-*.log`、`scripts/fusion-probes/.tmp/home/daemon.log` | 隔离宿主可用；不提交 `.tmp` | 更换端口或新隔离 home 后复测 |
| 2026-12-21 | Paseo 0.22.1 / SDK 0.21.6 | 隔离 Daemon | 客户端只读连接与能力查询 | 隔离 Daemon 可建立独立客户端连接并读取 Provider 快照 | 历史隔离日志记录 `probe-check` 客户端 hello 与断开；当前进程已停止，本次未新起宿主 | `scripts/fusion-probes/.tmp/home/daemon.log` 第 543–545 行 | 只读连接路径存在；本次未重跑 | 启动隔离 Daemon 后用 `.tmp` 内未入库的临时脚本复测 |
| 2026-12-21 | Paseo 0.22.1 / SDK 0.21.6 | 静态契约 | 访问边界（两个主控、独立 worktree、替换父 ID） | 无权客户端无法订阅或读取其他主控/工作区 | 客户端 `PluginAgentSnapshot` 只返回当前连接可见实体；服务端订阅无身份，无法做服务端交集 | `node_modules/@getpaseo/plugin/dist/contracts.d.ts:78`、`node_modules/@getpaseo/plugin/dist/client/contracts.d.ts:356` | 阻断服务端越权测试路径；P1 由客户端连接状态投影 | 需两个隔离主控和独立 worktree 的宿主实测 |
| 2026-12-21 | Paseo 0.22.1 / SDK 0.21.6 | 隔离宿主/静态契约 | 监听寿命与冷启动 | 钩子返回后持续观察，关闭客户端再连接，冷启动后校正 | 当前证据只覆盖隔离 Daemon 启停与客户端 hello；未证明钩子返回后的持续监听寿命 | 同上隔离日志；`agent.turn.*` 钩子契约见 `lifecycle.d.ts` | 未测；无有效上下文时只做快照校正 | 在隔离宿主启动真实会话，记录多次工具调用、重连与冷启动时点 |
| 2026-12-21 | Paseo 0.22.1 / SDK 0.21.6 | 静态契约 | 重放、去重、回退与重载 | 先订阅再补尾页，断网/恢复/回退/重载后无重复且缺口可见 | SDK 提供 `epoch/seq/gap/retirements/subscription_restored/replacement/rewind` 契约，但未做隔离宿主实测 | `node_modules/@getpaseo/client/dist/index.d.ts:265`、`node_modules/@getpaseo/protocol/dist/messages.js:4930` | 接口可用，行为未测；先按 `epoch/seq` 去重，缺口标“历史不完整” | 隔离宿主执行订阅、断网、回退、重载并对照原生时间线 |
| 2026-12-21 | Paseo 0.22.1 / SDK 0.21.6 | 静态契约 | 低频卡片同 ID 覆盖 | 同一主会话相同插件 ID 与条目 ID 写 A/B 后只保留一条 | 仅确认 `timeline.append` 接口存在，未做隔离实测 | `node_modules/@getpaseo/client/dist/index.d.ts:298` | 未测；故障时省略卡片，活动条独立可用 | 隔离宿主写入 A/B 并重开客户端检查条数 |
| 2026-12-21 | Paseo 0.22.1 / SDK 0.21.6 | Provider 能力核对 | 运行中投递（Pi / Codex / Antigravity） | 分别验证 Agent 来源与插件来源的 queue/steer，并记录回合边界与消费证据 | 已确认隔离工作树外存在真实 CLI：`pi 1.10.0`、`codex 0.179.0`、`agy 1.5.32`；未执行付费回合，未验证 Provider 级 steer/queue | 本机 CLI 版本输出；`node_modules/@getpaseo/plugin/dist/server/provider.d.ts` 能力枚举 | 未测；P3 前不得承诺即时 steer | 获授权隔离测试主机与测试模型凭据后逐 Provider 实测 |
| 2026-12-21 | Paseo 0.22.1 / SDK 0.21.6 | 静态契约 | 工具挂载与首轮 | 无 prompt 创建、`agent.open.before` 绑定顺序与首轮工具隔离 | 已确认 `PluginSessionOpenRequest` 含 `capabilities.tools`、`disabledTools`、`tools`、`labels`、`metadata`；未做真实首轮 | `node_modules/@getpaseo/plugin/dist/server/lifecycle.d.ts:118`、`lifecycle.d.ts:130` | 未测；无法安全挂载时关闭子工具 | 隔离宿主创建无 prompt 会话并检查首轮工具与无权动作 |
| 2026-12-21 | Paseo 0.22.1 / SDK 0.21.6 | 隔离宿主/静态契约 | 存储与恢复 | 核实单写者；在预留、绑定、发送边界停止测试实例再恢复 | 隔离 `paseo.db` 存在但无活动写者记录；插件状态目录与单写者行为未实测 | `scripts/fusion-probes/.tmp/home/paseo.db`；`server/state-store.ts` 的串行原子写实现 | 未测；多写者未排除前关闭持久化协作 | 在隔离实例分别于预留/绑定/发送边界停止并恢复 |

## 未测项与复测步骤

1. **两个主控与独立 worktree 访问边界**：在独立 `PASEO_HOME` 启动隔离 Daemon，分别创建两个主控与两个 Git worktree；用两个客户端连接，确认各自只能读取自身可见快照，并尝试替换父 ID/工作区 ID 订阅，记录服务端拒绝或客户端不可见结果。
2. **监听寿命与重放**：在隔离会话执行多次真实工具调用，记录 `timeline.subscribe` 的 `ready`、`subscription_restored`、`replacement`、`rewind` 与 `refetch` 的 `epoch/seq/gap`；关闭客户端重连、冷启动 Daemon 后重复读取尾页，核对重复与缺口。
3. **运行中投递**：在获授权的隔离测试环境分别启动 Pi、Codex、Antigravity，使用 Agent 来源与插件服务端来源各发送唯一标记，分别测 queue 与 steer，记录发送端/接收端回合 ID 和实际消费证据。未完成前只开放 queue，不能确认时关闭指导。
4. **首轮工具与卡片**：创建无 prompt 会话，检查 `agent.open.before` 的 `request.tools`、`capabilities.tools` 与首轮实际工具；在同一会话同一插件条目 ID 依次写入 A/B，重开客户端检查条数与内容。
5. **存储恢复**：在隔离实例的预留、绑定、发送三个边界分别停止并恢复，检查状态文件、`fusion-state.json`（后续阶段）与投递状态；无法确认的投递记为 unknown，不重发。

## 对 P1 的接口与阻断项

- **可进入 P1**：`useAgents`/`useAgent`/`useWorkspaces`/`useWorkspace` 客户端快照、`timeline.subscribe` + `timeline.refetch` 时间线投影、`agent.turn.*`/`agent.permission.*`/`agent.archive.after` 生命周期钩子，以及 `addChatFooterItem`/`addAgentPanel` 入口。上述接口均以真实 SDK 暴露为准。
- **阻断项**：服务端 `PluginSubscriptionContext` 无订阅者身份，不能实现按主控/工作区的服务端聚合订阅；P1 必须使用客户端本地投影，保留宿主原生入口。
- **暂缓能力**：运行中 steer/queue 的 Provider 级结论、首轮工具隔离、低频卡片覆盖与单写者恢复尚未完成实测，对应功能在 P1/P2/P3 前保持关闭或降级。
