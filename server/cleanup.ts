import { ROUTER_LABELS, type TicketRecord, type TicketSession } from "./types.ts";
import { execCommand } from "@getpaseo/plugin/server";
import { basename, dirname, isAbsolute, resolve } from "node:path";

export type GitRunner = typeof execCommand;

export interface WorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
  detached?: boolean;
  bare?: boolean;
  locked?: boolean;
  prunable?: boolean;
}

export interface GitCommandSuccess {
  ok: true;
  stdout: string;
  stderr: string;
}

export interface GitCommandFailure {
  ok: false;
  message: string;
}

export type GitCommandResult = GitCommandSuccess | GitCommandFailure;

export interface CleanupInspection {
  branch: string;
  commonRepoDir: string;
  status: string;
}

function commandErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const detail = error as Error & { stderr?: unknown };
  const stderr = typeof detail.stderr === "string" ? detail.stderr.trim() : "";
  return stderr !== "" ? stderr : error.message;
}

export async function runGit(runner: GitRunner, args: string[]): Promise<GitCommandResult> {
  try {
    const result = await runner("git", args, { shell: false });
    return { ok: true, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return { ok: false, message: commandErrorMessage(error) };
  }
}

export function parseWorktreeListPorcelain(output: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | undefined;

  const flush = (): void => {
    if (current === undefined) return;
    entries.push(current);
    current = undefined;
  };

  const lines = output.includes("\0") ? output.split("\0") : output.split(/\r?\n/);
  for (const line of lines) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      current = { path: line.slice("worktree ".length) };
      continue;
    }
    if (current === undefined) continue;
    if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
      continue;
    }
    if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length);
      continue;
    }
    if (line === "detached") {
      current.detached = true;
      continue;
    }
    if (line === "bare") {
      current.bare = true;
      continue;
    }
    if (line === "locked" || line.startsWith("locked ")) {
      current.locked = true;
      continue;
    }
    if (line === "prunable" || line.startsWith("prunable ")) {
      current.prunable = true;
    }
  }
  flush();
  return entries;
}

export function findWorktreeByDirectory(
  entries: WorktreeEntry[],
  directory: string,
): WorktreeEntry | undefined {
  const target = resolve(directory);
  return entries.find((entry) => resolve(entry.path) === target);
}

export async function readCurrentBranch(
  directory: string,
  runner: GitRunner = execCommand,
): Promise<string> {
  const result = await runGit(runner, ["-C", directory, "rev-parse", "--abbrev-ref", "HEAD"]);
  if (!result.ok) throw new Error(`读取当前分支失败：${result.message}`);
  const branch = result.stdout.trim();
  if (branch === "" || branch === "HEAD") {
    throw new Error("当前工作区处于 HEAD 游离态或无法确定分支，需人工确认后再回收");
  }
  return branch;
}

export async function readWorkingTreeStatus(
  directory: string,
  runner: GitRunner = execCommand,
): Promise<string> {
  const result = await runGit(runner, [
    "-C",
    directory,
    "status",
    "--short",
    "--untracked-files=all",
  ]);
  if (!result.ok) throw new Error(`读取工作区状态失败：${result.message}`);
  return result.stdout.trim();
}

export async function readCommonRepoDir(
  directory: string,
  runner: GitRunner = execCommand,
): Promise<string> {
  const result = await runGit(runner, ["-C", directory, "rev-parse", "--git-common-dir"]);
  if (!result.ok) throw new Error(`解析公共 git 目录失败：${result.message}`);
  const raw = result.stdout.trim();
  if (raw === "") throw new Error("无法解析公共 git 目录");
  const commonDir = isAbsolute(raw) ? raw : resolve(directory, raw);
  return basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
}

export async function readWorktreeEntries(
  repoDir: string,
  runner: GitRunner = execCommand,
): Promise<WorktreeEntry[]> {
  const result = await runGit(runner, ["-C", repoDir, "worktree", "list", "--porcelain", "-z"]);
  if (!result.ok) throw new Error(`读取 worktree 列表失败：${result.message}`);
  return parseWorktreeListPorcelain(result.stdout);
}

function assertIndependentWorktree(
  entries: WorktreeEntry[],
  directory: string,
  expectedBranch: string | undefined,
): void {
  const entry = findWorktreeByDirectory(entries, directory);
  if (!entry || entry.prunable) throw new Error(`目录不在有效 worktree 列表中：${directory}`);
  if (entry === entries[0] || entry.bare) {
    throw new Error(`拒绝回收主仓库根目录：${directory}，仅允许回收独立 worktree`);
  }
  if (entry.locked) throw new Error(`worktree 已锁定：${directory}`);
  if (entry.detached || !entry.branch) throw new Error("当前工作区处于 HEAD 游离态或无法确定分支，需人工确认后再回收");
  if (expectedBranch !== undefined && entry.branch !== `refs/heads/${expectedBranch}`) {
    throw new Error("预检后工作区已切换分支，已停止清理");
  }
}

