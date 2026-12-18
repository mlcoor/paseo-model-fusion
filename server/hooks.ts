import type {
  AgentToolContext,
  AgentToolDefinition,
  PluginNotifications,
  PluginServerContext,
  PluginSettings,
} from "@getpaseo/plugin/server";
import {
  isRoutingOrchestrator,
  shouldKeepHandoffCooldown,
  transitionTicketStatus,
} from "./policy";
import {
  buildCompactOrchestratorInstructions,
  REPORT_LIMITS,
} from "../shared/instructions.ts";
import { DEFAULT_ROUTER_SETTINGS } from "../shared/settings.ts";
import { buildRoleCandidates, isQuotaOrUnavailableError, selectNextFallback } from "../shared/quota";
import {
  computeContextUsagePct,
  resolveOrchestratorTarget,
  shouldRemindHandoff,
} from "../shared/handoff";
import type { RouterSettings, RouterSettingsSchema } from "./settings";
import type { RouterStateStore } from "./state-store";
import { ROUTER_LABELS, ROUTER_ROLES } from "./types";
import type { ActiveRun, RouterRole, TicketSession } from "./types";
import type { RouterPaseoAccessor, RouterWatchdog } from "./watchdog";

type RouterPaseo = AgentToolContext["paseo"];

export interface RouterHookDependencies {
  settings: PluginSettings<RouterSettingsSchema>;
  stateStore: RouterStateStore;
  watchdog: RouterWatchdog;
  tools: AgentToolDefinition[];
  paseoAccessor: RouterPaseoAccessor;
  notifications: PluginNotifications;
}

interface MetadataCarrier {
  metadata: Record<string, unknown>;
}

function metadataString(agent: MetadataCarrier, key: string): string | undefined {
  const value = agent.metadata[key];
  return typeof value === "string" ? value : undefined;
}

function isRouterRole(value: string): value is RouterRole {
  return ROUTER_ROLES.some((role) => role === value);
}

function isDelegated(agent: MetadataCarrier): boolean {
  return agent.metadata[ROUTER_LABELS.delegated] !== undefined;
}

function delegatedRole(agent: MetadataCarrier): RouterRole | undefined {
  const value = metadataString(agent, ROUTER_LABELS.role);
  if (value === undefined || !isRouterRole(value)) return undefined;
  return value;
}

async function readSettingsOrDefault(
  settings: PluginSettings<RouterSettingsSchema>,
): Promise<RouterSettings> {
  try {
    const state = await settings.read();
    return state.status === "ready" ? state.values : DEFAULT_ROUTER_SETTINGS;
  } catch (error) {
    // 配置读取异常时继续打开会话，按默认配置挂载指引。
    console.warn("paseo-model-router settings read failed on agent.open.before", error);
    return DEFAULT_ROUTER_SETTINGS;
  }
}

const MAX_FORWARD_CHARS = REPORT_LIMITS.maxChars;

function stripThinkingBlocks(text: string): string {
  // Some upstream providers emit raw <thinking> tags inside text chunks before the final reply.
  return text
    .replace(/<thinking>[\s\S]*?<\/thinking>\s*/g, "")
    .replace(/^[\s\S]*?<\/thinking>\s*/, "")
    .trim();
}

async function readLatestTurnSummary(
  paseo: RouterPaseo,
  agentId: string,
  turnId: string | null,
): Promise<string> {
  try {
    const page = await paseo.agents
      .ref(agentId)
      .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const entries =
      turnId === null ? page.entries : page.entries.filter((entry) => entry.turnId === turnId);
    let lastAssistant = "";
    const errors: string[] = [];
    for (const entry of entries) {
      if (entry.item.type === "assistant_message") {
        const cleaned = stripThinkingBlocks(entry.item.text);
        if (cleaned.length > 0) lastAssistant = cleaned;
      } else if (entry.item.type === "error" && entry.item.message.length > 0) {
        errors.push(`[error] ${entry.item.message}`);
      }
    }
    const parts = lastAssistant.length > 0 ? [lastAssistant, ...errors] : errors;
    const joined = parts.join("\n").trim();
    if (joined.length <= MAX_FORWARD_CHARS) return joined;
    return `${joined.slice(0, MAX_FORWARD_CHARS)}\n[已截断，请用 get_agent_activity 查看完整输出]`;
  } catch (error) {
    console.error("paseo-model-router read latest turn summary failed", error);
    return "";
  }
}

