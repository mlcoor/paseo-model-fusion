import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { deleteMergedBranch, inspectWorktreeForCleanup } from "../server/cleanup.ts";
import { batchOnlySkip, inspectBranchOnly, saveCleanupProgress } from "../server/manual-cleanup.ts";
import { createFileStateStore } from "../server/state-store.ts";
import { markCleaned } from "../server/ticket-state.ts";
import type { TicketRecord } from "../server/types.ts";

function ticket(): TicketRecord {
  const now = new Date().toISOString();
  return { ticketId: "retry", title: "清理", parentAgentId: "lead", sessions: {},
    createdAt: now, updatedAt: now, status: "open", reviewRounds: 0 };
}

it("失败和挂起仅在批量中跳过", () => {
  assert.equal(batchOnlySkip(ticket()), undefined);
  assert.equal(batchOnlySkip({ ...ticket(), status: "failed" }), "single_only");
  assert.equal(batchOnlySkip({ ...ticket(), status: "suspended" }), "single_only");
});

it("工作区归档后分支占用，重新载入工单仍能校验并清理剩余分支", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "fusion-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const worktree = join(root, "worktree");
  const blocker = join(root, "blocker");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main", repo);
  git("-C", repo, "-c", "user.name=Fusion", "-c", "user.email=test@example.org", "commit", "-qm", "init", "--allow-empty");
  git("-C", repo, "worktree", "add", "-q", "-b", "feature", worktree);
  const base = "refs/heads/main";
  const inspection = await inspectWorktreeForCleanup(worktree, base);
  const file = join(root, "state.json");
  const store = createFileStateStore(file);
  const record = { ...ticket(), cleanupRepoDir: inspection.commonRepoDir, branchName: inspection.branch, baseBranch: base };
  await store.upsertTicket(record);
  assert.equal((await inspectBranchOnly(record, base)).kind, "skip");
  git("-C", repo, "worktree", "remove", worktree);
  git("-C", repo, "worktree", "add", "-q", blocker, "feature");
  const failed = await deleteMergedBranch(repo, "feature");
  assert.equal(failed.deleted, false);
  const progress = { ticketId: record.ticketId, removed: false, skipReason: "resource_busy" as const,
    skipDetail: failed.warning ?? null, remaining: ["分支 feature"], warnings: [] };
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
