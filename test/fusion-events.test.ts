import { collaborationReminder, reserveReminder } from "../server/collaboration-watch.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createFileFusionStateStore } from "../server/fusion-state.ts";
import { createFusionService } from "../server/fusion.ts";
import { takeCompletion, reserveEvent, finishDelivery, type CollaborationEvent } from "../server/fusion-events.ts";
import { allowedFusionTool, steerSchema } from "../server/fusion-tools.ts";
import { createRouterTools } from "../server/tools.ts";
import { createFileStateStore } from "../server/state-store.ts";
import { REPORT_LIMITS, ROUTER_LABELS } from "../shared/instructions.ts";
import { DEFAULT_ROUTER_SETTINGS } from "../shared/settings.ts";
import type { RouterRole, TicketRecord, TicketSession } from "../server/types.ts";

async function setup(t: TestContext, role: RouterRole) {
  const dir = await mkdtemp(join(tmpdir(), "fusion-events-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "fusion-state.json");
  const store = createFileFusionStateStore(path);
  const service = createFusionService({ store });
  const now = new Date().toISOString();
  const session: TicketSession = {
    agentId: "child",
    role,
    workspaceId: "ws",
    createdAt: now,
    profile: DEFAULT_ROUTER_SETTINGS.roles[role],
    consecutiveFailures: 0,
  };
  const ticket: TicketRecord = {
    ticketId: "T",
    title: "task",
    parentAgentId: "lead",
    status: "open",
    sessions: { child: session },
    createdAt: now,
    updatedAt: now,
    reviewRounds: 0,
    workspaceId: "ws",
  };
  await service.bindSession({
    ticketId: "T",
    role,
    agentId: "child",
    workspaceId: "ws",
    profile: session.profile,
    parentAgentId: "lead",
    now,
    creationId: "creation",
  });
  const event: CollaborationEvent = {
    ticket,
    session,
    kind: "ask",
    eventId: "ask1",
    now,
    sender: "child",
    mode: "queue",
    text: "private question",
  };
  const send = (change: Partial<CollaborationEvent>) =>
    store.update((state) => reserveEvent(state.tickets.T, { ...event, ...change }));
  const finish = (key: string, submitted = true) =>
    store.update((state) => finishDelivery(state.tickets.T, key, "child", submitted, now));
  return { store, path, send, finish, ticket, session, event };
}

test("one question auto-resolves on steer reply without persisted body", async (t) => {
  const { send, finish, store, path } = await setup(t, "impl");
  const ask = await send({});
  await finish(ask.key);
  assert.equal((await send({})).duplicate, true);
  await assert.rejects(send({ text: "changed" }), /不一致/);
  await assert.rejects(send({ eventId: "another" }), /已有待裁决/);

  const answer = await send({
    kind: "steer",
    sender: "lead",
    text: "private answer",
    eventId: "answer",
  });
  await finish(answer.key);
  const record = await store.getTicket("T");
  assert.equal(record?.pending?.[ask.key]?.state, "resolved");
  assert.equal(record?.wakeups, 1);
  assert.doesNotMatch(await readFile(path, "utf8"), /private/);

  // 结清后可继续发起新的请示。
  const nextAsk = await send({ eventId: "ask2" });
  await finish(nextAsk.key);
  assert.equal((await store.getTicket("T"))?.pending?.[nextAsk.key]?.state, "open");
});

test("failed delivery rolls back wakeup budget and pending ask without freezing ticket", async (t) => {
  const { send, finish, store } = await setup(t, "research");
  const ask = await send({ eventId: "ask-fail" });
  await finish(ask.key, false);
  const afterAskFail = await store.getTicket("T");
  assert.equal(afterAskFail?.wakeups, 0);
  assert.equal(afterAskFail?.pending?.[ask.key], undefined);
  assert.equal(afterAskFail?.deliveries?.[ask.key]?.state, "failed");

  const askRetry = await send({ eventId: "ask-ok" });
  await finish(askRetry.key, true);
  const steerFail = await send({ kind: "steer", sender: "lead", eventId: "reply-fail" });
  await finish(steerFail.key, false);
  assert.equal((await store.getTicket("T"))?.pending?.[askRetry.key]?.state, "open");

  const steerOk = await send({ kind: "steer", sender: "lead", eventId: "reply-ok" });
  await finish(steerOk.key, true);
  assert.equal((await store.getTicket("T"))?.pending?.[askRetry.key]?.state, "resolved");
});

test("concurrent duplicate events share one reservation", async (t) => {
  const { send, finish } = await setup(t, "research");
  const reservations = await Promise.all([send({}), send({})]);
  assert.equal(reservations.filter((r) => !r.duplicate).length, 1);
  await finish(reservations[0].key);
  const retry = await send({});
  assert.equal(retry.duplicate, true);
  assert.equal(retry.state, "submitted");
});

test("review sessions allow collaboration and still enforce binding checks", async (t) => {
  const { send, finish, session, store } = await setup(t, "review");
  const ask = await send({});
  await finish(ask.key);
  const steer = await send({ kind: "steer", sender: "lead", eventId: "reply" });
  await finish(steer.key);
  await assert.rejects(send({ kind: "result", sender: "sibling" }), /绑定/);
  await assert.rejects(send({ kind: "result", session: { ...session, workspaceId: "other" } }), /绑定/);
  await assert.rejects(
    send({ kind: "result", session: { ...session, profile: { ...session.profile, model: "different" } } }),
    /绑定/,
  );
  assert.equal((await send({ kind: "result", eventId: "res" })).state, "recorded");
  await store.update((state) => {
    state.tickets.T.sessionGeneration = 0;
  });
  await assert.rejects(send({ kind: "result", eventId: "res2" }), /绑定/);
});

test("post-review and non-truncated impl sessions accept steer and ask", async (t) => {
  const { send, finish, ticket, session } = await setup(t, "impl");
  const down = { kind: "steer", sender: "lead" } as const;
  const postReview = await send({ ...down, eventId: "g1", ticket: { ...ticket, reviewRounds: 2 } });
  await finish(postReview.key);
  const afterFailure = await send({
    ...down,
    eventId: "g2",
    session: { ...session, consecutiveFailures: 1 },
  });
  await finish(afterFailure.key);
  const askPostReview = await send({ eventId: "a1", ticket: { ...ticket, reviewRounds: 2 } });
  await finish(askPostReview.key);
  const reply = await send({ ...down, eventId: "r1", ticket: { ...ticket, reviewRounds: 2 } });
  await finish(reply.key);
  await assert.rejects(
    send({ ...down, eventId: "bad-ws", ticket: { ...ticket, workspaceId: "ws-other" } }),
    /工作区与工单不一致/,
  );
});

test("objections are not blocked by per-ticket wakeup cap and guidance cannot interrupt", async (t) => {
  const { send, finish, store } = await setup(t, "research");
  for (let i = 0; i < 12; i++) {
    const r = await send({ eventId: String(i), kind: "objection" });
    await finish(r.key);
  }
  assert.equal((await store.getTicket("T"))?.wakeups, 12);
  const askAfter = await send({ eventId: "ask-after-12" });
  await finish(askAfter.key);
  assert.equal((await store.getTicket("T"))?.wakeups, 13);
  const input = { agentId: "child", text: "question" };
  assert.equal(steerSchema.parse(input).mode, "steer");
  assert.equal(steerSchema.safeParse({ ...input, mode: "interrupt" }).success, false);
});

test("delegated agents only receive upward collaboration tools and lead receives orchestration tools", () => {
  const names = ["fusion_delegate", "fusion_report", "fusion_ask_lead", "fusion_steer", "fusion_status", "fusion_cleanup"];
  assert.deepEqual(names.filter((n) => allowedFusionTool(n, true, true)), ["fusion_report", "fusion_ask_lead"]);
  assert.deepEqual(names.filter((n) => allowedFusionTool(n, true, false)), ["fusion_report", "fusion_ask_lead"]);
  assert.deepEqual(names.filter((n) => allowedFusionTool(n, false, false)), [
    "fusion_delegate",
    "fusion_steer",
    "fusion_status",
    "fusion_cleanup",
  ]);
});

test("waiting for a decision suppresses success and replayed end events stay silent", async (t) => {
  const { store, send, finish } = await setup(t, "research");
  await finish((await send({})).key);
  const complete = (turn: string) => store.update((s) => takeCompletion(s.tickets.T, "child", turn));
  assert.equal(await complete("first"), false);
  assert.equal(await complete("first"), false);
  assert.equal(await complete("second"), true);
  assert.equal(await complete("second"), false);
});

test("in-turn steer clears checkpoint/ask notice and mid-turn objection still forwards final completion", async (t) => {
  const { store, send, finish } = await setup(t, "impl");
  // Same-turn steer resolves checkpoint before turn end: completion must still forward.
  const cp = await send({ kind: "checkpoint", eventId: "cp-1" });
  await finish(cp.key);
  const steer = await send({ kind: "steer", sender: "lead", eventId: "steer-1", mode: "steer" });
  await finish(steer.key);
  assert.equal(
    await store.update((s) => takeCompletion(s.tickets.T, "child", "turn-same-0")),
    true,
  );

  // Mid-turn objection without fusion_report(result): final reply must still forward.
  const obj = await send({ kind: "objection", eventId: "obj-1" });
  await finish(obj.key);
  assert.equal(
    await store.update((s) => takeCompletion(s.tickets.T, "child", "turn-obj-1")),
    true,
  );
});

async function setupTools(
  t: TestContext,
  options: { sendFails?: boolean; guidanceOff?: boolean; rejectSteer?: boolean } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "fusion-tools-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateStore = createFileStateStore(join(dir, "state.json"));
  const fusionStore = createFileFusionStateStore(join(dir, "fusion-state.json"));
  const fusionService = createFusionService({ store: fusionStore });
  const now = new Date().toISOString();
  const profile = DEFAULT_ROUTER_SETTINGS.roles.impl;
  const ticket: TicketRecord = {
    ticketId: "T",
    title: "task",
    parentAgentId: "lead",
    status: "running",
    sessions: {
      child: {
        agentId: "child",
        role: "impl",
        workspaceId: "ws",
        profile,
        createdAt: now,
        consecutiveFailures: 0,
      },
    },
    createdAt: now,
    updatedAt: now,
    reviewRounds: 0,
    workspaceId: "ws",
  };
  await stateStore.upsertTicket(ticket);
  await stateStore.setActiveRun({
    ticketId: "T",
    role: "impl",
    agentId: "child",
    workspaceId: "ws",
    parentAgentId: "lead",
    startedAt: now,
    lastActivityAt: now,
    consecutiveFailures: 0,
  });
  await fusionService.bindSession({
    ticketId: "T",
    role: "impl",
    agentId: "child",
    workspaceId: "ws",
    profile,
    parentAgentId: "lead",
    now,
    creationId: "child",
  });
  const settingsValues = options.guidanceOff
    ? { ...DEFAULT_ROUTER_SETTINGS, autoInstructions: false }
    : DEFAULT_ROUTER_SETTINGS;
  const deps = {
    settings: { read: async () => ({ status: "ready", revision: "1", values: settingsValues }) },
    stateStore,
    fusionService,
    paseoAccessor: { set: () => undefined },
    ensureReconciled: async () => undefined,
  } as never;
  const sentMessages: Array<{ target: string; body: string; activeTurnBehavior?: string }> = [];
  const tools = createRouterTools(deps, async (operation) => operation());
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const reportTool = byName.get("fusion_report")!;
  const askTool = byName.get("fusion_ask_lead")!;
  const steerTool = byName.get("fusion_steer")!;
  const statusTool = byName.get("fusion_status")!;
  const cleanupTool = byName.get("fusion_cleanup")!;
  const delegateTool = byName.get("fusion_delegate")!;
  let createdCount = 0;
  const paseo = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({
          agent:
            id === "lead"
              ? {
                  id: "lead",
                  archivedAt: null,
                  workspaceId: "ws-lead",
                  status: "idle",
                  labels: {},
                  metadata: {},
                  provider: profile.provider,
                  model: profile.model,
                }
              : {
                  id,
                  archivedAt: null,
                  workspaceId: "ws",
                  status: "running",
                  labels: { "paseo.parent-agent-id": "lead" },
                  metadata: {
                    [ROUTER_LABELS.ticket]: "T",
                    [ROUTER_LABELS.role]: "impl",
                    [ROUTER_LABELS.delegated]: "true",
                  },
                  provider: profile.provider,
                  model: profile.model,
                },
        }),
        archive: async () => undefined,
        send: async (body: string, sendOptions?: { activeTurnBehavior?: string }) => {
          if (options.sendFails) throw new Error("host unreachable");
          if (options.rejectSteer && sendOptions?.activeTurnBehavior === "steer") {
            throw new Error("Update the Paseo host to steer a running turn.");
          }
          sentMessages.push({
            target: id,
            body,
            ...(sendOptions?.activeTurnBehavior !== undefined
              ? { activeTurnBehavior: sendOptions.activeTurnBehavior }
              : {}),
          });
        },
      }),
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
    },
    workspaces: {
      ref: (workspaceId: string) => ({
        id: workspaceId,
        directory: dir,
        agents: {
          create: async () => ({ id: `created-${++createdCount}` }),
        },
      }),
    },
  };
  const childContext = {
    agent: {
      id: "child",
      parentAgentId: "lead",
      workspaceId: "ws",
      metadata: {
        [ROUTER_LABELS.ticket]: "T",
        [ROUTER_LABELS.role]: "impl",
        [ROUTER_LABELS.delegated]: "true",
      },
    },
    paseo,
  } as never;
  const leadContext = {
    agent: {
      id: "lead",
      parentAgentId: null,
      workspaceId: "ws-lead",
      cwd: dir,
      metadata: {},
    },
    paseo,
  } as never;
  return {
    deps,
    stateStore,
    fusionService,
    reportTool,
    askTool,
    steerTool,
    statusTool,
    cleanupTool,
    delegateTool,
    childContext,
    leadContext,
    sentMessages,
  };
}

