import { collaborationReminder, reserveReminder } from "../server/collaboration-watch.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createFileFusionStateStore, FUSION_LIMITS } from "../server/fusion-state.ts";
import { createFusionService } from "../server/fusion.ts";
import { takeCompletion, reserveEvent, finishDelivery, type CollaborationEvent } from "../server/fusion-events.ts";
import { allowedFusionTool, createFusionTools, steerSchema } from "../server/fusion-tools.ts";
import { createFileStateStore } from "../server/state-store.ts";
import { REPORT_LIMITS } from "../shared/instructions.ts";
import { DEFAULT_ROUTER_SETTINGS } from "../shared/settings.ts";
import type { RouterRole, TicketRecord, TicketSession } from "../server/types.ts";

async function setup(t: TestContext, role: RouterRole) {
  const dir = await mkdtemp(join(tmpdir(), "fusion-events-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "fusion-state.json");
  const store = createFileFusionStateStore(path);
  const service = createFusionService({ store });
  const now = new Date().toISOString();
  const session: TicketSession = { agentId: "child", role, workspaceId: "ws", createdAt: now,
    profile: DEFAULT_ROUTER_SETTINGS.roles[role], consecutiveFailures: 0 };
  const ticket: TicketRecord = { ticketId: "T", title: "task", parentAgentId: "lead", status: "open", sessions: { child: session },
    createdAt: now, updatedAt: now, reviewRounds: 0, workspaceId: "ws" };
  await service.bindSession({ ticketId: "T", role, agentId: "child", workspaceId: "ws", profile: session.profile,
    parentAgentId: "lead", now, creationId: "creation" });
  const event: CollaborationEvent = { ticket, session, kind: "ask", eventId: "ask1", now, sender: "child", mode: "queue", text: "private question" };
  const send = (change: Partial<CollaborationEvent>) => store.update(state => reserveEvent(state.tickets.T, { ...event, ...change }));
  const finish = (key: string) => store.update(state => finishDelivery(state.tickets.T, key, "child", true, now));
  return { store, path, send, finish, ticket, session, event };
}

test("one question, one linked answer, explicit consumption, no persisted body", async t => {
  const { send, finish, store, path } = await setup(t, "impl");
  const ask = await send({});
  await finish(ask.key);
  assert.equal((await send({})).duplicate, true);
  await assert.rejects(send({ text: "changed" }), /不一致/);
  await assert.rejects(send({ eventId: "another" }), /已有待决/);
  const reply = { kind: "steer", sender: "lead", text: "private answer", eventId: "answer" } as const;
  await assert.rejects(send(reply), /关联/);
  const answer = await send({ ...reply, replyTo: ask.key });
  await finish(answer.key);
  assert.equal((await store.getTicket("T"))?.pending?.[ask.key].state, "submitted");
  await assert.rejects(send({ kind: "result", eventId: "done", consumed: ask.key }), /回执/);
  await send({ kind: "result", eventId: "done", consumed: answer.key });
  const record = await store.getTicket("T");
  assert.equal(record?.pending?.[ask.key].state, "resolved");
  assert.equal(record?.wakeups, 1);
  await assert.rejects(send({ ...reply, eventId: "again", replyTo: ask.key }), /已结清/);
  assert.doesNotMatch(await readFile(path, "utf8"), /private/);
});

test("concurrent duplicate events have one reservation and restart never resends", async t => {
  const { send, path, event } = await setup(t, "research");
  const reservations = await Promise.all([send({}), send({})]);
  assert.equal(reservations.filter(r => !r.duplicate).length, 1);
  const reopened = createFileFusionStateStore(path);
  const retry = await reopened.update(state => reserveEvent(state.tickets.T, event));
  assert.equal(retry.state, "unknown");
  assert.equal(retry.duplicate, true);
  await assert.rejects(send({ eventId: "new" }), /不确定/);
});

test("review isolation and sender, scope, profile and generation checks", async t => {
  const { send, session, store } = await setup(t, "review");
  await assert.rejects(send({}), /审查/);
  await assert.rejects(send({ kind: "steer", sender: "lead" }), /审查/);
  await assert.rejects(send({ kind: "result", sender: "sibling" }), /绑定/);
  await assert.rejects(send({ kind: "result", session: { ...session, workspaceId: "other" } }), /绑定/);
  await assert.rejects(send({ kind: "result", session: { ...session, profile: { ...session.profile, model: "different" } } }), /绑定/);
  assert.equal((await send({ kind: "result" })).state, "recorded");
  await store.update(state => { state.tickets.T.sessionGeneration = 0; });
  await assert.rejects(send({ kind: "result" }), /绑定/);
});

test("only healthy pre-review implementations accept repeated guidance", async t => {
  const { send, finish, ticket, session } = await setup(t, "impl");
  const down = { kind: "steer", sender: "lead" } as const;
  await assert.rejects(send({ ...down, ticket: { ...ticket, reviewRounds: 1 } }), /审前/);
  await assert.rejects(send({ ...down, session: { ...session, consecutiveFailures: 1 } }), /健康/);
  for (let i = 0; i < 5; i++) {
    const r = await send({ ...down, eventId: String(i) });
    await finish(r.key);
    assert.equal((await send({ ...down, eventId: String(i) })).duplicate, true);
  }
  const ask = await send({});
  await finish(ask.key);
  await finish((await send({ ...down, replyTo: ask.key })).key);
});

test("objections stop at budget and guidance cannot interrupt", async t => {
  const { send, finish } = await setup(t, "research");
  for (let i = 0; i < FUSION_LIMITS.maxWakeupsPerTicket; i++) {
    const r = await send({ eventId: String(i), kind: "objection" });
    await finish(r.key);
  }
  await assert.rejects(send({}), /预算/);
  const input = { ticketId: "T", agentId: "child", eventId: "guide", text: "question" };
  assert.equal(steerSchema.parse(input).mode, "queue");
  assert.equal(steerSchema.safeParse({ ...input, mode: "interrupt" }).success, false);
});

test("only the lead can steer and independent reviewers cannot ask", () => {
  const names = ["fusion_delegate", "fusion_report", "fusion_ask_lead", "fusion_steer", "fusion_resume"];
  assert.deepEqual(names.filter(n => allowedFusionTool(n, true, true)), ["fusion_report"]);
  assert.deepEqual(names.filter(n => allowedFusionTool(n, true, false)), ["fusion_report", "fusion_ask_lead"]);
  assert.deepEqual(names.filter(n => allowedFusionTool(n, false, false)), ["fusion_delegate", "fusion_steer", "fusion_resume"]);
});

test("waiting for a decision suppresses success and replayed end events stay silent", async t => {
  const { store, send, finish } = await setup(t, "research");
  await finish((await send({})).key);
  const complete = (turn: string) => store.update(s => takeCompletion(s.tickets.T, "child", turn, true));
  assert.equal(await complete("first"), false);
  assert.equal(await complete("first"), false);
  assert.equal(await complete("second"), true);
  assert.equal(await complete("second"), false);
});

async function setupTools(t: TestContext) {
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
  const deps = {
    settings: { read: async () => ({ status: "ready", revision: "1", values: DEFAULT_ROUTER_SETTINGS }) },
    stateStore,
    fusionService,
    paseoAccessor: { set: () => undefined },
    ensureReconciled: async () => undefined,
  } as never;
  const tools = createFusionTools(deps, async (operation) => operation());
  const reportTool = tools.find((tool) => tool.name === "fusion_report");
  const steerTool = tools.find((tool) => tool.name === "fusion_steer");
  if (reportTool === undefined || steerTool === undefined) throw new Error("missing fusion tools");
  const reportSchema = reportTool.input;
  const reportExecute = reportTool.execute;
  const childContext = {
    agent: {
      id: "child",
      parentAgentId: "lead",
      workspaceId: "ws",
      metadata: {
        "paseo-model-fusion.ticket": "T",
        "paseo-model-fusion.role": "impl",
        "paseo-model-fusion.delegated": "true",
      },
    },
    paseo: {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: {
              id: "lead",
              archivedAt: null,
              workspaceId: "ws-lead",
              status: "idle",
              labels: {},
              metadata: {},
              provider: DEFAULT_ROUTER_SETTINGS.roles.impl.provider,
              model: DEFAULT_ROUTER_SETTINGS.roles.impl.model,
            },
          }),
          send: async () => undefined,
        }),
      },
    },
  } as never;
  const leadContext = {
    ...(childContext as Record<string, unknown>),
    agent: {
      id: "lead",
      parentAgentId: null,
      workspaceId: "ws-lead",
      metadata: {},
    },
  } as never;
  return {
    deps,
    stateStore,
    fusionService,
    reportSchema,
    reportExecute,
    steerTool,
    childContext,
    leadContext,
  };
}

