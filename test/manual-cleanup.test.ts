import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deleteMergedBranch, inspectWorktreeForCleanup } from "../server/cleanup.ts";
import {
  batchOnlySkip,
  inspectBranchOnly,
  runManualCleanup,
  runManualCleanupBatch,
  saveCleanupProgress,
  type ManualCleanupDependencies,
} from "../server/manual-cleanup.ts";
import { createFileStateStore } from "../server/state-store.ts";
import { markCleaned } from "../server/ticket-state.ts";
import type { TicketRecord } from "../server/types.ts";

function ticket(overrides: Partial<TicketRecord> = {}): TicketRecord {
  const now = new Date().toISOString();
  return {
    ticketId: "retry",
    title: "清理",
    parentAgentId: "lead",
    sessions: {},
    createdAt: now,
    updatedAt: now,
    status: "open",
    reviewRounds: 0,
    ...overrides,
  };
}

function initRepo(root: string): { repo: string; git: (...args: string[]) => string } {
  const repo = join(root, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main", repo);
  git("-C", repo, "config", "user.name", "Fusion");
  git("-C", repo, "config", "user.email", "test@example.org");
  git("-C", repo, "commit", "-qm", "init", "--allow-empty");
  return { repo, git };
}

function createHarness(input: {
  store: ReturnType<typeof createFileStateStore>;
  repo: string;
  workspaceId: string;
  worktreeDir: string;
  archiveBehavior?: "remove" | "fail-once-then-remove" | "leave-dir";
}) {
  let archived = false;
  let archiveAttempts = 0;
  const behavior = input.archiveBehavior ?? "remove";

  const paseo = {
    agents: {
      list: async () => ({ entries: [] }),
      ref: () => ({
        refresh: async () => null,
        archive: async () => ({}),
      }),
    },
    workspaces: {
      ref: (id: string) => ({
        directory: input.worktreeDir,
        refresh: async () => {
          if (id !== input.workspaceId || archived) return null;
          return { workspaceDirectory: input.worktreeDir, archivingAt: null };
        },
        archive: async () => {
          archiveAttempts += 1;
          if (behavior === "fail-once-then-remove" && archiveAttempts === 1) {
            return { error: "dirty worktree rejected by host" };
          }
          if (behavior === "remove" && existsSync(input.worktreeDir)) {
            execFileSync("git", ["-C", input.repo, "worktree", "remove", input.worktreeDir], {
              encoding: "utf8",
            });
          }
          archived = true;
          return {};
        },
      }),
    },
  } as unknown as ManualCleanupDependencies["paseo"];

  const deps: ManualCleanupDependencies = {
    stateStore: input.store,
    paseo,
    ensureReconciled: async () => undefined,
    exclusive: (operation) => operation(),
  };

  return { deps, getArchiveAttempts: () => archiveAttempts, isArchived: () => archived };
}

it("失败和挂起仅在批量中跳过", () => {
  assert.equal(batchOnlySkip(ticket()), undefined);
  assert.equal(batchOnlySkip({ ...ticket(), status: "failed" }), "single_only");
  assert.equal(batchOnlySkip({ ...ticket(), status: "suspended" }), "single_only");
});

it("工作区归档后分支占用，重新载入工单仍能校验并清理剩余分支", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "fusion-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { repo, git } = initRepo(root);
  const worktree = join(root, "worktree");
  const blocker = join(root, "blocker");
  git("-C", repo, "worktree", "add", "-q", "-b", "feature", worktree);
  const base = "refs/heads/main";
  const inspection = await inspectWorktreeForCleanup(worktree, base);
  const file = join(root, "state.json");
  const store = createFileStateStore(file);
  const record = ticket({
    cleanupRepoDir: inspection.commonRepoDir,
    branchName: inspection.branch,
    baseBranch: base,
  });
  await store.upsertTicket(record);
  assert.equal((await inspectBranchOnly(record, base)).kind, "skip");
  git("-C", repo, "worktree", "remove", worktree);
  git("-C", repo, "worktree", "add", "-q", blocker, "feature");
  const failed = await deleteMergedBranch(repo, "feature");
  assert.equal(failed.deleted, false);
  const progress = {
    ticketId: record.ticketId,
    removed: false,
    skipReason: "resource_busy" as const,
    skipDetail: failed.warning ?? null,
    remaining: ["分支 feature"],
    warnings: [],
  };
  await saveCleanupProgress(store, progress);
  const reopened = createFileStateStore(file);
  const loaded = await reopened.getTicket(record.ticketId);
  assert.ok(loaded);
  assert.deepEqual(loaded.cleanupPending, progress);
  assert.equal((await inspectBranchOnly(loaded, "feature")).kind, "skip");
  git("-C", repo, "worktree", "remove", blocker);
  await writeFile(join(repo, "user-file"), "keep");
  const target = await inspectBranchOnly(loaded, base);
  assert.equal(target.kind, "branch-only");
  assert.equal((await deleteMergedBranch(target.commonRepoDir, target.branch)).deleted, true);
  await markCleaned(reopened, record.ticketId);
  await saveCleanupProgress(reopened, { ...progress, removed: true, remaining: [] });
  const done = await reopened.getTicket(record.ticketId);
  assert.ok(done?.cleanedAt);
  assert.equal(done.cleanupPending, undefined);
  assert.equal(git("-C", repo, "branch", "--list", "feature"), "");
  assert.match(git("-C", repo, "status", "--short"), /user-file/);
});