test("fusion_report accepts the report limit and rejects one character more without requiring eventId", async (t) => {
  const { reportTool } = await setupTools(t);
  assert.equal(
    reportTool.input.safeParse({
      kind: "result",
      summary: "a".repeat(REPORT_LIMITS.maxChars),
    }).success,
    true,
  );
  assert.equal(
    reportTool.input.safeParse({
      kind: "result",
      summary: "a".repeat(REPORT_LIMITS.maxChars + 1),
    }).success,
    false,
  );
});

test("multiple fusion_report results keep the beginning and append a truncation marker", async (t) => {
  const { reportTool, childContext, fusionService } = await setupTools(t);
  await reportTool.execute(
    { kind: "result", summary: `开头结论 ${"x".repeat(3000)}` },
    childContext,
  );
  await reportTool.execute(
    { kind: "result", summary: `第二段 ${"y".repeat(2000)}` },
    childContext,
  );
  const stored = fusionService.reports.get("child") ?? "";
  assert.ok(stored.startsWith("开头结论 "));
  assert.match(stored, /\[已截断，请用 get_agent_activity 查看完整输出\]$/);
  assert.ok(stored.length <= REPORT_LIMITS.maxChars + 1000);
});

test("fusion_steer resolves pending ask automatically without ticketId or eventId and status list includes summary", async (t) => {
  const { askTool, steerTool, statusTool, childContext, leadContext } = await setupTools(t);
  const askRes = await askTool.execute({ question: "是否改接口？" }, childContext);
  assert.equal(askRes.isError, undefined);

  const listBefore = JSON.parse((await statusTool.execute({}, leadContext)).text ?? "");
  assert.equal(listBefore.collaboration.T.openPendingCount, 1);
  assert.deepEqual(listBefore.collaboration.T.pendingAgentIds, ["child"]);

  const steerRes = await steerTool.execute(
    steerSchema.parse({ agentId: "child", text: "保持原接口" }),
    leadContext,
  );
  assert.equal(steerRes.isError, undefined);
  assert.equal(JSON.parse(steerRes.text ?? "").mode, "steer");

  const listAfter = JSON.parse((await statusTool.execute({}, leadContext)).text ?? "");
  assert.equal(listAfter.collaboration.T.openPendingCount, 0);
});

