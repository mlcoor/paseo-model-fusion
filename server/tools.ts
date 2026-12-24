import { defineAgentTool } from "@getpaseo/plugin/server";
import type {
  AgentToolContext,
  AgentToolDefinition,
  AgentToolResult,
  PluginSettings,
} from "@getpaseo/plugin/server";
import { createFusionTools } from "./fusion-tools.ts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  assertSessionCleanupSafe,
  findOtherUncleanedTicketsForWorkspace,
  findWorktreeByDirectory,
  inspectWorktreeForCleanup,
  inspectWorktreeForReuse,
  readWorktreeEntries,
} from "./cleanup.ts";
import { deleteFusionRecordAfterCleanup, markCleaned } from "./ticket-state.ts";
import {
  assertDelegateGate,
  assertWithinConcurrencyLimit,
  filterStatusView,
  findLatestRoleSession,
  resolveUpgradeProfile,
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
import { isZhLocale, type AppLocale } from "../shared/locale.ts";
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
  clean: true;
}

interface CleanupCompletion {
  ticketId: string;
  workspaceId: string;
  branch: string;
  directory: string;
  dryRun: false;
  checks: CleanupChecks;
  warnings: string[];
}

export interface RouterToolDependencies {
  settings: PluginSettings<RouterSettingsSchema>;
  stateStore: RouterStateStore;
  fusionService?: FusionService;
  paseoAccessor: RouterPaseoAccessor;
  ensureReconciled: (paseo: RouterPaseo) => Promise<void>;
  locale?: AppLocale;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
      console.error("paseo-model-fusion agent rollback failed", error);
      text = `${text}（回滚新建 agent ${created.agentId} 失败，请手动清理）`;
      failed = true;
    }
  }
  if (created.workspaceId !== undefined) {
    try {
      const result = await paseo.workspaces.ref(created.workspaceId).archive();
      if (result.error) throw new Error(result.error);
    } catch (error) {
      console.error("paseo-model-fusion workspace rollback failed", error);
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
  deferInitialPrompt: boolean;
}

async function createRouterAgent(input: CreateRouterAgentInput): Promise<string> {
  const tags = routerTags(input.ticketId, input.role);
  // Use workspace-scoped create so the SDK includes placement.workspaceId;
  // paseo.agents.create omits workspaceId and lets daemon bind to parent's workspace.
  const handle = await input.paseo.workspaces.ref(input.workspaceId).agents.create({
    config: toAgentConfig(input.profile),
    parent: input.context.agent.id,
    title: input.title,
    ...(input.deferInitialPrompt ? {} : { prompt: input.prompt }),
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

async function collectSharedSessionsForWorktreeCleanup(
  ticket: TicketRecord,
  worktreeWorkspaceId: string,
  context: AgentToolContext,
): Promise<string[]> {
  const sharedIds: string[] = [];
  for (const session of Object.values(ticket.sessions)) {
    if (session.workspaceId === undefined || session.workspaceId === worktreeWorkspaceId) continue;
    const current = await context.paseo.agents.ref(session.agentId).refresh();
    if (!current) throw new Error(`无法核验共享工作区子会话 ${session.agentId}`);
    const agent = current.agent;
    if (agent.archivedAt) continue;
    assertSessionCleanupSafe(ticket.ticketId, context.agent.id, session, agent);
    sharedIds.push(session.agentId);
  }
  return sharedIds;
}

function isMissingWorkspaceError(message: string): boolean {
  return /workspace.*not found|archived|does not exist|no such workspace|工作区.*不存在|已归档/i.test(
    message,
  );
}

function summarizeStatusTicket(
  ticket: TicketRecord,
  activeRuns: readonly ActiveRun[],
  openPendingCount: number,
) {
  const activeAgentIds = activeRuns
    .filter((run) => run.ticketId === ticket.ticketId)
    .map((run) => run.agentId);
  let latest: TicketSession | undefined;
  for (const session of Object.values(ticket.sessions)) {
    if (latest === undefined || session.createdAt >= latest.createdAt) {
      latest = session;
    }
  }
  return {
    ticketId: ticket.ticketId,
    title: ticket.title,
    status: ticket.status,
    ...(ticket.branchName !== undefined ? { branchName: ticket.branchName } : {}),
    activeAgentIds,
    openPendingCount,
    ...(latest !== undefined
      ? {
          latestSession: {
            agentId: latest.agentId,
            role: latest.role,
            ...(latest.lastFailureKind !== undefined
              ? { lastFailureKind: latest.lastFailureKind }
              : {}),
            ...(latest.lastFailureMessage !== undefined
              ? { lastFailureMessage: latest.lastFailureMessage }
              : {}),
          },
        }
      : {}),
  };
}

async function cleanupSharedSessions(
  ticket: TicketRecord,
  context: AgentToolContext,
  deps: RouterToolDependencies,
  dryRun: boolean,
  worktreeRetainedForTickets?: string[],
): Promise<AgentToolResult> {
  const allowImpl =
    worktreeRetainedForTickets !== undefined && worktreeRetainedForTickets.length > 0;
  const pending: string[] = [];
  for (const session of Object.values(ticket.sessions)) {
    const handle = context.paseo.agents.ref(session.agentId);
    const current = await handle.refresh();
    if (!current) throw new Error(`无法核验子会话 ${session.agentId}`);
    const agent = current.agent;
    if (agent.archivedAt) continue;
    assertSessionCleanupSafe(ticket.ticketId, context.agent.id, session, agent, allowImpl);
    pending.push(session.agentId);
  }
  const result = {
    ticketId: ticket.ticketId,
    dryRun,
    sessionsOnly: true,
    agentIds: pending,
    ...(allowImpl ? { worktreeRetainedForTickets } : {}),
  };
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
  if (input.dryRun) {
    return {
      text: JSON.stringify({
        ticketId: input.ticket.ticketId,
        workspaceId: input.ticket.workspaceId ?? "(cleaned)",
        branch: input.ticket.branchName ?? "(unknown)",
        directory: "(cleaned)",
        dryRun: true,
        checks: {
          ticketExists: true,
          workspaceIdPresent: false,
          noActiveRuns: true,
          noBusyAgents: true,
          branch: input.ticket.branchName ?? "(unknown)",
          clean: true,
        },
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
    dryRun: false,
    checks: {
      ticketExists: true,
      workspaceIdPresent: false,
      noActiveRuns: true,
      noBusyAgents: true,
      branch: input.ticket.branchName ?? "(unknown)",
      clean: true,
    },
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
        error: `工单资源已回收，但协作记录删除失败：${fusion.message}；可原样重试 ${ROUTER_TOOL_NAMES.cleanup}，仅重试删除协作记录。`,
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
      "paseo-model-fusion providers.snapshot failed",
      () => paseo.providers.snapshot(),
    ),
    loadCachedSlot(
      paseo,
      usageCache,
      usageInFlight,
      "paseo-model-fusion providers.listUsage failed",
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
  deferInitialPrompt: boolean;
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
    let agentId: string;
    try {
      agentId = await createRouterAgent({
        paseo: input.paseo,
        context: input.context,
        ticketId: input.ticketId,
        role: input.role,
        title: input.title,
        prompt: input.prompt,
        profile,
        workspaceId: input.workspaceId,
        deferInitialPrompt: input.deferInitialPrompt,
      });
    } catch (error) {
      const rawMessage = errorMessage(error);
      if (isMissingWorkspaceError(rawMessage)) {
        throw new Error(
          `创建子会话失败（${rawMessage}）：工单 ${input.ticketId} 的工作区可能已被清理或归档，请使用新 ticketId 重新派发`,
        );
      }
      const availability = await readProviderAvailability(input.paseo);
      const evaluation = evaluateProfileAvailability(
        profile,
        availability.snapshot,
        availability.usage,
        input.minRemainingQuotaPct,
      );
      if (!evaluation.available) {
        throw new Error(`创建子会话失败（${evaluation.reason}）：${rawMessage}`);
      }
      throw error;
    }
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
        deferInitialPrompt: input.deferInitialPrompt,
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

export function createRouterTools(
  deps: RouterToolDependencies,
  runExclusive: <T>(operation: () => Promise<T>) => Promise<T> = createRouterExclusive(),
): AgentToolDefinition[] {
  const locale = deps.locale ?? "zh-CN";

  const roleSchema = z
    .enum(ROUTER_ROLES)
    .describe("Role that selects the provider, model, mode, and concurrency limit.");
  const ticketIdSchema = z.string().min(1).describe("Ticket identifier.");

  const prepareTicketSession = async (input: {
    ticketId: string;
    role: RouterRole;
    workspaceId: string;
    parentAgentId: string;
  }): Promise<{ reservationId?: string }> => {
    if (deps.fusionService === undefined) return {};
    const reservationId = randomUUID();
    await deps.fusionService.reserveSession({
      ticketId: input.ticketId,
      role: input.role,
      reservationId,
      workspaceId: input.workspaceId,
      parentAgentId: input.parentAgentId,
      now: new Date().toISOString(),
    });
    return { reservationId };
  };

  const routeDelegateTool = defineAgentTool({
    name: ROUTER_TOOL_NAMES.delegate,
    title: "Delegate ticket",
    description:
      "Asynchronously create a fresh role-specific agent session for a ticket (initial work, each independent review, post-review fixes, fallback, or approved model upgrades); returns immediately after dispatch, and the orchestrator waits for the completion callback. When the latest guidance mode for this caller is off, dispatch is rejected before any side effect; explicit manual routing remains available only when the user explicitly requests delegation and the call passes manual: true.",
    input: z.object({
      ticketId: ticketIdSchema,
      role: roleSchema,
      title: z
        .string()
        .min(1)
        .optional()
        .describe("Short ticket title; required when creating a new ticket, optional for an existing ticket."),
      prompt: z.string().min(1).describe("Task prompt for the delegated agent."),
      handoff: z
        .string()
        .min(1)
        .max(1500)
        .optional()
        .describe(
          "Optional structured phase handoff summary (<= 1,500 chars) passed as task context when starting a fresh batch session on the same ticket.",
        ),
      acceptance: z
        .string()
        .min(1)
        .max(500)
        .optional()
        .describe("Optional concise batch acceptance criteria (<= 500 chars)."),
      checkpoint: z
        .string()
        .min(1)
        .max(400)
        .optional()
        .describe(
          "Optional mid-batch checkpoint condition (<= 400 chars, impl role only); the session pauses via fusion_ask_lead(kind: 'checkpoint') at this point for lead or review verification.",
        ),
      reviewScope: z
        .enum(["checkpoint", "full"])
        .optional()
        .describe(
          "Review scope (review role only): 'checkpoint' runs a fast incremental diff check (<= 15 lines, PASS/FIX/STOP); 'full' (default) runs a complete review.",
        ),
      baseBranch: z.string().min(1).optional().describe("Branch the impl worktree starts from."),
      branchName: z.string().min(1).optional().describe("Branch name for the impl worktree."),
      workspaceId: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Optional existing same-repo worktree workspaceId (impl role only) to reuse directly instead of creating a new worktree; cannot be combined with baseBranch or branchName.",
        ),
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
              text: isZhLocale(locale)
                ? `当前调用者的协作指引为关闭（off），已拒绝自动派发，未创建任何子会话或工作区。未经用户明确要求禁止传 manual: true 调用 ${ROUTER_TOOL_NAMES.delegate}。`
                : `Guidance mode is off for this caller; auto-dispatch was rejected with no subsession or workspace created. Never pass manual: true to ${ROUTER_TOOL_NAMES.delegate} without an explicit user request.`,
            };
          }
          if (input.checkpoint !== undefined && input.role !== "impl") {
            throw new Error("checkpoint 仅支持在 impl 角色委派时传入");
          }
          if (input.reviewScope !== undefined && input.role !== "review") {
            throw new Error("reviewScope 仅支持在 review 角色委派时传入");
          }
          if (input.workspaceId !== undefined && input.role !== "impl") {
            throw new Error("workspaceId 仅支持在 impl 角色委派时传入");
          }
          if (
            input.workspaceId !== undefined &&
            (input.baseBranch !== undefined || input.branchName !== undefined)
          ) {
            throw new Error("复用已有 workspaceId 时不能同时指定 baseBranch 或 branchName");
          }
          await deps.ensureReconciled(context.paseo);
          const existingTicket = await deps.stateStore.getTicket(input.ticketId);
          if (existingTicket && existingTicket.parentAgentId !== context.agent.id) throw new Error("仅所属主控可派发");
          if (
            existingTicket?.workspaceId !== undefined &&
            input.workspaceId !== undefined &&
            existingTicket.workspaceId !== input.workspaceId
          ) {
            throw new Error(
              `工单 ${input.ticketId} 已绑定工作区 ${existingTicket.workspaceId}，不能更改为 ${input.workspaceId}`,
            );
          }
          if (existingTicket && input.role === "review" && deps.fusionService) {
            const record = await deps.fusionService.getTicket(input.ticketId);
            const blocking = Object.values(record?.pending ?? {}).some(
              (item) => item.state === "open" && item.kind !== "checkpoint",
            );
            if (blocking) throw new Error("本票仍有待裁决问题，请先答复再审查");
          }
          const title = input.title ?? existingTicket?.title;
          if (title === undefined) {
            throw new Error(`新建工单 ${input.ticketId} 时必须提供 title`);
          }
          const runs = await deps.stateStore.listActiveRuns();

          let targetWorkspaceId: string | undefined;
          if (input.role === "impl") {
            targetWorkspaceId = existingTicket?.workspaceId ?? input.workspaceId;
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
          let branchName = input.branchName ?? existingTicket?.branchName;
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
            if (
              input.role === "impl" &&
              existingTicket?.workspaceId === undefined &&
              input.workspaceId !== undefined
            ) {
              const directory = await resolveWorkspaceDirectory(
                context.paseo.workspaces.ref(input.workspaceId),
              );
              const reused = await inspectWorktreeForReuse(
                directory,
                input.sourceCwd ?? context.agent.cwd,
              );
              branchName = reused.branch;
            }
            plannedWorkspaceId = targetWorkspaceId;
          }

          const prepared = await prepareTicketSession({
            ticketId: input.ticketId,
            role: input.role,
            workspaceId: plannedWorkspaceId,
            parentAgentId: context.agent.id,
          });
          const reservationId = prepared.reservationId;
          if (reservationId !== undefined) {
            reservation = {
              ticketId: input.ticketId,
              reservationId,
            };
          }

          const prompt = buildDelegatedPrompt(
            {
              ticketId: input.ticketId,
              role: input.role,
              title,
              prompt: input.prompt,
              ...(input.handoff !== undefined ? { handoff: input.handoff } : {}),
              ...(input.acceptance !== undefined ? { acceptance: input.acceptance } : {}),
              ...(input.checkpoint !== undefined ? { checkpoint: input.checkpoint } : {}),
              ...(input.reviewScope !== undefined ? { reviewScope: input.reviewScope } : {}),
              ...(baseBranch !== undefined ? { baseBranch } : {}),
              ...(branchName !== undefined ? { branchName } : {}),
            },
            locale,
          );
          const agentTitle = input.role === "review" ? `${title} [review]` : title;
          const deferInitialPrompt = deps.fusionService !== undefined;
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
            deferInitialPrompt,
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
          await deps.stateStore.update((state) => {
            const current = state.tickets[input.ticketId] ?? existingTicket;
            const ticketWorkspaceId =
              current?.workspaceId ??
              (input.role === "impl" ? plannedWorkspaceId : undefined);
            const nextReviewRounds =
              input.role === "review" ? (current?.reviewRounds ?? 0) + 1 : (current?.reviewRounds ?? 0);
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
              ...(current?.cleanupRepoDir !== undefined
                ? {
                    cleanupRepoDir: current.cleanupRepoDir,
                    ...(current.cleanupWorkspaceId !== undefined
                      ? { cleanupWorkspaceId: current.cleanupWorkspaceId }
                      : {}),
                  }
                : input.role === "impl" && newWorkspaceId !== undefined
                  ? {
                      cleanupRepoDir: input.sourceCwd ?? context.agent.cwd,
                      cleanupWorkspaceId: newWorkspaceId,
                    }
                  : {}),
              createdAt: current?.createdAt ?? now,
              updatedAt: now,
            };
            state.tickets[input.ticketId] = ticket;
            state.activeRuns[agentId] = run;
          });
          newAgentId = undefined;
          newWorkspaceId = undefined;
          reservation = undefined;
          let bindingWarning: string | undefined;
          if (deps.fusionService !== undefined && reservationId !== undefined) {
            try {
              await deps.fusionService.bindSession({
                ticketId: input.ticketId,
                role: input.role,
                agentId,
                workspaceId: plannedWorkspaceId,
                profile: created.profile,
                parentAgentId: context.agent.id,
                now,
                creationId: reservationId,
              });
            } catch (error) {
              bindingWarning = `已派发但协作绑定失败：${errorMessage(error)}`;
              console.error("paseo-model-fusion bind failed after route commit", error);
            }
          }
          if (deferInitialPrompt) {
            try {
              await context.paseo.agents.ref(agentId).send(prompt, { activeTurnBehavior: "queue", messageId: randomUUID() });
            } catch (error) {
              // 首轮投递失败时回收活跃占位并回退工单状态，避免卡在 running。
              await deps.stateStore
                .update((draft) => {
                  delete draft.activeRuns[agentId];
                  const currentTicket = draft.tickets[input.ticketId];
                  if (currentTicket === undefined) return;
                  const hasOtherActiveRuns = Object.values(draft.activeRuns).some(
                    (activeRun) => activeRun.ticketId === input.ticketId,
                  );
                  draft.tickets[input.ticketId] = {
                    ...currentTicket,
                    status: transitionTicketStatus(currentTicket.status, "turn_failed", hasOtherActiveRuns),
                    updatedAt: new Date().toISOString(),
                  };
                })
                .catch(() => undefined);
              return {
                isError: true,
                text: JSON.stringify({
                  ticketId: input.ticketId,
                  agentId,
                  reason: `首轮任务发送失败：${errorMessage(error)}；请核对原会话状态后重试或新派`,
                }),
              };
            }
          }
          return {
            text: JSON.stringify({
              ticketId: input.ticketId,
              role: input.role,
              agentId,
              workspaceId: plannedWorkspaceId,
              profile: created.profile,
              fallbackUsed: created.fallbackUsed,
              ...(created.fallbackReason !== undefined
                ? { fallbackReason: created.fallbackReason }
                : {}),
              ...(bindingWarning !== undefined ? { warning: bindingWarning } : {}),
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
              "paseo-model-fusion reservation abandon failed",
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

  const routeCleanupTool = defineAgentTool({
    name: ROUTER_TOOL_NAMES.cleanup,
    title: "Cleanup ticket",
    description: "Only call when the user explicitly asks to clean up a ticket. Archive only the ticket sessions in a shared workspace, or archive the clean independent worktree. Branches are retained.",
    input: z.object({
      ticketId: ticketIdSchema,
      dryRun: z
        .boolean()
        .default(false)
        .describe("Run all checks without archiving the workspace."),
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
          const otherHolders = findOtherUncleanedTicketsForWorkspace(
            Object.values((await deps.stateStore.load()).tickets),
            input.ticketId,
            workspaceId,
          );
          if (otherHolders.length > 0) {
            return cleanupSharedSessions(
              ticket,
              context,
              deps,
              input.dryRun,
              otherHolders.map((other) => other.ticketId),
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
            return agent.status === "running" || agent.status === "initializing" ||
              agent.attentionReason === "permission" || (agent.pendingPermissions?.length ?? 0) > 0;
          });
          if (busyAgent !== undefined) {
            throw new Error(
              `工作区 ${workspaceId} 仍有运行中的 agent（${busyAgent.agent.id}，状态 ${busyAgent.agent.status}），无法回收`,
            );
          }

          const directory = await resolveWorkspaceDirectory(
            context.paseo.workspaces.ref(workspaceId),
          );
          const sharedSessionIds = await collectSharedSessionsForWorktreeCleanup(
            ticket,
            workspaceId,
            context,
          );
          const inspection = await inspectWorktreeForCleanup(directory);
          if (ticket.branchName && ticket.branchName !== inspection.branch) {
            throw new Error("当前分支与工单记录不符");
          }
          if (ticket.baseBranch === inspection.branch || ticket.baseBranch === `refs/heads/${inspection.branch}`) {
            throw new Error("不能清理基线分支");
          }
          const checks = {
            ticketExists: true,
            workspaceIdPresent: true,
            noActiveRuns: true,
            noBusyAgents: true,
            branch: inspection.branch,
            clean: true,
          };
          if (input.dryRun) {
            return {
              text: JSON.stringify({
                ticketId: input.ticketId,
                workspaceId,
                branch: inspection.branch,
                directory,
                dryRun: true,
                checks,
                ...(sharedSessionIds.length > 0 ? { sharedSessionIds } : {}),
                warnings: [],
              }),
            };
          }

          for (const sharedId of sharedSessionIds) {
            await context.paseo.agents.ref(sharedId).archive();
          }
          const archiveResult = await context.paseo.workspaces.ref(workspaceId).archive();
          if (archiveResult.error) {
            throw new Error(`归档工作区 ${workspaceId} 失败：${archiveResult.error}`);
          }
          const entries = await readWorktreeEntries(inspection.commonRepoDir);
          if (findWorktreeByDirectory(entries, directory)) {
            throw new Error(`归档后目录仍存在于 worktree 列表：${directory}`);
          }
          const warnings: string[] = [];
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
            dryRun: false,
            checks,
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
                error: `工作区与主状态已清理（工单 ${cleanedTicket.ticketId}），但协作记录删除失败：${fusion.message}；可原样重试 ${ROUTER_TOOL_NAMES.cleanup}，仅重试删除协作记录。`,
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
      ticketId: ticketIdSchema.optional().describe("Ticket to inspect; omit to list owned tickets with collaboration summaries."),
      includeCompleted: z
        .boolean()
        .default(false)
        .describe("Include cleaned-up tickets in the list view."),
      compact: z
        .boolean()
        .default(false)
        .describe(
          "Return compact summaries (active runs, latest phase session, and pending decisions) instead of full historical session records.",
        ),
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
              ...buildGuidanceModeQuery(mode, settings, input.includeInstructions === true, locale),
            }),
          };
        }
        const state = await deps.stateStore.load();
        if (input.ticketId !== undefined) {
          const ticket = state.tickets[input.ticketId];
          if (ticket === undefined) throw new Error(`工单不存在：${input.ticketId}`);
          if (ticket.parentAgentId !== context.agent.id) throw new Error("仅所属主控可查询");
          const record = await deps.fusionService?.getTicket(ticket.ticketId).catch(() => undefined);
          const pending =
            record !== undefined
              ? Object.values(record.pending ?? {}).filter((item) => item.state !== "resolved")
              : [];
          const activeRuns = Object.values(state.activeRuns).filter(
            (run) => run.ticketId === input.ticketId,
          );
          if (input.compact) {
            return {
              text: JSON.stringify({
                ticket: summarizeStatusTicket(ticket, activeRuns, pending.length),
                activeRuns,
                ...(record !== undefined
                  ? {
                      collaboration: {
                        openPendingCount: pending.length,
                        pending,
                        wakeups: record.wakeups,
                      },
                    }
                  : {}),
              }),
            };
          }
          const collaboration = record !== undefined ? {
            pending,
            wakeups: record.wakeups,
            deliveries: Object.values(record.deliveries ?? {}).map((item) => ({
              ...item,
              kind: record.events?.[item.eventKey]?.kind,
            })),
          } : undefined;
          return { text: JSON.stringify({ ticket, activeRuns, collaboration }) };
        }
        const view = filterStatusView(state, {
          callerAgentId: context.agent.id,
          scope: "mine",
          includeCompleted: input.includeCompleted,
        });
        const collaboration: Record<string, { openPendingCount: number; pendingAgentIds: string[]; wakeups: number }> = {};
        if (deps.fusionService !== undefined) {
          for (const ticket of view.tickets) {
            const record = await deps.fusionService.getTicket(ticket.ticketId).catch(() => undefined);
            if (record === undefined) continue;
            const pendingAgentIds = Object.values(record.pending ?? {})
              .filter((item) => item.state !== "resolved")
              .map((item) => item.agentId);
            collaboration[ticket.ticketId] = {
              openPendingCount: pendingAgentIds.length,
              pendingAgentIds,
              wakeups: record.wakeups,
            };
          }
        }
        const summary = [...view.tickets]
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
          .map((ticket) =>
            summarizeStatusTicket(
              ticket,
              view.activeRuns,
              collaboration[ticket.ticketId]?.openPendingCount ?? 0,
            ),
          );
        if (input.compact) {
          return {
            text: JSON.stringify({
              summary,
              activeRuns: view.activeRuns,
              collaboration,
            }),
          };
        }
        return { text: JSON.stringify({ ...view, summary, collaboration }) };
      } catch (error) {
        return { isError: true, text: errorMessage(error) };
      }
    },
  });

  return [routeDelegateTool, routeCleanupTool, routeStatusTool,
    ...createFusionTools(deps, runExclusive)];
}

export function createRouterExclusive(): <T>(operation: () => Promise<T>) => Promise<T> {
  let queue: Promise<void> = Promise.resolve();
  return <T>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.then(operation, operation);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}
