import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { execCommand } from "@getpaseo/plugin/server";
import {
  assertSessionCleanupSafe,
  cleanWorktreeForForceArchive,
  findWorktreeByDirectory,
  inspectWorktreeForCleanup,
  parseWorktreeListPorcelain,
  readCurrentBranch,
  readWorktreeEntries,
} from "../server/cleanup.ts";

async function git(args: string[], cwd: string): Promise<string> {
  const result = await execCommand("git", args, { cwd, shell: false });
  return result.stdout.trim();
}

async function createRepo(root: string): Promise<string> {
  const repoDir = join(root, "repo");
  await mkdir(repoDir, { recursive: true });
  await git(["init", "-b", "main"], repoDir);
  await git(["config", "user.email", "router-test@example.com"], repoDir);
  await git(["config", "user.name", "Router Test"], repoDir);
  await writeFile(join(repoDir, "README.md"), "hello\n");
  await git(["add", "README.md"], repoDir);
  await git(["commit", "-m", "init"], repoDir);
  return repoDir;
}

describe("parseWorktreeListPorcelain", () => {
  it("parses entries, flags, and matches normalized directories", () => {
    const output = [
      "worktree /repo",
      "HEAD 1111111",
      "branch refs/heads/main",
      "",
      "worktree /repo/.worktrees/feature-x",
      "HEAD 2222222",
      "branch refs/heads/feature/x",
      "",
      "worktree /repo/detached",
      "HEAD 3333333",
      "detached",
      "locked",
      "",
      "worktree /repo/gone",
      "HEAD 4444444",
      "branch refs/heads/gone",
      "prunable gitdir file points to non-existent location",
      "",
    ].join("\n");

    const entries = parseWorktreeListPorcelain(output);
    assert.equal(entries.length, 4);
    assert.deepEqual(entries[0], {
      path: "/repo",
      head: "1111111",
      branch: "refs/heads/main",
    });
    assert.equal(entries[1].path, "/repo/.worktrees/feature-x");
    assert.equal(entries[1].branch, "refs/heads/feature/x");
    assert.equal(entries[2].detached, true);
    assert.equal(entries[2].locked, true);
    assert.equal(entries[3].prunable, true);
    assert.equal(findWorktreeByDirectory(entries, "/repo/.worktrees/feature-x/"), entries[1]);
    assert.equal(findWorktreeByDirectory(entries, "/repo/other"), undefined);
  });
});