describe("single-ticket force cleanup", () => {
  it("blocks dirty worktree in safe mode without duplicate prefix and cleans it with force: true", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "fusion-force-dirty-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { repo, git } = initRepo(root);
    const worktree = join(root, "wt-dirty");
    git("-C", repo, "worktree", "add", "-q", "-b", "dirty-branch", worktree);
    await writeFile(join(worktree, "untracked.ts"), "export const x = 1;\n");
    await writeFile(join(repo, "keep-in-main.txt"), "keep\n");

    const store = createFileStateStore(join(root, "state.json"));
    await store.upsertTicket(
      ticket({
        ticketId: "dirty-ticket",
        workspaceId: "wks-dirty",
        branchName: "dirty-branch",
        baseBranch: "refs/heads/main",
        cleanupRepoDir: repo,
      }),
    );
    const harness = createHarness({
      store,
      repo,
      workspaceId: "wks-dirty",
      worktreeDir: worktree,
    });

    const safeZh = await runManualCleanup(harness.deps, {
      leadAgentId: "lead",
      ticketId: "dirty-ticket",
      locale: "zh-CN",
    });
    assert.equal(safeZh.removed, false);
    assert.equal(safeZh.skipReason, "dirty_worktree");
    assert.ok(safeZh.skipDetail);
    assert.doesNotMatch(safeZh.skipDetail, /^工作区不干净/);
    assert.match(safeZh.skipDetail, /untracked\.ts/);
    assert.equal(existsSync(join(worktree, "untracked.ts")), true);

    const safeEn = await runManualCleanup(harness.deps, {
      leadAgentId: "lead",
      ticketId: "dirty-ticket",
      locale: "en",
    });
    assert.equal(safeEn.skipReason, "dirty_worktree");
    assert.match(safeEn.skipDetail ?? "", /^Uncommitted or untracked files:/);

    const forced = await runManualCleanup(harness.deps, {
      leadAgentId: "lead",
      ticketId: "dirty-ticket",
      force: true,
      locale: "en",
    });
    assert.equal(forced.removed, true);
    assert.equal(harness.isArchived(), true);
    assert.equal(existsSync(worktree), false);
    assert.equal(git("-C", repo, "branch", "--list", "dirty-branch"), "");
    assert.equal(existsSync(join(repo, "keep-in-main.txt")), true);
    assert.ok((await store.getTicket("dirty-ticket"))?.cleanedAt);
  });

  it("blocks unmerged branch in safe mode and force-deletes worktree and branch with force: true", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "fusion-force-unmerged-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { repo, git } = initRepo(root);
    const worktree = join(root, "wt-unmerged");
    git("-C", repo, "worktree", "add", "-q", "-b", "unmerged-branch", worktree);
    await writeFile(join(worktree, "work.txt"), "unmerged commit\n");
    git("-C", worktree, "add", "work.txt");
    git("-C", worktree, "commit", "-qm", "unmerged");

    const store = createFileStateStore(join(root, "state.json"));
    await store.upsertTicket(
      ticket({
        ticketId: "unmerged-ticket",
        workspaceId: "wks-unmerged",
        branchName: "unmerged-branch",
        baseBranch: "refs/heads/main",
        cleanupRepoDir: repo,
      }),
    );
    const harness = createHarness({
      store,
      repo,
      workspaceId: "wks-unmerged",
      worktreeDir: worktree,
    });

    const safeEn = await runManualCleanup(harness.deps, {
      leadAgentId: "lead",
      ticketId: "unmerged-ticket",
      locale: "en",
    });
    assert.equal(safeEn.removed, false);
    assert.equal(safeEn.skipReason, "unmerged");
    assert.match(safeEn.skipDetail ?? "", /not merged into refs\/heads\/main/);

    const batch = await runManualCleanupBatch(harness.deps, {
      leadAgentId: "lead",
      ticketIds: ["unmerged-ticket"],
      locale: "en",
    });
    assert.equal(batch.results[0]?.removed, false);
    assert.equal(batch.results[0]?.skipReason, "unmerged");

    const forced = await runManualCleanup(harness.deps, {
      leadAgentId: "lead",
      ticketId: "unmerged-ticket",
      force: true,
    });
    assert.equal(forced.removed, true);
    assert.equal(existsSync(worktree), false);
    assert.equal(git("-C", repo, "branch", "--list", "unmerged-branch"), "");
  });

  it("handles host archive failure or leftover directory when force: true", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "fusion-force-archive-fallback-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { repo, git } = initRepo(root);

    const wtFailOnce = join(root, "wt-fail-once");
    git("-C", repo, "worktree", "add", "-q", "-b", "branch-fail-once", wtFailOnce);
    await writeFile(join(wtFailOnce, "temp.txt"), "dirty\n");
    const store1 = createFileStateStore(join(root, "state-1.json"));
    await store1.upsertTicket(
      ticket({
        ticketId: "fail-once",
        workspaceId: "wks-1",
        branchName: "branch-fail-once",
        baseBranch: "refs/heads/main",
        cleanupRepoDir: repo,
      }),
    );
    const harness1 = createHarness({
      store: store1,
      repo,
      workspaceId: "wks-1",
      worktreeDir: wtFailOnce,
      archiveBehavior: "fail-once-then-remove",
    });
    const result1 = await runManualCleanup(harness1.deps, {
      leadAgentId: "lead",
      ticketId: "fail-once",
      force: true,
    });
    assert.equal(result1.removed, true);
    assert.equal(harness1.getArchiveAttempts(), 2);
    assert.equal(existsSync(wtFailOnce), false);

    const wtLeftover = join(root, "wt-leftover");
    git("-C", repo, "worktree", "add", "-q", "-b", "branch-leftover", wtLeftover);
    const store2 = createFileStateStore(join(root, "state-2.json"));
    await store2.upsertTicket(
      ticket({
        ticketId: "leftover",
        workspaceId: "wks-2",
        branchName: "branch-leftover",
        baseBranch: "refs/heads/main",
        cleanupRepoDir: repo,
      }),
    );
    const harness2 = createHarness({
      store: store2,
      repo,
      workspaceId: "wks-2",
      worktreeDir: wtLeftover,
      archiveBehavior: "leave-dir",
    });
    const result2 = await runManualCleanup(harness2.deps, {
      leadAgentId: "lead",
      ticketId: "leftover",
      force: true,
    });
    assert.equal(result2.removed, true);
    assert.equal(existsSync(wtLeftover), false);
    assert.equal(git("-C", repo, "branch", "--list", "branch-leftover"), "");
  });

  it("still refuses main repo root, base branch, and active runs under force: true", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "fusion-force-guardrails-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { repo, git } = initRepo(root);
    const store = createFileStateStore(join(root, "state.json"));

    await store.upsertTicket(
      ticket({
        ticketId: "root-ticket",
        workspaceId: "wks-root",
        branchName: "main",
        baseBranch: "refs/heads/main",
        cleanupRepoDir: repo,
      }),
    );
    const rootHarness = createHarness({
      store,
      repo,
      workspaceId: "wks-root",
      worktreeDir: repo,
    });
    const rootResult = await runManualCleanup(rootHarness.deps, {
      leadAgentId: "lead",
      ticketId: "root-ticket",
      force: true,
    });
    assert.equal(rootResult.removed, false);
    assert.equal(rootResult.skipReason, "unknown_target");

    const worktree = join(root, "wt-running");
    git("-C", repo, "worktree", "add", "-q", "-b", "running-branch", worktree);
    const now = new Date().toISOString();
    await store.upsertTicket(
      ticket({
        ticketId: "running-ticket",
        workspaceId: "wks-running",
        branchName: "running-branch",
        baseBranch: "refs/heads/main",
        cleanupRepoDir: repo,
      }),
    );
    await store.update((state) => {
      state.activeRuns["agent-running"] = {
        ticketId: "running-ticket",
        role: "impl",
        agentId: "agent-running",
        workspaceId: "wks-running",
        parentAgentId: "lead",
        startedAt: now,
        lastActivityAt: now,
        consecutiveFailures: 0,
      };
    });
    const runHarness = createHarness({
      store,
      repo,
      workspaceId: "wks-running",
      worktreeDir: worktree,
    });
    const runResult = await runManualCleanup(runHarness.deps, {
      leadAgentId: "lead",
      ticketId: "running-ticket",
      force: true,
    });
    assert.equal(runResult.removed, false);
    assert.equal(runResult.skipReason, "running");
    assert.equal(existsSync(worktree), true);
  });
});
