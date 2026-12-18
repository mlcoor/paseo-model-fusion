import { defineAgentTool } from "@getpaseo/plugin/server";
import type {
  AgentToolContext,
  AgentToolDefinition,
  PluginNotifications,
  PluginSettings,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  deleteMergedBranch,
  findWorktreeByDirectory,
  inspectWorktreeForCleanup,
  readWorktreeEntries,
} from "./cleanup";
import {
  assertCanDelegate,
  assertCanReview,
  redirectTicketOrchestrators,
  resolveResumeProfile,
  restoreTicketOrchestrators,
  selectUnfinishedTickets,
  transitionTicketStatus,
} from "./policy";
import { buildDelegatedPrompt, buildHandoffPrompt } from "./prompts";
import { assertValidForwardEdge, resolveOrchestratorTarget } from "../shared/handoff";
import {
  buildRoleCandidates,
  evaluateProfileAvailability,
  isQuotaOrUnavailableError,
  profileKey,
  selectNextFallback,
  type ProviderSnapshotLike,
  type ProviderUsageListLike,
} from "../shared/quota";
import type { RouterSettings, RouterSettingsSchema } from "./settings";
import { ROUTER_TOOL_NAMES } from "../shared/instructions.ts";
import type { RouterStateStore } from "./state-store";
import { ROUTER_LABELS, ROUTER_ROLES } from "./types";
import type { ActiveRun, RoleProfile, RouterRole, TicketRecord, TicketSession } from "./types";
import type { RouterPaseoAccessor } from "./watchdog";

type RouterPaseo = AgentToolContext["paseo"];
type WorkspaceHandle = ReturnType<RouterPaseo["workspaces"]["ref"]>;

