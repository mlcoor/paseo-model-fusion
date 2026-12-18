# paseo-model-router

Paseo 服务端插件（`id: paseo-model-router`），按角色把委派任务路由到不同模型，并通过看门狗监控活跃运行。当前仓库仅包含 TypeScript 骨架，尚未实现业务逻辑。

## 目录结构

- `index.server.ts`：组合根，注册配置与 hook，管理看门狗生命周期。
- `server/types.ts`：领域类型与标签常量。
- `server/settings.ts`：v1 配置 schema 与默认值。
- `server/state-store.ts`：状态存储接口与文件实现骨架。
- `server/prompts.ts`：提示词与告警构造函数签名。
- `server/tools.ts`：`route_delegate`、`route_review`、`route_resume`、`route_status` 四个工具。
- `server/hooks.ts`：`agent.open.before`、`agent.turn.before`、`agent.turn.after`、`agent.close.after`、`agent.archive.after`。
- `server/watchdog.ts`：看门狗定时器骨架。

## 工具契约

- `route_delegate`：`{ ticketId, role, title, prompt, baseBranch?, branchName? }`
- `route_review`：`{ ticketId, prompt }`
- `route_resume`：`{ ticketId, role, prompt, recreate?, approvedUpgrade?, targetModel? }`
- `route_status`：`{ ticketId? }`

## 配置

配置由插件设置管理，包含 `limits`、`watchdog` 与 `roles` 三组；默认值对齐当前使用的 `pi`、`antigravity`、`codex` 角色配置。插件不修改 `~/.paseo/config.json`。

## 开发

```bash
npm install
npm run typecheck
```

## 当前状态

骨架阶段：工具 `execute` 返回 `Not implemented`，状态存储抛出 `notImplemented`，看门狗 `tick` 与 hook 事件体为 TODO。后续分阶段实现持久化、委派/审查/恢复流程、看门狗检测告警与端到端测试。