test("fusion_report accepts the report limit and rejects one character more", async t => {
  const { reportSchema } = await setupTools(t);
  assert.equal(
    reportSchema.safeParse({
      eventId: "ok",
      kind: "result",
      summary: "a".repeat(REPORT_LIMITS.maxChars),
    }).success,
    true,
  );
  assert.equal(
    reportSchema.safeParse({
      eventId: "too-long",
      kind: "result",
      summary: "a".repeat(REPORT_LIMITS.maxChars + 1),
    }).success,
    false,
  );
});

test("multiple fusion_report results keep the beginning and append a truncation marker", async t => {
  const { reportExecute, childContext, fusionService } = await setupTools(t);
  await reportExecute(
    { eventId: "first", kind: "result", summary: `开头结论 ${"x".repeat(3000)}` },
    childContext,
  );
  await reportExecute(
    { eventId: "second", kind: "result", summary: `第二段 ${"y".repeat(2000)}` },
    childContext,
  );
  const stored = fusionService.reports.get("child") ?? "";
  assert.ok(stored.startsWith("开头结论 "));
  assert.match(stored, /\[已截断，请用 get_agent_activity 查看完整输出\]$/);
  assert.ok(stored.length <= REPORT_LIMITS.maxChars + 1000);
});

test("fusion_steer confirmConsumed failures return an error result instead of throwing", async t => {
  const { steerTool, leadContext } = await setupTools(t);
  const result = await steerTool.execute(
    { ticketId: "T", agentId: "child", confirmConsumed: "f".repeat(64) },
    leadContext,
  );
  assert.equal(result.isError, true);
  assert.equal(result.text, "未找到当前会话已提交的关联答复");
});

