import { ROUTER_LABELS, type TicketSession } from "./types.ts";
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

export interface BranchDeleteResult {
  deleted: boolean;
  warning?: string;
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

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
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

export async function assertBranchMerged(
  directory: string,
  branch: string,
  targetBranch: string,
  runner: GitRunner = execCommand,
): Promise<void> {
  if (targetBranch.startsWith("-")) {
    throw new Error(`非法目标分支 ref：${targetBranch}`);
  }
  const result = await runGit(runner, [
    "-C",
    directory,
    "merge-base",
    "--is-ancestor",
    `refs/heads/${branch}`,
    targetBranch,
  ]);
  if (result.ok) return;
  throw new Error(`分支 ${branch} 尚未合入 ${targetBranch}（${result.message}）`);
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
  const result = await runGit(runner, ["-C", repoDir, "worktree", "list", "--porcelain"]);
  if (!result.ok) throw new Error(`读取 worktree 列表失败：${result.message}`);
  return parseWorktreeListPorcelain(result.stdout);
}

export async function deleteBranch(
  repoDir: string,
  branch: string,
  force: boolean,
  runner: GitRunner = execCommand,
): Promise<BranchDeleteResult> {
  if (force) {
    const exists = await runGit(runner, [
      "-C",
      repoDir,
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]);
    if (!exists.ok) return { deleted: true };
  }
  const flag = force ? "-D" : "-d";
  const result = await runGit(runner, ["-C", repoDir, "branch", flag, "--", branch]);
  if (result.ok) return { deleted: true };
  return { deleted: false, warning: `分支 ${branch} 未删除：${result.message}` };
}

export async function deleteMergedBranch(
  repoDir: string,
  branch: string,
  runner: GitRunner = execCommand,
): Promise<BranchDeleteResult> {
  return deleteBranch(repoDir, branch, false, runner);
}

async function assertIndependentWorktree(
  commonRepoDir: string,
  directory: string,
  runner: GitRunner,
): Promise<void> {
  if (resolve(directory) === resolve(commonRepoDir)) {
    throw new Error(`拒绝回收主仓库根目录：${directory}，仅允许回收独立 worktree`);
  }
  const entries = await readWorktreeEntries(commonRepoDir, runner);
  if (findWorktreeByDirectory(entries, directory) === undefined) {
    throw new Error(`目录不在 worktree 列表中：${directory}`);
  }
}

export async function cleanWorktreeForForceArchive(
  commonRepoDir: string,
  directory: string,
  runner: GitRunner = execCommand,
): Promise<void> {
  await assertIndependentWorktree(commonRepoDir, directory, runner);
  const resetResult = await runGit(runner, ["-C", directory, "reset", "--hard"]);
  if (!resetResult.ok) throw new Error(`重置 worktree 改动失败：${resetResult.message}`);
  const cleanResult = await runGit(runner, ["-C", directory, "clean", "-ffd"]);
  if (!cleanResult.ok) throw new Error(`清理 worktree 未跟踪文件失败：${cleanResult.message}`);
}

export async function forceRemoveWorktree(
  commonRepoDir: string,
  directory: string,
  runner: GitRunner = execCommand,
): Promise<void> {
  if (resolve(directory) === resolve(commonRepoDir)) {
    throw new Error(`拒绝回收主仓库根目录：${directory}，仅允许回收独立 worktree`);
  }
  const entries = await readWorktreeEntries(commonRepoDir, runner);
  if (findWorktreeByDirectory(entries, directory) === undefined) return;
  const first = await runGit(runner, [
    "-C",
    commonRepoDir,
    "worktree",
    "remove",
    "--force",
    "--",
    directory,
  ]);
  if (first.ok) return;
  const retry = await runGit(runner, [
    "-C",
    commonRepoDir,
    "worktree",
    "remove",
    "--force",
    "--force",
    "--",
    directory,
  ]);
  if (!retry.ok) throw new Error(`强制移除 worktree 失败：${retry.message}`);
}

export async function inspectWorktreeForCleanup(
  directory: string,
  targetBranch: string,
  runner: GitRunner = execCommand,
): Promise<CleanupInspection> {
  const commonRepoDir = await readCommonRepoDir(directory, runner);
  if (resolve(directory) === resolve(commonRepoDir)) {
    throw new Error(`拒绝回收主仓库根目录：${directory}，仅允许回收独立 worktree`);
  }
  const branch = await readCurrentBranch(directory, runner);
  await assertBranchMerged(directory, branch, targetBranch, runner);
  const status = await readWorkingTreeStatus(directory, runner);
  if (status !== "") {
    throw new Error(`工作区不干净，存在未提交或未跟踪文件：\n${status}`);
  }
  return { branch, commonRepoDir, status };
}

export async function inspectWorktreeForForceCleanup(
  directory: string,
  fallbackBranch: string | undefined,
  runner: GitRunner = execCommand,
): Promise<CleanupInspection> {
  const commonRepoDir = await readCommonRepoDir(directory, runner);
  if (resolve(directory) === resolve(commonRepoDir)) {
    throw new Error(`拒绝回收主仓库根目录：${directory}，仅允许回收独立 worktree`);
  }
  let branch: string;
  try {
    branch = await readCurrentBranch(directory, runner);
  } catch (error) {
    if (fallbackBranch !== undefined && fallbackBranch.trim() !== "") {
      branch = fallbackBranch.trim();
    } else {
      throw error;
    }
  }
  const status = await readWorkingTreeStatus(directory, runner);
  return { branch, commonRepoDir, status };
}

export function assertSessionCleanupSafe(
  ticketId: string,
  ownerId: string,
  session: Pick<TicketSession, "agentId" | "role" | "workspaceId">,
  agent: { id: string; workspaceId?: string; status: string; labels?: Record<string, string> | null },
) {
  const labels = agent.labels;
  if (session.role === "impl" || !session.workspaceId || agent.workspaceId !== session.workspaceId ||
      agent.id !== session.agentId || agent.id === ownerId || labels?.["paseo.parent-agent-id"] !== ownerId ||
      labels[ROUTER_LABELS.delegated] !== "true" || labels[ROUTER_LABELS.ticket] !== ticketId ||
      labels[ROUTER_LABELS.role] !== session.role) {
    throw new Error(`无法确认工单 ${ticketId} 的共享工作区子会话归属，已停止回收`);
  }
  if (!["closed", "idle", "error"].includes(agent.status)) {
    throw new Error(`子会话 ${agent.id} 状态 ${agent.status}，无法回收`);
  }
}
