# 模型协作

模型协作插件允许 Paseo 中的单个主控 Agent 将调研（`research`）、规划（`plan`）、实现（`impl`）和代码审查（`review`）按角色分派到不同的 Provider 与模型，支持主控与搭档之间的双向 Fusion 协作与右侧边栏实时观测，并在 Daemon 层统一执行分角色并发控制、工作区隔离、备用模型回退、看门狗监控与手动安全清理。

## Fusion 协作侧边栏

输入框和设置页共用「Fusion 协作」两档开关：「开启」（默认）自动注入编排与协作指引并启用自动委派；「关闭」停用自动委派，仅保留用户显式要求的手动协作工具。

点击输入框上方的协作胶囊或通过命令面板「打开 Fusion 协作侧边栏」，可在工作区右侧边栏（Explorer）打开协作面板，与主对话并排查看。面板自动跟随当前聚焦主会话，按完整工单号分组展示活跃工单、真实子会话标题、角色、模型、独立 worktree 分支与代码变更统计、实时工具步骤、失败原因、最近回复摘要，支持文本选中、一键复制与侧边栏只读预览；历史工单与工作区其他会话默认收进折叠子菜单。历史工单支持单票直接清理与批量预检确认，失败和挂起工单需单票处理。客户端按主机和主会话共享本地监听，不增加额外模型调用或 Token 消耗；缺少时间线时回退显示宿主可见快照。

协作记录独立保存在 `fusion-state.json`。出现锁占用提示时先等待写入结束。如果写者异常退出，停止所有访问该目录的插件实例并确认没有写者后，才可人工移除残留的 `fusion-state.json.lock`。若派发结果包含 `collaborationFrozen`，先核对原会话，不要重复派发。

## 工作原理

普通交互会话（非委派子会话）打开时，插件自动挂载五个主控工具（`fusion_delegate`、`fusion_resume`、`fusion_status`、`fusion_cleanup`、`fusion_steer`）。在启用协作指引且当前 Provider 支持 `appendSystemPrompt` 时，插件按当前主机配置自动追加编排指引。委派子会话自动挂载 `fusion_report`（非审查子会话额外挂载 `fusion_ask_lead`）。

委派采用“默认新派独立会话”的四角色模型：

- `research` 与 `plan` 在调用方当前工作区中以只读方式运行。
- `impl` 自动创建独立的后台 Git worktree 与分支隔离开发（后续审查修复在同一 worktree 中新派干净会话接手）。
- `review` 优先在对应工单的 `impl` worktree 中以只读方式审查；工单无 `impl` worktree 时回退至调用方当前工作区审查。

`fusion_delegate` 统一负责全部四个角色的新建子会话（首次派发、每次独立审查、审查后修复、故障重派、备用模型回退与授权模型升级）；`fusion_resume` 按 `agentId` 向已有可复用的非审查会话续发紧耦合追问；`fusion_steer` 由所属主控指导同票非审查搭档或答复待决问题。

派发与续聊工具在原子写入工单及活跃运行状态后立即返回，不阻塞等待子会话完成。子会话回合结束、取消或失败时，插件更新状态，并在开启完成转发时将末轮摘要排队回传给父主控。

Daemon 看门狗在启动时自动对账活跃运行，并按配置周期巡检静默超时、单轮最长运行时间与连续失败次数，在冷却窗口控制下向父主控发送告警。当角色配置了多个候选模型时，插件会读取带 30 秒内存缓存的 Provider 状态与用量快照；遇到禁用、未就绪、剩余配额低于或等于阈值，或创建阶段出现明确额度/限流/不可用错误时，按配置顺序回退至下一候选。

插件保留自动合并，资源回收与自动合并解耦。仅当用户明确要求清理时，主控调用 `fusion_cleanup`，或在右侧边栏「历史工单」执行单票清理、批量预检确认。默认安全清理前依次核查工单无活跃运行、工作区无运行中 Agent、分支已合入目标分支且工作区干净，再归档工作区并以 `git branch -d` 删除已合入分支；共享工作区工单仅归档本票空闲子会话。批量清理与 `fusion_cleanup` 始终保持安全模式，跳过失败或挂起工单以及不满足校验的工单；面板单票清理遇到工作区不干净或分支未合入基线时，提供二次确认弹窗允许人工确认后强制清理（仍禁止清理主仓库根目录、基线分支及运行中或待授权会话）。部分失败保留剩余资源与未清理状态，重新打开面板后仍可点击「重试清理」处理剩余资源。客户端界面内置中英文（`zh-CN` / `en`）国际化支持，自动跟随 Paseo 应用语言切换。

## 前置配置

### 环境要求

- Paseo `>= 0.21.6`，并已在主机启用插件功能。
- 运行环境中已安装 Git 且可在 `PATH` 中调用（用于 worktree 创建与清理核查）。
- 已在 Paseo 主机配置至少一个可用的 Agent Provider（已在 Antigravity、Codex、Pi 完成实测）。
- 支持 Paseo 所支持的操作系统（需具备可用 Git 环境）。

### 首次配置

