import { defineAgentTool } from "@getpaseo/plugin/server";
import type {
  AgentToolContext,
  AgentToolDefinition,
  AgentToolResult,
  PluginSettings,
} from "@getpaseo/plugin/server";
import { collaborate, createFusionTools } from "./fusion-tools.ts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  assertSessionCleanupSafe,
  deleteMergedBranch,
  findWorktreeByDirectory,
  inspectWorktreeForCleanup,
  readWorktreeEntries,
} from "./cleanup.ts";
import {
  RE_REVIEW_REASONS,
  assertCanResume,
  assertDelegateGate,
  assertReviewReason,
  assertWithinConcurrencyLimit,
  filterStatusView,
  findLatestRoleSession,
  findSessionByAgentId,
  isWorktreeReviewExhausted,
  resolveUpgradeProfile,
  shouldEnforceWorktreeReviewCap,
  transitionTicketStatus,
} from "./policy.ts";
import { buildDelegatedPrompt } from "./prompts.ts";
import type { FusionService } from "./fusion.ts";
import {
  buildRoleCandidates,
  evaluateProfileAvailability,
  isQuotaOrUnavailableError,
  profileKey,
  type ProviderSnapshotLike,
  type ProviderUsageListLike,
} from "../shared/quota.ts";
import type { RouterSettings, RouterSettingsSchema } from "./settings";
import { allowsRouting, resolveGuidance } from "../shared/metadata.ts";
import { buildGuidanceModeQuery, ROUTER_TOOL_NAMES } from "../shared/instructions.ts";
import type { RouterCollaborationMode } from "../shared/settings.ts";
import type { RouterStateStore } from "./state-store";
import { ROUTER_LABELS, ROUTER_ROLES } from "./types.ts";
import type { ActiveRun, RoleProfile, RouterRole, TicketRecord, TicketSession } from "./types.ts";
import type { RouterPaseoAccessor } from "./watchdog";

type RouterPaseo = AgentToolContext["paseo"];
type WorkspaceHandle = ReturnType<RouterPaseo["workspaces"]["ref"]>;

interface CleanupChecks {
  ticketExists: boolean;
  workspaceIdPresent: boolean;
  noActiveRuns: boolean;
  noBusyAgents: boolean;
  branch: string;
  mergedInto: string;
  clean: true;
}

interface CleanupCompletion {
  ticketId: string;
  workspaceId: string;
  branch: string;
  directory: string;
  targetBranch: string;
  dryRun: false;
  checks: CleanupChecks;
  branchDeleted: boolean;
  warnings: string[];
}

