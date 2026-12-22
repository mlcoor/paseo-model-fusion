# 架构与开发指南

[返回 README](../README.md) · [工具契约、状态与配置参考](./reference.md)

本文档面向插件维护者与贡献者，说明 `paseo-model-router` 的代码结构、本地开发调试命令与当前实现状态。

## 目录结构

- `index.server.ts`：服务端组合根，注册配置与 hook，注入工具与看门狗依赖，管理生命周期。
- `index.client.tsx`：客户端入口，在 `Settings → Plugins → 模型路由` 注册设置页面，注册 `/paseo-model-routing` 斜杠命令，并在输入框注册「路由指引」选择器（支持草稿页、新建工作区页与带附件）。
- `client/views/RouterSettingsScreen.tsx`：设置页面，按角色配置 provider、model、modeId、thinkingOptionId 与备用模型列表，并编辑 `autoInstructions`、`limits` 与 `watchdog`。
- `shared/settings.ts`：客户端与服务端共享的 v1 配置 schema、角色常量与 `DEFAULT_ROUTER_SETTINGS` 默认值。
- `shared/instructions.ts`：路由指引的单一真相源，导出工具名、斜杠命令名、回报长度常量、`ROLE_CATALOG`、统一编排指引、斜杠命令提示词构造与配置安全解析；不依赖 `server/` 或 Node 内置模块。
- `shared/role-options.ts`：角色下拉级联与备用模型列表纯函数（provider/model 切换回退、自定义值保留、添加/删除/上下移动）。
- `shared/quota.ts`：候选模型构建、下一个备用模型选择、额度/可用性错误识别与事前可用性判定纯函数。
- `server/types.ts`：领域类型、状态 schema 与标签常量（再导出共享角色类型）。
- `server/settings.ts`：再导出共享配置定义，保持服务端既有导入路径。
- `server/state-store.ts`：状态存储接口、Zod 校验与原子文件实现。
- `server/policy.ts`：分角色并发、工作区互斥、worktree 审查轮次上限、模型升级与工单状态转换策略纯函数。
- `server/prompts.ts`：委派提示词与告警文案；复用 `shared/instructions.ts` 的 `DELEGATED_TAIL` 与回报长度文本。
- `server/cleanup.ts`：纯 git 核查与 `worktree list --porcelain` 解析。
- `server/tools.ts`：`route_delegate`、`route_resume`、`route_status`、`route_cleanup` 四个工具。`server/fusion-tools.ts` 定义协作工具，`server/fusion-events.ts` 校验绑定、预算和投递状态。
- `server/hooks.ts`：`agent.open.before`、`agent.turn.before`、`agent.turn.after`、`agent.close.after`、`agent.archive.after`；完成回调与看门狗告警直接发送到 `run.parentAgentId`；`agent.open.before` 按 `autoInstructions` 与会话 `paseo-model-router.instructions` 覆写决定是否注入路由编排指引。
- `server/watchdog.ts`：看门狗定时器、静默/超时/失败检测与告警发送。

## 本地开发与验证

### 安装依赖与测试

```bash
npm install
npm run typecheck
npm test
```

### 本地加载到 Paseo 调试

```bash
# 从本地绝对路径安装插件
paseo plugin install /absolute/path/to/paseo-model-router

# 修改代码并通过 typecheck 后热重载
npm run typecheck
paseo plugin reload paseo-model-router

# 查看运行日志
paseo plugin logs paseo-model-router
```

## 当前实现状态

Phase 1（工具、状态持久化、Hook）、Phase 2（看门狗）、Phase 3（`route_cleanup` 安全回收）与 Phase 4（按角色 fallback 策略与设置页备用模型列表）已实现，并在 Paseo `0.21.6` 完成三端接入实测（Antigravity、Codex、Pi）：

- 并发上限按主控 `parentAgentId` 与四角色（`research` / `plan` / `impl` / `review`）分别独立计数；
- `route_delegate` 统一承接四角色新派、备用回退与授权升级，`route_resume` 仅按 `agentId` 续聊且禁止用于 `review`；
- `forwardCompletion` 默认开启，自动向父主控排队转发末轮摘要（超过 3,500 字截断）；
- 仅在 `request.purpose === "interactive"` 且非委派子会话时挂载工具；
- `autoInstructions` 默认开启，在支持 `appendSystemPrompt` 时自动注入统一编排指引，并保留 `/paseo-model-routing` 斜杠命令按需补发；
- `route_cleanup` 依次核查活跃任务、分支已合入、工作区干净，再归档工作区、清理已合入分支并更新工单；
- 测试覆盖配置解析、文件存储校验/并发/原子性、策略纯函数、备用模型与配额判定纯函数、提示词构造、路由指引随配置动态生成及真实 git 仓库回收场景。
