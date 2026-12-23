import { execCommand, type AgentToolContext } from "@getpaseo/plugin/server";
import {
  assertRepoBranchMerged,
  assertSessionCleanupSafe,
  deleteMergedBranch,
  findWorktreeByDirectory,
  inspectWorktreeForCleanup,
  readCommonRepoDir,
  readWorkingTreeStatus,
  readWorktreeEntries,
  runGit,
} from "./cleanup.ts";
import { deleteFusionRecordAfterCleanup, markCleaned } from "./ticket-state.ts";
import type { FusionService } from "./fusion.ts";
import type { RouterStateStore } from "./state-store.ts";
import type { TicketRecord, TicketSession } from "./types.ts";
import {
  CLEANUP_SKIP_LABELS,
  type CleanupPlan,
  type CleanupResult,
  type CleanupSkipReason,
  type CleanupTicketPreview,
} from "../shared/cleanup.ts";

type RouterPaseo = AgentToolContext["paseo"];

export interface ManualCleanupDependencies {
  stateStore: RouterStateStore;
  fusionService?: FusionService;
  paseo: RouterPaseo;
  ensureReconciled: (paseo: RouterPaseo) => Promise<void>;
  exclusive: <T>(operation: () => Promise<T>) => Promise<T>;
  workspaceExists?: (workspaceId: string) => Promise<boolean>;
}

