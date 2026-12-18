import type {
  AgentToolContext,
  PluginNotifications,
  PluginSettings,
} from "@getpaseo/plugin/server";
import { resolveOrchestratorTarget } from "../shared/handoff";
import { buildWatchdogAlert } from "./prompts";
import type { RouterSettings, RouterSettingsSchema } from "./settings";
import type { RouterStateStore } from "./state-store";
import type { ActiveRun, WatchdogAlertKind } from "./types";

type RouterPaseo = AgentToolContext["paseo"];

export interface RouterPaseoAccessor {
  get(): RouterPaseo | undefined;
  set(paseo: RouterPaseo): void;
  onFirstSet(listener: (paseo: RouterPaseo) => void): void;
}

export function createPaseoAccessor(): RouterPaseoAccessor {
  let current: RouterPaseo | undefined;
  let fired = false;
  const listeners: Array<(paseo: RouterPaseo) => void> = [];

  const fire = (paseo: RouterPaseo): void => {
    if (fired) return;
    fired = true;
    for (const listener of listeners) listener(paseo);
  };

  return {
    get: () => current,
    set: (paseo) => {
      current = paseo;
      fire(paseo);
    },
    onFirstSet: (listener) => {
      if (fired) {
        if (current !== undefined) listener(current);
        return;
      }
      listeners.push(listener);
    },
  };
}

export interface RouterWatchdog {
  start(): void;
  stop(): void;
  tick(): Promise<void>;
  ensureReconciled(paseo?: RouterPaseo): Promise<void>;
  emitAlert(run: ActiveRun, kind: WatchdogAlertKind): Promise<boolean>;
}

export interface RouterWatchdogDependencies {
  stateStore: RouterStateStore;
  settings: PluginSettings<RouterSettingsSchema>;
  paseo: RouterPaseoAccessor;
  notifications: PluginNotifications;
}

