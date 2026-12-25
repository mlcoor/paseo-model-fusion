import type {
  AgentToolContext,
  PluginNotifications,
  PluginSettings,
} from "@getpaseo/plugin/server";
import { collaborationReminder, reserveReminder } from "./collaboration-watch.ts";
import type { FusionStateStore } from "./fusion-state.ts";
import { buildWatchdogAlert } from "./prompts.ts";
import { isZhLocale, type AppLocale } from "../shared/locale.ts";
import type { RouterSettings, RouterSettingsSchema } from "./settings";
import type { RouterStateStore } from "./state-store";
import type { ActiveRun, WatchdogAlertKind } from "./types";

type RouterPaseo = AgentToolContext["paseo"];

type TimelinePage = Awaited<ReturnType<ReturnType<RouterPaseo["agents"]["ref"]>["timeline"]["refetch"]>>;

const READ_ONLY_COMMAND_RE =
  /^(?:cat|head|tail|rg|grep|egrep|fgrep|ls|wc|fd|nl|tree|pwd|cd|echo|sort|uniq|cut|tr|stat|file|git\s+(?:status|diff|log|show|rev-parse))\b/;

const SED_COMMAND_RE = /^sed\b/;
const SED_PRINT_FLAG_RE = /(?:^|\s)-n\b/;
const SED_INPLACE_RE = /(?:^|\s)(?:-i|--in-place)\b/;
const FIND_COMMAND_RE = /^find\b/;
const FIND_MUTATING_RE = /(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)\b/;
const GIT_BRANCH_READ_ONLY_RE =
  /^git\s+branch(?:\s+(?:--show-current|--list|--contains|--merged|--no-merged|-[arv]+))*\s*$/;

// 仅放行无副作用的 stderr 合并或丢弃，其余重定向一律按可写命令处理。
const SAFE_STDERR_REDIRECT_RE = /^2>(?:&1|\s*\/dev\/null)(?=$|[\s;|)&])/;

function matchSafeStderrRedirect(command: string, index: number): number {
  const prev = index === 0 ? " " : command[index - 1];
  if (!/[\s;|(]/.test(prev)) return 0;
  const match = SAFE_STDERR_REDIRECT_RE.exec(command.slice(index));
  return match ? match[0].length : 0;
}

// 引号感知切分 shell 管道与命令链，避免把正则里的 "|" 或 ">" 误判为重定向或非只读命令。
function splitReadOnlyShellSegments(command: string): string[] | undefined {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let i = 0;

  while (i < command.length) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      current += ch;
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < command.length) {
        current += command.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === "`" || (ch === "$" && command[i + 1] === "(")) return undefined;
      if (ch === '"') quote = undefined;
      current += ch;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += command.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      i += 1;
      continue;
    }
    if (ch === "`" || (ch === "$" && command[i + 1] === "(")) return undefined;
    const safeRedirectLen = matchSafeStderrRedirect(command, i);
    if (safeRedirectLen > 0) {
      i += safeRedirectLen;
      continue;
    }
    if (ch === ">" || ch === "<") return undefined;
    const isAnd = ch === "&" && command[i + 1] === "&";
    const isOr = ch === "|" && command[i + 1] === "|";
    if (ch === "&" && !isAnd) return undefined;
    if (ch === ";" || ch === "|" || isAnd) {
      const trimmed = current.trim();
      if (trimmed.length === 0) return undefined;
      segments.push(trimmed);
      current = "";
      i += isAnd || isOr ? 2 : 1;
      continue;
    }
    current += ch;
    i += 1;
  }

  if (quote !== undefined) return undefined;
  const tail = current.trim();
  if (tail.length > 0) segments.push(tail);
  return segments.length > 0 ? segments : undefined;
}

function isReadOnlySegment(segment: string): boolean {
  if (READ_ONLY_COMMAND_RE.test(segment)) return true;
  if (SED_COMMAND_RE.test(segment)) {
    return SED_PRINT_FLAG_RE.test(segment) && !SED_INPLACE_RE.test(segment);
  }
  if (FIND_COMMAND_RE.test(segment)) {
    return !FIND_MUTATING_RE.test(segment);
  }
  return GIT_BRANCH_READ_ONLY_RE.test(segment);
}

export function readsOnlyShellCommand(command: string): boolean {
  const segments = splitReadOnlyShellSegments(command);
  if (segments === undefined) return false;
  return segments.every(isReadOnlySegment);
}

