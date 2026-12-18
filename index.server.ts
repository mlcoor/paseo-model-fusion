import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerRouterHooks } from "./server/hooks";
import { routerSettings } from "./server/settings";
import { createFileStateStore } from "./server/state-store";
import { ROUTER_TOOLS } from "./server/tools";
import { createRouterWatchdog } from "./server/watchdog";

const STATE_FILE_PATH = join(homedir(), ".paseo", "plugins", "paseo-model-router", "state.json");

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(routerSettings);
  const stateStore = createFileStateStore(STATE_FILE_PATH);
  const watchdog = createRouterWatchdog({ stateStore, settings });
  const disposeHooks = registerRouterHooks(server, {
    stateStore,
    watchdog,
    tools: ROUTER_TOOLS,
  });

  watchdog.start();

  return () => {
    disposeHooks();
    watchdog.stop();
  };
}
