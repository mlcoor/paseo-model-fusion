# 模型路由

`paseo-model-router` 是 Paseo 的服务端插件，按角色把委派任务路由到不同模型，并对活跃运行做看门狗监控。当前已实现路由工具、状态持久化、Hook、看门狗、`route_cleanup` 安全回收与设置页面。

## 快速入口

- 快速开始与使用示例：见 [README.md](./README.md)。
- 工单状态与转换表、工具异步契约、备用模型与配置详解：见 [docs/reference.md](./docs/reference.md)。
- 目录结构与本地开发指南：见 [docs/development.md](./docs/development.md)。
- 设置页面：`Settings → Plugins → 模型路由`，可配置默认启用路由指引（开 / 关）、角色模型、单主控并发限制与看门狗。
- 输入框开关：「路由指引」布尔开关（默认跟随设置页，支持草稿页、新建工作区页与带附件，点击仅写 metadata，零重启等待）。
- 斜杠命令：`/paseo-model-routing [任务说明]` 临时注入编排指引；指引文本、工具名与回报长度常量统一由 `shared/instructions.ts` 生成。
- 状态文件：`~/.paseo/plugin-data/paseo-model-router/state.json`，插件不修改 `~/.paseo/config.json`。
- 服务端入口：`index.server.ts`；客户端入口：`index.client.tsx`。

## 开发

```bash
npm install
npm run typecheck
npm test
```
