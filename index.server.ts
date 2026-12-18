import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerRouterHooks } from "./server/hooks";
import { routerSettings } from "./server/settings";
import { createFileStateStore } from "./server/state-store";
import { createRouterTools } from "./server/tools";
import { createPaseoAccessor, createRouterWatchdog } from "./server/watchdog";

// 插件只读写自己的 plugin-data 状态目录，不自动修改 ~/.paseo/config.json。
const STATE_FILE_PATH = join(homedir(), ".paseo", "plugin-data", "paseo-model-router", "state.json");

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(routerSettings);
  const stateStore = createFileStateStore(STATE_FILE_PATH);
  const paseoAccessor = createPaseoAccessor();
  const watchdog = createRouterWatchdog({
    stateStore,
    settings,
    paseo: paseoAccessor,
    notifications: server.notifications,
  });
  const tools = createRouterTools({
    settings,
    stateStore,
    paseoAccessor,
    notifications: server.notifications,
    ensureReconciled: (paseo) => watchdog.ensureReconciled(paseo),
  });
  const disposeHooks = registerRouterHooks(server, {
    settings,
    stateStore,
    watchdog,
    tools,
    paseoAccessor,
    notifications: server.notifications,
  });

  watchdog.start();

  return () => {
    disposeHooks();
    watchdog.stop();
  };
}