export function createRouterWatchdog(deps: RouterWatchdogDependencies): RouterWatchdog {
  let timer: ReturnType<typeof setInterval> | undefined;
  let started = false;
  let unsubscribeSettings: (() => void) | undefined;
  let ticking = false;
  let scheduleGeneration = 0;
  let reconcilePromise: Promise<void> | undefined;

  const clearTimer = (): void => {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
  };

  const mergeCursor = async (
    agentId: string,
    cursor: string | undefined,
    changedAt: string,
  ): Promise<void> => {
    await deps.stateStore.update((state) => {
      const current = state.activeRuns[agentId];
      if (current === undefined) return;
      state.activeRuns[agentId] = {
        ...current,
        lastEndCursor: cursor,
        lastCursorChangedAt: changedAt,
      };
    });
  };

  const recordAlert = async (run: ActiveRun, kind: WatchdogAlertKind, sentAt: string): Promise<void> => {
    run.lastAlertAt = { ...run.lastAlertAt, [kind]: sentAt };
    await deps.stateStore.update((state) => {
      const current = state.activeRuns[run.agentId];
      if (current === undefined) return;
      state.activeRuns[run.agentId] = {
        ...current,
        lastAlertAt: { ...current.lastAlertAt, [kind]: sentAt },
      };
    });
  };

  const dispatchAlert = async (
    run: ActiveRun,
    kind: WatchdogAlertKind,
    settings: RouterSettings,
    metrics: { elapsedMinutes?: number; silenceMinutes?: number },
  ): Promise<boolean> => {
    if (!settings.watchdog.enabled) return false;
    const lastAlertAt = run.lastAlertAt?.[kind];
    if (lastAlertAt !== undefined) {
      const sinceLast = (Date.now() - Date.parse(lastAlertAt)) / 60_000;
      if (sinceLast < settings.watchdog.alertCooldownMinutes) return false;
    }

    const message = buildWatchdogAlert({
      kind,
      ticketId: run.ticketId,
      agentId: run.agentId,
      role: run.role,
      ...(metrics.elapsedMinutes !== undefined ? { elapsedMinutes: metrics.elapsedMinutes } : {}),
      ...(metrics.silenceMinutes !== undefined ? { silenceMinutes: metrics.silenceMinutes } : {}),
      ...(kind === "consecutive_failures" ? { consecutiveFailures: run.consecutiveFailures } : {}),
    });

    let sent = false;
    const paseo = deps.paseo.get();
    if (paseo !== undefined && run.parentAgentId !== null) {
      try {
        const state = await deps.stateStore.load();
        const target = resolveOrchestratorTarget(
          run.parentAgentId,
          state.orchestratorForwardMap,
        );
        await paseo.agents.ref(target).send(message, { activeTurnBehavior: "queue" });
        sent = true;
      } catch (error) {
        console.error("paseo-model-router watchdog parent send failed", error);
      }
    }
    if (!sent) {
      try {
        await deps.notifications.send({
          title: "paseo-model-router 看门狗告警",
          body: message,
          open: { type: "agent", agentId: run.agentId },
        });
        sent = true;
      } catch (error) {
        console.error("paseo-model-router watchdog notification failed", error);
      }
    }
    if (!sent) return false;
    await recordAlert(run, kind, new Date().toISOString());
    return true;
  };

  const isMissingAgentError = (error: unknown): boolean => {
    const message = error instanceof Error ? error.message : String(error);
    return /not found|archived|unknown agent|does not exist|no such agent|不存在|已归档/i.test(
      message,
    );
  };

  const reconcileActiveRuns = async (paseo: RouterPaseo): Promise<void> => {
    const result = await paseo.agents.list({
      scope: "active",
      includeBackground: true,
      filter: { includeArchived: false },
    });
    const activeAgentIds = new Set<string>();
    for (const entry of result.entries) {
      const agent = entry.agent;
      if (agent.archivedAt !== undefined && agent.archivedAt !== null) continue;
      if (agent.status === "running" || agent.status === "initializing") {
        activeAgentIds.add(agent.id);
      }
    }
    const runs = await deps.stateStore.listActiveRuns();
    for (const run of runs) {
      if (activeAgentIds.has(run.agentId)) continue;
      await deps.stateStore.deleteActiveRun(run.agentId);
    }
  };

  const reconcileOnce = (paseo: RouterPaseo): Promise<void> => {
    if (reconcilePromise !== undefined) return reconcilePromise;
    reconcilePromise = reconcileActiveRuns(paseo).catch((error) => {
      reconcilePromise = undefined;
      throw error;
    });
    return reconcilePromise;
  };

  const ensureReconciled = async (paseo?: RouterPaseo): Promise<void> => {
    const target = paseo ?? deps.paseo.get();
    if (target === undefined) return;
    await reconcileOnce(target);
  };

  const inspectSilence = async (
    run: ActiveRun,
    settings: RouterSettings,
    nowMs: number,
    elapsedMinutes: number,
  ): Promise<void> => {
    const paseo = deps.paseo.get();
    if (paseo === undefined) return;
    let payload: Awaited<ReturnType<ReturnType<RouterPaseo["agents"]["ref"]>["timeline"]["refetch"]>>;
    try {
      payload = await paseo.agents
        .ref(run.agentId)
        .timeline.refetch({ direction: "tail", limit: 1 });
    } catch (error) {
      if (!isMissingAgentError(error)) throw error;
      await deps.stateStore.deleteActiveRun(run.agentId);
      return;
    }
    const cursor =
      payload.endCursor === null ? undefined : `${payload.endCursor.epoch}:${payload.endCursor.seq}`;
    const nowIso = new Date(nowMs).toISOString();
    if (cursor !== run.lastEndCursor) {
      run.lastEndCursor = cursor;
      run.lastCursorChangedAt = nowIso;
      await mergeCursor(run.agentId, cursor, nowIso);
      return;
    }
    const lastChangeAt = run.lastCursorChangedAt ?? run.turnStartedAt ?? run.startedAt;
    const silenceMinutes = (nowMs - Date.parse(lastChangeAt)) / 60_000;
    if (silenceMinutes < settings.watchdog.silenceTimeoutMinutes) return;
    await dispatchAlert(run, "silence_timeout", settings, { elapsedMinutes, silenceMinutes });
  };

  const inspectRun = async (run: ActiveRun, settings: RouterSettings, nowMs: number): Promise<void> => {
    const anchor = run.turnStartedAt ?? run.startedAt;
    const elapsedMinutes = (nowMs - Date.parse(anchor)) / 60_000;
    if (elapsedMinutes >= settings.watchdog.silenceTimeoutMinutes) {
      await inspectSilence(run, settings, nowMs, elapsedMinutes);
    }
    if (elapsedMinutes >= settings.watchdog.maxTurnMinutes) {
      await dispatchAlert(run, "turn_timeout", settings, { elapsedMinutes });
    }
    if (run.consecutiveFailures >= settings.watchdog.maxConsecutiveFailures) {
      await dispatchAlert(run, "consecutive_failures", settings, { elapsedMinutes });
    }
  };

  const tick = async (): Promise<void> => {
    if (ticking) return;
    ticking = true;
    try {
      const settingsState = await deps.settings.read();
      if (settingsState.status !== "ready" || !settingsState.values.watchdog.enabled) return;
      const settings = settingsState.values;
      const runs = await deps.stateStore.listActiveRuns();
      const nowMs = Date.now();
      for (const run of runs) {
        try {
          await inspectRun(run, settings, nowMs);
        } catch (error) {
          console.error(`paseo-model-router watchdog run ${run.agentId} failed`, error);
        }
      }
    } finally {
      ticking = false;
    }
  };

  const emitAlert = async (run: ActiveRun, kind: WatchdogAlertKind): Promise<boolean> => {
    try {
      const settingsState = await deps.settings.read();
      if (settingsState.status !== "ready" || !settingsState.values.watchdog.enabled) return false;
      const anchor = run.turnStartedAt ?? run.startedAt;
      const elapsedMinutes = (Date.now() - Date.parse(anchor)) / 60_000;
      return await dispatchAlert(run, kind, settingsState.values, { elapsedMinutes });
    } catch (error) {
      console.error("paseo-model-router watchdog emitAlert failed", error);
      return false;
    }
  };

  const schedule = async (): Promise<void> => {
    const generation = ++scheduleGeneration;
    clearTimer();
    const state = await deps.settings.read();
    if (generation !== scheduleGeneration || !started) return;
    if (state.status !== "ready" || !state.values.watchdog.enabled) return;
    timer = setInterval(
      () => {
        void tick().catch((error) => {
          console.error("paseo-model-router watchdog tick failed", error);
        });
      },
      state.values.watchdog.pollIntervalMinutes * 60_000,
    );
  };

  return {
    start() {
      if (started) return;
      started = true;
      deps.paseo.onFirstSet((paseo) => {
        void reconcileOnce(paseo).catch((error) => {
          console.error("paseo-model-router watchdog reconcile failed", error);
        });
      });
      unsubscribeSettings = deps.settings.subscribe(() => {
        void schedule().catch((error) => {
          console.error("paseo-model-router watchdog schedule failed", error);
        });
      });
      void schedule().catch((error) => {
        console.error("paseo-model-router watchdog schedule failed", error);
      });
    },
    stop() {
      scheduleGeneration += 1;
      started = false;
      clearTimer();
      if (unsubscribeSettings === undefined) return;
      unsubscribeSettings();
      unsubscribeSettings = undefined;
    },
    tick,
    ensureReconciled,
    emitAlert,
  };
}
