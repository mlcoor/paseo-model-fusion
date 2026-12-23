# paseo-model-fusion

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

面向 [Paseo](https://paseo.sh) 的多模型角色编排、双向 Fusion 协作与看门狗监管插件（要求 Paseo `>= 0.21.6`）。

让单个主控 Agent 在一次会话中把 **调研（research）**、**规划（plan）**、**实现（impl）**、**审查（review）** 按角色异步分派到各自最合适的 Provider 与模型，在独立 Git worktree 中并行推进，通过双向协作工具在主控与搭档之间同步成果、异议、阻塞请示与运行中指导，在右侧边栏实时观测进展，并由 Daemon 层完成并发控制、写审互斥、配额回退、看门狗监控与手动安全清理。

## 解决的问题

| 问题 | 插件提供的方案 |
| --- | --- |
| **单一模型成本与推理深度难以兼顾** | 按 `research`、`plan`、`impl`、`review` 四个角色分别配置 Provider、模型、模式、思考档位与独立并发上限，把重推理留给规划与审查，把高性价比模型留给调研与实现。 |
| **多任务并行冲突与黑盒等待** | 主控异步派发多张工单，实现任务在独立 Git worktree 中隔离；Daemon 层强制执行分角色并发上限、单写者与写审互斥及 worktree 审查轮数上限；右侧边栏按工单分组实时展示步骤与预览，搭档遇到阻塞可通过 `fusion_ask_lead` 请示，主控可用 `fusion_steer` 答复或指导。 |
| **额度耗尽、子会话静默卡死、分支残留** | 支持按角色配置有序备用模型与配额回退阈值；看门狗定时巡检静默超时、单轮超时与连续失败并向主控告警；保留自动合并，历史工单仅在用户明确要求时通过 `fusion_cleanup` 或侧边栏面板手动清理，清理前核查分支已合入且工作区干净。 |

## 核心角色与工具

### 四个协作角色

| 角色 | 权限 | 适用场景 |
| --- | --- | --- |
| `research`（调研） | 只读 | 查明事实、定位根因、批量阅读源码/文档/日志 |
| `plan`（规划） | 只读 | 架构设计、跨模块契约、生命周期与拆分方案 |
| `impl`（实现） | 可写 | 方案明确的功能开发、审查后修复与跨阶段实现（自动使用独立 worktree） |
| `review`（审查） | 只读 | 每次新派独立会话只读审查（有 `impl` worktree 时审查该 worktree，否则审查当前工作区） |

### 协作与编排工具

在普通交互会话中自动挂载五个主控工具：

- `fusion_delegate`：统一负责创建全新子会话（覆盖 `research` / `plan` / `impl` / `review` 四个角色，含首次派发、每次独立审查、审查后新派修复、故障重派、`useFallback` 回退与 `approvedUpgrade` 模型升级）。
- `fusion_resume`：按 `agentId` 向已有可复用会话续发紧耦合追问（`review` 会话禁止续聊）。
- `fusion_status`：查看当前主控的工单、活跃子会话、待决项和投递状态；传入 `modeOnly: true` 仅查询当前会话开关状态。
- `fusion_cleanup`：仅在用户明确要求清理时由所属主控调用，清理不阻塞自动合并与后续续聊、审查和修复。共享工作区只归档本票的空闲子会话；独立工作区还需确认分支已合入、工作区干净，再归档工作区并删除已合入分支。
- `fusion_steer`：由所属主控指导同票搭档或答复待决问题，默认排队，活跃非审查回合可请求 `steer`。仅答复待决问题时带 `replyTo`，普通指导或回应异议、成果时省略。审查会话保持独立。

委派子会话自动挂载上行协作工具：

- `fusion_report`：提交实质成果或异议。成果随终稿合并，异议单独排队通知主控。审查会话仅允许提交成果。
- `fusion_ask_lead`：非审查搭档遇到必须裁决的阻塞问题时向主控请示并结束当前回合等待答复。插件不提供子会话之间的通信入口。

## 快速开始

### 1. 环境要求

- Paseo `>= 0.21.6`，并已在 Paseo 主机启用插件功能（`Settings → Plugins`）
- 已在 Paseo 主机中配置至少一个可用的 Agent Provider（已在 Antigravity、Codex、Pi 完成接入实测）

### 2. 安装插件

从 GitHub 安装：

```bash
paseo plugin install github:mlcoor/paseo-model-fusion --ref main
```

或从本地克隆目录安装：

```bash
git clone https://github.com/mlcoor/paseo-model-fusion.git
cd paseo-model-fusion
npm install
paseo plugin install "$(pwd)"
```

确认插件已加载且处于 `running` 状态：

```bash
paseo plugin ls
```

### 3. 配置角色与模型

> **首次使用必做**：内置默认角色配置为占位示例，请先按本机可用 Provider 与模型完成调整，再发起委派任务。

打开 Paseo 客户端中的 **`Settings → Plugins → 模型协作`**（英文界面为 **`Model Fusion`**）：

1. 为 `research`、`plan`、`impl`、`review` 选择当前主机可用的 Provider、模型、权限模式与思考档位。
2. 按需为各角色添加**备用模型列表**（支持排序、增删）与**配额回退阈值（%）**。
3. 按需调整**单主控分角色并发上限**（`research` / `plan` / `impl` / `review`）、**worktree 审查轮数上限**与**看门狗参数**，保存即生效。

插件状态保存在 `~/.paseo/plugin-data/paseo-model-fusion/`（`state.json` 与 `fusion-state.json`），不会修改 `~/.paseo/config.json`。

### 4. 控制协作指引与侧边栏

- **默认自动注入**：`autoInstructions` 默认开启，新建支持 `appendSystemPrompt` 的交互会话时自动向主控注入协作编排指引。
- **输入框开关（Fusion 协作）**：点击即可在「开启」（高亮，默认）与「关闭」（不高亮）间切换。草稿和新工作区从首条消息开始应用；已有会话切换后，委派与续聊工具实时按新状态校验，输入框自动为下一条消息添加可移除的「同步协作指引」附件提醒主控调用 `fusion_status({ modeOnly: true })`。切档本身不发送消息，也不中断正在执行的任务。
- **斜杠命令即时补发**：在已打开的无附件会话中输入 `/paseo-model-fusion [任务说明]`，立即按当前主机配置向该会话注入编排指引并开始执行。
- **右侧边栏（Fusion 协作）**：点击输入框上方协作胶囊或在命令面板运行「打开 Fusion 协作侧边栏」，即可在工作区右侧 Explorer 与主对话并排查看当前会话的工单分组、worktree 分支与 diff 统计、实时工具步骤、错误原因及只读内嵌 `<AgentChat />` 预览。

## 使用示例

### 示例 1：自然语言驱动多角色协作

在开启「Fusion 协作」的交互会话中直接描述需求，例如：

```text
请排查状态存储并发写入是否存在竞态，先做调研和方案评审，确认后再在独立分支实现并安排独立审查，通过后准备合并。
```

主控 Agent 会按编排指引自动驱动如下流程，期间无需人工轮询子任务：

```mermaid
flowchart LR
  A["用户提出需求"] --> B["主控派发 research / plan"]
  B --> C["异步回传调研与方案摘要"]
  C --> D["主控派发 impl（独立 worktree）"]
  D --> E["实现完成并自动回传摘要"]
  E --> F["主控新派 review 独立审查"]
  F -->|"需修复（新派 impl）"| D
  F -->|"通过并自动合入目标分支"| G["保留自动合并；用户明确要求后手动清理"]
```

### 示例 2：在已有会话中用斜杠命令临时启用

如果某会话打开时关闭了自动注入，可直接发送：

```text
/paseo-model-fusion 为状态存储补齐损坏文件校验与回归测试，完成后发起审查
```

不带参数发送 `/paseo-model-fusion` 则仅加载当前配置的协作指引并等待下一步指令。

### 示例 3：工具调用示意

以下展示主控 Agent 在一次工单生命周期内调用的典型参数（实际由主控自动发起）：

1. **派发实现任务**（调用 `fusion_delegate`，在独立分支与 worktree 中异步启动 `impl`）：

```json
{
  "ticketId": "T-104",
  "role": "impl",
  "title": "校验损坏状态文件并补充单测",
  "prompt": "为 state-store 补充损坏 JSON 报错用例，并运行 npm run typecheck && npm test。",
  "baseBranch": "refs/heads/main",
  "branchName": "feat/state-store-validation"
}
```

2. **发起独立审查**（实现完成后收到自动回传摘要，再调用 `fusion_delegate` 新派 `review` 会话；已有工单可省略 `title`）：

```json
{
  "ticketId": "T-104",
  "role": "review",
  "prompt": "审查 T-104 的改动，重点核查错误处理路径与测试覆盖率。"
}
```

3. **审查后新派修复、切换备用模型或紧耦合追问**：

审查发现问题后，默认调用 `fusion_delegate` 在同一 worktree 新派干净的 `impl` 会话修复：

```json
{
  "ticketId": "T-104",
  "role": "impl",
  "prompt": "修复审查指出的空文件边界问题并重新运行测试。"
}
```

当前模型配额耗尽时，调用 `fusion_delegate` 传 `useFallback: true` 按配置备用列表顺延新派：

```json
{
  "ticketId": "T-104",
  "role": "impl",
  "useFallback": true,
  "prompt": "继续完成 T-104 剩余修复并运行验证。"
}
```

对某个仍在主题内的既有 `research` / `plan` / `impl` 会话做紧耦合追问时，按 `agentId` 调用 `fusion_resume`：

```json
{
  "agentId": "agent-research-01",
  "prompt": "补充核查 state-store 在并发 update 时的错误回滚行为。"
}
```

4. **用户明确要求后手动回收**（调用 `fusion_cleanup`，可先设 `dryRun: true` 预检，再归档工作区并清理已合入分支）：

```json
{
  "ticketId": "T-104",
  "targetBranch": "main",
  "dryRun": false
}
```

右侧边栏「历史工单」提供同一清理能力：单票点击清理先执行安全预检与回收；若因工作区不干净（未提交或未跟踪文件）或分支尚未合入基线被跳过，会弹出二次确认弹窗，确认后可执行单票强制清理（丢弃该独立 worktree 改动并强制删除本地分支，仍禁止清理主仓库根目录、基线分支及存在运行中或待授权会话的工单）。点击「清理全部历史工单」先展示预检结果，再经确认弹窗批量执行，批量清理与 `fusion_cleanup` 始终保持安全模式，跳过失败（`failed`）、挂起（`suspended`）以及不满足安全校验的工单。工作区归档后分支删除失败等部分失败保留剩余资源与未清理状态，在面板点击「重试清理」即可只处理剩余资源。重试入口独立于会话列表，重新打开面板后仍可用。面板按工单记录的 `baseBranch` 校验合并关系。客户端界面（设置页、侧边栏、斜杠命令、命令面板与清理弹窗）支持中文（`zh-CN`）与英文（`en`），自动跟随 Paseo 应用语言切换。

## 相关文档

- [工具契约、状态与配置参考](./docs/reference.md) — 工单状态机与转换表、协作工具的参数与异步规则、备用模型回退策略、配置项及指引注入机制。
- [架构与开发指南](./docs/development.md) — 代码目录结构、模块职责划分、本地开发测试与 Paseo 热重载调试命令、当前实现状态。
- [插件市场概览（OVERVIEW.md）](./OVERVIEW.md) / [简体中文版（OVERVIEW.zh-CN.md）](./OVERVIEW.zh-CN.md) — Paseo 插件市场详情页展示说明。

## 开发与贡献

本地开发与运行测试需要支持原生执行 TypeScript 的 Node.js（如 `22.18+` 或 `24+`）：

```bash
npm install
npm run typecheck
npm test
```

本地安装与热重载调试：

```bash
paseo plugin install "$(pwd)"
paseo plugin reload paseo-model-fusion
paseo plugin logs paseo-model-fusion
```

目录结构与模块职责说明见 [架构与开发指南](./docs/development.md)。提交改动前请确保 `npm run typecheck` 与 `npm test` 全部通过。

## 许可证

本项目基于 MIT 许可证开源，详见 [LICENSE](./LICENSE)。