interface CleanupContext {
  ticket: TicketRecord;
  workspaceId?: string;
  branch?: string;
  baseBranch?: string;
  directory?: string;
  activeRuns: Awaited<ReturnType<RouterStateStore["listActiveRuns"]>>;
  activeAgents: Awaited<ReturnType<RouterPaseo["agents"]["list"]>>["entries"];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAgentBusy(agent: {
  status: string;
  pendingPermissions?: unknown[] | null;
  attentionReason?: string | null;
}): boolean {
  if (agent.status === "running" || agent.status === "initializing") return true;
  return isWaitingPermission(agent);
}

function isWaitingPermission(agent: {
  pendingPermissions?: unknown[] | null;
  attentionReason?: string | null;
}): boolean {
  if (Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0) return true;
  return agent.attentionReason === "permission";
}

function batchOnlySkip(ticket: TicketRecord): CleanupSkipReason | undefined {
  if (ticket.status === "failed" || ticket.status === "suspended") return "single_only";
  return undefined;
}

function previewBase(
  ticket: TicketRecord,
  mode: CleanupTicketPreview["mode"],
): CleanupTicketPreview {
  return {
    ticketId: ticket.ticketId,
    title: ticket.title,
    mode,
    branch: ticket.branchName ?? null,
    baseBranch: ticket.baseBranch ?? null,
    workspaceId: ticket.workspaceId ?? null,
    directory: null,
    sessionCount: Object.keys(ticket.sessions).length,
    removable: false,
    skipReason: null,
    skipDetail: null,
    batchSkipReason: null,
    batchSkipDetail: null,
  };
}

async function loadActiveContext(
  deps: ManualCleanupDependencies,
  ticket: TicketRecord,
): Promise<CleanupContext> {
  const activeRuns = await deps.stateStore.listActiveRuns();
  const activeAgents = (
    await deps.paseo.agents.list({
      scope: "active",
      includeBackground: true,
      filter: { includeArchived: false },
    })
  ).entries;
  let directory: string | undefined;
  if (ticket.workspaceId !== undefined || ticket.cleanupWorkspaceId !== undefined) {
    const workspaceId = ticket.workspaceId ?? ticket.cleanupWorkspaceId;
    if (workspaceId === undefined) throw new Error("缺少工作区");
    const handle = deps.paseo.workspaces.ref(workspaceId);
    const refreshed = await handle.refresh().catch(() => null);
    const candidate =
      refreshed?.workspaceDirectory ?? handle.directory ?? refreshed?.projectRootPath ?? undefined;
    if (candidate !== undefined && candidate.length > 0) directory = candidate;
  }
  return {
    ticket,
    ...(ticket.workspaceId !== undefined
      ? { workspaceId: ticket.workspaceId }
      : ticket.cleanupWorkspaceId !== undefined
        ? { workspaceId: ticket.cleanupWorkspaceId }
        : {}),
    ...(ticket.branchName !== undefined ? { branch: ticket.branchName } : {}),
    ...(ticket.baseBranch !== undefined ? { baseBranch: ticket.baseBranch } : {}),
    ...(directory !== undefined ? { directory } : {}),
    activeRuns,
    activeAgents,
  };
}

type WorktreeTarget = {
  kind: "worktree";
  branch: string;
  directory: string;
  baseBranch: string;
  commonRepoDir: string;
};

type BranchOnlyTarget = {
  kind: "branch-only";
  branch: string;
  baseBranch: string;
  commonRepoDir: string;
};

type SkipTarget = { kind: "skip"; reason: CleanupSkipReason; detail: string | null };

function hasImplWorktree(ticket: TicketRecord): boolean {
  const workspaceId = ticket.workspaceId ?? ticket.cleanupWorkspaceId;
  if (workspaceId === undefined) return false;
  return Object.values(ticket.sessions).some(
    (session) => session.role === "impl" && session.workspaceId === workspaceId,
  );
}

function isWorktreeTicket(ticket: TicketRecord): boolean {
  if (ticket.branchName !== undefined || ticket.cleanupRepoDir !== undefined) return true;
  return hasImplWorktree(ticket);
}

function worktreeWorkspaceId(ticket: TicketRecord): string | undefined {
  return isWorktreeTicket(ticket) ? (ticket.workspaceId ?? ticket.cleanupWorkspaceId) : undefined;
}

async function inspectBranchOnly(
  ticket: TicketRecord,
  baseBranch: string,
): Promise<BranchOnlyTarget | SkipTarget> {
  if (ticket.branchName === undefined) {
    return { kind: "skip", reason: "unknown_target", detail: "缺少记录的分支名" };
  }
  if (ticket.cleanupRepoDir === undefined) {
    return { kind: "skip", reason: "unknown_target", detail: "缺少可核验的仓库目录" };
  }
  try {
    await assertRepoBranchMerged(ticket.cleanupRepoDir, ticket.branchName, baseBranch);
    const status = await readWorkingTreeStatus(ticket.cleanupRepoDir);
    if (status !== "") {
      return {
        kind: "skip",
        reason: "dirty_worktree",
        detail: `仓库存在未提交改动：${status}`,
      };
    }
    const commonRepoDir = await readCommonRepoDir(ticket.cleanupRepoDir);
    return {
      kind: "branch-only",
      branch: ticket.branchName,
      baseBranch,
      commonRepoDir,
    };
  } catch (error) {
    const message = errorMessage(error);
    if (/尚未合入|未合入/.test(message)) return { kind: "skip", reason: "unmerged", detail: message };
    if (/工作区不干净|未提交|未跟踪|游离态/.test(message)) {
      return { kind: "skip", reason: "dirty_worktree", detail: message };
    }
    return { kind: "skip", reason: "unknown_target", detail: message };
  }
}

async function inspectTarget(context: CleanupContext): Promise<WorktreeTarget | BranchOnlyTarget | SkipTarget> {
  const { ticket, workspaceId } = context;
  const runsForTicket = context.activeRuns.filter((run) => run.ticketId === ticket.ticketId);
  if (runsForTicket.length > 0) {
    return {
      kind: "skip",
      reason: "running",
      detail: runsForTicket.map((run) => run.agentId).join("、"),
    };
  }
  const busy = context.activeAgents.find((entry) => {
    const agent = entry.agent;
    if (workspaceId === undefined || agent.workspaceId !== workspaceId) return false;
    if (agent.archivedAt !== undefined && agent.archivedAt !== null) return false;
    return isAgentBusy(agent);
  });
  if (busy !== undefined) {
    return {
      kind: "skip",
      reason: isWaitingPermission(busy.agent) ? "waiting_permission" : "resource_busy",
      detail: `${busy.agent.id}（${busy.agent.status}）`,
    };
  }
  const targetBaseBranch = context.baseBranch ?? ticket.baseBranch;
  if (targetBaseBranch === undefined) {
    return { kind: "skip", reason: "unknown_target", detail: "缺少记录的基线分支" };
  }
  if (context.directory === undefined) {
    return inspectBranchOnly(ticket, targetBaseBranch);
  }
  try {
    const inspection = await inspectWorktreeForCleanup(context.directory, targetBaseBranch);
    return {
      kind: "worktree",
      branch: inspection.branch,
      directory: context.directory,
      baseBranch: targetBaseBranch,
      commonRepoDir: inspection.commonRepoDir,
    };
  } catch (error) {
    const message = errorMessage(error);
    if (/ENOENT|no such file|not exist|不存在/i.test(message)) {
      return inspectBranchOnly(ticket, targetBaseBranch);
    }
    if (/尚未合入|未合入/.test(message)) return { kind: "skip", reason: "unmerged", detail: message };
    if (/工作区不干净|未提交|未跟踪|游离态/.test(message)) {
      return { kind: "skip", reason: "dirty_worktree", detail: message };
    }
    return { kind: "skip", reason: "unknown_target", detail: message };
  }
}

async function inspectShared(
  deps: ManualCleanupDependencies,
  context: CleanupContext,
): Promise<{ sessions: TicketSession[]; skip?: { reason: CleanupSkipReason; detail: string | null } }> {
  const { ticket, activeRuns } = context;
  const runsForTicket = activeRuns.filter((run) => run.ticketId === ticket.ticketId);
  if (runsForTicket.length > 0) {
    return {
      sessions: [],
      skip: { reason: "running", detail: runsForTicket.map((run) => run.agentId).join("、") },
    };
  }
  const sessions: TicketSession[] = [];
  const worktreeId = worktreeWorkspaceId(ticket);
  for (const session of Object.values(ticket.sessions)) {
    if (session.workspaceId === undefined) continue;
    if (worktreeId !== undefined && session.workspaceId === worktreeId) continue;
    const refreshed = await deps.paseo.agents.ref(session.agentId).refresh();
    if (!refreshed) {
      return {
        sessions: [],
        skip: { reason: "unknown_target", detail: `无法核验子会话 ${session.agentId}` },
      };
    }
    const agent = refreshed.agent;
    if (agent.archivedAt !== undefined && agent.archivedAt !== null) continue;
    if (agent.workspaceId === worktreeId && worktreeId !== undefined) continue;
    if (isAgentBusy(agent)) {
      return {
        sessions: [],
        skip: {
          reason: isWaitingPermission(agent) ? "waiting_permission" : "running",
          detail: `${agent.id}（${agent.status}）`,
        },
      };
    }
    try {
      assertSessionCleanupSafe(ticket.ticketId, ticket.parentAgentId ?? "", session, {
        id: agent.id,
        ...(agent.workspaceId !== null ? { workspaceId: agent.workspaceId } : {}),
        status: agent.status,
        labels: agent.labels,
      });
    } catch (error) {
      return { sessions: [], skip: { reason: "unknown_target", detail: errorMessage(error) } };
    }
    sessions.push(session);
  }
  return { sessions };
}

function ticketMode(ticket: TicketRecord): CleanupTicketPreview["mode"] {
  if (ticket.cleanedAt !== undefined) return "metadata";
  if (isWorktreeTicket(ticket)) return "worktree";
  return "shared";
}

function hasSharedSessions(ticket: TicketRecord): boolean {
  const worktreeId = worktreeWorkspaceId(ticket);
  return Object.values(ticket.sessions).some(
    (session) => session.workspaceId !== undefined && session.workspaceId !== worktreeId,
  );
}

export async function buildCleanupPreview(
  deps: ManualCleanupDependencies,
  ticket: TicketRecord,
): Promise<CleanupTicketPreview> {
  const context = await loadActiveContext(deps, ticket);
  const mode = ticketMode(ticket);
  const preview = previewBase(ticket, mode);
  preview.branch = context.branch ?? ticket.branchName ?? null;
  preview.baseBranch = context.baseBranch ?? ticket.baseBranch ?? null;
  preview.directory = context.directory ?? null;
  preview.workspaceId = ticket.workspaceId ?? ticket.cleanupWorkspaceId ?? null;

  const batchSkip = batchOnlySkip(ticket);
  if (batchSkip !== undefined) {
    preview.batchSkipReason = batchSkip;
    preview.batchSkipDetail = null;
  }
  if (ticket.cleanedAt !== undefined) {
    const fusion =
      deps.fusionService !== undefined ? await deps.fusionService.getTicket(ticket.ticketId) : undefined;
    preview.removable = fusion !== undefined;
    if (!preview.removable) {
      preview.skipReason = "unknown_target";
      preview.skipDetail = "协作记录已不存在";
    }
    return preview;
  }
  if (mode === "shared") {
    const shared = await inspectShared(deps, context);
    if (shared.skip !== undefined) {
      preview.skipReason = shared.skip.reason;
      preview.skipDetail = shared.skip.detail;
      return preview;
    }
    const runsForTicket = context.activeRuns.filter((run) => run.ticketId === ticket.ticketId);
    if (runsForTicket.length > 0) {
      preview.skipReason = "running";
      preview.skipDetail = runsForTicket.map((run) => run.agentId).join("、");
      return preview;
    }
    preview.removable = true;
    return preview;
  }
  if (hasSharedSessions(ticket)) {
    const shared = await inspectShared(deps, context);
    if (shared.skip !== undefined) {
      preview.skipReason = shared.skip.reason;
      preview.skipDetail = shared.skip.detail;
      return preview;
    }
  }
  const inspected = await inspectTarget(context);
  if (inspected.kind === "skip") {
    preview.skipReason = inspected.reason;
    preview.skipDetail = inspected.detail;
    return preview;
  }
  preview.branch = inspected.branch;
  preview.baseBranch = inspected.baseBranch;
  if (inspected.kind === "worktree") preview.directory = inspected.directory;
  preview.removable = true;
  return preview;
}

export async function buildCleanupPlan(
  deps: ManualCleanupDependencies,
  leadAgentId: string,
): Promise<CleanupPlan> {
  const tickets = (await deps.stateStore.listTickets())
    .filter((ticket) => ticket.parentAgentId === leadAgentId)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const previews: CleanupTicketPreview[] = [];
  for (const ticket of tickets) previews.push(await buildCleanupPreview(deps, ticket));
  return { generatedAt: new Date().toISOString(), tickets: previews };
}

async function remainingResources(
  deps: ManualCleanupDependencies,
  ticket: TicketRecord,
): Promise<string[]> {
  const remaining: string[] = [];
  if (ticket.cleanedAt === undefined && isWorktreeTicket(ticket)) {
    const workspaceId = ticket.workspaceId ?? ticket.cleanupWorkspaceId;
    if (workspaceId !== undefined) {
      const exists = deps.workspaceExists
        ? await deps.workspaceExists(workspaceId)
        : await workspaceStillExists(deps.paseo, workspaceId);
      if (exists) remaining.push(`工作区 ${workspaceId}`);
    }
    if (ticket.branchName !== undefined && ticket.cleanupRepoDir !== undefined) {
      if (await branchExists(ticket.cleanupRepoDir, ticket.branchName)) {
        remaining.push(`分支 ${ticket.branchName}`);
      }
    }
  }
  if (deps.fusionService !== undefined) {
    const record = await deps.fusionService.getTicket(ticket.ticketId);
    if (record !== undefined) remaining.push("协作记录");
  }
  return remaining;
}

async function branchExists(repoDir: string, branch: string): Promise<boolean> {
  const result = await runGit(execCommand, [
    "-C",
    repoDir,
    "show-ref",
    "--verify",
    "--quiet",
    `refs/heads/${branch}`,
  ]);
  return result.ok;
}

async function finishTicket(
  deps: ManualCleanupDependencies,
  ticket: TicketRecord,
  warnings: string[],
): Promise<CleanupResult> {
  const alreadyCleaned = ticket.cleanedAt !== undefined;
  const cleanedTicket = alreadyCleaned ? ticket : await markCleaned(deps.stateStore, ticket.ticketId);
  const fusion = await deleteFusionRecordAfterCleanup({
    fusionService: deps.fusionService,
    ticketId: ticket.ticketId,
  });
  if (fusion.kind === "failed") warnings.push(`协作记录删除失败：${fusion.message}`);
  const remaining = await remainingResources(deps, cleanedTicket);
  return {
    ticketId: ticket.ticketId,
    removed: remaining.length === 0,
    skipReason: null,
    skipDetail: null,
    remaining,
    warnings,
  };
}

async function workspaceStillExists(
  paseo: RouterPaseo,
  workspaceId: string,
): Promise<boolean> {
  try {
    const handle = paseo.workspaces.ref(workspaceId);
    const refreshed = await handle.refresh();
    return refreshed !== null && refreshed.archivingAt === null;
  } catch {
    return false;
  }
}

async function executeWorktreeCleanup(
  deps: ManualCleanupDependencies,
  ticket: TicketRecord,
  context: CleanupContext,
): Promise<CleanupResult> {
  const inspected = await inspectTarget(context);
  if (inspected.kind === "skip") {
    return {
      ticketId: ticket.ticketId,
      removed: false,
      skipReason: inspected.reason,
      skipDetail: inspected.detail,
      remaining: await remainingResources(deps, ticket),
      warnings: [],
    };
  }
  const shared = await inspectShared(deps, context);
  if (shared.skip !== undefined) {
    return {
      ticketId: ticket.ticketId,
      removed: false,
      skipReason: shared.skip.reason,
      skipDetail: shared.skip.detail,
      remaining: await remainingResources(deps, ticket),
      warnings: [],
    };
  }
  const warnings: string[] = [];
  for (const session of shared.sessions) {
    await deps.paseo.agents.ref(session.agentId).archive();
  }
  if (inspected.kind === "branch-only") {
    const branchResult = await deleteMergedBranch(inspected.commonRepoDir, inspected.branch);
    if (!branchResult.deleted && branchResult.warning !== undefined) warnings.push(branchResult.warning);
    if (!branchResult.deleted) {
      return {
        ticketId: ticket.ticketId,
        removed: false,
        skipReason: "resource_busy",
        skipDetail: branchResult.warning ?? `分支 ${inspected.branch} 未删除`,
        remaining: await remainingResources(deps, ticket),
        warnings,
      };
    }
    return finishTicket(deps, ticket, warnings);
  }
  const workspaceId = ticket.workspaceId ?? ticket.cleanupWorkspaceId;
  if (workspaceId === undefined) {
    return {
      ticketId: ticket.ticketId,
      removed: false,
      skipReason: "unknown_target",
      skipDetail: "缺少工作区",
      remaining: await remainingResources(deps, ticket),
      warnings,
    };
  }
  const handle = deps.paseo.workspaces.ref(workspaceId);
  const refreshed = await handle.refresh();
  if (refreshed !== null && refreshed.archivingAt !== null) {
    return {
      ticketId: ticket.ticketId,
      removed: false,
      skipReason: "resource_busy",
      skipDetail: `工作区 ${workspaceId} 正在归档`,
      remaining: await remainingResources(deps, ticket),
      warnings,
    };
  }
  if (refreshed !== null && refreshed.archivingAt === null) {
    const archiveResult = await handle.archive();
    if (archiveResult.error) {
      return {
        ticketId: ticket.ticketId,
        removed: false,
        skipReason: "resource_busy",
        skipDetail: `归档工作区 ${workspaceId} 失败：${archiveResult.error}`,
        remaining: await remainingResources(deps, ticket),
        warnings,
      };
    }
    const entries = await readWorktreeEntries(inspected.commonRepoDir);
    if (findWorktreeByDirectory(entries, inspected.directory) !== undefined) {
      return {
        ticketId: ticket.ticketId,
        removed: false,
        skipReason: "resource_busy",
        skipDetail: `归档后目录仍存在于 worktree 列表：${inspected.directory}`,
        remaining: await remainingResources(deps, ticket),
        warnings,
      };
    }
  }
  const branchResult = await deleteMergedBranch(inspected.commonRepoDir, inspected.branch);
  if (!branchResult.deleted && branchResult.warning !== undefined) warnings.push(branchResult.warning);
  if (!branchResult.deleted) {
    return {
      ticketId: ticket.ticketId,
      removed: false,
      skipReason: "resource_busy",
      skipDetail: branchResult.warning ?? `分支 ${inspected.branch} 未删除`,
      remaining: await remainingResources(deps, ticket),
      warnings,
    };
  }
  return finishTicket(deps, ticket, warnings);
}

async function executeSharedOrMetadataCleanup(
  deps: ManualCleanupDependencies,
  ticket: TicketRecord,
  context: CleanupContext,
): Promise<CleanupResult> {
  const warnings: string[] = [];
  if (ticket.cleanedAt !== undefined) {
    const fusion = await deleteFusionRecordAfterCleanup({
      fusionService: deps.fusionService,
      ticketId: ticket.ticketId,
    });
    if (fusion.kind === "failed") warnings.push(`协作记录删除失败：${fusion.message}`);
    const remaining = await remainingResources(deps, ticket);
    return {
      ticketId: ticket.ticketId,
      removed: remaining.length === 0,
      skipReason: null,
      skipDetail: null,
      remaining,
      warnings,
    };
  }
  const shared = await inspectShared(deps, context);
  if (shared.skip !== undefined) {
    return {
      ticketId: ticket.ticketId,
      removed: false,
      skipReason: shared.skip.reason,
      skipDetail: shared.skip.detail,
      remaining: await remainingResources(deps, ticket),
      warnings,
    };
  }
  for (const session of shared.sessions) {
    await deps.paseo.agents.ref(session.agentId).archive();
  }
  return finishTicket(deps, ticket, warnings);
}

async function executeTicketCleanup(
  deps: ManualCleanupDependencies,
  ticket: TicketRecord,
): Promise<CleanupResult> {
  const context = await loadActiveContext(deps, ticket);
  if (ticket.cleanedAt !== undefined) {
    return executeSharedOrMetadataCleanup(deps, ticket, context);
  }
  if (ticketMode(ticket) === "shared") {
    return executeSharedOrMetadataCleanup(deps, ticket, context);
  }
  return executeWorktreeCleanup(deps, ticket, context);
}

export async function runManualCleanup(
  deps: ManualCleanupDependencies,
  input: { ticketId: string; leadAgentId: string },
): Promise<CleanupResult> {
  return runExclusiveCleanup(deps, async () => {
    await deps.ensureReconciled(deps.paseo);
    const ticket = await deps.stateStore.getTicket(input.ticketId);
    if (ticket === undefined) throw new Error(`工单不存在：${input.ticketId}`);
    if (ticket.parentAgentId !== input.leadAgentId) {
      throw new Error(`仅所属主控可清理工单 ${input.ticketId}`);
    }
    return executeTicketCleanup(deps, ticket);
  });
}

function runExclusiveCleanup<T>(
  deps: ManualCleanupDependencies,
  operation: () => Promise<T>,
): Promise<T> {
  return deps.exclusive(operation);
}

export async function runManualCleanupBatch(
  deps: ManualCleanupDependencies,
  input: { ticketIds: string[]; leadAgentId: string },
): Promise<{ results: CleanupResult[] }> {
  const results: CleanupResult[] = [];
  for (const ticketId of input.ticketIds) {
    try {
      const ticket = await deps.stateStore.getTicket(ticketId);
      if (ticket === undefined) {
        results.push({
          ticketId,
          removed: false,
          skipReason: "unknown_target",
          skipDetail: "工单不存在",
          remaining: [],
          warnings: [],
        });
        continue;
      }
      if (ticket.parentAgentId !== input.leadAgentId) {
        results.push({
          ticketId,
          removed: false,
          skipReason: "unknown_target",
          skipDetail: "仅所属主控可清理",
          remaining: [],
          warnings: [],
        });
        continue;
      }
      if (batchOnlySkip(ticket) !== undefined) {
        results.push({
          ticketId,
          removed: false,
          skipReason: "single_only",
          skipDetail: null,
          remaining: await remainingResources(deps, ticket),
          warnings: [],
        });
        continue;
      }
      results.push(await runExclusiveCleanup(deps, async () => {
        await deps.ensureReconciled(deps.paseo);
        const fresh = await deps.stateStore.getTicket(ticketId);
        if (fresh === undefined) {
          return {
            ticketId,
            removed: false,
            skipReason: "unknown_target" as const,
            skipDetail: "工单不存在",
            remaining: [],
            warnings: [],
          };
        }
        if (fresh.parentAgentId !== input.leadAgentId) {
          return {
            ticketId,
            removed: false,
            skipReason: "unknown_target" as const,
            skipDetail: "仅所属主控可清理",
            remaining: [],
            warnings: [],
          };
        }
        if (batchOnlySkip(fresh) !== undefined) {
          return {
            ticketId,
            removed: false,
            skipReason: "single_only" as const,
            skipDetail: null,
            remaining: await remainingResources(deps, fresh),
            warnings: [],
          };
        }
        return executeTicketCleanup(deps, fresh);
      }));
    } catch (error) {
      results.push({
        ticketId,
        removed: false,
        skipReason: "unknown_target",
        skipDetail: errorMessage(error),
        remaining: [],
        warnings: [],
      });
    }
  }
  return { results };
}

export function cleanupResultMessage(result: CleanupResult): string {
  if (result.removed) return "已清理";
  if (result.skipReason !== null) {
    return result.skipDetail === null
      ? CLEANUP_SKIP_LABELS[result.skipReason]
      : `${CLEANUP_SKIP_LABELS[result.skipReason]}：${result.skipDetail}`;
  }
  if (result.remaining.length > 0) return `剩余资源：${result.remaining.join("、")}`;
  return "清理失败";
}