async function forwardTurnNotice(
  stateStore: RouterStateStore,
  paseo: RouterPaseo,
  run: ActiveRun,
  text: string,
): Promise<void> {
  if (run.parentAgentId === null) return;
  try {
    const state = await stateStore.load();
    const target = resolveOrchestratorTarget(run.parentAgentId, state.orchestratorForwardMap);
    await paseo.agents.ref(target).send(text, { activeTurnBehavior: "queue" });
  } catch (error) {
    console.error("paseo-model-router forward completion failed", error);
  }
}

async function readAgentLastUsage(paseo: RouterPaseo, agentId: string) {
  const handle = paseo.agents.ref(agentId);
  try {
    await handle.refresh();
  } catch {
    return undefined;
  }
  return handle.lastUsage ?? undefined;
}

async function maybeRemindOrchestratorHandoff(
  deps: RouterHookDependencies,
  paseo: RouterPaseo,
  agentId: string,
  settings: RouterSettings | undefined,
  nowMs: number,
): Promise<void> {
  if (settings?.contextHandoff.enabled !== true) return;
  const threshold = settings.contextHandoff.thresholds.orchestrator;
  if (threshold <= 0) return;
  const preflight = await deps.stateStore.load();
  if (preflight.orchestratorForwardMap?.[agentId] !== undefined) return;
  if (!isRoutingOrchestrator(preflight, agentId)) return;
  const usage = await readAgentLastUsage(paseo, agentId);
  const usagePct = computeContextUsagePct(usage);
  if (usagePct === undefined || usagePct.pct < threshold) return;
  const nowIso = new Date(nowMs).toISOString();
  const reservation = await deps.stateStore.update((current) => {
    if (current.orchestratorForwardMap?.[agentId] !== undefined) return false;
    if (!isRoutingOrchestrator(current, agentId)) return false;
    const lastRemindedAt = current.handoffReminders?.[agentId];
    const shouldRemind = shouldRemindHandoff({
      pct: usagePct.pct,
      threshold,
      ...(lastRemindedAt !== undefined ? { lastRemindedAt } : {}),
      cooldownMinutes: settings.contextHandoff.cooldownMinutes,
      nowMs,
    });
    if (!shouldRemind) return false;
    current.handoffReminders = { ...(current.handoffReminders ?? {}), [agentId]: nowIso };
    return { previousRemindedAt: lastRemindedAt };
  });
  if (reservation === false) return;
  const body = `[上下文提醒] 主控上下文已达 ${usagePct.pct}%（${usagePct.used}/${usagePct.max}，阈值 ${threshold}%）。可继续依赖 Provider 原生压缩、新开会话，或显式要求主控调用 route_handoff({ briefing }) 交接给新主控。`;
  let keepCooldown = false;
  try {
    const result = await deps.notifications.send({
      title: "paseo-model-router 上下文提醒",
      body,
      open: { type: "agent", agentId },
    });
    keepCooldown = shouldKeepHandoffCooldown(result.status);
  } catch (error) {
    console.error("paseo-model-router orchestrator handoff reminder failed", error);
  }
  if (keepCooldown) return;
  await deps.stateStore.update((current) => {
    const reminders = current.handoffReminders;
    if (reminders === undefined || reminders[agentId] !== nowIso) return;
    const { [agentId]: _reserved, ...rest } = reminders;
    if (reservation.previousRemindedAt !== undefined) {
      current.handoffReminders = { ...rest, [agentId]: reservation.previousRemindedAt };
      return;
    }
    if (Object.keys(rest).length > 0) current.handoffReminders = rest;
    else delete current.handoffReminders;
  });
}