export interface RouterToolDependencies {
  settings: PluginSettings<RouterSettingsSchema>;
  stateStore: RouterStateStore;
  paseoAccessor: RouterPaseoAccessor;
  notifications: PluginNotifications;
  ensureReconciled: (paseo: RouterPaseo) => Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface HandoffSnapshotLike {
  provider: string;
  model: string | null;
  currentModeId: string | null;
  thinkingOptionId?: string | null;
  options?: Record<string, unknown> | null;
  workspaceId?: string;
}

async function refreshAgentSnapshot(
  paseo: RouterPaseo,
  agentId: string,
): Promise<HandoffSnapshotLike> {
  const handle = paseo.agents.ref(agentId);
  const refreshed = await handle.refresh();
  const snapshot = refreshed?.agent ?? handle.current();
  if (snapshot === null || snapshot === undefined) {
    throw new Error(`无法读取主控 ${agentId} 的快照`);
  }
  return snapshot;
}

function buildHandoffAgentConfig(
  snapshot: HandoffSnapshotLike,
  overrides: {
    provider: string;
    model: string;
    modeId?: string;
    thinkingOptionId?: string;
  },
) {
  return {
    provider: `${overrides.provider}/${overrides.model}`,
    ...(overrides.modeId !== undefined ? { modeId: overrides.modeId } : {}),
    ...(overrides.thinkingOptionId !== undefined
      ? { thinkingOptionId: overrides.thinkingOptionId }
      : {}),
    ...(snapshot.options !== undefined && snapshot.options !== null
      ? { options: snapshot.options }
      : {}),
  };
}

async function rollbackCreatedResources(
  paseo: RouterPaseo,
  created: { agentId?: string; workspaceId?: string },
  message: string,
): Promise<string> {
  let text = message;
  if (created.agentId !== undefined) {
    try {
      await paseo.agents.ref(created.agentId).archive();
    } catch (error) {
      console.error("paseo-model-router agent rollback failed", error);
      text = `${text}（回滚新建 agent ${created.agentId} 失败，请手动清理）`;
    }
  }
  if (created.workspaceId !== undefined) {
    try {
      const result = await paseo.workspaces.ref(created.workspaceId).archive();
      if (result.error) throw new Error(result.error);
    } catch (error) {
      console.error("paseo-model-router workspace rollback failed", error);
      text = `${text}（回滚新工作区 ${created.workspaceId} 失败，请手动清理）`;
    }
  }
  return text;
}

function redirectActiveRuns(
  activeRuns: Record<string, ActiveRun>,
  forwardMap: Record<string, string>,
  targetId: string,
): Record<string, string> {
  const previousParents: Record<string, string> = {};
  for (const [agentId, run] of Object.entries(activeRuns)) {
    if (run.parentAgentId === null) continue;
    if (resolveOrchestratorTarget(run.parentAgentId, forwardMap) !== targetId) continue;
    previousParents[agentId] = run.parentAgentId;
    activeRuns[agentId] = { ...run, parentAgentId: targetId };
  }
  return previousParents;
}

async function rollbackHandoffState(
  stateStore: RouterStateStore,
  oldId: string,
  newAgentId: string,
  previousParents: Record<string, string>,
  previousOrchestratorAgents: Record<string, string>,
): Promise<void> {
  await stateStore.update((state) => {
    const map = state.orchestratorForwardMap;
    if (map !== undefined && map[oldId] === newAgentId) {
      const { [oldId]: _removed, ...rest } = map;
      if (Object.keys(rest).length > 0) state.orchestratorForwardMap = rest;
      else delete state.orchestratorForwardMap;
    }
    for (const [agentId, run] of Object.entries(state.activeRuns)) {
      if (run.parentAgentId !== newAgentId) continue;
      state.activeRuns[agentId] = { ...run, parentAgentId: previousParents[agentId] ?? oldId };
    }
    state.tickets = restoreTicketOrchestrators(state.tickets, previousOrchestratorAgents);
  });
}

async function readSettings(settings: PluginSettings<RouterSettingsSchema>): Promise<RouterSettings> {
  const state = await settings.read();
  if (state.status !== "ready") throw new Error(`插件配置不可用：${state.error}`);
  return state.values;
}

function toAgentConfig(profile: RoleProfile) {
  return {
    provider: `${profile.provider}/${profile.model}`,
    ...(profile.modeId !== undefined ? { modeId: profile.modeId } : {}),
    ...(profile.thinkingOptionId !== undefined ? { thinkingOptionId: profile.thinkingOptionId } : {}),
    ...(profile.features !== undefined ? { options: profile.features } : {}),
  };
}

function routerTags(ticketId: string, role: RouterRole): Record<string, string> {
  return {
    [ROUTER_LABELS.delegated]: "true",
    [ROUTER_LABELS.ticket]: ticketId,
    [ROUTER_LABELS.role]: role,
  };
}

async function resolveWorkspaceDirectory(handle: WorkspaceHandle): Promise<string> {
  if (handle.directory !== null) return handle.directory;
  const refreshed = await handle.refresh();
  const directory = refreshed?.workspaceDirectory ?? handle.directory;
  if (directory === null || directory === undefined) {
    throw new Error(`工作区 ${handle.id} 缺少目录`);
  }
  return directory;
}

interface CreateRouterAgentInput {
  paseo: RouterPaseo;
  context: AgentToolContext;
  ticketId: string;
  role: RouterRole;
  title: string;
  prompt: string;
  profile: RoleProfile;
  workspaceId: string;
}

async function createRouterAgent(input: CreateRouterAgentInput): Promise<string> {
  const tags = routerTags(input.ticketId, input.role);
  // Use workspace-scoped create so the SDK includes placement.workspaceId;
  // paseo.agents.create omits workspaceId and lets daemon bind to parent's workspace.
  const handle = await input.paseo.workspaces.ref(input.workspaceId).agents.create({
    config: toAgentConfig(input.profile),
    parent: input.context.agent.id,
    title: input.title,
    prompt: input.prompt,
    labels: tags,
    metadata: tags,
  });
  return handle.id;
}

interface ProviderAvailability {
  snapshot?: ProviderSnapshotLike;
  usage?: ProviderUsageListLike;
}

async function readProviderAvailability(paseo: RouterPaseo): Promise<ProviderAvailability> {
  let snapshot: ProviderSnapshotLike | undefined;
  let usage: ProviderUsageListLike | undefined;
  try {
    snapshot = await paseo.providers.snapshot();
  } catch (error) {
    console.error("paseo-model-router providers.snapshot failed", error);
  }
  try {
    usage = await paseo.providers.listUsage();
  } catch (error) {
    console.error("paseo-model-router providers.listUsage failed", error);
  }
  return {
    ...(snapshot !== undefined ? { snapshot } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

interface CreateAgentWithFallbackInput {
  paseo: RouterPaseo;
  context: AgentToolContext;
  ticketId: string;
  role: RouterRole;
  title: string;
  prompt: string;
  workspaceId: string;
  candidates: readonly RoleProfile[];
  minRemainingQuotaPct: number;
  priorTried: readonly RoleProfile[];
  fallbackReasonHint?: string;
}

interface CreatedAgentWithFallback {
  agentId: string;
  profile: RoleProfile;
  fallbackUsed: boolean;
  fallbackReason?: string;
  triedProfiles: RoleProfile[];
}

function describeProfile(profile: RoleProfile): string {
  return `${profile.provider}/${profile.model}`;
}

function uniqueProfiles(profiles: readonly RoleProfile[]): RoleProfile[] {
  const seen = new Set<string>();
  const result: RoleProfile[] = [];
  for (const profile of profiles) {
    const key = profileKey(profile);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(profile);
  }
  return result;
}

async function createAgentWithFallback(
  input: CreateAgentWithFallbackInput,
): Promise<CreatedAgentWithFallback> {
  const availability = await readProviderAvailability(input.paseo);
  const skipped: Array<{ profile: RoleProfile; reason: string }> = [];
  for (const profile of input.candidates) {
    const evaluation = evaluateProfileAvailability(
      profile,
      availability.snapshot,
      availability.usage,
      input.minRemainingQuotaPct,
    );
    if (!evaluation.available) {
      skipped.push({ profile, reason: evaluation.reason });
      continue;
    }
    try {
      const agentId = await createRouterAgent({
        paseo: input.paseo,
        context: input.context,
        ticketId: input.ticketId,
        role: input.role,
        title: input.title,
        prompt: input.prompt,
        profile,
        workspaceId: input.workspaceId,
      });
      const triedProfiles = uniqueProfiles([
        ...input.priorTried,
        ...skipped.map((item) => item.profile),
      ]);
      const skipReasons = skipped.map(
        (item) => `${describeProfile(item.profile)}：${item.reason}`,
      );
      const fallbackUsed = triedProfiles.length > 0;
      const fallbackReason =
        skipReasons.length > 0 ? skipReasons.join("；") : input.fallbackReasonHint;
      return {
        agentId,
        profile,
        fallbackUsed,
        ...(fallbackUsed && fallbackReason !== undefined ? { fallbackReason } : {}),
        triedProfiles,
      };
    } catch (error) {
      const message = errorMessage(error);
      if (!isQuotaOrUnavailableError(message)) throw error;
      skipped.push({ profile, reason: message });
    }
  }
  const attempts = skipped
    .map((item) => `${describeProfile(item.profile)}：${item.reason}`)
    .join("；");
  throw new Error(
    `角色 ${input.role} 的所有候选模型均不可用或创建失败：${attempts.length > 0 ? attempts : "无候选模型"}`,
  );
}

function ticketPromptInput(
  ticket: TicketRecord,
  role: RouterRole,
  prompt: string,
): {
  ticketId: string;
  role: RouterRole;
  title: string;
  prompt: string;
  baseBranch?: string;
  branchName?: string;
} {
  return {
    ticketId: ticket.ticketId,
    role,
    title: ticket.title,
    prompt,
    ...(ticket.baseBranch !== undefined ? { baseBranch: ticket.baseBranch } : {}),
    ...(ticket.branchName !== undefined ? { branchName: ticket.branchName } : {}),
  };
}

export function createRouterTools(deps: RouterToolDependencies): AgentToolDefinition[] {
  let queue: Promise<void> = Promise.resolve();
  const runExclusive = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.then(operation, operation);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const roleSchema = z
    .enum(ROUTER_ROLES)
    .describe("Role that selects the provider, model, and mode.");
  const ticketIdSchema = z.string().min(1).describe("Ticket identifier.");

  const routeDelegateTool = defineAgentTool({
    name: ROUTER_TOOL_NAMES.delegate,
    title: "Delegate ticket",
    description:
      "Asynchronously delegate a ticket to a role-specific agent and its workspace; returns immediately after dispatch, and the orchestrator waits for the completion callback.",
    input: z.object({
      ticketId: ticketIdSchema,
      role: roleSchema,
      title: z.string().min(1).describe("Short ticket title."),
      prompt: z.string().min(1).describe("Task prompt for the delegated agent."),
      baseBranch: z.string().min(1).optional().describe("Branch the workspace starts from."),
      branchName: z.string().min(1).optional().describe("Branch name for the delegated workspace."),
      sourceCwd: z
        .string()
        .min(1)
        .optional()
        .describe("Source git repository checkout path for creating a new impl worktree; defaults to caller cwd."),
    }),
    execute: async (input, context) => {
      deps.paseoAccessor.set(context.paseo);
      let newWorkspaceId: string | undefined;
      let newAgentId: string | undefined;
      try {
        return await runExclusive(async () => {
          await deps.ensureReconciled(context.paseo);
          const settings = await readSettings(deps.settings);
          const existingTicket = await deps.stateStore.getTicket(input.ticketId);
          const runs = await deps.stateStore.listActiveRuns();
          assertCanDelegate(runs, input.role, settings.limits, {
            ticketId: input.ticketId,
            ...(existingTicket !== undefined ? { existingTicket } : {}),
          });

          const baseBranch = input.baseBranch ?? existingTicket?.baseBranch;
          const branchName = input.branchName ?? existingTicket?.branchName;
          const now = new Date().toISOString();

          let workspaceId: string;
          if (input.role === "impl") {
            if (existingTicket?.workspaceId !== undefined) {
              workspaceId = existingTicket.workspaceId;
            } else {
              const handle = await context.paseo.workspaces.create({
                source: {
                  kind: "worktree",
                  cwd: input.sourceCwd ?? context.agent.cwd,
                  action: "branch-off",
                  ...(baseBranch !== undefined ? { baseBranch } : {}),
                  ...(branchName !== undefined ? { branchName } : {}),
                },
                background: true,
                title: input.title,
              });
              workspaceId = handle.id;
              newWorkspaceId = handle.id;
            }
          } else {
            const callerWorkspaceId = context.agent.workspaceId ?? undefined;
            if (callerWorkspaceId === undefined) {
              throw new Error("调用方缺少工作区，无法委派只读任务");
            }
            workspaceId = callerWorkspaceId;
          }

          const prompt = buildDelegatedPrompt({
            ticketId: input.ticketId,
            role: input.role,
            title: input.title,
            prompt: input.prompt,
            ...(baseBranch !== undefined ? { baseBranch } : {}),
            ...(branchName !== undefined ? { branchName } : {}),
          });
          const created = await createAgentWithFallback({
            paseo: context.paseo,
            context,
            ticketId: input.ticketId,
            role: input.role,
            title: input.title,
            prompt,
            workspaceId,
            candidates: buildRoleCandidates(settings, input.role),
            minRemainingQuotaPct: settings.limits.minRemainingQuotaPct,
            priorTried: [],
          });
          const agentId = created.agentId;
          newAgentId = agentId;

          const session: TicketSession = {
            agentId,
            profile: created.profile,
            consecutiveFailures: 0,
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            fallbackUsed: created.fallbackUsed,
            ...(created.fallbackReason !== undefined
              ? { fallbackReason: created.fallbackReason }
              : {}),
            ...(created.triedProfiles.length > 0 ? { triedProfiles: created.triedProfiles } : {}),
          };
          const run: ActiveRun = {
            ticketId: input.ticketId,
            role: input.role,
            agentId,
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            parentAgentId: context.agent.id,
            startedAt: now,
            lastActivityAt: now,
            turnStartedAt: now,
            consecutiveFailures: 0,
          };
          await deps.stateStore.update((state) => {
            const current = state.tickets[input.ticketId] ?? existingTicket;
            const ticketWorkspaceId =
              current?.workspaceId ?? (input.role === "impl" ? workspaceId : undefined);
            const ticket: TicketRecord = {
              ticketId: input.ticketId,
              title: input.title,
              status: transitionTicketStatus(
                current?.status ?? "open",
                { type: "turn_started", role: input.role },
                false,
              ),
              sessions: { ...(current?.sessions ?? {}), [input.role]: session },
              ...(ticketWorkspaceId !== undefined ? { workspaceId: ticketWorkspaceId } : {}),
              orchestratorAgentId: context.agent.id,
              reviewRounds: current?.reviewRounds ?? 0,
              ...(baseBranch !== undefined ? { baseBranch } : {}),
              ...(branchName !== undefined ? { branchName } : {}),
              createdAt: current?.createdAt ?? now,
              updatedAt: now,
            };
            state.tickets[input.ticketId] = ticket;
            state.activeRuns[agentId] = run;
          });
          return {
            text: JSON.stringify({
              ticketId: input.ticketId,
              role: input.role,
              agentId,
              ...(workspaceId !== undefined ? { workspaceId } : {}),
              profile: created.profile,
              fallbackUsed: created.fallbackUsed,
              ...(created.fallbackReason !== undefined
                ? { fallbackReason: created.fallbackReason }
                : {}),
            }),
          };
        });
      } catch (error) {
        const text = await rollbackCreatedResources(
          context.paseo,
          { agentId: newAgentId, workspaceId: newWorkspaceId },
          errorMessage(error),
        );
        return { isError: true, text };
      }
    },
  });

  const routeReviewTool = defineAgentTool({
    name: ROUTER_TOOL_NAMES.review,
    title: "Route review",
    description:
      "Asynchronously dispatch a review task for a ticket; returns immediately after dispatch, and the orchestrator waits for the completion callback instead of an inline verdict.",
    input: z.object({
      ticketId: ticketIdSchema,
      prompt: z.string().min(1).describe("Review instructions and context."),
    }),
    execute: async (input, context) => {
      deps.paseoAccessor.set(context.paseo);
      let newAgentId: string | undefined;
      try {
        return await runExclusive(async () => {
          await deps.ensureReconciled(context.paseo);
          const settings = await readSettings(deps.settings);
          const ticket = await deps.stateStore.getTicket(input.ticketId);
          if (ticket === undefined) throw new Error(`工单不存在：${input.ticketId}`);
          if (ticket.reviewRounds >= settings.limits.maxReviewRounds) {
            const suspendedAt = new Date().toISOString();
            await deps.stateStore.update((state) => {
              const current = state.tickets[input.ticketId];
              if (current === undefined) return;
              const hasOtherActiveRuns = Object.values(state.activeRuns).some(
                (run) => run.ticketId === input.ticketId,
              );
              state.tickets[input.ticketId] = {
                ...current,
                status: transitionTicketStatus(
                  current.status,
                  "review_exhausted",
                  hasOtherActiveRuns,
                ),
                updatedAt: suspendedAt,
              };
            });
            return {
              isError: true,
              text: `工单 ${input.ticketId} 复审轮次已达上限（${ticket.reviewRounds}/${settings.limits.maxReviewRounds}），已挂起该工单交用户裁决；建议转推其他无依赖工单。`,
            };
          }
          const runs = await deps.stateStore.listActiveRuns();
          assertCanReview(ticket, runs, settings.limits.maxReviewRounds);
          const workspaceId = ticket.workspaceId;
          if (workspaceId === undefined) {
            throw new Error(`工单 ${input.ticketId} 缺少 impl 托管工作区，无法发起审查`);
          }

          const now = new Date().toISOString();
          const existingSession = ticket.sessions.review;
          let agentId: string;
          let session: TicketSession;
          if (existingSession !== undefined) {
            agentId = existingSession.agentId;
            await context.paseo.agents
              .ref(agentId)
              .send(input.prompt, { activeTurnBehavior: "queue" });
            session = existingSession;
          } else {
            const prompt = buildDelegatedPrompt(ticketPromptInput(ticket, "review", input.prompt));
            const created = await createAgentWithFallback({
              paseo: context.paseo,
              context,
              ticketId: input.ticketId,
              role: "review",
              title: `${ticket.title} [review]`,
              prompt,
              workspaceId,
              candidates: buildRoleCandidates(settings, "review"),
              minRemainingQuotaPct: settings.limits.minRemainingQuotaPct,
              priorTried: [],
            });
            agentId = created.agentId;
            newAgentId = agentId;
            session = {
              agentId,
              profile: created.profile,
              workspaceId,
              consecutiveFailures: 0,
              fallbackUsed: created.fallbackUsed,
              ...(created.fallbackReason !== undefined
                ? { fallbackReason: created.fallbackReason }
                : {}),
              ...(created.triedProfiles.length > 0
                ? { triedProfiles: created.triedProfiles }
                : {}),
            };
          }

          const updatedTicket = await deps.stateStore.update((state) => {
            const current = state.tickets[input.ticketId];
            if (current === undefined) throw new Error(`工单不存在：${input.ticketId}`);
            const existingRun = state.activeRuns[agentId];
            const run: ActiveRun =
              existingRun !== undefined
                ? {
                    ...existingRun,
                    ticketId: input.ticketId,
                    role: "review",
                    workspaceId,
                    parentAgentId: context.agent.id,
                    lastActivityAt: now,
                    turnStartedAt: now,
                    consecutiveFailures: session.consecutiveFailures,
                  }
                : {
                    ticketId: input.ticketId,
                    role: "review",
                    agentId,
                    workspaceId,
                    parentAgentId: context.agent.id,
                    startedAt: now,
                    lastActivityAt: now,
                    turnStartedAt: now,
                    consecutiveFailures: session.consecutiveFailures,
                  };
            const nextTicket: TicketRecord = {
              ...current,
              status: transitionTicketStatus(
                current.status,
                { type: "turn_started", role: "review" },
                false,
              ),
              orchestratorAgentId: context.agent.id,
              sessions: { ...current.sessions, review: session },
              reviewRounds: current.reviewRounds + 1,
              updatedAt: now,
            };
            state.tickets[input.ticketId] = nextTicket;
            state.activeRuns[agentId] = run;
            return nextTicket;
          });
          return {
            text: JSON.stringify({
              ticketId: input.ticketId,
              role: "review",
              agentId,
              workspaceId,
              reviewRounds: updatedTicket.reviewRounds,
              profile: session.profile,
              fallbackUsed: session.fallbackUsed === true,
              ...(session.fallbackReason !== undefined
                ? { fallbackReason: session.fallbackReason }
                : {}),
            }),
          };
        });
      } catch (error) {
        const text = await rollbackCreatedResources(
          context.paseo,
          { agentId: newAgentId },
          errorMessage(error),
        );
        return { isError: true, text };
      }
    },
  });

  const routeResumeTool = defineAgentTool({
    name: ROUTER_TOOL_NAMES.resume,
    title: "Resume ticket",
    description:
      "Asynchronously resume a ticket with a role, optionally recreating or upgrading its agent; returns immediately after dispatch, and the orchestrator waits for the completion callback.",
    input: z.object({
      ticketId: ticketIdSchema,
      role: roleSchema,
      prompt: z.string().min(1).describe("Follow-up prompt for the agent."),
      recreate: z.boolean().optional().describe("Create a fresh agent instead of resuming."),
      approvedUpgrade: z
        .boolean()
        .optional()
        .describe("Confirm that the ticket may switch model or provider."),
      useFallback: z
        .boolean()
        .optional()
        .describe("Recreate with the next untried role fallback profile; requires recreate: true."),
      targetModel: z.string().min(1).optional().describe("Model to use after an approved upgrade."),
      targetProvider: z
        .string()
        .min(1)
        .optional()
        .describe("Provider to use after an approved upgrade."),
    }),
    execute: async (input, context) => {
      deps.paseoAccessor.set(context.paseo);
      let newAgentId: string | undefined;
      try {
        return await runExclusive(async () => {
          await deps.ensureReconciled(context.paseo);
          if (input.useFallback === true && input.recreate !== true) {
            throw new Error("useFallback: true 需要配合 recreate: true 使用");
          }
          const settings = await readSettings(deps.settings);
          const ticket = await deps.stateStore.getTicket(input.ticketId);
          if (ticket === undefined) throw new Error(`工单不存在：${input.ticketId}`);
          const existingSession = ticket.sessions[input.role];
          if (existingSession === undefined) {
            throw new Error(`工单 ${input.ticketId} 没有 ${input.role} 会话，无法续办`);
          }
          const runs = await deps.stateStore.listActiveRuns();
          const existingRun = runs.find((run) => run.agentId === existingSession.agentId);
          if (existingRun === undefined) assertCanDelegate(runs, input.role, settings.limits);

          const now = new Date().toISOString();
          const workspaceId = existingSession.workspaceId ?? ticket.workspaceId;
          if (input.recreate !== true) {
            try {
              await context.paseo.agents
                .ref(existingSession.agentId)
                .send(input.prompt, { activeTurnBehavior: "queue" });
            } catch (error) {
              throw new Error(
                `续办发送失败：${errorMessage(error)}；可传 recreate: true 按原角色同一 Profile 重建接手会话。`,
              );
            }
            await deps.stateStore.update((state) => {
              const current = state.tickets[input.ticketId];
              if (current === undefined) throw new Error(`工单不存在：${input.ticketId}`);
              const currentRun = state.activeRuns[existingSession.agentId];
              const run: ActiveRun =
                currentRun !== undefined
                  ? {
                      ...currentRun,
                      ticketId: input.ticketId,
                      role: input.role,
                      ...(workspaceId !== undefined ? { workspaceId } : {}),
                      parentAgentId: context.agent.id,
                      lastActivityAt: now,
                      turnStartedAt: now,
                      consecutiveFailures: existingSession.consecutiveFailures,
                    }
                  : {
                      ticketId: input.ticketId,
                      role: input.role,
                      agentId: existingSession.agentId,
                      ...(workspaceId !== undefined ? { workspaceId } : {}),
                      parentAgentId: context.agent.id,
                      startedAt: now,
                      lastActivityAt: now,
                      turnStartedAt: now,
                      consecutiveFailures: existingSession.consecutiveFailures,
                    };
              state.tickets[input.ticketId] = {
                ...current,
                status: transitionTicketStatus(
                  current.status,
                  { type: "turn_started", role: input.role },
                  false,
                ),
                orchestratorAgentId: context.agent.id,
                updatedAt: now,
              };
              state.activeRuns[existingSession.agentId] = run;
            });
            return {
              text: JSON.stringify({
                ticketId: input.ticketId,
                role: input.role,
                agentId: existingSession.agentId,
                ...(workspaceId !== undefined ? { workspaceId } : {}),
                recreated: false,
                profile: existingSession.profile,
              }),
            };
          }

          const targetWorkspaceId = workspaceId ?? context.agent.workspaceId ?? undefined;
          if (targetWorkspaceId === undefined) {
            throw new Error(`工单 ${input.ticketId} 缺少工作区，无法重建`);
          }
          const prompt = buildDelegatedPrompt(ticketPromptInput(ticket, input.role, input.prompt));
          let agentId: string;
          let profile: RoleProfile;
          let fallbackUsed: boolean;
          let fallbackReason: string | undefined;
          let triedProfiles: RoleProfile[];
          if (input.useFallback === true) {
            const candidates = buildRoleCandidates(settings, input.role);
            const priorTried = existingSession.triedProfiles ?? [];
            const next = selectNextFallback(candidates, existingSession.profile, priorTried);
            if (next === undefined) {
              throw new Error(
                `角色 ${input.role} 没有剩余未尝试的备用模型，请询问用户后再决定下一步`,
              );
            }
            const triedKeys = new Set(
              [...priorTried, existingSession.profile].map(profileKey),
            );
            const remainingCandidates = candidates.filter(
              (candidate) => !triedKeys.has(profileKey(candidate)),
            );
            const created = await createAgentWithFallback({
              paseo: context.paseo,
              context,
              ticketId: input.ticketId,
              role: input.role,
              title: `${ticket.title} [${input.role}]`,
              prompt,
              workspaceId: targetWorkspaceId,
              candidates: remainingCandidates,
              minRemainingQuotaPct: settings.limits.minRemainingQuotaPct,
              priorTried: [...priorTried, existingSession.profile],
              fallbackReasonHint: `从 ${describeProfile(existingSession.profile)} 切换备用模型`,
            });
            agentId = created.agentId;
            profile = created.profile;
            fallbackUsed = created.fallbackUsed;
            fallbackReason = created.fallbackReason;
            triedProfiles = created.triedProfiles;
          } else {
            profile = resolveResumeProfile(existingSession.profile, {
              ...(input.targetModel !== undefined ? { targetModel: input.targetModel } : {}),
              ...(input.targetProvider !== undefined ? { targetProvider: input.targetProvider } : {}),
              ...(input.approvedUpgrade !== undefined
                ? { approvedUpgrade: input.approvedUpgrade }
                : {}),
            });
            agentId = await createRouterAgent({
              paseo: context.paseo,
              context,
              ticketId: input.ticketId,
              role: input.role,
              title: `${ticket.title} [${input.role}]`,
              prompt,
              profile,
              workspaceId: targetWorkspaceId,
            });
            fallbackUsed = existingSession.fallbackUsed ?? false;
            fallbackReason = existingSession.fallbackReason;
            triedProfiles = existingSession.triedProfiles ?? [];
          }
          newAgentId = agentId;
          const session: TicketSession = {
            agentId,
            profile,
            consecutiveFailures: existingSession.consecutiveFailures,
            ...(existingSession.lastFailureAlertAt !== undefined
              ? { lastFailureAlertAt: existingSession.lastFailureAlertAt }
              : {}),
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            fallbackUsed,
            ...(fallbackReason !== undefined ? { fallbackReason } : {}),
            ...(triedProfiles.length > 0 ? { triedProfiles } : {}),
          };
          await deps.stateStore.update((state) => {
            const current = state.tickets[input.ticketId];
            if (current === undefined) throw new Error(`工单不存在：${input.ticketId}`);
            if (existingSession.agentId !== agentId) {
              delete state.activeRuns[existingSession.agentId];
            }
            const run: ActiveRun = {
              ticketId: input.ticketId,
              role: input.role,
              agentId,
              ...(workspaceId !== undefined ? { workspaceId } : {}),
              parentAgentId: context.agent.id,
              startedAt: now,
              lastActivityAt: now,
              turnStartedAt: now,
              consecutiveFailures: session.consecutiveFailures,
            };
            state.activeRuns[agentId] = run;
            state.tickets[input.ticketId] = {
              ...current,
              status: transitionTicketStatus(
                current.status,
                { type: "turn_started", role: input.role },
                false,
              ),
              sessions: { ...current.sessions, [input.role]: session },
              orchestratorAgentId: context.agent.id,
              updatedAt: now,
            };
          });
          return {
            text: JSON.stringify({
              ticketId: input.ticketId,
              role: input.role,
              agentId,
              ...(workspaceId !== undefined ? { workspaceId } : {}),
              recreated: true,
              profile,
              fallbackUsed,
              ...(fallbackReason !== undefined ? { fallbackReason } : {}),
            }),
          };
        });
      } catch (error) {
        const text = await rollbackCreatedResources(
          context.paseo,
          { agentId: newAgentId },
          errorMessage(error),
        );
        return { isError: true, text };
      }
    },
  });

  const routeCleanupTool = defineAgentTool({
    name: ROUTER_TOOL_NAMES.cleanup,
    title: "Cleanup ticket",
    description: "Safely archive a merged, clean ticket workspace and delete its branch.",
    input: z.object({
      ticketId: ticketIdSchema,
      targetBranch: z
        .string()
        .min(1)
        .describe("Merge target ref such as main, refs/heads/main, or origin/main."),
      dryRun: z
        .boolean()
        .default(false)
        .describe("Run all checks without archiving the workspace or deleting the branch."),
    }),
    execute: async (input, context) => {
      deps.paseoAccessor.set(context.paseo);
      try {
        return await runExclusive(async () => {
          await deps.ensureReconciled(context.paseo);
          const ticket = await deps.stateStore.getTicket(input.ticketId);
          if (ticket === undefined) throw new Error(`工单不存在：${input.ticketId}`);
          const workspaceId = ticket.workspaceId;
          if (workspaceId === undefined) {
            throw new Error(`工单 ${input.ticketId} 缺少 workspaceId，无法回收`);
          }

          const runs = await deps.stateStore.listActiveRuns();
          const activeRun = runs.find((run) => run.ticketId === input.ticketId);
          if (activeRun !== undefined) {
            throw new Error(
              `工单 ${input.ticketId} 仍有活跃任务（agentId：${activeRun.agentId}），请等待结束后再回收`,
            );
          }
          const activeAgents = await context.paseo.agents.list({
            scope: "active",
            includeBackground: true,
            filter: { includeArchived: false },
          });
          const busyAgent = activeAgents.entries.find((entry) => {
            const agent = entry.agent;
            if (agent.workspaceId !== workspaceId) return false;
            if (agent.archivedAt !== undefined && agent.archivedAt !== null) return false;
            return agent.status === "running" || agent.status === "initializing";
          });
          if (busyAgent !== undefined) {
            throw new Error(
              `工作区 ${workspaceId} 仍有运行中的 agent（${busyAgent.agent.id}，状态 ${busyAgent.agent.status}），无法回收`,
            );
          }

          const directory = await resolveWorkspaceDirectory(
            context.paseo.workspaces.ref(workspaceId),
          );
          const inspection = await inspectWorktreeForCleanup(directory, input.targetBranch);
          const checks = {
            ticketExists: true,
            workspaceIdPresent: true,
            noActiveRuns: true,
            noBusyAgents: true,
            branch: inspection.branch,
            mergedInto: input.targetBranch,
            clean: true,
          };
          if (input.dryRun) {
            return {
              text: JSON.stringify({
                ticketId: input.ticketId,
                workspaceId,
                branch: inspection.branch,
                directory,
                targetBranch: input.targetBranch,
                dryRun: true,
                checks,
                branchDeleted: false,
                warnings: [],
              }),
            };
          }

          const archiveResult = await context.paseo.workspaces.ref(workspaceId).archive();
          if (archiveResult.error) {
            throw new Error(`归档工作区 ${workspaceId} 失败：${archiveResult.error}`);
          }
          const entries = await readWorktreeEntries(inspection.commonRepoDir);
          if (findWorktreeByDirectory(entries, directory) !== undefined) {
            throw new Error(`归档后目录仍存在于 worktree 列表：${directory}，已中止且未强制删除`);
          }
          const branchResult = await deleteMergedBranch(
            inspection.commonRepoDir,
            inspection.branch,
          );
          const warnings =
            branchResult.warning !== undefined ? [branchResult.warning] : [];
          const now = new Date().toISOString();
          await deps.stateStore.update((state) => {
            const current = state.tickets[input.ticketId];
            if (current === undefined) throw new Error(`工单不存在：${input.ticketId}`);
            const { workspaceId: _cleared, ...rest } = current;
            state.tickets[input.ticketId] = {
              ...rest,
              status: transitionTicketStatus(current.status, "cleaned_up", false),
              updatedAt: now,
              cleanedAt: now,
            };
          });
          return {
            text: JSON.stringify({
              ticketId: input.ticketId,
              workspaceId,
              branch: inspection.branch,
              directory,
              targetBranch: input.targetBranch,
              dryRun: false,
              checks,
              branchDeleted: branchResult.deleted,
              warnings,
            }),
          };
        });
      } catch (error) {
        return { isError: true, text: errorMessage(error) };
      }
    },
  });

  const routeHandoffTool = defineAgentTool({
    name: ROUTER_TOOL_NAMES.handoff,
    title: "Handoff orchestrator",
    description:
      "Call only when the user explicitly requests a handoff; never trigger automatically. Create an independent successor orchestrator session in the same workspace and redirect managed subagent callbacks and watchdog alerts to it; the old orchestrator stays unarchived for manual archival.",
    input: z.object({
      briefing: z
        .string()
        .min(1)
        .describe("Handoff briefing: goals, progress, decisions, constraints, and pending items."),
      title: z.string().min(1).optional().describe("Title for the new orchestrator session."),
      targetProvider: z.string().min(1).optional().describe("Override provider for the new orchestrator."),
      targetModel: z.string().min(1).optional().describe("Override model for the new orchestrator."),
      targetModeId: z.string().min(1).optional().describe("Override mode for the new orchestrator."),
      targetThinkingOptionId: z
        .string()
        .min(1)
        .optional()
        .describe("Override thinking option for the new orchestrator."),
    }),
    execute: async (input, context) => {
      deps.paseoAccessor.set(context.paseo);
      const oldId = context.agent.id;
      let newAgentId: string | undefined;
      let handoffCommitted = false;
      let previousParents: Record<string, string> = {};
      let previousOrchestratorAgents: Record<string, string> = {};
      try {
        return await runExclusive(async () => {
          await deps.ensureReconciled(context.paseo);
          const before = await deps.stateStore.load();
          const existingTarget = before.orchestratorForwardMap?.[oldId];
          if (existingTarget !== undefined) {
            throw new Error(`主控 ${oldId} 已交接给 ${existingTarget}，不能重复交接`);
          }
          const snapshot = await refreshAgentSnapshot(context.paseo, oldId);
          const provider = input.targetProvider ?? snapshot.provider;
          const model = input.targetModel ?? snapshot.model;
          if (model === null || model === undefined || model.length === 0) {
            throw new Error(`主控 ${oldId} 缺少模型信息，无法创建接手主控`);
          }
          const config = buildHandoffAgentConfig(snapshot, {
            provider,
            model,
            ...(input.targetModeId !== undefined || snapshot.currentModeId !== null
              ? { modeId: input.targetModeId ?? snapshot.currentModeId ?? undefined }
              : {}),
            ...(input.targetThinkingOptionId !== undefined ||
            (snapshot.thinkingOptionId !== undefined && snapshot.thinkingOptionId !== null)
              ? {
                  thinkingOptionId:
                    input.targetThinkingOptionId ?? snapshot.thinkingOptionId ?? undefined,
                }
              : {}),
          });
          const workspaceId = snapshot.workspaceId ?? context.agent.workspaceId ?? undefined;
          if (workspaceId === undefined) {
            throw new Error(`主控 ${oldId} 缺少工作区，无法创建接手主控`);
          }
          const created = await context.paseo.workspaces.ref(workspaceId).agents.create({
            config,
            title: input.title ?? "[Handoff] 主控接手",
          });
          const createdAgentId = created.id;
          newAgentId = createdAgentId;
          const switched = await deps.stateStore.update((state) => {
            const currentMap = state.orchestratorForwardMap ?? {};
            const currentTarget = currentMap[oldId];
            if (currentTarget !== undefined) {
              throw new Error(`主控 ${oldId} 已交接给 ${currentTarget}，不能重复交接`);
            }
            assertValidForwardEdge(oldId, createdAgentId, currentMap);
            const nextMap = { ...currentMap, [oldId]: createdAgentId };
            state.orchestratorForwardMap = nextMap;
            const changedParents = redirectActiveRuns(state.activeRuns, nextMap, createdAgentId);
            const redirectedTickets = redirectTicketOrchestrators(
              state.tickets,
              currentMap,
              oldId,
              createdAgentId,
            );
            state.tickets = redirectedTickets.tickets;
            return {
              redirectedActiveRuns: Object.keys(changedParents).length,
              previousParents: changedParents,
              previousOrchestratorAgents: redirectedTickets.previousOrchestratorAgents,
              tickets: selectUnfinishedTickets(state.tickets),
              activeRuns: Object.values(state.activeRuns),
            };
          });
          handoffCommitted = true;
          previousParents = switched.previousParents;
          previousOrchestratorAgents = switched.previousOrchestratorAgents;
          const handoffPrompt = buildHandoffPrompt({
            briefing: input.briefing,
            oldAgentId: oldId,
            tickets: switched.tickets,
            activeRuns: switched.activeRuns,
          });
          await context.paseo.agents.ref(createdAgentId).send(handoffPrompt, {
            activeTurnBehavior: "queue",
          });
          const notificationBody = `已完成主控交接：旧主控 ${oldId} → 新主控 ${createdAgentId}，重定向活跃运行 ${switched.redirectedActiveRuns} 个。`;
          try {
            const result = await deps.notifications.send({
              title: "paseo-model-router 已创建接手主控",
              body: notificationBody,
              open: { type: "agent", agentId: createdAgentId },
            });
            if (result.status !== "sent") {
              console.warn(
                `paseo-model-router handoff notification not sent: status=${result.status}, createdAgentId=${createdAgentId}`,
              );
            }
          } catch (error) {
            console.error("paseo-model-router handoff notification failed", error);
          }
          return {
            text: JSON.stringify({
              oldAgentId: oldId,
              newAgentId: createdAgentId,
              workspaceId,
              redirectedActiveRuns: switched.redirectedActiveRuns,
              note: "旧主控已保留未归档，后续托管子会话回调与看门狗告警已自动路由至新主控。",
            }),
          };
        });
      } catch (error) {
        let text = errorMessage(error);
        let canArchiveNewAgent = !handoffCommitted;
        if (handoffCommitted && newAgentId !== undefined) {
          try {
            await rollbackHandoffState(
              deps.stateStore,
              oldId,
              newAgentId,
              previousParents,
              previousOrchestratorAgents,
            );
            canArchiveNewAgent = true;
          } catch (rollbackError) {
            console.error("paseo-model-router handoff state rollback failed", rollbackError);
            text = `${text}（回滚交接状态失败，残留映射 ${oldId} → ${newAgentId}，已保留新主控未归档）`;
          }
        }
        if (canArchiveNewAgent && newAgentId !== undefined) {
          text = await rollbackCreatedResources(context.paseo, { agentId: newAgentId }, text);
        }
        return { isError: true, text };
      }
    },
  });

  const routeStatusTool = defineAgentTool({
    name: ROUTER_TOOL_NAMES.status,
    title: "Routing status",
    description: "Report routing status for one ticket or all tickets.",
    input: z.object({
      ticketId: ticketIdSchema.optional().describe("Ticket to inspect; omit to list all tickets."),
    }),
    execute: async (input, context) => {
      deps.paseoAccessor.set(context.paseo);
      try {
        const state = await deps.stateStore.load();
        if (input.ticketId !== undefined) {
          const ticket = state.tickets[input.ticketId];
          if (ticket === undefined) throw new Error(`工单不存在：${input.ticketId}`);
          const activeRuns = Object.values(state.activeRuns).filter(
            (run) => run.ticketId === input.ticketId,
          );
          return { text: JSON.stringify({ ticket, activeRuns }) };
        }
        return {
          text: JSON.stringify({
            tickets: Object.values(state.tickets),
            activeRuns: Object.values(state.activeRuns),
          }),
        };
      } catch (error) {
        return { isError: true, text: errorMessage(error) };
      }
    },
  });

  return [
    routeDelegateTool,
    routeReviewTool,
    routeResumeTool,
    routeCleanupTool,
    routeStatusTool,
    routeHandoffTool,
  ];
}