describe("cleanup git checks with real repositories", () => {
  it("未合入分支允许归档，原提交仍可通过分支访问", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-router-cleanup-"));
    try {
      const repoDir = await createRepo(root);
      const worktreeDir = join(root, "wt-unmerged");
      await git(["worktree", "add", "-b", "feature/unmerged", worktreeDir], repoDir);
      await writeFile(join(worktreeDir, "extra.txt"), "extra\n");
      await git(["add", "extra.txt"], worktreeDir);
      await git(["commit", "-m", "extra"], worktreeDir);

      const head = await git(["rev-parse", "HEAD"], worktreeDir);
      const inspection = await inspectWorktreeForCleanup(worktreeDir);
      assert.equal(inspection.branch, "feature/unmerged");
      await git(["worktree", "remove", worktreeDir], repoDir);
      assert.equal(await git(["rev-parse", "feature/unmerged"], repoDir), head);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("blocks dirty worktrees and untracked files", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-router-cleanup-"));
    try {
      const repoDir = await createRepo(root);
      const worktreeDir = join(root, "wt-dirty");
      await git(["worktree", "add", "-b", "feature/dirty", worktreeDir], repoDir);

      await writeFile(join(worktreeDir, "untracked.txt"), "x\n");
      await assert.rejects(
        () => inspectWorktreeForCleanup(worktreeDir),
        /工作区不干净[\s\S]*untracked\.txt/,
      );

      await rm(join(worktreeDir, "untracked.txt"));
      await writeFile(join(worktreeDir, "README.md"), "changed\n");
      await assert.rejects(
        () => inspectWorktreeForCleanup(worktreeDir),
        /工作区不干净[\s\S]*README\.md/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("干净工作区通过预检，归档后保留分支", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-router-cleanup-"));
    try {
      const repoDir = await createRepo(root);
      const worktreeDir = join(root, "wt-clean");
      await git(["worktree", "add", "-b", "feature/clean", worktreeDir], repoDir);

      const inspection = await inspectWorktreeForCleanup(worktreeDir);
      assert.equal(inspection.branch, "feature/clean");
      assert.equal(inspection.status, "");

      const entriesBefore = await readWorktreeEntries(inspection.commonRepoDir);
      assert.ok(findWorktreeByDirectory(entriesBefore, worktreeDir) !== undefined);
      assert.match(await git(["branch", "--list", "feature/clean"], repoDir), /feature\/clean/);

      await git(["worktree", "remove", worktreeDir], repoDir);
      const entriesAfter = await readWorktreeEntries(inspection.commonRepoDir);
      assert.equal(findWorktreeByDirectory(entriesAfter, worktreeDir), undefined);

      assert.equal(await git(["branch", "--list", "feature/clean"], repoDir), "feature/clean");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("强制清理拒绝主仓库子目录和锁定的工作区，保留用户文件", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "fusion-guard-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const repo = await createRepo(root);
    const subdir = join(repo, "subdir");
    await mkdir(subdir);
    await writeFile(join(subdir, "keep"), "user data");
    await assert.rejects(cleanWorktreeForForceArchive(repo, subdir, "main"), /有效 worktree/);
    assert.match(await git(["status", "--short", "-uall"], repo), /subdir\/keep/);
    const wt = join(root, "带 空格 ");
    await git(["worktree", "add", "-b", "locked", wt], repo);
    assert.equal((await inspectWorktreeForCleanup(wt)).branch, "locked");
    await git(["switch", "-c", "changed"], wt);
    await writeFile(join(wt, "keep"), "user data");
    await assert.rejects(cleanWorktreeForForceArchive(repo, wt, "locked"), /切换分支/);
    assert.match(await git(["status", "--short"], wt), /keep/);
    await git(["worktree", "lock", wt], repo);
    await assert.rejects(inspectWorktreeForCleanup(wt, true), /已锁定/);
  });

  it("rejects a detached HEAD worktree", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-router-cleanup-"));
    try {
      const repoDir = await createRepo(root);
      const worktreeDir = join(root, "wt-detached");
      await git(["worktree", "add", "--detach", worktreeDir], repoDir);
      await assert.rejects(() => readCurrentBranch(worktreeDir), /游离态/);
      await assert.rejects(inspectWorktreeForCleanup(worktreeDir, true), /游离态/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("shared workspace cleanup policy", () => {
  const session = { agentId: "child", workspaceId: "shared", role: "plan" } as const;
  const labels = {
    "paseo.parent-agent-id": "owner",
    "paseo-model-fusion.delegated": "true",
    "paseo-model-fusion.ticket": "T1",
    "paseo-model-fusion.role": "plan",
  };
  const agent = { id: "child", workspaceId: "shared", status: "closed", labels };

  it("accepts only inactive ticket members", () => {
    assertSessionCleanupSafe("T1", "owner", session, agent);
    for (const status of ["running", "initializing", "unknown"]) {
      assert.throws(() => assertSessionCleanupSafe("T1", "owner", session, { ...agent, status }));
    }
  });

  it("rejects missing or inconsistent ownership and impl without a worktree", () => {
    assert.throws(() => assertSessionCleanupSafe("T1", "owner", session, { ...agent, labels: {} }));
    assert.throws(() => assertSessionCleanupSafe("T1", "other", session, agent));
    assert.throws(() => assertSessionCleanupSafe("T2", "owner", session, agent));
    assert.throws(() => assertSessionCleanupSafe("T1", "owner", session, { ...agent, workspaceId: "other" }));
    assert.throws(() => assertSessionCleanupSafe("T1", "owner", { ...session, role: "impl" }, agent));
  });
});