function explorationKey(
  detail: Extract<TimelinePage["entries"][number]["item"], { type: "tool_call" }>["detail"],
): string | undefined {
  if (detail.type === "read") {
    return JSON.stringify(["read", detail.filePath, detail.offset, detail.limit]);
  }
  if (detail.type === "search") {
    return JSON.stringify(["search", detail.toolName ?? "search", detail.query]);
  }
  if (detail.type === "shell" && readsOnlyShellCommand(detail.command)) {
    return JSON.stringify(["shell", detail.command.trim()]);
  }
  return undefined;
}

export interface ImplSpinSignal {
  reads: number;
  repeats: number;
}

// 仅在连续只读探索且缺少编辑/验证推进时触发高置信度信号，避免正常读写测试误报。
export function detectImplSpin(
  entries: readonly Pick<TimelinePage["entries"][number], "item" | "timestamp">[],
  since: number,
  readThreshold: number,
): ImplSpinSignal | undefined {
  const reads: string[] = [];
  for (const { item, timestamp } of entries) {
    if (!item || item.type !== "tool_call" || !(Date.parse(timestamp) >= since)) continue;
    const key = item.detail ? explorationKey(item.detail) : undefined;
    if (key !== undefined) reads.push(key);
    else reads.length = 0;
  }
  const repeats = reads.length - new Set(reads).size;
  const repeatMinReads = Math.min(8, readThreshold);
  if ((reads.length >= repeatMinReads && repeats >= 2) || reads.length >= readThreshold) {
    return { reads: reads.length, repeats };
  }
  return undefined;
}

export function hasRepeatedReads(
  entries: readonly Pick<TimelinePage["entries"][number], "item" | "timestamp">[],
  since: number,
  readThreshold: number,
): boolean {
  return detectImplSpin(entries, since, readThreshold) !== undefined;
}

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
  fusionStore: FusionStateStore;
  settings: PluginSettings<RouterSettingsSchema>;
  paseo: RouterPaseoAccessor;
  notifications: PluginNotifications;
  locale?: AppLocale;
}

const RECONCILE_MAX_PAGES = 50;
const RECONCILE_PAGE_LIMIT = 200;

export function resolveObservedCursorTime(
  entries: readonly Pick<TimelinePage["entries"][number], "timestamp">[],
  anchorMs: number,
  nowMs: number,
): string {
  const latest = entries[entries.length - 1]?.timestamp;
  const parsed = latest === undefined ? NaN : Date.parse(latest);
  // 用时间线末条记录时间做基准，避免首轮采样延后导致静默计时加倍。
  if (Number.isFinite(parsed) && parsed >= anchorMs && parsed <= nowMs) {
    return new Date(parsed).toISOString();
  }
  return new Date(nowMs).toISOString();
}

export function resolveRunAnchorMs(run: ActiveRun): number | undefined {
  const turnStartedAt = run.turnStartedAt === undefined ? NaN : Date.parse(run.turnStartedAt);
  if (Number.isFinite(turnStartedAt)) return turnStartedAt;
  const startedAt = Date.parse(run.startedAt);
  if (Number.isFinite(startedAt)) return startedAt;
  return undefined;
}

