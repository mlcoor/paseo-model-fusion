# 架构与开发指南

[返回 README](../README.md) · [工具契约、状态与配置参考](./reference.md)

本文档面向插件维护者与贡献者，说明 `paseo-model-fusion` 的代码结构、本地开发调试命令与当前实现状态。

## 目录结构

- `index.server.ts`：服务端组合根，注册配置、附件搜索与清理 RPC 及 hook，注入工具、协作服务与看门狗依赖，管理生命周期。
- `index.client.tsx`：客户端入口，在 `Settings → Plugins → 模型协作` 注册设置页面，注册 `/paseo-model-fusion` 斜杠命令、输入框「Fusion 协作」开关、切档提醒附件源与右侧 Explorer 协作侧边栏。
- `client/views/RouterSettingsScreen.tsx`：设置页面，按角色配置 provider、model、modeId、thinkingOptionId 与备用模型列表，并编辑 `autoInstructions`、`limits` 与 `watchdog`。
- `client/activity/`：右侧 Explorer 协作侧边栏视图、客户端本地时间线追踪、清理弹窗与按工单聚合逻辑。
- `client/i18n/messages.ts`：客户端界面中英文国际化文案定义。
- `shared/settings.ts`：客户端与服务端共享的 v1 配置 schema、角色常量与 `DEFAULT_ROUTER_SETTINGS` 默认值。
- `shared/instructions.ts`：协作指引的单一真相源，导出全部 6 个工具名、斜杠命令名、回报长度常量、`ROLE_CATALOG`、统一编排指引、状态查询回复与配置安全解析；不依赖 `server/` 或 Node 内置模块。
- `shared/metadata.ts`：两档开关（`on` / `off`）解析与元数据补丁函数。
- `shared/guidance-sync.ts`：切档同步提醒附件与 RPC 契约定义。
- `shared/cleanup.ts`：面板手动清理 RPC 契约、跳过原因与国际化标签定义。
- `shared/locale.ts`：应用语言解析纯函数（`en` / `zh-CN`）。
- `shared/role-options.ts`：角色下拉级联与备用模型列表纯函数（provider/model 切换回退、自定义值保留、添加/删除/上下移动）。
- `shared/quota.ts`：候选模型构建、下一个备用模型选择、额度/可用性错误识别与事前可用性判定纯函数。
- `server/types.ts`：领域类型、状态 schema 与标签常量（再导出共享角色类型）。
- `server/settings.ts`：再导出共享配置定义。
- `server/state-store.ts`：主工单与活跃运行状态存储接口、Zod 校验与原子文件实现。
- `server/ticket-state.ts`：工单清理状态落盘、协作记录联动删除与已清理历史工单滚动裁剪。
- `server/fusion-state.ts` & `server/fusion.ts`：协作绑定、预留、待决项、投递状态与文件锁原子存储。
- `server/fusion-events.ts` & `server/fusion-tools.ts`：协作事件校验、唤醒预算与 `fusion_report` / `fusion_ask_lead` / `fusion_steer` 工具实现。
- `server/policy.ts`：分角色并发、工作区互斥、模型升级与工单状态转换策略纯函数。
- `server/prompts.ts`：委派提示词与告警文案；复用 `shared/instructions.ts` 的 `DELEGATED_TAIL` 与回报长度文本。
- `server/cleanup.ts`：纯 git 核查与 `worktree list --porcelain` 解析。
- `server/manual-cleanup.ts`：右侧边栏单票安全/强制清理、批量安全清理与部分失败重试服务。
- `server/tools.ts`：`fusion_delegate`、`fusion_status`、`fusion_cleanup` 三个路由工具及协作工具聚合入口。
- `server/hooks.ts`：`agent.open.before`、`agent.turn.before`、`agent.turn.after`、`agent.close.after`、`agent.archive.after`；按角色挂载主控/搭档工具，转发完成摘要、诊断畸形工具标签与处理协作终态。
- `server/watchdog.ts` & `server/collaboration-watch.ts`：看门狗定时器、权限等待/静默/超时/连续失败检测与待决协作提醒。

## 本地开发与验证

### 安装依赖与测试

```bash
npm install
npm run check
```

也可分开运行类型检查与测试：

```bash
npm run typecheck
npm test
```

### 本地加载到 Paseo 调试

```bash
# 从本地绝对路径安装插件
paseo plugin install /absolute/path/to/paseo-model-fusion

# 修改代码并通过检查后热重载
npm run check
paseo plugin reload paseo-model-fusion

# 查看运行日志
paseo plugin logs paseo-model-fusion
```

## 当前实现状态

核心编排、看门狗、安全/手动清理、按角色 fallback、双向 Fusion 协作与右侧边栏观测均已实现，并在 Paseo `>= 0.21.6` 完成接入验证（Antigravity、Codex、Pi）：

- 并发上限按主控 `parentAgentId` 与四角色（`research` / `plan` / `impl` / `review`）分别独立计数；
- `fusion_delegate` 负责创建新子会话、备用回退与授权升级，`fusion_steer` 统一负责向已有子会话续接、追问、指导与自动结清待决请示；新派还是复用已有会话由主控自主决策；
- 双向协作提供 `fusion_report`、`fusion_ask_lead` 与 `fusion_steer`，受唤醒预算与可选幂等 `eventId` 保护；
- `forwardCompletion` 默认开启，自动向父主控排队转发末轮摘要（超过 3,500 字截断），清理思考块残留并提示畸形工具调用标签；
- 看门狗支持权限等待快速告警、基于时间线末条记录的准确静默计时、单轮超时、连续失败与实现回合重复读取提醒；
- `autoInstructions` 默认开启，支持输入框「Fusion 协作」两档开关（`开启` / `关闭`）与 `/paseo-model-fusion` 斜杠命令；
- `fusion_cleanup` 与面板清理依次核查活跃任务、共享工作区子会话、分支已合入与工作区干净，完成后归档工作区与关联子会话、删分支并自动滚动裁剪超量已清理历史工单；
- `tsconfig.json` 启用 `strict`、`noUnusedLocals`、`noUnusedParameters` 与 `noFallthroughCasesInSwitch`，测试覆盖配置解析、文件存储校验/并发/裁剪、策略与协作事件纯函数、核心工具主路径、备用模型与配额判定、提示词与动态切档指引、看门狗巡检、侧边栏活动追踪及真实 git 仓库回收场景。
