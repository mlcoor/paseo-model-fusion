import { guidanceSource, searchGuidance } from "./shared/guidance-sync";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerRouterHooks } from "./server/hooks";
import { createFusionService } from "./server/fusion";
import { createFileFusionStateStore, FUSION_STATE_FILE_NAME } from "./server/fusion-state";
import { routerSettings } from "./server/settings";
import { createFileStateStore } from "./server/state-store";
import { createRouterTools } from "./server/tools";
import { createPaseoAccessor, createRouterWatchdog } from "./server/watchdog";

// 插件只读写自己的 plugin-data 状态目录，不自动修改 ~/.paseo/config.json。
const PLUGIN_DATA_DIR = join(homedir(), ".paseo", "plugin-data", "paseo-model-router");
const STATE_FILE_PATH = join(PLUGIN_DATA_DIR, "state.json");
const FUSION_STATE_FILE_PATH = join(PLUGIN_DATA_DIR, FUSION_STATE_FILE_NAME);

export default function contribute(server: PluginServerContext) {
  server.handle(guidanceSource.search, searchGuidance);
  const settings = server.registerSettings(routerSettings);
  const stateStore = createFileStateStore(STATE_FILE_PATH);
  const fusionStore = createFileFusionStateStore(FUSION_STATE_FILE_PATH);
  const fusionService = createFusionService({ store: fusionStore });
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
    fusionService,
    paseoAccessor,
    ensureReconciled: (paseo) => watchdog.ensureReconciled(paseo),
  });
  const disposeHooks = registerRouterHooks(server, {
    settings,
    stateStore,
    watchdog,
    tools,
    paseoAccessor,
    fusionService,
  });

  watchdog.start();

  return () => {
    disposeHooks();
    watchdog.stop();
    void fusionStore.close();
  };
}