export interface RouterToolDependencies {
  settings: PluginSettings<RouterSettingsSchema>;
  stateStore: RouterStateStore;
  fusionService?: FusionService;
  paseoAccessor: RouterPaseoAccessor;
  ensureReconciled: (paseo: RouterPaseo) => Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function freezeFusionTicketSafely(
  fusionService: FusionService,
  input: { ticketId: string; reason: string; now: string },
): Promise<boolean> {
  try {
    await fusionService.freezeTicket(input);
    return true;
  } catch (freezeError) {
    console.error("paseo-model-router fusion freeze failed after bind failure", freezeError);
    return false;
  }
}

async function rollbackCreatedResources(
  paseo: RouterPaseo,
  created: { agentId?: string; workspaceId?: string },
  message: string,
): Promise<{ text: string; failed: boolean }> {
  let text = message;
  let failed = false;
  if (created.agentId !== undefined) {
    try {
      await paseo.agents.ref(created.agentId).archive();
    } catch (error) {
      console.error("paseo-model-router agent rollback failed", error);
      text = `${text}（回滚新建 agent ${created.agentId} 失败，请手动清理）`;
      failed = true;
    }
  }
  if (created.workspaceId !== undefined) {
    try {
      const result = await paseo.workspaces.ref(created.workspaceId).archive();
      if (result.error) throw new Error(result.error);
    } catch (error) {
      console.error("paseo-model-router workspace rollback failed", error);
      text = `${text}（回滚新工作区 ${created.workspaceId} 失败，请手动清理）`;
      failed = true;
    }
  }
  return { text, failed };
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

function routerTags(
  ticketId: string,
  role: RouterRole,
  mode: RouterCollaborationMode,
): Record<string, string> {
  return {
    [ROUTER_LABELS.delegated]: "true",
    [ROUTER_LABELS.ticket]: ticketId,
    [ROUTER_LABELS.role]: role,
    [ROUTER_LABELS.collaborationMode]: mode,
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
  collaborationMode: RouterCollaborationMode;
}

async function createRouterAgent(input: CreateRouterAgentInput): Promise<string> {
  const tags = routerTags(input.ticketId, input.role, input.collaborationMode);
  // Use workspace-scoped create so the SDK includes placement.workspaceId;
  // paseo.agents.create omits workspaceId and lets daemon bind to parent's workspace.
  const handle = await input.paseo.workspaces.ref(input.workspaceId).agents.create({
    config: toAgentConfig(input.profile),
    parent: input.context.agent.id,
    title: input.title,
    ...(input.collaborationMode === "fusion" ? {} : { prompt: input.prompt }),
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

async function deleteFusionRecordAfterCleanup(input: {
  fusionService: FusionService | undefined;
  ticketId: string;
}): Promise<{ kind: "deleted" } | { kind: "failed"; message: string }> {
  if (input.fusionService === undefined) return { kind: "deleted" };
  try {
    await input.fusionService.deleteTicket(input.ticketId);
    return { kind: "deleted" };
  } catch (error) {
    console.error("paseo-model-router fusion cleanup delete failed", error);
    return { kind: "failed", message: errorMessage(error) };
  }
}

async function markCleaned(stateStore: RouterStateStore, ticketId: string) {
  const now = new Date().toISOString();
  return stateStore.update((state) => {
    const current = state.tickets[ticketId];
    if (current === undefined) throw new Error(`工单不存在：${ticketId}`);
    const { workspaceId: _cleared, ...rest } = current;
    const next: TicketRecord = {
      ...rest,
      status: transitionTicketStatus(current.status, "cleaned_up", false),
      updatedAt: now,
      cleanedAt: now,
    };
    state.tickets[ticketId] = next;
    return next;
  });
}

async function cleanupSharedSessions(
  ticket: TicketRecord,
  context: AgentToolContext,
  deps: RouterToolDependencies,
  dryRun: boolean,
): Promise<AgentToolResult> {
  const pending: string[] = [];
  for (const session of Object.values(ticket.sessions)) {
    const handle = context.paseo.agents.ref(session.agentId);
    const current = await handle.refresh();
    if (!current) throw new Error(`无法核验子会话 ${session.agentId}`);
    const agent = current.agent;
    if (agent.archivedAt) continue;
    assertSessionCleanupSafe(ticket.ticketId, context.agent.id, session, agent);
    pending.push(session.agentId);
  }
  const result = { ticketId: ticket.ticketId, dryRun, sessionsOnly: true, agentIds: pending, branchDeleted: false };
  if (dryRun) return { text: JSON.stringify(result) };
  for (const id of pending) await context.paseo.agents.ref(id).archive();
  await markCleaned(deps.stateStore, ticket.ticketId);
  const fusion = await deleteFusionRecordAfterCleanup({ fusionService: deps.fusionService, ticketId: ticket.ticketId });
  if (fusion.kind === "failed") {
    return { isError: true, text: JSON.stringify({ ...result, retry: "fusion_only", error: fusion.message }) };
  }
  return { text: JSON.stringify({ ...result, collaborationDeleted: true }) };
}

async function completeFusionOnlyCleanup(input: {
  fusionService: FusionService | undefined;
  ticket: TicketRecord;
  dryRun: boolean;
}): Promise<AgentToolResult> {
  const hadBranch = Object.values(input.ticket.sessions).some((session) => session.role === "impl");
  if (input.dryRun) {
    return {
      text: JSON.stringify({
        ticketId: input.ticket.ticketId,
        workspaceId: input.ticket.workspaceId ?? "(cleaned)",
        branch: input.ticket.branchName ?? "(unknown)",
        directory: "(cleaned)",
        targetBranch: "(cleaned)",
        dryRun: true,
        checks: {
          ticketExists: true,
          workspaceIdPresent: false,
          noActiveRuns: true,
          noBusyAgents: true,
          branch: input.ticket.branchName ?? "(unknown)",
          mergedInto: "(cleaned)",
          clean: true,
        },
        branchDeleted: hadBranch,
        warnings: ["工单资源已回收，本次仅检查，未删除协作记录"],
        retry: "fusion_only",
        collaborationDeleted: false,
      }),
    };
  }
  const completion: CleanupCompletion = {
    ticketId: input.ticket.ticketId,
    workspaceId: input.ticket.workspaceId ?? "(cleaned)",
    branch: input.ticket.branchName ?? "(unknown)",
    directory: "(cleaned)",
    targetBranch: "(cleaned)",
    dryRun: false,
    checks: {
      ticketExists: true,
      workspaceIdPresent: false,
      noActiveRuns: true,
      noBusyAgents: true,
      branch: input.ticket.branchName ?? "(unknown)",
      mergedInto: "(cleaned)",
      clean: true,
    },
    branchDeleted: hadBranch,
    warnings: ["工单资源已回收，本次仅删除协作记录"],
  };
  const fusion = await deleteFusionRecordAfterCleanup({
    fusionService: input.fusionService,
    ticketId: input.ticket.ticketId,
  });
  if (fusion.kind === "failed") {
    return {
      isError: true,
      text: JSON.stringify({
        ...completion,
        partialSuccess: true,
        retry: "fusion_only",
        collaborationDeleted: false,
        error: `工单资源已回收，但协作记录删除失败：${fusion.message}；可原样重试 route_cleanup，仅重试删除协作记录。`,
      }),
    };
  }
  return {
    text: JSON.stringify({
      ...completion,
      partialSuccess: true,
      retry: "none",
      collaborationDeleted: true,
    }),
  };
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
    loadCachedSlot(
      paseo,
      snapshotCache,
      snapshotInFlight,
      "paseo-model-router providers.snapshot failed",
      () => paseo.providers.snapshot(),
    ),
    loadCachedSlot(
      paseo,
      usageCache,
      usageInFlight,
      "paseo-model-router providers.listUsage failed",
      () => paseo.providers.listUsage(),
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
  collaborationMode: RouterCollaborationMode;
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

function excludeTriedProfiles(
  candidates: readonly RoleProfile[],
  tried: readonly RoleProfile[],
): RoleProfile[] {
  const triedKeys = new Set(tried.map(profileKey));
  return candidates.filter((candidate) => !triedKeys.has(profileKey(candidate)));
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
      collaborationMode: input.collaborationMode,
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
        collaborationMode: input.collaborationMode,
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

interface CandidatePlan {
  candidates: RoleProfile[];
  priorTried: RoleProfile[];
  fallbackReasonHint?: string;
}

function buildDelegateCandidatePlan(
  settings: RouterSettings,
  role: RouterRole,
  existingTicket: TicketRecord | undefined,
  options: {
    useFallback?: boolean;
    approvedUpgrade?: boolean;
    targetModel?: string;
    targetProvider?: string;
  },
): CandidatePlan {
  const hasUpgradeArg =
    options.approvedUpgrade === true ||
    options.targetModel !== undefined ||
    options.targetProvider !== undefined;
  if (options.useFallback === true && hasUpgradeArg) {
    throw new Error(
      "useFallback: true 不能与模型升级参数（approvedUpgrade / targetModel / targetProvider）同时使用",
    );
  }
  const upgradedProfile = resolveUpgradeProfile(settings.roles[role], {
    ...(options.targetModel !== undefined ? { targetModel: options.targetModel } : {}),
    ...(options.targetProvider !== undefined ? { targetProvider: options.targetProvider } : {}),
    ...(options.approvedUpgrade !== undefined ? { approvedUpgrade: options.approvedUpgrade } : {}),
  });
  if (upgradedProfile !== undefined) {
    return { candidates: [upgradedProfile], priorTried: [] };
  }
  const allCandidates = buildRoleCandidates(settings, role);
  if (options.useFallback !== true) {
    return { candidates: allCandidates, priorTried: [] };
  }
  const latestSession =
    existingTicket !== undefined ? findLatestRoleSession(existingTicket, role) : undefined;
  if (latestSession === undefined) {
    throw new Error(
      `工单尚无 ${role} 会话，首次委派无需传 useFallback: true，直接省略该参数即可`,
    );
  }
  const priorTried = uniqueProfiles([...(latestSession.triedProfiles ?? []), latestSession.profile]);
  const remaining = excludeTriedProfiles(allCandidates, priorTried);
  if (remaining.length === 0) {
    throw new Error(`角色 ${role} 没有剩余未尝试的备用模型，请询问用户后再决定下一步`);
  }
  return {
    candidates: remaining,
    priorTried,
    fallbackReasonHint: `从 ${describeProfile(latestSession.profile)} 切换备用模型`,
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
    .describe("Role that selects the provider, model, mode, and concurrency limit.");
  const ticketIdSchema = z.string().min(1).describe("Ticket identifier.");

  const prepareTicketSession = async (input: {
    ticketId: string;
    role: RouterRole;
    workspaceId: string;
    parentAgentId: string;
    settings: RouterSettings;
    metadata: Readonly<Record<string, unknown>>;
    hasRouteTicket: boolean;
  }): Promise<{ mode: RouterCollaborationMode; reservationId?: string }> => {
    const mode = resolveGuidance(input.settings, input.metadata) === "fusion" ? "fusion" : "classic";
    if (deps.fusionService === undefined) {
      return { mode: input.hasRouteTicket ? "classic" : mode };
    }
    const reservationId = randomUUID();
    const reserved = await deps.fusionService.reserveSession({
      ticketId: input.ticketId,
      role: input.role,
      reservationId,
      workspaceId: input.workspaceId,
      parentAgentId: input.parentAgentId,
      now: new Date().toISOString(),
      defaultMode: mode,
      sourceMetadata: {},
      hasRouteTicket: input.hasRouteTicket,
    });
    return { mode: reserved.record.mode, reservationId };
  };

  const routeDelegateTool = defineAgentTool({
    name: ROUTER_TOOL_NAMES.delegate,
    title: "Delegate ticket",
    description:
      "Asynchronously create a fresh role-specific agent session for a ticket (initial work, each independent review, post-review fixes, fallback, or approved model upgrades); returns immediately after dispatch, and the orchestrator waits for the completion callback. When the latest guidance mode for this caller is off, dispatch is rejected before any side effect; explicit manual routing remains available only when the user explicitly requests delegation and the call passes manual: true.",
    input: z.object({
      ticketId: ticketIdSchema,
      role: roleSchema,
      reReviewReason: z.enum(RE_REVIEW_REASONS).optional().describe(
        "仅用于例外复审。常规只审一轮，普通修复由主控核验。复审须在 prompt 中写明具体风险和范围。",
      ),
      title: z
        .string()
        .min(1)
        .optional()
        .describe("Short ticket title; required when creating a new ticket, optional for an existing ticket."),
      prompt: z.string().min(1).describe("Task prompt for the delegated agent."),
      baseBranch: z.string().min(1).optional().describe("Branch the impl worktree starts from."),
      branchName: z.string().min(1).optional().describe("Branch name for the impl worktree."),
      sourceCwd: z
        .string()
        .min(1)
        .optional()
        .describe("Source git repository checkout path for creating a new impl worktree; defaults to caller cwd."),
      useFallback: z
        .boolean()
        .optional()
        .describe("Skip profiles already tried by the latest session for this ticket and role, and use the next untried fallback candidate."),
      approvedUpgrade: z
        .boolean()
        .optional()
        .describe("Confirm that this delegation may switch model or provider."),
      targetModel: z.string().min(1).optional().describe("Model to use after an approved upgrade."),
      targetProvider: z
        .string()
        .min(1)
        .optional()
        .describe("Provider to use after an approved upgrade."),
      manual: z
        .boolean()
        .optional()
        .describe("Confirm an explicit user-requested manual delegation when guidance mode is off."),
    }),
    execute: async (input, context) => {
      deps.paseoAccessor.set(context.paseo);
      let newWorkspaceId: string | undefined;
      let newAgentId: string | undefined;
      let reservation:
        | {
            ticketId: string;
            reservationId: string;
          }
        | undefined;
      try {
        return await runExclusive(async () => {
          const settings = await readSettings(deps.settings);
          const guidance = resolveGuidance(settings, context.agent.metadata);
          if (!allowsRouting(guidance, input.manual)) {
            return {
              isError: true,
              text: `当前调用者的路由指引为关闭（off），已停用自动派发，未创建任何子会话或工作区。请由主控直接处理当前任务；仅当用户明确要求委派时，才可显式手动调用 ${ROUTER_TOOL_NAMES.delegate}({ ..., manual: true })，或先用 ${ROUTER_TOOL_NAMES.status}({ modeOnly: true }) 核对当前模式。`,
            };
          }
          await deps.ensureReconciled(context.paseo);
          const existingTicket = await deps.stateStore.getTicket(input.ticketId);
          if (existingTicket && existingTicket.parentAgentId !== context.agent.id) throw new Error("仅所属主控可派发");
          if (existingTicket && input.role === "review" && deps.fusionService) {
            const record = await deps.fusionService.getTicket(input.ticketId);
            const waiting = Object.values(record?.pending ?? {}).some(item => item.state === "open");
            if (waiting) throw new Error("本票仍有待裁决问题，请先答复再审查");
          }
          const title = input.title ?? existingTicket?.title;
          if (title === undefined) {
            throw new Error(`新建工单 ${input.ticketId} 时必须提供 title`);
          }
          const runs = await deps.stateStore.listActiveRuns();

          let targetWorkspaceId: string | undefined;
          if (input.role === "impl") {
            targetWorkspaceId = existingTicket?.workspaceId;
          } else if (input.role === "review") {
            targetWorkspaceId = existingTicket?.workspaceId ?? context.agent.workspaceId ?? undefined;
            if (targetWorkspaceId === undefined) {
              throw new Error("调用方缺少工作区且工单无 impl worktree，无法委派审查任务");
            }
          } else {
            targetWorkspaceId = context.agent.workspaceId ?? undefined;
            if (targetWorkspaceId === undefined) {
              throw new Error("调用方缺少工作区，无法委派只读任务");
            }
          }

          assertDelegateGate(runs, input.role, {
            ticketId: input.ticketId,
            ...(existingTicket !== undefined ? { existingTicket } : {}),
            ...(targetWorkspaceId !== undefined ? { targetWorkspaceId } : {}),
          });

          const countsTowardWorktreeCap =
            input.role === "review" && shouldEnforceWorktreeReviewCap(existingTicket);
          if (
            input.role === "review" &&
            isWorktreeReviewExhausted(existingTicket, settings.limits)
          ) {
            await suspendReviewExhaustedTicket(deps.stateStore, input.ticketId);
            return {
              isError: true,
              text: `工单 ${input.ticketId} 审查轮次已达上限（${existingTicket?.reviewRounds ?? 0}/${settings.limits.maxReviewRounds}），已挂起该工单交用户裁决；建议转推其他无依赖工单。`,
            };
          }

          if (input.role === "review") assertReviewReason(existingTicket, input.reReviewReason);
          assertWithinConcurrencyLimit(runs, input.role, settings.limits, context.agent.id);

          const candidatePlan = buildDelegateCandidatePlan(settings, input.role, existingTicket, {
            ...(input.useFallback !== undefined ? { useFallback: input.useFallback } : {}),
            ...(input.approvedUpgrade !== undefined
              ? { approvedUpgrade: input.approvedUpgrade }
              : {}),
            ...(input.targetModel !== undefined ? { targetModel: input.targetModel } : {}),
            ...(input.targetProvider !== undefined
              ? { targetProvider: input.targetProvider }
              : {}),
          });

          const baseBranch = input.baseBranch ?? existingTicket?.baseBranch;
          const branchName = input.branchName ?? existingTicket?.branchName;
          const now = new Date().toISOString();

          let plannedWorkspaceId: string | undefined = targetWorkspaceId;
          let newWorkspaceHandle: Awaited<ReturnType<RouterPaseo["workspaces"]["create"]>> | undefined;
          if (input.role === "impl" && targetWorkspaceId === undefined) {
            newWorkspaceHandle = await context.paseo.workspaces.create({
              source: {
                kind: "worktree",
                cwd: input.sourceCwd ?? context.agent.cwd,
                action: "branch-off",
                ...(baseBranch !== undefined ? { baseBranch } : {}),
                ...(branchName !== undefined ? { branchName } : {}),
              },
              background: true,
              title,
            });
            plannedWorkspaceId = newWorkspaceHandle.id;
            newWorkspaceId = newWorkspaceHandle.id;
          } else {
            if (targetWorkspaceId === undefined) {
              throw new Error("缺少可用工作区，无法创建子会话");
            }
            plannedWorkspaceId = targetWorkspaceId;
          }

          const prepared = await prepareTicketSession({
            ticketId: input.ticketId,
            role: input.role,
            workspaceId: plannedWorkspaceId,
            parentAgentId: context.agent.id,
            settings,
            metadata: context.agent.metadata,
            hasRouteTicket: existingTicket !== undefined,
          });
          const collaborationMode = prepared.mode;
          const reservationId = prepared.reservationId;
          if (reservationId !== undefined) {
            reservation = {
              ticketId: input.ticketId,
              reservationId,
            };
          }

          const prompt = buildDelegatedPrompt({
            fusion: collaborationMode === "fusion",
            ticketId: input.ticketId,
            role: input.role,
            title,
            prompt: input.prompt,
            ...(baseBranch !== undefined ? { baseBranch } : {}),
            ...(branchName !== undefined ? { branchName } : {}),
          });
          const agentTitle = input.role === "review" ? `${title} [review]` : title;
          const created = await createAgentWithFallback({
            paseo: context.paseo,
            context,
            ticketId: input.ticketId,
            role: input.role,
            title: agentTitle,
            prompt,
            workspaceId: plannedWorkspaceId,
            candidates: candidatePlan.candidates,
            minRemainingQuotaPct: settings.limits.minRemainingQuotaPct,
            priorTried: candidatePlan.priorTried,
            collaborationMode,
            ...(candidatePlan.fallbackReasonHint !== undefined
              ? { fallbackReasonHint: candidatePlan.fallbackReasonHint }
              : {}),
          });
          const agentId = created.agentId;
          newAgentId = agentId;

          const session: TicketSession = {
            agentId,
            role: input.role,
            profile: created.profile,
            workspaceId: plannedWorkspaceId,
            createdAt: now,
            consecutiveFailures: 0,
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
            workspaceId: plannedWorkspaceId,
            parentAgentId: context.agent.id,
            startedAt: now,
            lastActivityAt: now,
            turnStartedAt: now,
            consecutiveFailures: 0,
          };
          const updatedTicket = await deps.stateStore.update((state) => {
            const current = state.tickets[input.ticketId] ?? existingTicket;
            const ticketWorkspaceId =
              current?.workspaceId ??
              (input.role === "impl" ? plannedWorkspaceId : undefined);
            const nextReviewRounds =
              countsTowardWorktreeCap ? (current?.reviewRounds ?? 0) + 1 : (current?.reviewRounds ?? 0);
            const ticket: TicketRecord = {
              ticketId: input.ticketId,
              title: current?.title ?? title,
              status: transitionTicketStatus(
                current?.status ?? "open",
                { type: "turn_started", role: input.role },
                false,
              ),
              sessions: { ...(current?.sessions ?? {}), [agentId]: session },
              parentAgentId: current?.parentAgentId ?? context.agent.id,
              ...(ticketWorkspaceId !== undefined ? { workspaceId: ticketWorkspaceId } : {}),
              reviewRounds: nextReviewRounds,
              ...(baseBranch !== undefined ? { baseBranch } : {}),
              ...(branchName !== undefined ? { branchName } : {}),
              createdAt: current?.createdAt ?? now,
              updatedAt: now,
            };
            state.tickets[input.ticketId] = ticket;
            state.activeRuns[agentId] = run;
            return ticket;
          });
          newAgentId = undefined;
          newWorkspaceId = undefined;
          reservation = undefined;
          let bindingWarning: string | undefined;
          if (deps.fusionService !== undefined && reservationId !== undefined) {
            const fusionService = deps.fusionService;
            try {
              const bound = await fusionService.bindSession({
                ticketId: input.ticketId,
                role: input.role,
                agentId,
                workspaceId: plannedWorkspaceId,
                profile: created.profile,
                parentAgentId: context.agent.id,
                now,
                defaultMode: collaborationMode,
                sourceMetadata: {},
                creationId: reservationId,
                hasRouteTicket: existingTicket !== undefined,
              });
              if (collaborationMode === "fusion" && !bound.binding) {
                if (!bound.record.frozen) throw new Error("未取得协作绑定");
                bindingWarning = `已派发但协作冻结：${bound.record.frozen.reason}`;
              }
            } catch (error) {
              const reason = `协作绑定失败：${errorMessage(error)}`;
              bindingWarning = `已派发但协作冻结：${reason}`;
              console.error("paseo-model-router fusion bind failed after route commit", error);
              const frozen = await freezeFusionTicketSafely(fusionService, {
                ticketId: input.ticketId,
                reason,
                now: new Date().toISOString(),
              });
              if (!frozen) {
                bindingWarning = `${bindingWarning}；协作冻结状态写入失败，请人工核对`;
              }
            }
          }
          if (collaborationMode === "fusion") {
            try {
              await context.paseo.agents.ref(agentId).send(prompt, { activeTurnBehavior: "queue", messageId: randomUUID() });
            } catch {
              const reason = "首轮投递结果不确定，禁止重发，请核对原会话";
              if (deps.fusionService) await freezeFusionTicketSafely(deps.fusionService, { ticketId: input.ticketId, reason, now });
              return { isError: true, text: JSON.stringify({ ticketId: input.ticketId, agentId, reason }) };
            }
          }
          return {
            text: JSON.stringify({
              ticketId: input.ticketId,
              role: input.role,
              agentId,
              workspaceId: plannedWorkspaceId,
              profile: created.profile,
              collaborationMode,
              fallbackUsed: created.fallbackUsed,
              ...(created.fallbackReason !== undefined
                ? { fallbackReason: created.fallbackReason }
                : {}),
              ...(countsTowardWorktreeCap ? { reviewRounds: updatedTicket.reviewRounds } : {}),
              ...(bindingWarning !== undefined
                ? { collaborationFrozen: true, warning: bindingWarning }
                : {}),
            }),
          };
        });
      } catch (error) {
        const rollback = await rollbackCreatedResources(
          context.paseo,
          { agentId: newAgentId, workspaceId: newWorkspaceId },
          errorMessage(error),
        );
        let text = rollback.text;
        if (reservation !== undefined && deps.fusionService !== undefined && !rollback.failed) {
          try {
            await deps.fusionService.abandonReservation({
              ticketId: reservation.ticketId,
              reservationId: reservation.reservationId,
              now: new Date().toISOString(),
            });
          } catch (abandonError) {
            console.error(
              "paseo-model-router fusion reservation abandon failed",
              abandonError,
            );
            text = `${text}（协作预留 ${reservation.reservationId} 未能撤销，已保留待核对）`;
          }
        } else if (reservation !== undefined && rollback.failed) {
          text = `${text}（协作预留 ${reservation.reservationId} 保留待核对，避免盲重试）`;
        }
        return { isError: true, text };
      }
    },
  });

  const routeResumeTool = defineAgentTool({
    name: ROUTER_TOOL_NAMES.resume,
    title: "Resume session",
    description:
      "Asynchronously send a tightly coupled follow-up prompt to an existing non-review delegated session by agentId; prefer route_delegate for fresh sessions, reviews, post-review fixes, fallback, or upgrades. When the latest guidance mode for this caller is off, automatic resume is rejected before sending unless the user explicitly requests it and the call passes manual: true.",
    input: z.object({
      agentId: z.string().min(1).describe("Agent ID of the existing delegated session to resume."),
      prompt: z.string().min(1).describe("Follow-up prompt for the existing session."),
      manual: z
        .boolean()
        .optional()
        .describe("Confirm an explicit user-requested manual resume when guidance mode is off."),
    }),
    execute: async (input, context) => {
      deps.paseoAccessor.set(context.paseo);
      try {
        return await runExclusive(async () => {
          const settings = await readSettings(deps.settings);
          const guidance = resolveGuidance(settings, context.agent.metadata);
          if (!allowsRouting(guidance, input.manual)) {
            return {
              isError: true,
              text: `当前调用者的路由指引为关闭（off），已停用自动续聊，未向任何子会话发送消息。请由主控直接处理当前任务；仅当用户明确要求续聊时，才可显式手动调用 ${ROUTER_TOOL_NAMES.resume}({ ..., manual: true })。`,
            };
          }
          await deps.ensureReconciled(context.paseo);
          const state = await deps.stateStore.load();
          const located = findSessionByAgentId(state, input.agentId);
          if (located === undefined) {
            throw new Error(`未找到已托管的子会话：${input.agentId}`);
          }
          const { ticket, session } = located;
          if (ticket.parentAgentId !== context.agent.id) throw new Error("仅所属主控可续聊");
          const target = (await context.paseo.agents.ref(session.agentId).refresh())?.agent;
          if (!target || target.archivedAt || target.workspaceId !== session.workspaceId ||
              target.labels?.["paseo.parent-agent-id"] !== context.agent.id) throw new Error("无法核验续聊目标归属");
          const isFusion = target.labels?.[ROUTER_LABELS.collaborationMode] === "fusion";
          if (isFusion) {
            return collaborate(deps, context, { kind: "steer", ticketId: ticket.ticketId, agentId: session.agentId,
              eventId: randomUUID(), text: input.prompt, mode: "queue", manualResume: input.manual === true });
          }
          const runs = Object.values(state.activeRuns);
          assertCanResume(ticket, session, runs, settings.limits, context.agent.id);

          try {
            await context.paseo.agents
              .ref(session.agentId)
              .send(input.prompt, { activeTurnBehavior: "queue" });
          } catch (error) {
            throw new Error(
              `续聊发送失败：${errorMessage(error)}；请改用 route_delegate({ ticketId: "${ticket.ticketId}", role: "${session.role}", prompt: "..." }) 新派子会话接手。`,
            );
          }

          const now = new Date().toISOString();
          const workspaceId = session.workspaceId ?? ticket.workspaceId;
          await deps.stateStore.update((draft) => {
            const current = draft.tickets[ticket.ticketId];
            if (current === undefined) throw new Error(`工单不存在：${ticket.ticketId}`);
            const currentSession = current.sessions[session.agentId] ?? session;
            const currentRun = draft.activeRuns[session.agentId];
            const run: ActiveRun =
              currentRun !== undefined
                ? {
                    ...currentRun,
                    ticketId: ticket.ticketId,
                    role: currentSession.role,
                    ...(workspaceId !== undefined ? { workspaceId } : {}),
                    parentAgentId: context.agent.id,
                    lastActivityAt: now,
                    turnStartedAt: now,
                    consecutiveFailures: currentSession.consecutiveFailures,
                  }
                : {
                    ticketId: ticket.ticketId,
                    role: currentSession.role,
                    agentId: session.agentId,
                    ...(workspaceId !== undefined ? { workspaceId } : {}),
                    parentAgentId: context.agent.id,
                    startedAt: now,
                    lastActivityAt: now,
                    turnStartedAt: now,
                    consecutiveFailures: currentSession.consecutiveFailures,
                  };
            draft.tickets[ticket.ticketId] = {
              ...current,
              parentAgentId: current.parentAgentId ?? context.agent.id,
              status: transitionTicketStatus(
                current.status,
                { type: "turn_started", role: currentSession.role },
                false,
              ),
              updatedAt: now,
            };
            draft.activeRuns[session.agentId] = run;
          });
          return {
            text: JSON.stringify({
              ticketId: ticket.ticketId,
              role: session.role,
              agentId: session.agentId,
              ...(workspaceId !== undefined ? { workspaceId } : {}),
              profile: session.profile,
            }),
          };
        });
      } catch (error) {
        return { isError: true, text: errorMessage(error) };
      }
    },
  });

  const routeCleanupTool = defineAgentTool({
    name: ROUTER_TOOL_NAMES.cleanup,
    title: "Cleanup ticket",
    description: "After acceptance, archive only the ticket sessions in a shared workspace, or archive the clean merged worktree and delete its branch.",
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
          if (ticket.parentAgentId !== context.agent.id) {
            throw new Error(`仅所属主控可回收工单 ${input.ticketId}`);
          }
          if (ticket.cleanedAt !== undefined) {
            return completeFusionOnlyCleanup({
              fusionService: deps.fusionService,
              ticket,
              dryRun: input.dryRun,
            });
          }
          const workspaceId = ticket.workspaceId;

          const runs = await deps.stateStore.listActiveRuns();
          const activeRun = runs.find((run) => run.ticketId === input.ticketId);
          if (activeRun !== undefined) {
            throw new Error(
              `工单 ${input.ticketId} 仍有活跃任务（agentId：${activeRun.agentId}），请等待结束后再回收`,
            );
          }
          if (workspaceId === undefined) {
            return cleanupSharedSessions(ticket, context, deps, input.dryRun);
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
          const warnings = branchResult.warning !== undefined ? [branchResult.warning] : [];
          const cleanedTicket = await markCleaned(deps.stateStore, input.ticketId);
          const fusion = await deleteFusionRecordAfterCleanup({
            fusionService: deps.fusionService,
            ticketId: input.ticketId,
          });
          const completion = {
            ticketId: input.ticketId,
            workspaceId,
            branch: inspection.branch,
            directory,
            targetBranch: input.targetBranch,
            dryRun: false,
            checks,
            branchDeleted: branchResult.deleted,
            warnings,
            partialSuccess: fusion.kind === "failed",
            retry: fusion.kind === "failed" ? "fusion_only" : "none",
            collaborationDeleted: fusion.kind !== "failed",
          };
          if (fusion.kind === "failed") {
            return {
              isError: true,
              text: JSON.stringify({
                ...completion,
                error: `工作区与主路由已清理（工单 ${cleanedTicket.ticketId}），但协作记录删除失败：${fusion.message}；可原样重试 route_cleanup，仅重试删除协作记录。`,
              }),
            };
          }
          return { text: JSON.stringify(completion) };
        });
      } catch (error) {
        return { isError: true, text: errorMessage(error) };
      }
    },
  });

  const routeStatusTool = defineAgentTool({
    name: ROUTER_TOOL_NAMES.status,
    title: "Routing status",
    description:
      "Report routing status for owned tickets. With modeOnly: true, only read the caller agent's latest guidance mode from its metadata plus global defaults and return no ticket data; pass includeInstructions: true to also receive the full orchestration instructions when guidance is enabled.",
    input: z.object({
      ticketId: ticketIdSchema.optional().describe("Ticket to inspect; omit to list all tickets."),
      scope: z
        .enum(["mine", "all"])
        .default("mine")
        .describe("Only the caller’s tickets are visible."),
      includeCompleted: z
        .boolean()
        .default(false)
        .describe("Include cleaned-up tickets in the list view."),
      modeOnly: z
        .boolean()
        .default(false)
        .describe("Only read this caller's current guidance mode; ignores ticket filters and returns no tickets."),
      includeInstructions: z
        .boolean()
        .optional()
        .describe("When modeOnly is true and guidance is enabled, also return the full orchestration instructions."),
    }),
    execute: async (input, context) => {
      deps.paseoAccessor.set(context.paseo);
      try {
        if (input.modeOnly) {
          const settings = await readSettings(deps.settings);
          const mode = resolveGuidance(settings, context.agent.metadata);
          return {
            text: JSON.stringify({
              agentId: context.agent.id,
              ...buildGuidanceModeQuery(mode, settings, input.includeInstructions === true),
            }),
          };
        }
        const state = await deps.stateStore.load();
        if (input.ticketId !== undefined) {
          const ticket = state.tickets[input.ticketId];
          if (ticket === undefined) throw new Error(`工单不存在：${input.ticketId}`);
          if (ticket.parentAgentId !== context.agent.id) throw new Error("仅所属主控可查询");
          const record = await deps.fusionService?.getTicket(ticket.ticketId).catch(() => undefined);
          const collaboration = record?.mode === "fusion" ? {
            pending: Object.values(record.pending ?? {}).filter(item => item.state !== "resolved"),
            wakeups: record.wakeups, implReuses: record.implReuses, frozen: record.frozen,
            deliveries: Object.values(record.deliveries ?? {}).map(item => item.state === "sending" ? { ...item, state: "unknown" } : item),
          } : undefined;
          const activeRuns = Object.values(state.activeRuns).filter(
            (run) => run.ticketId === input.ticketId,
          );
          return { text: JSON.stringify({ ticket, activeRuns, collaboration }) };
        }
        const view = filterStatusView(state, {
          callerAgentId: context.agent.id,
          scope: "mine",
          includeCompleted: input.includeCompleted,
        });
        return { text: JSON.stringify(view) };
      } catch (error) {
        return { isError: true, text: errorMessage(error) };
      }
    },
  });

  return [routeDelegateTool, routeResumeTool, routeCleanupTool, routeStatusTool,
    ...createFusionTools(deps, runExclusive)];
}