test("fusion_steer defaults to steer on running turns, honors explicit queue, and falls back to queue on older hosts", async (t) => {
  const running = await setupTools(t);
  const defaultRes = await running.steerTool.execute(
    steerSchema.parse({ agentId: "child", text: "立即纠偏" }),
    running.leadContext,
  );
  assert.equal(defaultRes.isError, undefined);
  assert.equal(JSON.parse(defaultRes.text ?? "").mode, "steer");
  assert.equal(running.sentMessages.at(-1)?.activeTurnBehavior, "steer");

  const queuedRes = await running.steerTool.execute(
    steerSchema.parse({ agentId: "child", text: "本轮结束后补充测试", mode: "queue" }),
    running.leadContext,
  );
  assert.equal(queuedRes.isError, undefined);
  assert.equal(JSON.parse(queuedRes.text ?? "").mode, "queue");
  assert.equal(running.sentMessages.at(-1)?.activeTurnBehavior, "queue");

  const legacyHost = await setupTools(t, { rejectSteer: true });
  const fallbackRes = await legacyHost.steerTool.execute(
    steerSchema.parse({ agentId: "child", text: "旧宿主自动降级" }),
    legacyHost.leadContext,
  );
  assert.equal(fallbackRes.isError, undefined);
  assert.equal(JSON.parse(fallbackRes.text ?? "").mode, "queue");
  assert.equal(legacyHost.sentMessages.at(-1)?.activeTurnBehavior, "queue");
});

