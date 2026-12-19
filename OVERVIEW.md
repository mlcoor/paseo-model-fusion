# 模型路由

`paseo-model-router` 是 Paseo 的服务端插件，按角色把委派任务路由到不同模型，并对活跃运行做看门狗监控。当前已实现路由工具、状态持久化、Hook、看门狗、`route_cleanup` 安全回收与设置页面。

## 快速入口

- 使用说明、工单状态与转换表、工具异步契约、配置项：见 [README.md](./README.md)。
- 设置页面：`Settings → Plugins → 模型路由`，可配置默认路由指引级别（`off` / `compact` / `full`）、角色模型、单主控并发限制与看门狗。
- 斜杠命令：`/paseo-model-routing [任务说明]` 注入完整编排指引；指引文本、工具名与回报长度常量统一由 `shared/instructions.ts` 生成。
- 输入框上方胶囊：「路由指引：完整 / 精简 / 关」按实际生效级别外露在输入框正上方，桌面端与手机端均 1 下直接切换本会话指引级别（空闲时自动 `reload` 即时生效）。
- 状态文件：`~/.paseo/plugin-data/paseo-model-router/state.json`，插件不修改 `~/.paseo/config.json`。
- 服务端入口：`index.server.ts`；客户端入口：`index.client.tsx`。

## 开发

```bash
npm install
npm run typecheck
npm test
```
