import type {
  AgentToolContext,
  AgentToolDefinition,
  PluginServerContext,
  PluginSettings,
} from "@getpaseo/plugin/server";
import { ORCHESTRATOR_APPEND_PROMPT } from "./prompts";
import type { RouterSettingsSchema } from "./settings";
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

async function forwardTurnNotice(paseo: RouterPaseo, run: ActiveRun, text: string): Promise<void> {
  if (run.parentAgentId === null) return;
  try {
    await paseo.agents.ref(run.parentAgentId).send(text, { activeTurnBehavior: "queue" });
  } catch (error) {
    console.error("paseo-model-router forward completion failed", error);
  }
}

async function updateTicketSession(
  stateStore: RouterStateStore,
  ticketId: string,
  role: RouterRole,
  update: (session: TicketSession) => TicketSession,
): Promise<void> {
  const ticket = await stateStore.getTicket(ticketId);
  if (ticket === undefined) return;
  const session = ticket.sessions[role];
  if (session === undefined) return;
  await stateStore.upsertTicket({
    ...ticket,
    sessions: { ...ticket.sessions, [role]: update(session) },
    updatedAt: new Date().toISOString(),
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
      if (request.labels[ROUTER_LABELS.delegated] !== undefined) return undefined;

      const attachTools = request.capabilities.tools;
      const appendPrompt = request.capabilities.appendSystemPrompt;
      if (!attachTools && !appendPrompt) return undefined;

      const tools = attachTools ? [...request.tools, ...deps.tools] : request.tools;
      const appendSystemPrompt = appendPrompt
        ? [...(request.appendSystemPrompt ?? []), ORCHESTRATOR_APPEND_PROMPT]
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
      const ticket = await deps.stateStore.getTicket(ticketId);
      const consecutiveFailures = ticket?.sessions[role]?.consecutiveFailures ?? 0;
      const existing = await deps.stateStore.getActiveRun(agent.id);
      if (existing !== undefined) {
        await deps.stateStore.setActiveRun({
          ...existing,
          lastActivityAt: now,
          turnStartedAt: now,
          consecutiveFailures,
        });
        return;
      }
      await deps.stateStore.setActiveRun({
        ticketId,
        role,
        agentId: agent.id,
        ...(agent.workspaceId !== null ? { workspaceId: agent.workspaceId } : {}),
        parentAgentId: agent.parentAgentId,
        startedAt: now,
        lastActivityAt: now,
        turnStartedAt: now,
        consecutiveFailures,
      });
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.after", async ({ agent, outcome }, context) => {
      deps.paseoAccessor.set(context.paseo);
      if (!isDelegated(agent)) return;
      const ticketId = metadataString(agent, ROUTER_LABELS.ticket);
      const role = delegatedRole(agent);
      if (ticketId === undefined || role === undefined) return;

      const now = new Date().toISOString();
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
      const settingsState = await deps.settings.read();
      const settings = settingsState.status === "ready" ? settingsState.values : undefined;
      const ticket = await deps.stateStore.getTicket(ticketId);
      const session = ticket?.sessions[role];

      if (outcome.kind === "completed") {
        await updateTicketSession(deps.stateStore, ticketId, role, (current) => {
          const { lastFailureAlertAt: _cleared, ...rest } = current;
          return { ...rest, consecutiveFailures: 0 };
        });
        await deps.stateStore.deleteActiveRun(agent.id);
        if (settings?.watchdog.forwardCompletion === true) {
          await forwardTurnNotice(
            context.paseo,
            run,
            `委派任务 ${run.ticketId}（${run.role}，agent ${run.agentId}）已完成。`,
          );
        }
        return;
      }
      if (outcome.kind === "canceled") {
        await deps.stateStore.deleteActiveRun(agent.id);
        return;
      }

      const consecutiveFailures =
        (session?.consecutiveFailures ?? existing?.consecutiveFailures ?? 0) + 1;
      const failedRun: ActiveRun = {
        ...run,
        consecutiveFailures,
        lastActivityAt: now,
      };
      if (ticket !== undefined && session !== undefined) {
        await deps.stateStore.upsertTicket({
          ...ticket,
          sessions: {
            ...ticket.sessions,
            [role]: { ...session, consecutiveFailures },
          },
          updatedAt: now,
        });
      }
      await deps.stateStore.deleteActiveRun(agent.id);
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
        await forwardTurnNotice(
          context.paseo,
          failedRun,
          `委派任务 ${failedRun.ticketId}（${failedRun.role}，agent ${failedRun.agentId}）执行失败，连续失败 ${failedRun.consecutiveFailures} 次。`,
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
      await deps.stateStore.deleteActiveRun(agent.id);
      const role = delegatedRole(agent);
      const ticketId = metadataString(agent, ROUTER_LABELS.ticket);
      if (role !== "impl" || ticketId === undefined) return;
      const ticket = await deps.stateStore.getTicket(ticketId);
      if (ticket === undefined) return;
      if (ticket.status !== "running" && ticket.status !== "review") return;
      const remainingRuns = await deps.stateStore.listActiveRuns();
      if (remainingRuns.some((run) => run.ticketId === ticketId)) return;
      await deps.stateStore.upsertTicket({
        ...ticket,
        status: "completed",
        updatedAt: new Date().toISOString(),
      });
    }),
  );

  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