1. 打开 **设置 > 插件 > 模型协作**（英文界面为 **Settings > Plugins > Model Fusion**）。
2. 将 `research`、`plan`、`impl`、`review` 四个角色的内置占位示例配置替换为当前主机可用的 Provider、模型、权限模式与思考档位。
3. 按需配置各角色的有序备用模型列表、配额回退阈值、分角色单主控并发上限、worktree 审查轮数上限与看门狗参数。

插件直接复用 Paseo 主机已配置的 Agent Provider，无需额外账号或独立 API Key。

### 控制协作指引

- **默认自动注入**：`autoInstructions` 默认开启，新建支持 `appendSystemPrompt` 的交互会话时自动注入编排指引。
- **输入框开关**点击即可在「开启」（高亮，默认）与「关闭」（不高亮）间切换。草稿和新工作区从首条消息开始应用；已有会话切换保存后，委派与续聊工具按最新状态校验，输入框自动为下一条消息添加可移除的「同步协作指引」附件提醒主控查询最新状态。切档本身不发送消息，也不中断正在执行的任务。
- **斜杠命令**：在已打开的无附件会话中输入 `/paseo-model-fusion [任务说明]`，立即注入当前主机配置对应的编排指引并排队执行任务。

## 能力、配置、数据与限制

### 提供的能力

- **Agent 工具**：主控使用 `fusion_delegate`、`fusion_resume`、`fusion_status`、`fusion_cleanup`、`fusion_steer`；委派搭档使用 `fusion_report`，非审查搭档还可使用 `fusion_ask_lead` 请求裁决。
- **服务端 Hook**：`agent.open.before`、`agent.turn.before`、`agent.turn.after`、`agent.close.after`、`agent.archive.after`。
- **客户端界面**：主机级设置页面（**设置 > 插件 > 模型协作**）、输入框「Fusion 协作」开关、`/paseo-model-fusion` 斜杠命令以及右侧边栏「Fusion 协作」面板。

### 主机配置项

- `autoInstructions`（默认 `true`）：交互会话打开时是否自动追加编排指引。
- `roles`（`research` / `plan` / `impl` / `review`）：各角色主配置的 Provider、模型，以及可选的 `modeId`、`thinkingOptionId` 与 `features`。
- `roleFallbacks`：各角色的有序备用模型列表（默认均为空）。
- `limits`：`maxConcurrentByRole`（`research: 6`、`plan: 3`、`impl: 5`、`review: 5`）、`maxReviewRounds`（`2`）、`minRemainingQuotaPct`（`0`）。
- `watchdog`：`enabled`（`true`）、`pollIntervalMinutes`（`2`）、`silenceTimeoutMinutes`（`20`）、`maxTurnMinutes`（`120`）、`maxConsecutiveFailures`（`3`）、`alertCooldownMinutes`（`30`）、`forwardCompletion`（`true`）。

### 数据读取、存储与流向

- 工单、活跃运行与协作绑定状态以原子写入方式保存在本机 `~/.paseo/plugin-data/paseo-model-fusion/state.json` 与 `fusion-state.json`，按严格 v1 schema 校验，文件损坏时明确报错而不会静默清空。
- 插件不修改 `~/.paseo/config.json`。
- 运行期间读取 Paseo 的 Provider 快照、用量报告（30 秒内存缓存）、工作区与 Agent 状态，以及委派子会话的时间线，用于可用性判定、状态对账、右侧边栏展示与摘要转发。
- `fusion_cleanup` 与侧边栏手动清理在本机对工单 worktree 执行 Git 只读核查与安全删分支命令。
- 插件自身不向外部服务器发起网络请求，所有提示词与通知仅通过当前 Paseo 主机及其已配置的 Agent Provider 流转。

### 权限与限制

- 主控工具仅挂载在普通交互会话中；委派子会话带有委派标记，不允许递归委派或与其他子会话直接通信。
- 并发上限按主控（`parentAgentId`）与四个角色分别独立计数。
- 同工单与同工作区针对活跃运行全局强制执行单 `impl` 写者独占与写审互斥；单个实现 worktree 同时仅允许一个活跃审查。
- `review` 会话以及上一轮因输出截断（`max_output_tokens`）失败的会话均禁止调用 `fusion_resume`，需通过 `fusion_delegate` 新派干净会话接手。
- 对带有独立 `impl` worktree 的工单，审查次数达到 `maxReviewRounds` 后工单转为挂起（`suspended`）交人工介入（仅放行 `fusion_cleanup`）。
- 通过 `fusion_delegate` 显式更换模型或 Provider 时需传入 `approvedUpgrade: true` 及 `targetModel` 或 `targetProvider`；通过 `useFallback: true` 按配置的备用列表顺延切换时无需额外授权。
- 自动转发给父主控的末轮摘要超过 3,500 字时会被截断。
- `/paseo-model-fusion` 仅适用于已打开且无附件的会话；草稿页、新建工作区页与带附件会话请使用输入框「Fusion 协作」开关。
- `fusion_cleanup` 与批量清理在遇到未提交改动、未跟踪文件、detached HEAD、活跃任务、运行中或待授权 Agent、或分支未合入目标分支时跳过且不强制删除；仅面板单票清理允许在二次确认后强制丢弃脏 worktree 改动或删除未合入分支。