export async function cleanWorktreeForForceArchive(
  commonRepoDir: string,
  directory: string,
  expectedBranch: string,
  runner: GitRunner = execCommand,
): Promise<void> {
  const entries = await readWorktreeEntries(commonRepoDir, runner);
  assertIndependentWorktree(entries, directory, expectedBranch);
  const resetResult = await runGit(runner, ["-C", directory, "reset", "--hard"]);
  if (!resetResult.ok) throw new Error(`重置 worktree 改动失败：${resetResult.message}`);
  const cleanResult = await runGit(runner, ["-C", directory, "clean", "-ffd"]);
  if (!cleanResult.ok) throw new Error(`清理 worktree 未跟踪文件失败：${cleanResult.message}`);
}

export async function forceRemoveWorktree(
  commonRepoDir: string,
  directory: string,
  expectedBranch: string,
  runner: GitRunner = execCommand,
): Promise<void> {
  if (resolve(directory) === resolve(commonRepoDir)) {
    throw new Error(`拒绝回收主仓库根目录：${directory}，仅允许回收独立 worktree`);
  }
  const entries = await readWorktreeEntries(commonRepoDir, runner);
  if (findWorktreeByDirectory(entries, directory) === undefined) return;
  assertIndependentWorktree(entries, directory, expectedBranch);
  const result = await runGit(runner, ["-C", commonRepoDir, "worktree", "remove", "--force", "--", directory]);
  if (!result.ok) throw new Error(`强制移除 worktree 失败：${result.message}`);
}

export async function inspectWorktreeForReuse(
  directory: string,
  expectedRepoDir: string,
  runner: GitRunner = execCommand,
): Promise<{ branch: string; commonRepoDir: string }> {
  const commonRepoDir = await readCommonRepoDir(directory, runner);
  const callerRepoDir = await readCommonRepoDir(expectedRepoDir, runner);
  if (resolve(commonRepoDir) !== resolve(callerRepoDir)) {
    throw new Error(`工作区 ${directory} 不属于当前仓库，禁止跨仓库复用`);
  }
  const entries = await readWorktreeEntries(commonRepoDir, runner);
  assertIndependentWorktree(entries, directory, undefined);
  const branch = await readCurrentBranch(directory, runner);
  return { branch, commonRepoDir };
}

export function findOtherUncleanedTicketsForWorkspace(
  tickets: readonly TicketRecord[],
  ticketId: string,
  workspaceId: string,
): TicketRecord[] {
  return tickets.filter(
    (other) =>
      other.ticketId !== ticketId &&
      other.cleanedAt === undefined &&
      (other.workspaceId === workspaceId || other.cleanupWorkspaceId === workspaceId),
  );
}

export async function inspectWorktreeForCleanup(
  directory: string,
  force = false,
  runner: GitRunner = execCommand,
): Promise<CleanupInspection> {
  const commonRepoDir = await readCommonRepoDir(directory, runner);
  const entries = await readWorktreeEntries(commonRepoDir, runner);
  assertIndependentWorktree(entries, directory, undefined);
  const branch = await readCurrentBranch(directory, runner);
  const status = await readWorkingTreeStatus(directory, runner);
  if (force !== true && status !== "") {
    throw new Error(`工作区不干净，存在未提交或未跟踪文件：\n${status}`);
  }
  return { branch, commonRepoDir, status };
}

export function assertSessionCleanupSafe(
  ticketId: string,
  ownerId: string,
  session: Pick<TicketSession, "agentId" | "role" | "workspaceId">,
  agent: { id: string; workspaceId?: string; status: string; labels?: Record<string, string> | null },
  allowImpl = false,
) {
  const labels = agent.labels;
  if ((!allowImpl && session.role === "impl") || !session.workspaceId || agent.workspaceId !== session.workspaceId ||
      agent.id !== session.agentId || agent.id === ownerId || labels?.["paseo.parent-agent-id"] !== ownerId ||
      labels[ROUTER_LABELS.delegated] !== "true" || labels[ROUTER_LABELS.ticket] !== ticketId ||
      labels[ROUTER_LABELS.role] !== session.role) {
    throw new Error(`无法确认工单 ${ticketId} 的共享工作区子会话归属，已停止回收`);
  }
  if (!["closed", "idle", "error"].includes(agent.status)) {
    throw new Error(`子会话 ${agent.id} 状态 ${agent.status}，无法回收`);
  }
}