async function buildSubagentHandoffReminder(
  deps: RouterHookDependencies,
  paseo: RouterPaseo,
  agentId: string,
  ticketId: string,
  role: RouterRole,
  settings: RouterSettings | undefined,
  nowMs: number,
): Promise<string> {
  if (settings?.contextHandoff.enabled !== true) return "";
  if (settings.watchdog.forwardCompletion !== true) return "";
  const threshold = settings.contextHandoff.thresholds[role];
  if (threshold <= 0) return "";
  const usage = await readAgentLastUsage(paseo, agentId);
  const usagePct = computeContextUsagePct(usage);
  if (usagePct === undefined) return "";
  const nowIso = new Date(nowMs).toISOString();
  const remind = await deps.stateStore.update((current) => {
    const lastRemindedAt = current.handoffReminders?.[agentId];
    const shouldRemind = shouldRemindHandoff({
      pct: usagePct.pct,
      threshold,
      ...(lastRemindedAt !== undefined ? { lastRemindedAt } : {}),
      cooldownMinutes: settings.contextHandoff.cooldownMinutes,
      nowMs,
    });
    if (!shouldRemind) return false;
    current.handoffReminders = { ...(current.handoffReminders ?? {}), [agentId]: nowIso };
    return true;
  });
  if (!remind) return "";
  return `[上下文提醒] 该 ${role} 子会话上下文已达 ${usagePct.pct}%（${usagePct.used}/${usagePct.max}，阈值 ${threshold}%），建议下次续办使用 route_resume({ ticketId: "${ticketId}", role: "${role}", prompt: "...", recreate: true }) 在原工作区另起干净会话接手。`;
}

function fallbackResumeHint(
  settings: RouterSettings | undefined,
  session: TicketSession | undefined,
  role: RouterRole,
  ticketId: string,
  summary: string,
): string {
  if (settings === undefined) return "";
  if (!isQuotaOrUnavailableError(summary)) return "";
  const current = session?.profile ?? settings.roles[role];
  const tried = session?.triedProfiles ?? [];
  const next = selectNextFallback(buildRoleCandidates(settings, role), current, tried);
  if (next === undefined) return "";
  return `\n\n检测到可能的额度/可用性错误，当前角色已配置备用模型，可调用 route_resume({ ticketId: "${ticketId}", role: "${role}", prompt: "...", recreate: true, useFallback: true }) 切换继续。`;
}

async function updateTicketSession(
  stateStore: RouterStateStore,
  ticketId: string,
  role: RouterRole,
  update: (session: TicketSession) => TicketSession,
): Promise<void> {
  await stateStore.update((state) => {
    const ticket = state.tickets[ticketId];
    if (ticket === undefined) return;
    const session = ticket.sessions[role];
    if (session === undefined) return;
    state.tickets[ticketId] = {
      ...ticket,
      sessions: { ...ticket.sessions, [role]: update(session) },
      updatedAt: new Date().toISOString(),
    };
  });
}