test("fusion_steer enforces guidance off unless manual: true and returns error on send failure", async (t) => {
  const { steerTool, leadContext } = await setupTools(t, { guidanceOff: true });
  const rejected = await steerTool.execute({ agentId: "child", text: "继续" }, leadContext);
  assert.equal(rejected.isError, true);
  assert.match(rejected.text ?? "", /manual: true/);

  const allowed = await steerTool.execute({ agentId: "child", text: "继续", manual: true }, leadContext);
  assert.equal(allowed.isError, undefined);

  const failing = await setupTools(t, { sendFails: true });
  await failing.stateStore.deleteActiveRun("child");
  await failing.stateStore.update((state) => {
    state.tickets.T.status = "open";
  });
  const idlePaseo = (failing.leadContext as { paseo: { agents: { ref: (id: string) => unknown } } }).paseo;
  const origRef = idlePaseo.agents.ref;
  idlePaseo.agents.ref = (id: string) => {
    const handle = origRef(id) as { refresh: () => Promise<{ agent: Record<string, unknown> }> };
    return {
      ...handle,
      refresh: async () => {
        const res = await handle.refresh();
        return { agent: { ...res.agent, status: "idle" } };
      },
    };
  };
  const failed = await failing.steerTool.execute({ agentId: "child", text: "重试" }, failing.leadContext);
  assert.equal(failed.isError, true);
  assert.match(failed.text ?? "", /host unreachable/);
  assert.equal(await failing.stateStore.getActiveRun("child"), undefined);
  assert.equal((await failing.stateStore.getTicket("T"))?.status, "open");
});

