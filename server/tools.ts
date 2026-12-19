import { defineAgentTool } from "@getpaseo/plugin/server";
import type {
  AgentToolContext,
  AgentToolDefinition,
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
  assertCanResume,
  assertReviewDispatchGate,
  assertTicketNotTerminal,
  assertWithinConcurrencyLimit,
  filterStatusView,
  resolveResumeProfile,
  transitionTicketStatus,
} from "./policy";
import { buildDelegatedPrompt } from "./prompts";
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

const DELEGATABLE_ROLES = ["research", "plan", "impl"] as const;

export interface RouterToolDependencies {
  settings: PluginSettings<RouterSettingsSchema>;
  stateStore: RouterStateStore;
  paseoAccessor: RouterPaseoAccessor;
  ensureReconciled: (paseo: RouterPaseo) => Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

const PROVIDER_AVAILABILITY_TTL_MS = 30_000;

interface CachedValue<T> {
  value?: T;
  at: number;
}

const snapshotCache = new WeakMap<RouterPaseo, CachedValue<ProviderSnapshotLike>>();
const usageCache = new WeakMap<RouterPaseo, CachedValue<ProviderUsageListLike>>();
const snapshotInFlight = new WeakMap<RouterPaseo, Promise<ProviderSnapshotLike | undefined>>();
const usageInFlight = new WeakMap<RouterPaseo, Promise<ProviderUsageListLike | undefined>>();

function readCachedSlot<T>(
  cache: WeakMap<RouterPaseo, CachedValue<T>>,
  paseo: RouterPaseo,
): T | undefined {
  const cached = cache.get(paseo);
  if (cached === undefined || cached.value === undefined) return undefined;
  if (Date.now() - cached.at >= PROVIDER_AVAILABILITY_TTL_MS) return undefined;
  return cached.value;
}

function loadCachedSlot<T>(
  paseo: RouterPaseo,
  cache: WeakMap<RouterPaseo, CachedValue<T>>,
  inFlight: WeakMap<RouterPaseo, Promise<T | undefined>>,
  label: string,
  read: () => Promise<T>,
): Promise<T | undefined> {
  const cached = readCachedSlot(cache, paseo);
  if (cached !== undefined) return Promise.resolve(cached);
  const pendingInFlight = inFlight.get(paseo);
  if (pendingInFlight !== undefined) return pendingInFlight;
  const pending = read()
    .then((value) => {
      cache.set(paseo, { value, at: Date.now() });
      return value;
    })
    .catch((error) => {
      console.error(label, error);
      return undefined;
    })
    .finally(() => {
      inFlight.delete(paseo);
    });
  inFlight.set(paseo, pending);
  return pending;
}

async function readProviderAvailability(paseo: RouterPaseo): Promise<ProviderAvailability> {
  const [snapshot, usage] = await Promise.all([
    loadCachedSlot(paseo, snapshotCache, snapshotInFlight, "paseo-model-router providers.snapshot failed", () =>
      paseo.providers.snapshot(),
    ),
    loadCachedSlot(paseo, usageCache, usageInFlight, "paseo-model-router providers.listUsage failed", () =>
      paseo.providers.listUsage(),
    ),
  ]);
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
  if (input.candidates.length === 0) {
    throw new Error(`角色 ${input.role} 的所有候选模型均不可用或创建失败：无候选模型`);
  }
  if (input.candidates.length === 1) {
    const profile = input.candidates[0];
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
    const triedProfiles = uniqueProfiles(input.priorTried);
    const fallbackUsed = triedProfiles.length > 0;
    return {
      agentId,
      profile,
      fallbackUsed,
      ...(fallbackUsed && input.fallbackReasonHint !== undefined
        ? { fallbackReason: input.fallbackReasonHint }
        : {}),
      triedProfiles,
    };
  }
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

interface DispatchReviewSessionInput {
  paseo: RouterPaseo;
  context: AgentToolContext;
  settings: RouterSettings;
  ticket: TicketRecord;
  prompt: string;
  workspaceId: string;
  existingSession?: TicketSession;
  recreate: boolean;
  useFallback: boolean;
}

interface DispatchedReviewSession {
  agentId: string;
  session: TicketSession;
  createdAgentId?: string;
  replacedAgentId?: string;
}

async function dispatchReviewSession(
  input: DispatchReviewSessionInput,
): Promise<DispatchedReviewSession> {
  const existing = input.existingSession;
  if (existing !== undefined && !input.recreate) {
    try {
      await input.paseo.agents
        .ref(existing.agentId)
        .send(input.prompt, { activeTurnBehavior: "queue" });
    } catch (error) {
      throw new Error(
        `复审发送失败：${errorMessage(error)}；可传 recreate: true 重建审查会话。`,
      );
    }
    return { agentId: existing.agentId, session: existing };
  }

  const prompt = buildDelegatedPrompt(
    ticketPromptInput(input.ticket, "review", input.prompt),
  );
  const baseInput = {
    paseo: input.paseo,
    context: input.context,
    ticketId: input.ticket.ticketId,
    role: "review" as const,
    title: `${input.ticket.title} [review]`,
    prompt,
    workspaceId: input.workspaceId,
    minRemainingQuotaPct: input.settings.limits.minRemainingQuotaPct,
  };
  let candidates = buildRoleCandidates(input.settings, "review");
  let priorTried: RoleProfile[] = [];
  let fallbackReasonHint: string | undefined;
  if (input.useFallback && existing !== undefined) {
    const tried = existing.triedProfiles ?? [];
    candidates = excludeTriedProfiles(candidates, [...tried, existing.profile]);
    priorTried = [...tried, existing.profile];
    fallbackReasonHint = `从 ${describeProfile(existing.profile)} 切换备用模型`;
    if (candidates.length === 0) {
      throw new Error("角色 review 没有剩余未尝试的备用模型，请询问用户后再决定下一步");
    }
  } else if (existing !== undefined) {
    candidates = [existing.profile];
  }
  const created = await createAgentWithFallback({
    ...baseInput,
    candidates,
    priorTried,
    ...(fallbackReasonHint !== undefined ? { fallbackReasonHint } : {}),
  });
  const fallbackReason = created.fallbackReason ?? existing?.fallbackReason;
  const triedProfiles =
    created.triedProfiles.length > 0 ? created.triedProfiles : (existing?.triedProfiles ?? []);
  const session: TicketSession = {
    agentId: created.agentId,
    profile: created.profile,
    workspaceId: input.workspaceId,
    consecutiveFailures: 0,
    fallbackUsed: created.fallbackUsed || (existing?.fallbackUsed ?? false),
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    ...(triedProfiles.length > 0 ? { triedProfiles } : {}),
  };
  return {
    agentId: created.agentId,
    session,
    createdAgentId: created.agentId,
    ...(existing !== undefined ? { replacedAgentId: existing.agentId } : {}),
  };
}

function excludeTriedProfiles(
  candidates: readonly RoleProfile[],
  tried: readonly RoleProfile[],
): RoleProfile[] {
  const triedKeys = new Set(tried.map(profileKey));
  return candidates.filter((candidate) => !triedKeys.has(profileKey(candidate)));
}

async function suspendReviewExhaustedTicket(
  stateStore: RouterStateStore,
  ticketId: string,
): Promise<void> {
  const suspendedAt = new Date().toISOString();
  await stateStore.update((state) => {
    const current = state.tickets[ticketId];
    if (current === undefined) return;
    const hasOtherActiveRuns = Object.values(state.activeRuns).some(
      (run) => run.ticketId === ticketId,
    );
    state.tickets[ticketId] = {
      ...current,
      status: transitionTicketStatus(current.status, "review_exhausted", hasOtherActiveRuns),
      updatedAt: suspendedAt,
    };
  });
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
  const delegateRoleSchema = z
    .enum(DELEGATABLE_ROLES)
    .describe("Delegatable role: research, plan, or impl. reviews use route_review.");
  const ticketIdSchema = z.string().min(1).describe("Ticket identifier.");

  const routeDelegateTool = defineAgentTool({
    name: ROUTER_TOOL_NAMES.delegate,
    title: "Delegate ticket",
    description:
      "Asynchronously delegate a ticket to a role-specific agent and its workspace; returns immediately after dispatch, and the orchestrator waits for the completion callback.",
    input: z.object({
      ticketId: ticketIdSchema,
      role: delegateRoleSchema,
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
          assertCanDelegate(runs, input.role, settings.limits, context.agent.id, {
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
              parentAgentId: current?.parentAgentId ?? context.agent.id,
              ...(ticketWorkspaceId !== undefined ? { workspaceId: ticketWorkspaceId } : {}),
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
      recreate: z
        .boolean()
        .optional()
        .describe("Recreate the review agent instead of reusing its session."),
      useFallback: z
        .boolean()
        .optional()
        .describe("Recreate with the next untried review fallback profile; requires recreate: true."),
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
          assertTicketNotTerminal(ticket);
          if (input.useFallback === true && input.recreate !== true) {
            throw new Error("useFallback: true 需要配合 recreate: true 使用");
          }
          const existingSession = ticket.sessions.review;
          if (input.useFallback === true && existingSession === undefined) {
            throw new Error(
              `工单 ${input.ticketId} 尚无审查会话，首次审查无需传 useFallback: true，直接省略该参数即可`,
            );
          }
          const runs = await deps.stateStore.listActiveRuns();
          const recreate = input.recreate === true;
          assertReviewDispatchGate(ticket, runs, existingSession?.agentId, recreate);
          if (ticket.reviewRounds >= settings.limits.maxReviewRounds) {
            await suspendReviewExhaustedTicket(deps.stateStore, input.ticketId);
            return {
              isError: true,
              text: `工单 ${input.ticketId} 复审轮次已达上限（${ticket.reviewRounds}/${settings.limits.maxReviewRounds}），已挂起该工单交用户裁决；建议转推其他无依赖工单。`,
            };
          }
          assertWithinConcurrencyLimit(runs, "review", settings.limits, context.agent.id);
          const workspaceId = ticket.workspaceId;
          if (workspaceId === undefined) {
            throw new Error(`工单 ${input.ticketId} 缺少 impl 托管工作区，无法发起审查`);
          }

          const now = new Date().toISOString();
          const dispatched = await dispatchReviewSession({
            paseo: context.paseo,
            context,
            settings,
            ticket,
            prompt: input.prompt,
            workspaceId,
            existingSession,
            recreate: input.recreate === true,
            useFallback: input.useFallback === true,
          });
          const agentId = dispatched.agentId;
          const session = dispatched.session;
          newAgentId = dispatched.createdAgentId;

          const updatedTicket = await deps.stateStore.update((state) => {
            const current = state.tickets[input.ticketId];
            if (current === undefined) throw new Error(`工单不存在：${input.ticketId}`);
            if (
              dispatched.replacedAgentId !== undefined &&
              dispatched.replacedAgentId !== agentId
            ) {
              delete state.activeRuns[dispatched.replacedAgentId];
            }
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
              parentAgentId: current.parentAgentId ?? context.agent.id,
              status: transitionTicketStatus(
                current.status,
                { type: "turn_started", role: "review" },
                false,
              ),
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
          const recreate = input.recreate === true;
          const baseWorkspaceId = existingSession.workspaceId ?? ticket.workspaceId;
          const targetWorkspaceId = recreate
            ? (baseWorkspaceId ?? context.agent.workspaceId ?? undefined)
            : baseWorkspaceId;
          assertCanResume(
            ticket,
            input.role,
            runs,
            settings.limits,
            context.agent.id,
            existingSession.agentId,
            recreate,
            targetWorkspaceId,
          );

          const now = new Date().toISOString();
          if (!recreate) {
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
                      ...(targetWorkspaceId !== undefined ? { workspaceId: targetWorkspaceId } : {}),
                      parentAgentId: context.agent.id,
                      lastActivityAt: now,
                      turnStartedAt: now,
                      consecutiveFailures: existingSession.consecutiveFailures,
                    }
                  : {
                      ticketId: input.ticketId,
                      role: input.role,
                      agentId: existingSession.agentId,
                      ...(targetWorkspaceId !== undefined ? { workspaceId: targetWorkspaceId } : {}),
                      parentAgentId: context.agent.id,
                      startedAt: now,
                      lastActivityAt: now,
                      turnStartedAt: now,
                      consecutiveFailures: existingSession.consecutiveFailures,
                    };
              state.tickets[input.ticketId] = {
                ...current,
                parentAgentId: current.parentAgentId ?? context.agent.id,
                status: transitionTicketStatus(
                  current.status,
                  { type: "turn_started", role: input.role },
                  false,
                ),
                updatedAt: now,
              };
              state.activeRuns[existingSession.agentId] = run;
            });
            return {
              text: JSON.stringify({
                ticketId: input.ticketId,
                role: input.role,
                agentId: existingSession.agentId,
                ...(targetWorkspaceId !== undefined ? { workspaceId: targetWorkspaceId } : {}),
                recreated: false,
                profile: existingSession.profile,
              }),
            };
          }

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
            const remainingCandidates = excludeTriedProfiles(
              candidates,
              [...priorTried, existingSession.profile],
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
            workspaceId: targetWorkspaceId,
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
              workspaceId: targetWorkspaceId,
              parentAgentId: context.agent.id,
              startedAt: now,
              lastActivityAt: now,
              turnStartedAt: now,
              consecutiveFailures: session.consecutiveFailures,
            };
            state.activeRuns[agentId] = run;
            state.tickets[input.ticketId] = {
              ...current,
              parentAgentId: current.parentAgentId ?? context.agent.id,
              status: transitionTicketStatus(
                current.status,
                { type: "turn_started", role: input.role },
                false,
              ),
              sessions: { ...current.sessions, [input.role]: session },
              updatedAt: now,
            };
          });
          return {
            text: JSON.stringify({
              ticketId: input.ticketId,
              role: input.role,
              agentId,
              workspaceId: targetWorkspaceId,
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

  const routeStatusTool = defineAgentTool({
    name: ROUTER_TOOL_NAMES.status,
    title: "Routing status",
    description: "Report routing status for one ticket or all tickets.",
    input: z.object({
      ticketId: ticketIdSchema.optional().describe("Ticket to inspect; omit to list all tickets."),
      scope: z
        .enum(["mine", "all"])
        .default("mine")
        .describe("Show only this orchestrator's tickets or all tickets."),
      includeCompleted: z
        .boolean()
        .default(false)
        .describe("Include cleaned-up tickets in the list view."),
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
        const view = filterStatusView(state, {
          callerAgentId: context.agent.id,
          scope: input.scope,
          includeCompleted: input.includeCompleted,
        });
        return { text: JSON.stringify(view) };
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
  ];
}