export function registerRouterHooks(
  server: PluginServerContext,
  deps: RouterHookDependencies,
): () => void {
  const cleanups: Array<() => void> = [];

  cleanups.push(
    server.addHook("agent.open.before", async ({ request }, context) => {
      deps.paseoAccessor.set(context.paseo);
      if (request.purpose !== "interactive") return undefined;
      if (request.labels[ROUTER_LABELS.delegated] !== undefined) return undefined;

      const settings = await readSettingsOrDefault(deps.settings);
      // Paseo 0.21.6 reports capabilities.tools=false for pi even though pi receives mcp__paseo tools.
      const tools = [...request.tools, ...deps.tools];
      const appendSystemPrompt =
        settings.autoInstructions && request.capabilities.appendSystemPrompt
          ? [...(request.appendSystemPrompt ?? []), buildCompactOrchestratorInstructions(settings)]
          : request.appendSystemPrompt;
      return { ...request, tools, appendSystemPrompt };
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.before", async ({ agent }, context) => {
      deps.paseoAccessor.set(context.paseo);
      if (!isDelegated(agent)) return;
      const ticketId = metadataString(agent, ROUTER_LABELS.ticket);
      const role = delegatedRole(agent);
      if (ticketId === undefined || role === undefined) return;

      const now = new Date().toISOString();
      await deps.stateStore.update((state) => {
        const ticket = state.tickets[ticketId];
        const consecutiveFailures = ticket?.sessions[role]?.consecutiveFailures ?? 0;
        const existing = state.activeRuns[agent.id];
        const sourceParent =
          existing !== undefined && existing.parentAgentId !== null
            ? existing.parentAgentId
            : agent.parentAgentId;
        const resolvedParent =
          sourceParent === null
            ? null
            : resolveOrchestratorTarget(sourceParent, state.orchestratorForwardMap);
        const run: ActiveRun =
          existing !== undefined
            ? {
                ...existing,
                ...(resolvedParent !== null ? { parentAgentId: resolvedParent } : {}),
                lastActivityAt: now,
                turnStartedAt: now,
                consecutiveFailures,
              }
            : {
                ticketId,
                role,
                agentId: agent.id,
                ...(agent.workspaceId !== null ? { workspaceId: agent.workspaceId } : {}),
                parentAgentId: resolvedParent,
                startedAt: now,
                lastActivityAt: now,
                turnStartedAt: now,
                consecutiveFailures,
              };
        state.activeRuns[agent.id] = run;
        if (ticket === undefined) return;
        state.tickets[ticketId] = {
          ...ticket,
          status: transitionTicketStatus(ticket.status, { type: "turn_started", role }, false),
          updatedAt: now,
        };
      });
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, context) => {
      deps.paseoAccessor.set(context.paseo);
      const settingsState = await deps.settings.read();
      const settings = settingsState.status === "ready" ? settingsState.values : undefined;
      const now = new Date().toISOString();
      if (!isDelegated(agent)) {
        if (outcome.kind !== "completed") return;
        await maybeRemindOrchestratorHandoff(
          deps,
          context.paseo,
          agent.id,
          settings,
          Date.parse(now),
        );
        return;
      }
      const ticketId = metadataString(agent, ROUTER_LABELS.ticket);
      const role = delegatedRole(agent);
      if (ticketId === undefined || role === undefined) return;

      const existing = await deps.stateStore.getActiveRun(agent.id);
      const run: ActiveRun = existing ?? {
        ticketId,
        role,
        agentId: agent.id,
        ...(agent.workspaceId !== null ? { workspaceId: agent.workspaceId } : {}),
        parentAgentId: agent.parentAgentId,
        startedAt: now,
        lastActivityAt: now,
        consecutiveFailures: 0,
      };
      const ticket = await deps.stateStore.getTicket(ticketId);
      const session = ticket?.sessions[role];

      if (outcome.kind === "completed") {
        await deps.stateStore.update((state) => {
          const currentTicket = state.tickets[ticketId];
          delete state.activeRuns[agent.id];
          if (currentTicket === undefined) return;
          const nextSessions = { ...currentTicket.sessions };
          const currentSession = nextSessions[role];
          if (currentSession !== undefined) {
            const { lastFailureAlertAt: _cleared, ...rest } = currentSession;
            nextSessions[role] = { ...rest, consecutiveFailures: 0 };
          }
          const hasOtherActiveRuns = Object.values(state.activeRuns).some(
            (active) => active.ticketId === ticketId,
          );
          state.tickets[ticketId] = {
            ...currentTicket,
            status: transitionTicketStatus(
              currentTicket.status,
              "turn_completed",
              hasOtherActiveRuns,
            ),
            sessions: nextSessions,
            updatedAt: now,
          };
        });
        const reminder = await buildSubagentHandoffReminder(
          deps,
          context.paseo,
          agent.id,
          ticketId,
          role,
          settings,
          Date.parse(now),
        );
        if (settings?.watchdog.forwardCompletion === true) {
          const summary = await readLatestTurnSummary(context.paseo, agent.id, turnId);
          const body = summary.length > 0 ? `\n\n${summary}` : "";
          const reminderLine = reminder.length > 0 ? `\n\n${reminder}` : "";
          await forwardTurnNotice(
            deps.stateStore,
            context.paseo,
            run,
            `委派任务 ${run.ticketId}（${run.role}，agent ${run.agentId}）已完成。${body}${reminderLine}`,
          );
        }
        return;
      }
      if (outcome.kind === "canceled") {
        await deps.stateStore.update((state) => {
          const currentTicket = state.tickets[ticketId];
          delete state.activeRuns[agent.id];
          if (currentTicket === undefined) return;
          const hasOtherActiveRuns = Object.values(state.activeRuns).some(
            (active) => active.ticketId === ticketId,
          );
          state.tickets[ticketId] = {
            ...currentTicket,
            status: transitionTicketStatus(
              currentTicket.status,
              "turn_canceled",
              hasOtherActiveRuns,
            ),
            updatedAt: now,
          };
        });
        if (settings?.watchdog.forwardCompletion === true) {
          await forwardTurnNotice(
            deps.stateStore,
            context.paseo,
            run,
            `委派任务 ${run.ticketId}（${run.role}，agent ${run.agentId}）已取消。`,
          );
        }
        return;
      }

      const consecutiveFailures =
        (session?.consecutiveFailures ?? existing?.consecutiveFailures ?? 0) + 1;
      const failedRun: ActiveRun = {
        ...run,
        consecutiveFailures,
        lastActivityAt: now,
      };
      await deps.stateStore.update((state) => {
        const currentTicket = state.tickets[ticketId];
        delete state.activeRuns[agent.id];
        if (currentTicket === undefined) return;
        const nextSessions = { ...currentTicket.sessions };
        const currentSession = nextSessions[role];
        if (currentSession !== undefined) {
          nextSessions[role] = { ...currentSession, consecutiveFailures };
        }
        const hasOtherActiveRuns = Object.values(state.activeRuns).some(
          (active) => active.ticketId === ticketId,
        );
        state.tickets[ticketId] = {
          ...currentTicket,
          status: transitionTicketStatus(
            currentTicket.status,
            "turn_failed",
            hasOtherActiveRuns,
          ),
          sessions: nextSessions,
          updatedAt: now,
        };
      });
      let lastFailureAlertAt = session?.lastFailureAlertAt;
      if (
        settings !== undefined &&
        consecutiveFailures >= settings.watchdog.maxConsecutiveFailures
      ) {
        if (lastFailureAlertAt !== undefined) {
          failedRun.lastAlertAt = {
            ...failedRun.lastAlertAt,
            consecutive_failures: lastFailureAlertAt,
          };
        }
        const sent = await deps.watchdog.emitAlert(failedRun, "consecutive_failures");
        if (sent) {
          lastFailureAlertAt =
            failedRun.lastAlertAt?.consecutive_failures ?? lastFailureAlertAt;
          if (lastFailureAlertAt !== undefined) {
            await updateTicketSession(deps.stateStore, ticketId, role, (current) => ({
              ...current,
              lastFailureAlertAt,
            }));
          }
        }
      }
      if (settings?.watchdog.forwardCompletion === true) {
        const summary = await readLatestTurnSummary(context.paseo, agent.id, turnId);
        const body = summary.length > 0 ? `\n\n${summary}` : "";
        const hint = fallbackResumeHint(settings, session, role, ticketId, summary);
        await forwardTurnNotice(
          deps.stateStore,
          context.paseo,
          failedRun,
          `委派任务 ${failedRun.ticketId}（${failedRun.role}，agent ${failedRun.agentId}）执行失败，连续失败 ${failedRun.consecutiveFailures} 次。${body}${hint}`,
        );
      }
    }),
  );

  cleanups.push(
    server.addHook("agent.close.after", async ({ agent }, context) => {
      deps.paseoAccessor.set(context.paseo);
      if (!isDelegated(agent)) return;
      await deps.stateStore.deleteActiveRun(agent.id);
    }),
  );

  cleanups.push(
    server.addHook("agent.archive.after", async ({ agent }, context) => {
      deps.paseoAccessor.set(context.paseo);
      if (!isDelegated(agent)) return;
      const ticketId = metadataString(agent, ROUTER_LABELS.ticket);
      const now = new Date().toISOString();
      await deps.stateStore.update((state) => {
        delete state.activeRuns[agent.id];
        if (ticketId === undefined) return;
        const ticket = state.tickets[ticketId];
        if (ticket === undefined) return;
        const hasOtherActiveRuns = Object.values(state.activeRuns).some(
          (run) => run.ticketId === ticketId,
        );
        state.tickets[ticketId] = {
          ...ticket,
          status: transitionTicketStatus(ticket.status, "agent_archived", hasOtherActiveRuns),
          updatedAt: now,
        };
      });
    }),
  );

  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
