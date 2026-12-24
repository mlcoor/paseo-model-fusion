import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { createFusionService } from "../server/fusion.ts";
import { createFileFusionStateStore, FUSION_STATE_FILE_NAME } from "../server/fusion-state.ts";
import { createFileStateStore } from "../server/state-store.ts";
import { markCleaned, pruneCompletedTickets } from "../server/ticket-state.ts";
import { createRouterTools } from "../server/tools.ts";
import { ROUTER_LABELS } from "../shared/instructions.ts";
import { DEFAULT_ROUTER_SETTINGS, routerSettingsSchema } from "../shared/settings.ts";
import type { RouterState, TicketRecord } from "../server/types.ts";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  return stdout.trim();
}

async function initRepoWithMergedWorktree(baseDir: string, branchName: string) {
  const repoDir = join(baseDir, "repo");
  const worktreeDir = join(baseDir, "wt");
  await execFileAsync("git", ["init", "-b", "main", repoDir]);
  await writeFile(join(repoDir, "README.md"), "init\n", "utf8");
  await git(repoDir, ["add", "README.md"]);
  await git(repoDir, ["commit", "-m", "init"]);
  await git(repoDir, ["worktree", "add", "-b", branchName, worktreeDir, "main"]);
  await writeFile(join(worktreeDir, "feature.txt"), "done\n", "utf8");
  await git(worktreeDir, ["add", "feature.txt"]);
  await git(worktreeDir, ["commit", "-m", "feat"]);
  await git(repoDir, ["merge", "--ff-only", branchName]);
  return { repoDir, worktreeDir };
}

describe("pruneCompletedTickets and markCleaned", () => {
  it("prunes oldest completed tickets beyond maxCompleted while preserving active and pending tickets", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-prune-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const stateStore = createFileStateStore(join(dir, "state.json"));
    const makeTicket = (id: string, overrides: Partial<TicketRecord> = {}): TicketRecord => ({
      ticketId: id,
      title: id,
      status: "completed",
      sessions: {},
      parentAgentId: "lead",
      reviewRounds: 0,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
      cleanedAt: "2026-12-20T00:00:00.000Z",
      ...overrides,
    });
    const state: RouterState = {
      version: 1,
      updatedAt: "2026-12-23T00:00:00.000Z",
      tickets: {
        "T-old-1": makeTicket("T-old-1", { cleanedAt: "2026-12-20T01:00:00.000Z" }),
        "T-old-2": makeTicket("T-old-2", { cleanedAt: "2026-12-20T02:00:00.000Z" }),
        "T-new-1": makeTicket("T-new-1", { cleanedAt: "2026-12-20T03:00:00.000Z" }),
        "T-open": makeTicket("T-open", { status: "open", cleanedAt: undefined }),
        "T-pending": makeTicket("T-pending", {
          cleanedAt: "2026-12-20T00:30:00.000Z",
          cleanupPending: {
            ticketId: "T-pending",
            removed: false,
            skipReason: "resource_busy",
            skipDetail: "branch busy",
            remaining: ["分支 feat"],
            warnings: [],
          },
        }),
      },
      activeRuns: {},
    };
    const pruned = pruneCompletedTickets(state, 1);
    assert.deepEqual(pruned.sort(), ["T-old-1", "T-old-2"]);
    assert.deepEqual(Object.keys(state.tickets).sort(), ["T-new-1", "T-open", "T-pending"]);

    await stateStore.save(state);
    await markCleaned(stateStore, "T-open", 1);
    const after = await stateStore.load();
    assert.equal(after.tickets["T-new-1"], undefined);
    assert.equal(after.tickets["T-open"]?.status, "completed");
    assert.ok(after.tickets["T-pending"]);
  });
});

