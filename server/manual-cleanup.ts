import { execCommand, type AgentToolContext } from "@getpaseo/plugin/server";
import {
  assertBranchMerged,
  assertSessionCleanupSafe,
  cleanWorktreeForForceArchive,
  deleteBranch,
  findWorktreeByDirectory,
  forceRemoveWorktree,
  inspectWorktreeForCleanup,
  inspectWorktreeForForceCleanup,
  readCommonRepoDir,
  readWorktreeEntries,
  runGit,
} from "./cleanup.ts";
import { deleteFusionRecordAfterCleanup, markCleaned } from "./ticket-state.ts";
import type { FusionService } from "./fusion.ts";
import type { RouterStateStore } from "./state-store.ts";
import type { TicketRecord, TicketSession } from "./types.ts";
import {
  type CleanupPlan,
  type CleanupResult,
  type CleanupSkipReason,
  type CleanupTicketPreview,
} from "../shared/cleanup.ts";
import { isZhLocale, resolveAppLocale, type AppLocale } from "../shared/locale.ts";

type RouterPaseo = AgentToolContext["paseo"];

export interface ManualCleanupDependencies {
  stateStore: RouterStateStore;
  fusionService?: FusionService;
  paseo: RouterPaseo;
  ensureReconciled: (paseo: RouterPaseo) => Promise<void>;
  exclusive: <T>(operation: () => Promise<T>) => Promise<T>;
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

function text(locale: AppLocale, zh: string, en: string): string {
  return isZhLocale(locale) ? zh : en;
}

function formatDirtyDetail(raw: string, locale: AppLocale): string {
  const withoutPrefix = raw.replace(/^工作区不干净[，,：:]\s*/, "");
  if (isZhLocale(locale)) return withoutPrefix;
  const statusMatch = withoutPrefix.match(/^存在未提交或未跟踪文件：\n([\s\S]+)$/);
  if (statusMatch !== null) {
    return `Uncommitted or untracked files:\n${statusMatch[1]}`;
  }
  if (/游离态/.test(withoutPrefix)) {
    return "Worktree is in detached HEAD state; confirm before cleaning up";
  }
  return withoutPrefix;
}

function formatUnmergedDetail(raw: string, locale: AppLocale): string {
  if (isZhLocale(locale)) return raw;
  const match = raw.match(/^分支\s+(\S+)\s+尚未合入\s+(\S+)（([\s\S]*)）$/);
  if (match !== null) {
    const reason = match[3].trim();
    return reason.length > 0
      ? `Branch ${match[1]} is not merged into ${match[2]} (${reason})`
      : `Branch ${match[1]} is not merged into ${match[2]}`;
  }
  return raw;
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

export function batchOnlySkip(ticket: TicketRecord): CleanupSkipReason | undefined {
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
  locale: AppLocale,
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
  if (!ticket.cleanedAt && (ticket.workspaceId !== undefined || ticket.cleanupWorkspaceId !== undefined)) {
    const workspaceId = ticket.workspaceId ?? ticket.cleanupWorkspaceId;
    if (workspaceId === undefined) throw new Error(text(locale, "缺少工作区", "Missing workspace"));
    const handle = deps.paseo.workspaces.ref(workspaceId);
    const refreshed = await handle.refresh();
    const candidate = refreshed ? refreshed.workspaceDirectory ?? handle.directory : undefined;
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
  dirty: boolean;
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
  if (ticket.cleanupRepoDir !== undefined) return true;
  return hasImplWorktree(ticket);
}

function worktreeWorkspaceId(ticket: TicketRecord): string | undefined {
  return isWorktreeTicket(ticket) ? (ticket.workspaceId ?? ticket.cleanupWorkspaceId) : undefined;
}

export async function inspectBranchOnly(
  ticket: TicketRecord,
  baseBranch: string,
  force = false,
  locale: AppLocale = "zh-CN",
): Promise<BranchOnlyTarget | SkipTarget> {
  if (!ticket.cleanupPending) {
    return {
      kind: "skip",
      reason: "unknown_target",
      detail: text(locale, "没有可核验的清理进度", "No verifiable cleanup progress"),
    };
  }
  if (ticket.branchName === undefined) {
    return {
      kind: "skip",
      reason: "unknown_target",
      detail: text(locale, "缺少记录的分支名", "Missing recorded branch name"),
    };
  }
  if (baseBranch === ticket.branchName || baseBranch === `refs/heads/${ticket.branchName}`) {
    return {
      kind: "skip",
      reason: "unknown_target",
      detail: text(locale, "不能清理基线分支", "Cannot clean up base branch"),
    };
  }
  if (ticket.cleanupRepoDir === undefined) {
    return {
      kind: "skip",
      reason: "unknown_target",
      detail: text(locale, "缺少可核验的仓库目录", "Missing verifiable repository directory"),
    };
  }
  try {
    if (!force) {
      await assertBranchMerged(ticket.cleanupRepoDir, ticket.branchName, baseBranch);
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
    if (/尚未合入|未合入/.test(message)) {
      return { kind: "skip", reason: "unmerged", detail: formatUnmergedDetail(message, locale) };
    }
    if (/工作区不干净|未提交|未跟踪|游离态/.test(message)) {
      return { kind: "skip", reason: "dirty_worktree", detail: formatDirtyDetail(message, locale) };
    }
    return { kind: "skip", reason: "unknown_target", detail: message };
  }
}

async function inspectTarget(
  context: CleanupContext,
  force: boolean,
  locale: AppLocale,
): Promise<WorktreeTarget | BranchOnlyTarget | SkipTarget> {
  const { ticket, workspaceId } = context;
  const runsForTicket = context.activeRuns.filter((run) => run.ticketId === ticket.ticketId);
  if (runsForTicket.length > 0) {
    return {
      kind: "skip",
      reason: "running",
      detail: runsForTicket.map((run) => run.agentId).join(isZhLocale(locale) ? "、" : ", "),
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
      detail: text(
        locale,
        `${busy.agent.id}（${busy.agent.status}）`,
        `${busy.agent.id} (${busy.agent.status})`,
      ),
    };
  }
  const targetBaseBranch = context.baseBranch ?? ticket.baseBranch;
  if (!targetBaseBranch || targetBaseBranch === "HEAD") {
    return {
      kind: "skip",
      reason: "unknown_target",
      detail: text(locale, "缺少记录的基线分支", "Missing recorded base branch"),
    };
  }
  if (context.directory === undefined) {
    return inspectBranchOnly(ticket, targetBaseBranch, force, locale);
  }
  try {
    const inspection = force
      ? await inspectWorktreeForForceCleanup(context.directory, ticket.branchName)
      : await inspectWorktreeForCleanup(context.directory, targetBaseBranch);
    if (ticket.branchName && ticket.branchName !== inspection.branch) {
      return {
        kind: "skip",
        reason: "unknown_target",
        detail: text(locale, "当前分支与工单记录不符", "Current branch does not match ticket record"),
      };
    }
    if (targetBaseBranch === inspection.branch || targetBaseBranch === `refs/heads/${inspection.branch}`) {
      return {
        kind: "skip",
        reason: "unknown_target",
        detail: text(locale, "不能清理基线分支", "Cannot clean up base branch"),
      };
    }
    return {
      kind: "worktree",
      branch: inspection.branch,
      directory: context.directory,
      baseBranch: targetBaseBranch,
      commonRepoDir: inspection.commonRepoDir,
      dirty: inspection.status !== "",
    };
  } catch (error) {
    const message = errorMessage(error);
    if (/ENOENT|no such file|not exist|不存在/i.test(message)) {
      return inspectBranchOnly(ticket, targetBaseBranch, force, locale);
    }
    if (/尚未合入|未合入/.test(message)) {
      return { kind: "skip", reason: "unmerged", detail: formatUnmergedDetail(message, locale) };
    }
    if (/工作区不干净|未提交|未跟踪|游离态/.test(message)) {
      return { kind: "skip", reason: "dirty_worktree", detail: formatDirtyDetail(message, locale) };
    }
    return { kind: "skip", reason: "unknown_target", detail: message };
  }
}

async function inspectShared(
  deps: ManualCleanupDependencies,
  context: CleanupContext,
  locale: AppLocale,
): Promise<{ sessions: TicketSession[]; skip?: { reason: CleanupSkipReason; detail: string | null } }> {
  const { ticket, activeRuns } = context;
  const runsForTicket = activeRuns.filter((run) => run.ticketId === ticket.ticketId);
  if (runsForTicket.length > 0) {
    return {
      sessions: [],
      skip: {
        reason: "running",
        detail: runsForTicket.map((run) => run.agentId).join(isZhLocale(locale) ? "、" : ", "),
      },
    };
  }
  const sessions: TicketSession[] = [];
  const worktreeId = worktreeWorkspaceId(ticket);
  for (const session of Object.values(ticket.sessions)) {
    if (!session.workspaceId) {
      return {
        sessions: [],
        skip: {
          reason: "unknown_target",
          detail: text(locale, "缺少子会话工作区记录", "Missing session workspace record"),
        },
      };
    }
    if (worktreeId !== undefined && session.workspaceId === worktreeId) continue;
    const refreshed = await deps.paseo.agents.ref(session.agentId).refresh();
    if (!refreshed) {
      return {
        sessions: [],
        skip: {
          reason: "unknown_target",
          detail: text(locale, `无法核验子会话 ${session.agentId}`, `Cannot verify session ${session.agentId}`),
        },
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
          detail: text(locale, `${agent.id}（${agent.status}）`, `${agent.id} (${agent.status})`),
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
  force = false,
  locale: AppLocale = "zh-CN",
): Promise<CleanupTicketPreview> {
  const context = await loadActiveContext(deps, ticket, locale);
  const mode = ticketMode(ticket);
  const preview = previewBase(ticket, mode);
  preview.branch = context.branch ?? ticket.branchName ?? null;
  preview.baseBranch = context.baseBranch ?? ticket.baseBranch ?? null;
  preview.directory = context.directory ?? null;
  preview.workspaceId = ticket.workspaceId ?? ticket.cleanupWorkspaceId ?? null;

  const failed = context.activeAgents.some(({ agent }) =>
    Object.hasOwn(ticket.sessions, agent.id) && (agent.status === "error" || agent.attentionReason === "error"),
  );
  const batchSkip = failed ? "single_only" : batchOnlySkip(ticket);
  if (batchSkip !== undefined) {
    preview.batchSkipReason = batchSkip;
    preview.batchSkipDetail = null;
  }
  if (ticket.cleanedAt !== undefined) {
    const fusion =
      deps.fusionService !== undefined ? await deps.fusionService.getTicket(ticket.ticketId) : undefined;
    preview.removable = fusion !== undefined || ticket.cleanupPending !== undefined;
    if (!preview.removable) {
      preview.skipReason = "unknown_target";
      preview.skipDetail = text(locale, "协作记录已不存在", "Collaboration record no longer exists");
    }
    return preview;
  }
  if (mode === "shared") {
    const shared = await inspectShared(deps, context, locale);
    if (shared.skip !== undefined) {
      preview.skipReason = shared.skip.reason;
      preview.skipDetail = shared.skip.detail;
      return preview;
    }
    const runsForTicket = context.activeRuns.filter((run) => run.ticketId === ticket.ticketId);
    if (runsForTicket.length > 0) {
      preview.skipReason = "running";
      preview.skipDetail = runsForTicket.map((run) => run.agentId).join(isZhLocale(locale) ? "、" : ", ");
      return preview;
    }
    preview.removable = true;
    return preview;
  }
  if (hasSharedSessions(ticket)) {
    const shared = await inspectShared(deps, context, locale);
    if (shared.skip !== undefined) {
      preview.skipReason = shared.skip.reason;
      preview.skipDetail = shared.skip.detail;
      return preview;
    }
  }
  const inspected = await inspectTarget(context, force, locale);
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
  ticketIds: string[],
  locale: AppLocale = "zh-CN",
): Promise<CleanupPlan> {
  const tickets = (await deps.stateStore.listTickets())
    .filter((ticket) => ticket.parentAgentId === leadAgentId && ticketIds.includes(ticket.ticketId))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const previews: CleanupTicketPreview[] = [];
  for (const ticket of tickets) {
    try {
      previews.push(await buildCleanupPreview(deps, ticket, false, locale));
    } catch (error) {
      previews.push({
        ...previewBase(ticket, ticketMode(ticket)),
        skipReason: "unknown_target",
        skipDetail: errorMessage(error),
      });
    }
  }
  return { generatedAt: new Date().toISOString(), tickets: previews };
}

async function remainingResources(
  deps: ManualCleanupDependencies,
  ticket: TicketRecord,
  locale: AppLocale,
): Promise<string[]> {
  const remaining: string[] = [];
  if (ticket.cleanedAt === undefined && isWorktreeTicket(ticket)) {
    const workspaceId = ticket.workspaceId ?? ticket.cleanupWorkspaceId;
    if (workspaceId !== undefined) {
      const exists = await workspaceStillExists(deps.paseo, workspaceId);
      if (exists) remaining.push(text(locale, `工作区 ${workspaceId}`, `Workspace ${workspaceId}`));
    }
    if (ticket.branchName !== undefined && ticket.cleanupRepoDir !== undefined) {
      if (await branchExists(ticket.cleanupRepoDir, ticket.branchName)) {
        remaining.push(text(locale, `分支 ${ticket.branchName}`, `Branch ${ticket.branchName}`));
      }
    }
  }
  if (deps.fusionService !== undefined) {
    const record = await deps.fusionService.getTicket(ticket.ticketId);
    if (record !== undefined) remaining.push(text(locale, "协作记录", "Collaboration record"));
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
  locale: AppLocale,
): Promise<CleanupResult> {
  const cleanedTicket = ticket.cleanedAt ? ticket : await markCleaned(deps.stateStore, ticket.ticketId);
  const fusion = await deleteFusionRecordAfterCleanup({
    fusionService: deps.fusionService,
    ticketId: ticket.ticketId,
  });
  if (fusion.kind === "failed") {
    warnings.push(
      text(
        locale,
        `协作记录删除失败：${fusion.message}`,
        `Failed to delete collaboration record: ${fusion.message}`,
      ),
    );
  }
  const remaining = await remainingResources(deps, cleanedTicket, locale);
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
  force: boolean,
  locale: AppLocale,
): Promise<CleanupResult> {
  const inspected = await inspectTarget(context, force, locale);
  if (inspected.kind === "skip") {
    return {
      ticketId: ticket.ticketId,
      removed: false,
      skipReason: inspected.reason,
      skipDetail: inspected.detail,
      remaining: await remainingResources(deps, ticket, locale),
      warnings: [],
    };
  }
  const shared = await inspectShared(deps, context, locale);
  if (shared.skip !== undefined) {
    return {
      ticketId: ticket.ticketId,
      removed: false,
      skipReason: shared.skip.reason,
      skipDetail: shared.skip.detail,
      remaining: await remainingResources(deps, ticket, locale),
      warnings: [],
    };
  }
  const warnings: string[] = [];
  // 归档后宿主可能不再返回工作区，先保存实际分支及重试所需的仓库路径。
  ticket = await deps.stateStore.update((state) => {
    const current = state.tickets[ticket.ticketId];
    current.branchName = inspected.branch;
    current.cleanupRepoDir = inspected.commonRepoDir;
    return current;
  });
  for (const session of shared.sessions) {
    await deps.paseo.agents.ref(session.agentId).archive();
  }
  if (inspected.kind === "worktree") {
    const failure = await archiveWorkspace(deps, ticket, inspected, force, locale);
    if (failure) return failure;
  }
  if (!force) {
    await assertBranchMerged(inspected.commonRepoDir, inspected.branch, inspected.baseBranch);
  }
  const branchResult = await deleteBranch(inspected.commonRepoDir, inspected.branch, force);
  if (!branchResult.deleted && branchResult.warning !== undefined) warnings.push(branchResult.warning);
  if (!branchResult.deleted) {
    return {
      ticketId: ticket.ticketId,
      removed: false,
      skipReason: "resource_busy",
      skipDetail:
        branchResult.warning ??
        text(locale, `分支 ${inspected.branch} 未删除`, `Branch ${inspected.branch} was not deleted`),
      remaining: await remainingResources(deps, ticket, locale),
      warnings,
    };
  }
  return finishTicket(deps, ticket, warnings, locale);
}

async function archiveWorkspace(
  deps: ManualCleanupDependencies,
  ticket: TicketRecord,
  inspected: WorktreeTarget,
  force: boolean,
  locale: AppLocale,
): Promise<CleanupResult | null> {
  const warnings: string[] = [];
  const workspaceId = ticket.workspaceId ?? ticket.cleanupWorkspaceId;
  if (workspaceId === undefined) {
    return {
      ticketId: ticket.ticketId,
      removed: false,
      skipReason: "unknown_target",
      skipDetail: text(locale, "缺少工作区", "Missing workspace"),
      remaining: await remainingResources(deps, ticket, locale),
      warnings,
    };
  }
  const handle = deps.paseo.workspaces.ref(workspaceId);
  const refreshed = await handle.refresh();
  if (!refreshed || refreshed.archivingAt !== null) {
    return {
      ticketId: ticket.ticketId,
      removed: false,
      skipReason: "resource_busy",
      skipDetail: text(locale, `工作区 ${workspaceId} 正在归档`, `Workspace ${workspaceId} is archiving`),
      remaining: await remainingResources(deps, ticket, locale),
      warnings,
    };
  }
  // 宿主归档可能拒绝脏 worktree；强制模式下先清理独立 worktree 改动再归档。
  if (force && inspected.dirty) {
    await cleanWorktreeForForceArchive(inspected.commonRepoDir, inspected.directory);
  }
  let archiveResult = await handle.archive();
  if (archiveResult.error && force) {
    await forceRemoveWorktree(inspected.commonRepoDir, inspected.directory);
    archiveResult = await handle.archive();
  }
  if (archiveResult.error) {
    return {
      ticketId: ticket.ticketId,
      removed: false,
      skipReason: "resource_busy",
      skipDetail: text(
        locale,
        `归档工作区 ${workspaceId} 失败：${archiveResult.error}`,
        `Failed to archive workspace ${workspaceId}: ${archiveResult.error}`,
      ),
      remaining: await remainingResources(deps, ticket, locale),
      warnings,
    };
  }
  let entries = await readWorktreeEntries(inspected.commonRepoDir);
  if (findWorktreeByDirectory(entries, inspected.directory) !== undefined && force) {
    await forceRemoveWorktree(inspected.commonRepoDir, inspected.directory);
    entries = await readWorktreeEntries(inspected.commonRepoDir);
  }
  if (findWorktreeByDirectory(entries, inspected.directory) !== undefined) {
    return {
      ticketId: ticket.ticketId,
      removed: false,
      skipReason: "resource_busy",
      skipDetail: text(
        locale,
        `归档后目录仍存在于 worktree 列表：${inspected.directory}`,
        `Worktree directory still registered after archive: ${inspected.directory}`,
      ),
      remaining: await remainingResources(deps, ticket, locale),
      warnings,
    };
  }
  return null;
}

async function executeSharedOrMetadataCleanup(
  deps: ManualCleanupDependencies,
  ticket: TicketRecord,
  context: CleanupContext,
  locale: AppLocale,
): Promise<CleanupResult> {
  const warnings: string[] = [];
  if (ticket.cleanedAt) return finishTicket(deps, ticket, warnings, locale);
  const shared = await inspectShared(deps, context, locale);
  if (shared.skip !== undefined) {
    return {
      ticketId: ticket.ticketId,
      removed: false,
      skipReason: shared.skip.reason,
      skipDetail: shared.skip.detail,
      remaining: await remainingResources(deps, ticket, locale),
      warnings,
    };
  }
  for (const session of shared.sessions) {
    await deps.paseo.agents.ref(session.agentId).archive();
  }
  return finishTicket(deps, ticket, warnings, locale);
}

async function executeTicketCleanup(
  deps: ManualCleanupDependencies,
  ticket: TicketRecord,
  force: boolean,
  locale: AppLocale,
): Promise<CleanupResult> {
  const context = await loadActiveContext(deps, ticket, locale);
  if (ticketMode(ticket) !== "worktree") {
    return executeSharedOrMetadataCleanup(deps, ticket, context, locale);
  }
  return executeWorktreeCleanup(deps, ticket, context, force, locale);
}

async function runOne(
  deps: ManualCleanupDependencies,
  leadAgentId: string,
  ticketId: string,
  batch: boolean,
  force: boolean,
  locale: AppLocale,
): Promise<CleanupResult> {
  return deps.exclusive(async () => {
    await deps.ensureReconciled(deps.paseo);
    const ticket = await deps.stateStore.getTicket(ticketId);
    if (!ticket || ticket.parentAgentId !== leadAgentId) {
      throw new Error(text(locale, "无法确认工单归属", "Cannot verify ticket ownership"));
    }
    const preview = await buildCleanupPreview(deps, ticket, force, locale);
    const reason = preview.skipReason ?? (batch ? preview.batchSkipReason : null);
    if (!preview.removable || reason) {
      return {
        ticketId,
        removed: false,
        skipReason: reason,
        skipDetail: preview.skipDetail,
        remaining: ticket.cleanupPending?.remaining ?? [],
        warnings: [],
      };
    }
    const pending: CleanupResult = {
      ticketId,
      removed: false,
      skipReason: "resource_busy",
      skipDetail: text(locale, "清理尚未完成", "Cleanup incomplete"),
      remaining: ticket.cleanupPending?.remaining ?? [
        preview.branch ?? text(locale, "会话与协作记录", "Sessions and collaboration record"),
      ],
      warnings: [],
    };
    await saveCleanupProgress(deps.stateStore, pending);
    let result: CleanupResult;
    try {
      result = await executeTicketCleanup(deps, ticket, force, locale);
    } catch (error) {
      result = { ...pending, skipDetail: errorMessage(error) };
    }
    await saveCleanupProgress(deps.stateStore, result);
    return result;
  });
}

export async function saveCleanupProgress(store: RouterStateStore, result: CleanupResult): Promise<void> {
  await store.update((state) => {
    const ticket = state.tickets[result.ticketId];
    if (result.removed) delete ticket.cleanupPending;
    else ticket.cleanupPending = result;
  });
}

export function runManualCleanup(
  deps: ManualCleanupDependencies,
  input: { ticketId: string; leadAgentId: string; force?: boolean; locale?: string },
): Promise<CleanupResult> {
  return runOne(
    deps,
    input.leadAgentId,
    input.ticketId,
    false,
    input.force === true,
    resolveAppLocale(input.locale, "zh-CN"),
  );
}

export async function runManualCleanupBatch(
  deps: ManualCleanupDependencies,
  input: { ticketIds: string[]; leadAgentId: string; locale?: string },
): Promise<{ results: CleanupResult[] }> {
  const locale = resolveAppLocale(input.locale, "zh-CN");
  const results: CleanupResult[] = [];
  for (const ticketId of new Set(input.ticketIds)) {
    try {
      results.push(await runOne(deps, input.leadAgentId, ticketId, true, false, locale));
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
