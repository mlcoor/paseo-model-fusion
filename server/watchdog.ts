import type { PluginSettings } from "@getpaseo/plugin/server";
import type { RouterSettingsSchema } from "./settings";
import type { RouterStateStore } from "./state-store";

export interface RouterWatchdog {
  start(): void;
  stop(): void;
  tick(): Promise<void>;
}

export interface RouterWatchdogDependencies {
  stateStore: RouterStateStore;
  settings: PluginSettings<RouterSettingsSchema>;
}

export function createRouterWatchdog(deps: RouterWatchdogDependencies): RouterWatchdog {
  let timer: ReturnType<typeof setInterval> | undefined;
  let started = false;

  const tick = async (): Promise<void> => {
    // TODO: detect silence, turn timeouts, and consecutive failures from deps.stateStore.
  };

  const schedule = async (): Promise<void> => {
    const state = await deps.settings.read();
    if (!started || state.status !== "ready" || !state.values.watchdog.enabled) return;
    timer = setInterval(
      () => {
        void tick();
      },
      state.values.watchdog.pollIntervalMinutes * 60_000,
    );
  };

  return {
    start() {
      if (started) return;
      started = true;
      void schedule();
    },
    stop() {
      started = false;
      if (timer === undefined) return;
      clearInterval(timer);
      timer = undefined;
    },
    tick,
  };
}