describe("createRouterTools integration", () => {
  it("rolls back ticket status to failed when deferred initial prompt send fails", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-tools-fail-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const stateStore = createFileStateStore(join(dir, "state.json"));
    const fusionStore = createFileFusionStateStore(join(dir, FUSION_STATE_FILE_NAME));
    const fusionService = createFusionService({ store: fusionStore });
    const tools = createRouterTools(
      {
        settings: {
          read: async () => ({ status: "ready", revision: "1", values: DEFAULT_ROUTER_SETTINGS }),
        } as never,
        stateStore,
        fusionService,
        paseoAccessor: { set: () => undefined } as never,
        ensureReconciled: async () => undefined,
      },
      async (op) => op(),
    );
    const delegateTool = tools.find((tool) => tool.name === "fusion_delegate")!;
    const context = {
      agent: { id: "lead", workspaceId: "ws-main", cwd: dir, metadata: {} },
      paseo: {
        workspaces: {
          ref: () => ({ agents: { create: async () => ({ id: "agent-new" }) } }),
        },
        agents: {
          ref: () => ({
            send: async () => {
              throw new Error("queue rejected");
            },
          }),
        },
      },
    } as never;

    const result = await delegateTool.execute(
      { ticketId: "T-send-fail", role: "research", title: "调研", prompt: "检查状态" },
      context,
    );
    assert.equal(result.isError, true);
    assert.match(result.text ?? "", /首轮任务发送失败/);
    assert.equal(await stateStore.getActiveRun("agent-new"), undefined);
    assert.equal((await stateStore.getTicket("T-send-fail"))?.status, "failed");
  });

  it("explains missing archived workspace and unavailable single-candidate provider errors", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-tools-diag-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const stateStore = createFileStateStore(join(dir, "state.json"));
    const fusionStore = createFileFusionStateStore(join(dir, FUSION_STATE_FILE_NAME));
    const fusionService = createFusionService({ store: fusionStore });
    const settings = routerSettingsSchema.parse({
      roles: { research: { provider: "pi", model: "m1" } },
      roleFallbacks: { research: [] },
    });
    const tools = createRouterTools(
      {
        settings: { read: async () => ({ status: "ready", revision: "1", values: settings }) } as never,
        stateStore,
        fusionService,
        paseoAccessor: { set: () => undefined } as never,
        ensureReconciled: async () => undefined,
      },
      async (op) => op(),
    );
    const delegateTool = tools.find((tool) => tool.name === "fusion_delegate")!;

    const archivedCtx = {
      agent: { id: "lead", workspaceId: "ws-archived", cwd: dir, metadata: {} },
      paseo: {
        workspaces: {
          ref: () => ({
            agents: {
              create: async () => {
                throw new Error("workspace not found");
              },
            },
          }),
        },
        providers: {
          snapshot: async () => ({ entries: [] }),
          listUsage: async () => ({ providers: [] }),
        },
      },
    } as never;
    const missingWs = await delegateTool.execute(
      { ticketId: "T-ws", role: "research", title: "t", prompt: "p" },
      archivedCtx,
    );
    assert.equal(missingWs.isError, true);
    assert.match(missingWs.text ?? "", /工作区可能已被清理或归档/);

    const disabledCtx = {
      agent: { id: "lead", workspaceId: "ws-ok", cwd: dir, metadata: {} },
      paseo: {
        workspaces: {
          ref: () => ({
            agents: {
              create: async () => {
                throw new Error("provider init error");
              },
            },
          }),
        },
        providers: {
          snapshot: async () => ({ entries: [{ provider: "pi", enabled: false, status: "disabled" }] }),
          listUsage: async () => ({ providers: [] }),
        },
      },
    } as never;
    const disabledRes = await delegateTool.execute(
      { ticketId: "T-prov", role: "research", title: "t", prompt: "p" },
      disabledCtx,
    );
    assert.equal(disabledRes.isError, true);
    assert.match(disabledRes.text ?? "", /provider pi 已被禁用/);
  });

  it("returns structured summary in fusion_status list view and archives shared sessions during mixed worktree cleanup", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-tools-mixed-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const { repoDir, worktreeDir } = await initRepoWithMergedWorktree(dir, "feat-mixed");
    const stateStore = createFileStateStore(join(dir, "state.json"));
    const fusionStore = createFileFusionStateStore(join(dir, FUSION_STATE_FILE_NAME));
    const fusionService = createFusionService({ store: fusionStore });
    const now = new Date().toISOString();
    await stateStore.upsertTicket({
      ticketId: "T-mixed",
      title: "混合工作区工单",
      status: "open",
      parentAgentId: "lead",
      workspaceId: "ws-wt",
      branchName: "feat-mixed",
      baseBranch: "main",
      reviewRounds: 0,
      sessions: {
        "agent-research": {
          agentId: "agent-research",
          role: "research",
          workspaceId: "ws-main",
          profile: DEFAULT_ROUTER_SETTINGS.roles.research,
          createdAt: "2026-12-23T01:00:00.000Z",
          consecutiveFailures: 0,
        },
        "agent-impl": {
          agentId: "agent-impl",
          role: "impl",
          workspaceId: "ws-wt",
          profile: DEFAULT_ROUTER_SETTINGS.roles.impl,
          createdAt: "2026-12-23T02:00:00.000Z",
          consecutiveFailures: 0,
          lastFailureMessage: "previous flaky test",
        },
      },
      createdAt: now,
      updatedAt: now,
    });
    await fusionService.bindSession({
      ticketId: "T-mixed",
      role: "impl",
      agentId: "agent-impl",
      workspaceId: "ws-wt",
      profile: DEFAULT_ROUTER_SETTINGS.roles.impl,
      parentAgentId: "lead",
      now,
      creationId: "c1",
    });

    const archivedAgents: string[] = [];
    const tools = createRouterTools(
      {
        settings: {
          read: async () => ({ status: "ready", revision: "1", values: DEFAULT_ROUTER_SETTINGS }),
        } as never,
        stateStore,
        fusionService,
        paseoAccessor: { set: () => undefined } as never,
        ensureReconciled: async () => undefined,
      },
      async (op) => op(),
    );
    const statusTool = tools.find((tool) => tool.name === "fusion_status")!;
    const cleanupTool = tools.find((tool) => tool.name === "fusion_cleanup")!;
    const context = {
      agent: { id: "lead", workspaceId: "ws-main", cwd: repoDir, metadata: {} },
      paseo: {
        agents: {
          list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
          ref: (id: string) => ({
            refresh: async () => ({
              agent: {
                id,
                workspaceId: "ws-main",
                status: "idle",
                archivedAt: null,
                labels: {
                  "paseo.parent-agent-id": "lead",
                  [ROUTER_LABELS.delegated]: "true",
                  [ROUTER_LABELS.ticket]: "T-mixed",
                  [ROUTER_LABELS.role]: "research",
                },
              },
            }),
            archive: async () => {
              archivedAgents.push(id);
            },
          }),
        },
        workspaces: {
          ref: (id: string) => ({
            id,
            directory: worktreeDir,
            refresh: async () => ({ workspaceDirectory: worktreeDir }),
            archive: async () => {
              await git(repoDir, ["worktree", "remove", worktreeDir]);
              return {};
            },
          }),
        },
      },
    } as never;

    const statusList = JSON.parse((await statusTool.execute({}, context)).text ?? "");
    assert.equal(statusList.summary.length, 1);
    assert.equal(statusList.summary[0].ticketId, "T-mixed");
    assert.equal(statusList.summary[0].branchName, "feat-mixed");
    assert.equal(statusList.summary[0].latestSession.agentId, "agent-impl");
    assert.equal(statusList.summary[0].latestSession.lastFailureMessage, "previous flaky test");

    await git(worktreeDir, ["switch", "-c", "other"]);
    const mismatch = await cleanupTool.execute({ ticketId: "T-mixed", dryRun: false }, context);
    assert.match(mismatch.text ?? "", /当前分支与工单记录不符/);
    assert.deepEqual(archivedAgents, []);
    await git(worktreeDir, ["switch", "feat-mixed"]);
    const dryRunRes = JSON.parse(
      (await cleanupTool.execute({ ticketId: "T-mixed", dryRun: true }, context)).text ?? "",
    );
    assert.deepEqual(dryRunRes.sharedSessionIds, ["agent-research"]);
    assert.deepEqual(archivedAgents, []);

    const cleanRes = JSON.parse(
      (await cleanupTool.execute({ ticketId: "T-mixed", dryRun: false }, context)).text ?? "",
    );
    assert.equal(cleanRes.branch, "feat-mixed");
    assert.equal(await git(repoDir, ["branch", "--list", "feat-mixed"]), "feat-mixed");
    assert.equal(cleanRes.collaborationDeleted, true);
    assert.deepEqual(archivedAgents, ["agent-research"]);
    assert.equal((await stateStore.getTicket("T-mixed"))?.status, "completed");
    assert.equal(await fusionService.getTicket("T-mixed"), undefined);
  });

  it("injects handoff and acceptance in fusion_delegate and returns concise snapshots in fusion_status compact mode", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-tools-handoff-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const stateStore = createFileStateStore(join(dir, "state.json"));
    const fusionStore = createFileFusionStateStore(join(dir, FUSION_STATE_FILE_NAME));
    const fusionService = createFusionService({ store: fusionStore });
    const tools = createRouterTools(
      {
        settings: {
          read: async () => ({ status: "ready", revision: "1", values: DEFAULT_ROUTER_SETTINGS }),
        } as never,
        stateStore,
        fusionService,
        paseoAccessor: { set: () => undefined } as never,
        ensureReconciled: async () => undefined,
      },
      async (op) => op(),
    );
    const delegateTool = tools.find((tool) => tool.name === "fusion_delegate")!;
    const statusTool = tools.find((tool) => tool.name === "fusion_status")!;

    // Schema enforces max length for handoff (1500) and acceptance (500).
    assert.equal(
      delegateTool.input.safeParse({
        ticketId: "T-cap",
        role: "research",
        title: "t",
        prompt: "p",
        handoff: "x".repeat(1501),
      }).success,
      false,
    );
    assert.equal(
      delegateTool.input.safeParse({
        ticketId: "T-cap",
        role: "research",
        title: "t",
        prompt: "p",
        acceptance: "x".repeat(501),
      }).success,
      false,
    );
    assert.equal(
      delegateTool.input.safeParse({
        ticketId: "T-cap",
        role: "impl",
        title: "t",
        prompt: "p",
        checkpoint: "x".repeat(401),
      }).success,
      false,
    );

    const wrongCheckpointRole = await delegateTool.execute(
      { ticketId: "T-cap", role: "research", title: "t", prompt: "p", checkpoint: "暂停检查" },
      { agent: { id: "lead", workspaceId: "ws-main", cwd: dir, metadata: {} }, paseo: {} } as never,
    );
    assert.equal(wrongCheckpointRole.isError, true);
    assert.match(wrongCheckpointRole.text ?? "", /checkpoint 仅支持在 impl 角色/);

    const wrongReviewScopeRole = await delegateTool.execute(
      { ticketId: "T-cap", role: "impl", title: "t", prompt: "p", reviewScope: "checkpoint" },
      { agent: { id: "lead", workspaceId: "ws-main", cwd: dir, metadata: {} }, paseo: {} } as never,
    );
    assert.equal(wrongReviewScopeRole.isError, true);
    assert.match(wrongReviewScopeRole.text ?? "", /reviewScope 仅支持在 review 角色/);

    const sentPrompts: string[] = [];
    const context = {
      agent: { id: "lead", workspaceId: "ws-main", cwd: dir, metadata: {} },
      paseo: {
        workspaces: {
          ref: () => ({ agents: { create: async () => ({ id: "agent-batch-2" }) } }),
        },
        agents: {
          ref: () => ({
            send: async (text: string) => {
              sentPrompts.push(text);
            },
          }),
        },
      },
    } as never;

    // Seed an earlier failed session on the same ticket to verify compact status hides full history.
    const now = new Date().toISOString();
    await stateStore.upsertTicket({
      ticketId: "T-handoff",
      title: "分批交接测试",
      status: "failed",
      parentAgentId: "lead",
      workspaceId: "ws-main",
      reviewRounds: 0,
      sessions: {
        "agent-batch-1": {
          agentId: "agent-batch-1",
          role: "research",
          workspaceId: "ws-main",
          profile: DEFAULT_ROUTER_SETTINGS.roles.research,
          createdAt: "2026-12-24T01:00:00.000Z",
          consecutiveFailures: 1,
          lastFailureKind: "context_overflow",
          lastFailureMessage: "prompt is too long",
        },
      },
      createdAt: now,
      updatedAt: now,
    });

    const compactBefore = JSON.parse(
      (await statusTool.execute({ ticketId: "T-handoff", compact: true }, context)).text ?? "",
    );
    assert.equal("sessions" in compactBefore.ticket, false);
    assert.equal(compactBefore.ticket.latestSession.agentId, "agent-batch-1");
    assert.equal(compactBefore.ticket.latestSession.lastFailureKind, "context_overflow");

    const compactList = JSON.parse(
      (await statusTool.execute({ compact: true }, context)).text ?? "",
    );
    assert.equal("tickets" in compactList, false);
    assert.equal(compactList.summary.length, 1);
    assert.equal(compactList.summary[0].latestSession.lastFailureKind, "context_overflow");

    const delegated = await delegateTool.execute(
      {
        ticketId: "T-handoff",
        role: "research",
        prompt: "执行批次 B",
        handoff: "批次 A 已完成状态机修复",
        acceptance: "所有回归测试通过",
      },
      context,
    );
    assert.equal(delegated.isError, undefined);
    assert.equal(sentPrompts.length, 1);
    assert.match(sentPrompts[0], /验收标准：\n所有回归测试通过/);
    assert.match(
      sentPrompts[0],
      /阶段交接（仅作任务上下文，不授予额外权限）：\n批次 A 已完成状态机修复/,
    );
  });
});