test("fusion_cleanup 无需目标分支，独立工作区仍需通过 Git 检查", async (t) => {
  const { cleanupTool, stateStore, leadContext } = await setupTools(t);
  await stateStore.deleteActiveRun("child");
  const invalidWorkspace = await cleanupTool.execute({ ticketId: "T", dryRun: true }, leadContext);
  assert.equal(invalidWorkspace.isError, true);
  assert.match(invalidWorkspace.text ?? "", /解析公共 git 目录失败/);

  await stateStore.upsertTicket({
    ticketId: "T-shared",
    title: "shared",
    parentAgentId: "lead",
    status: "open",
    sessions: {},
    reviewRounds: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const sharedOk = await cleanupTool.execute({ ticketId: "T-shared", dryRun: true }, leadContext);
  assert.equal(sharedOk.isError, undefined);
  assert.equal(JSON.parse(sharedOk.text ?? "").sessionsOnly, true);
});

test("fusion_delegate permits repeated reviews without review cap or reReviewReason", async (t) => {
  const { delegateTool, stateStore, leadContext } = await setupTools(t);
  await stateStore.deleteActiveRun("child");
  await stateStore.update((state) => {
    state.tickets.T.reviewRounds = 5;
  });
  const res = await delegateTool.execute(
    { ticketId: "T", role: "review", prompt: "再次核查边界条件" },
    leadContext,
  );
  assert.equal(res.isError, undefined);
  assert.equal((await stateStore.getTicket("T"))?.reviewRounds, 6);
});

test("legacy counters and frozen fields are discarded on the next update", async (t) => {
  const { path, send, finish } = await setup(t, "impl");
  const old = JSON.parse(await readFile(path, "utf8"));
  old.tickets.T.implReuses = 2;
  old.tickets.T.frozen = { reason: "old", at: new Date().toISOString() };
  old.tickets.T.sessions.child.reuseCount = 2;
  await writeFile(path, JSON.stringify(old));
  await finish((await send({ kind: "steer", sender: "lead" })).key);
  assert.doesNotMatch(await readFile(path, "utf8"), /reuseCount|implReuses|frozen/);
});

test("watchdog claims overdue asks once and stops reminding after steer resolves them", async (t) => {
  const { ticket, store, send, finish, path, event } = await setup(t, "impl");
  const settings = DEFAULT_ROUTER_SETTINGS.watchdog;
  const now = Date.parse(event.now);
  const timeout = settings.silenceTimeoutMinutes * 60_000;
  const ask = await send({});
  await finish(ask.key);
  const snapshot = (await store.getTicket("T"))!;
  assert.equal(collaborationReminder(snapshot, ticket, settings, now + timeout - 1), undefined);
  assert.equal(collaborationReminder(snapshot, ticket, { ...settings, enabled: false }, now + timeout), undefined);
  assert.equal(collaborationReminder(snapshot, { ...ticket, status: "completed" }, settings, now + timeout), undefined);
  assert.equal(collaborationReminder(snapshot, { ...ticket, parentAgentId: "other" }, settings, now + timeout), undefined);
  const reopened = createFileFusionStateStore(path);
  const claim = (ms: number) => reserveReminder(reopened, snapshot, ticket, settings, ms);
  assert.match((await claim(now + timeout))!, /等待裁决/);
  assert.equal(await claim(now + 10 * timeout), undefined);
  const answer = await send({ kind: "steer", sender: "lead", eventId: "answer" });
  const sentAt = new Date(now + timeout + 1000).toISOString();
  await store.update((s) => finishDelivery(s.tickets.T, answer.key, "child", true, sentAt));
  assert.equal(await claim(now + 4 * timeout), undefined);
  await store.deleteTicket("T");
  assert.equal(await claim(now + 7 * timeout), undefined);
  assert.equal(await store.getTicket("T"), undefined);
});

test("checkpoint pause allows read-only review before steer clearance while decision ask blocks review", async (t) => {
  const {
    askTool,
    delegateTool,
    steerTool,
    stateStore,
    fusionService,
    sentMessages,
    childContext,
    leadContext,
  } = await setupTools(t);

  // 1. impl pauses at a checkpoint via fusion_ask_lead(kind: "checkpoint").
  const cpRes = await askTool.execute(
    { kind: "checkpoint", question: "已完成接口与状态机改动，请复核后再改调用方" },
    childContext,
  );
  assert.equal(cpRes.isError, undefined);
  const cpKey = JSON.parse(cpRes.text ?? "").key as string;
  assert.match(sentMessages[0].body, /\[检查点复核\]/);
  assert.match(sentMessages[0].body, /reviewScope: "checkpoint"/);

  // Ending the turn after checkpoint ask does not double-forward completion notice.
  const recordBeforeTurnEnd = await fusionService.getTicket("T");
  assert.equal(takeCompletion(recordBeforeTurnEnd, "child", "turn-cp"), false);
  assert.equal(recordBeforeTurnEnd?.pending?.[cpKey]?.kind, "checkpoint");

  // Watchdog overdue reminder distinguishes checkpoint review from ordinary decision.
  const settings = DEFAULT_ROUTER_SETTINGS.watchdog;
  const ticketSnap = (await stateStore.getTicket("T"))!;
  const overdueAt = Date.parse(recordBeforeTurnEnd!.pending![cpKey].updatedAt) + settings.silenceTimeoutMinutes * 60_000;
  assert.match(
    collaborationReminder(recordBeforeTurnEnd!, ticketSnap, settings, overdueAt) ?? "",
    /等待检查点复核/,
  );

  // 2. Active impl run ends -> worktree is idle; lead can dispatch review(reviewScope: "checkpoint").
  await stateStore.deleteActiveRun("child");
  const reviewRes = await delegateTool.execute(
    { ticketId: "T", role: "review", reviewScope: "checkpoint", prompt: "只审本批增量 diff" },
    leadContext,
  );
  assert.equal(reviewRes.isError, undefined);
  const reviewAgentId = JSON.parse(reviewRes.text ?? "").agentId as string;
  const reviewPromptMsg = sentMessages.find((m) => m.target === reviewAgentId);
  assert.ok(reviewPromptMsg);
  assert.match(reviewPromptMsg.body, /只读增量快审（checkpoint）/);
  assert.match(reviewPromptMsg.body, /PASS（放行）/);

  // 3. While checkpoint review is running, writer/reviewer mutex blocks steering impl to write.
  const rawLead = leadContext as unknown as {
    agent: Record<string, unknown>;
    paseo: {
      agents: {
        ref: (id: string) => {
          refresh: () => Promise<{ agent?: Record<string, unknown> }>;
          [k: string]: unknown;
        };
        [k: string]: unknown;
      };
      [k: string]: unknown;
    };
  };
  const idleLeadContext = {
    ...rawLead,
    paseo: {
      ...rawLead.paseo,
      agents: {
        ...rawLead.paseo.agents,
        ref: (id: string) => {
          const base = rawLead.paseo.agents.ref(id);
          return {
            ...base,
            refresh: async () => {
              const info = await base.refresh();
              if (id === "child" && info?.agent) {
                return { ...info, agent: { ...info.agent, status: "idle" } };
              }
              return info;
            },
          };
        },
      },
    },
  } as never;
  const blockedSteer = await steerTool.execute(
    { agentId: "child", text: "提前放行" },
    idleLeadContext,
  );
  assert.equal(blockedSteer.isError, true);
  assert.match(blockedSteer.text ?? "", /review|审查/);

  // 4. After review finishes, lead steers impl to proceed and automatically resolves the checkpoint.
  await stateStore.deleteActiveRun(reviewAgentId);
  const proceedRes = await steerTool.execute(
    { agentId: "child", text: "检查点 PASS，继续完成剩余调用方和测试" },
    idleLeadContext,
  );
  assert.equal(proceedRes.isError, undefined);
  assert.equal((await fusionService.getTicket("T"))?.pending?.[cpKey]?.state, "resolved");

  // 5. Contrast: ordinary blocking decision ask still prevents dispatching review.
  const askRes = await askTool.execute(
    { kind: "decision", question: "遇到契约冲突需要裁决" },
    childContext,
  );
  assert.equal(askRes.isError, undefined);
  await stateStore.deleteActiveRun("child");
  const blockedReview = await delegateTool.execute(
    { ticketId: "T", role: "review", prompt: "尝试审查" },
    leadContext,
  );
  assert.equal(blockedReview.isError, true);
  assert.match(blockedReview.text ?? "", /本票仍有待裁决问题，请先答复再审查/);
});