export function createRouterWatchdog(deps: RouterWatchdogDependencies): RouterWatchdog {
  const locale = deps.locale ?? "zh-CN";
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

  const notify = async (parentAgentId: string | null, agentId: string, message: string) => {
    let sent = false;
    const paseo = deps.paseo.get();
    if (paseo !== undefined && parentAgentId !== null) {
      try {
        await paseo.agents.ref(parentAgentId).send(message, { activeTurnBehavior: "queue" });
        sent = true;
      } catch (error) {
        console.error("paseo-model-fusion watchdog parent send failed", error);
      }
    }
    if (!sent) {
      try {
        await deps.notifications.send({
          title: isZhLocale(locale) ? "paseo-model-fusion 看门狗告警" : "paseo-model-fusion Watchdog Alert",
          body: message,
          open: { type: "agent", agentId: agentId },
        });
        sent = true;
      } catch (error) {
        console.error("paseo-model-fusion watchdog notification failed", error);
      }
    }
    return sent;
  };

  const dispatchAlert = async (
    run: ActiveRun,
    kind: WatchdogAlertKind,
    settings: RouterSettings,
    metrics: { elapsedMinutes?: number; silenceMinutes?: number; detail?: string },
  ): Promise<boolean> => {
    if (!settings.watchdog.enabled) return false;
    const lastAlertAt = run.lastAlertAt?.[kind];
    if (lastAlertAt !== undefined) {
      const sinceLast = (Date.now() - Date.parse(lastAlertAt)) / 60_000;
      if (sinceLast < settings.watchdog.alertCooldownMinutes) return false;
    }

    const message = buildWatchdogAlert(
      {
        kind,
        ticketId: run.ticketId,
        agentId: run.agentId,
        role: run.role,
        ...(metrics.elapsedMinutes !== undefined ? { elapsedMinutes: metrics.elapsedMinutes } : {}),
        ...(metrics.silenceMinutes !== undefined ? { silenceMinutes: metrics.silenceMinutes } : {}),
        ...(metrics.detail !== undefined ? { detail: metrics.detail } : {}),
        ...(kind === "consecutive_failures" ? { consecutiveFailures: run.consecutiveFailures } : {}),
      },
      locale,
    );

    const sent = await notify(run.parentAgentId, run.agentId, message);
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

  const reconcileActiveRuns = async (
    paseo: RouterPaseo,
    gracePeriodMs: number,
  ): Promise<Map<string, number>> => {
    const permissionCounts = new Map<string, number>();
    const runs = await deps.stateStore.listActiveRuns();
    if (runs.length === 0) return permissionCounts;
    const snapshotNowMs = Date.now();
    const activeAgentIds = new Set<string>();
    let cursor: string | undefined;
    let completed = false;
    for (let page = 0; page < RECONCILE_MAX_PAGES; page += 1) {
      const result = await paseo.agents.list({
        scope: "active",
        includeBackground: true,
        filter: { includeArchived: false },
        page: {
          limit: RECONCILE_PAGE_LIMIT,
          ...(cursor !== undefined ? { cursor } : {}),
        },
      });
      for (const entry of result.entries) {
        const agent = entry.agent;
        if (agent.archivedAt !== undefined && agent.archivedAt !== null) continue;
        if (agent.status === "running" || agent.status === "initializing") {
          activeAgentIds.add(agent.id);
          const pendingCount = Array.isArray(agent.pendingPermissions) ? agent.pendingPermissions.length : 0;
          if (pendingCount > 0 || agent.attentionReason === "permission") {
            permissionCounts.set(agent.id, Math.max(1, pendingCount));
          }
        }
      }
      if (!result.pageInfo.hasMore) {
        completed = true;
        break;
      }
      const nextCursor = result.pageInfo.nextCursor;
      if (nextCursor === null) break;
      cursor = nextCursor;
    }
    if (!completed) {
      console.warn(
        "paseo-model-fusion watchdog reconcile skipped deletion due to incomplete pagination",
      );
      return permissionCounts;
    }
    const threshold = snapshotNowMs - gracePeriodMs;
    const stale = runs.filter((run) => {
      if (activeAgentIds.has(run.agentId)) return false;
      const anchor = resolveRunAnchorMs(run);
      if (anchor === undefined) {
        console.warn(
          `paseo-model-fusion watchdog kept run ${run.agentId} with unparsable timestamps`,
        );
        return false;
      }
      return anchor <= threshold;
    });
    if (stale.length === 0) return permissionCounts;
    await deps.stateStore.update((state) => {
      for (const run of stale) {
        const current = state.activeRuns[run.agentId];
        if (current === undefined) continue;
        if (
          current.turnStartedAt !== run.turnStartedAt ||
          current.startedAt !== run.startedAt
        ) {
          continue;
        }
        delete state.activeRuns[run.agentId];
      }
    });
    return permissionCounts;
  };

  const reconcileOnce = (paseo: RouterPaseo): Promise<void> => {
    if (reconcilePromise !== undefined) return reconcilePromise;
    reconcilePromise = reconcileActiveRuns(paseo, 0)
      .then(() => undefined)
      .catch((error) => {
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

  const inspectCollaboration = async (settings: RouterSettings, nowMs: number) => {
    const store = deps.fusionStore;
    const records = await store.listTickets();
    const { tickets } = await deps.stateStore.load();
    for (const record of records) {
      const ticket = tickets[record.ticketId];
      if (!ticket?.parentAgentId || !collaborationReminder(record, ticket, settings.watchdog, nowMs, locale)) continue;
      const message = await reserveReminder(store, record, ticket, settings.watchdog, nowMs, locale);
      if (!message) continue;
      await notify(ticket.parentAgentId, ticket.parentAgentId, message);
    }
  };

  const inspectSilence = async (
    run: ActiveRun,
    settings: RouterSettings,
    anchorMs: number,
    nowMs: number,
    elapsedMinutes: number,
  ): Promise<void> => {
    const paseo = deps.paseo.get();
    if (paseo === undefined) return;
    const checkReads =
      run.role === "impl" &&
      elapsedMinutes >= settings.watchdog.implSpinMinutes &&
      elapsedMinutes < settings.watchdog.maxTurnMinutes &&
      (!run.lastAlertAt?.repeated_reads || Date.parse(run.lastAlertAt.repeated_reads) < anchorMs);
    const tailLimit = checkReads
      ? Math.min(200, Math.max(40, settings.watchdog.implSpinReadThreshold * 2))
      : 1;
    let payload: TimelinePage;
    try {
      payload = await paseo.agents
        .ref(run.agentId)
        .timeline.refetch({ direction: "tail", limit: tailLimit });
    } catch (error) {
      if (!isMissingAgentError(error)) throw error;
      await deps.stateStore.deleteActiveRun(run.agentId);
      return;
    }
    const cursor =
      payload.endCursor === null ? undefined : `${payload.endCursor.epoch}:${payload.endCursor.seq}`;
    if (cursor !== run.lastEndCursor) {
      const observedAt = resolveObservedCursorTime(payload.entries, anchorMs, nowMs);
      run.lastEndCursor = cursor;
      run.lastCursorChangedAt = observedAt;
      await mergeCursor(run.agentId, cursor, observedAt);
      const spin = checkReads
        ? detectImplSpin(payload.entries, anchorMs, settings.watchdog.implSpinReadThreshold)
        : undefined;
      if (spin !== undefined) {
        const detail = isZhLocale(locale)
          ? `近 ${spin.reads} 步均为只读探索（重复命中 ${spin.repeats} 次），未见编辑或测试推进`
          : `Last ${spin.reads} steps are read-only exploration (${spin.repeats} repeated) with no edit or test progress`;
        await dispatchAlert(run, "repeated_reads", settings, { elapsedMinutes, detail });
      }
    }
    const lastChangeAt = run.lastCursorChangedAt ?? run.turnStartedAt ?? run.startedAt;
    const silenceMinutes = (nowMs - Date.parse(lastChangeAt)) / 60_000;
    if (silenceMinutes < settings.watchdog.silenceTimeoutMinutes) return;
    await dispatchAlert(run, "silence_timeout", settings, { elapsedMinutes, silenceMinutes });
  };

  const inspectRun = async (
    run: ActiveRun,
    settings: RouterSettings,
    nowMs: number,
    permissionCount: number,
  ): Promise<void> => {
    const anchor = resolveRunAnchorMs(run);
    if (anchor === undefined) return;
    const elapsedMinutes = (nowMs - anchor) / 60_000;
    if (permissionCount > 0 && elapsedMinutes >= settings.watchdog.pollIntervalMinutes) {
      await dispatchAlert(run, "permission_waiting", settings, {
        elapsedMinutes,
        detail: isZhLocale(locale)
          ? `有 ${permissionCount} 项待审批权限请求`
          : `${permissionCount} pending permission approval(s)`,
      });
    }
    try {
      await inspectSilence(run, settings, anchor, nowMs, elapsedMinutes);
    } catch (error) {
      console.error("paseo-model-fusion watchdog timeline unavailable", error);
    }
    if (elapsedMinutes >= settings.watchdog.maxTurnMinutes) {
      const current = (await deps.stateStore.load()).activeRuns[run.agentId];
      if (current && resolveRunAnchorMs(current) === anchor) {
        await dispatchAlert(run, "turn_timeout", settings, { elapsedMinutes });
      }
    }
  };

  const tick = async (): Promise<void> => {
    if (ticking) return;
    ticking = true;
    try {
      const settingsState = await deps.settings.read();
      if (settingsState.status !== "ready" || !settingsState.values.watchdog.enabled) return;
      const settings = settingsState.values;
      const paseo = deps.paseo.get();
      let runs = await deps.stateStore.listActiveRuns();
      let permissionCounts = new Map<string, number>();
      if (paseo !== undefined && runs.length > 0) {
        try {
          permissionCounts = await reconcileActiveRuns(paseo, 30_000);
        } catch (error) {
          console.error("paseo-model-fusion watchdog reconcile during tick failed", error);
        }
        runs = await deps.stateStore.listActiveRuns();
      }
      const nowMs = Date.now();
      for (const run of runs) {
        try {
          await inspectRun(run, settings, nowMs, permissionCounts.get(run.agentId) ?? 0);
        } catch (error) {
          console.error(`paseo-model-fusion watchdog run ${run.agentId} failed`, error);
        }
      }
      await inspectCollaboration(settings, nowMs);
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
      console.error("paseo-model-fusion watchdog emitAlert failed", error);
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
          console.error("paseo-model-fusion watchdog tick failed", error);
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
          console.error("paseo-model-fusion watchdog reconcile failed", error);
        });
      });
      unsubscribeSettings = deps.settings.subscribe(() => {
        void schedule().catch((error) => {
          console.error("paseo-model-fusion watchdog schedule failed", error);
        });
      });
      void schedule().catch((error) => {
        console.error("paseo-model-fusion watchdog schedule failed", error);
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