test("legacy counters are discarded on the next update", async t => {
  const { path, send, finish } = await setup(t, "impl");
  const old = JSON.parse(await readFile(path, "utf8"));
  old.tickets.T.implReuses = 2;
  old.tickets.T.sessions.child.reuseCount = 2;
  await writeFile(path, JSON.stringify(old));
  await finish((await send({ kind: "steer", sender: "lead" })).key);
  assert.doesNotMatch(await readFile(path, "utf8"), /reuseCount|implReuses/);
});

test("objections cannot be mistaken for questions or silently resent", async t => {
  const { send, finish, store } = await setup(t, "impl");
  const objection = await send({ kind: "objection" });
  await finish(objection.key);
  const guidance = { kind: "steer", sender: "lead", eventId: "guide" } as const;
  await assert.rejects(send({ ...guidance, replyTo: objection.key }), /省略 replyTo/);
  await assert.rejects(send({ ...guidance, replyTo: "0".repeat(64) }), /fusion_status/);
  assert.equal(Object.keys((await store.getTicket("T"))!.events!).length, 1);
  await finish((await send(guidance)).key);
});

test("watchdog claims overdue asks once and distinguishes replies after restart", async t => {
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
  const answer = await send({ kind: "steer", sender: "lead", eventId: "answer", replyTo: ask.key });
  const sentAt = new Date(now + timeout + 1000).toISOString();
  await store.update(s => finishDelivery(s.tickets.T, answer.key, "child", true, sentAt));
  assert.equal(await claim(now + 2 * timeout + 1000), undefined);
  assert.match((await claim(now + 4 * timeout))!, /未确认消费/);
  await send({ kind: "result", eventId: "done", consumed: answer.key });
  assert.equal(await claim(now + 6 * timeout), undefined);
  await store.deleteTicket("T");
  assert.equal(await claim(now + 7 * timeout), undefined);
  assert.equal(await store.getTicket("T"), undefined);
});

test("uncertain deliveries take priority over pending questions", async t => {
  const { ticket, store, send, event } = await setup(t, "research");
  const ask = await send({});
  const settings = DEFAULT_ROUTER_SETTINGS.watchdog;
  const now = Date.parse(event.now) + settings.silenceTimeoutMinutes * 60_000;
  const check = async () => collaborationReminder((await store.getTicket("T"))!, ticket, settings, now)!;
  assert.match(await check(), /投递结果不明/);
  await store.update(s => finishDelivery(s.tickets.T, ask.key, "child", false, event.now));
  assert.match(await check(), /禁止重发/);
  assert.doesNotMatch(await check(), /等待裁决/);
});
