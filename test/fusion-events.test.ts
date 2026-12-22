import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createFileFusionStateStore, FUSION_LIMITS } from "../server/fusion-state.ts";
import { createFusionService } from "../server/fusion.ts";
import { takeCompletion, reserveEvent, finishDelivery, type CollaborationEvent } from "../server/fusion-events.ts";
import { allowedFusionTool, steerSchema } from "../server/fusion-tools.ts";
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
    parentAgentId: "lead", now, defaultMode: "fusion", sourceMetadata: {}, creationId: "creation" });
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
  assert.equal(record?.implReuses, 1);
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

test("review, failures and reuse budget gate guidance", async t => {
  const { send, finish, ticket, session } = await setup(t, "impl");
  const down = { kind: "steer", sender: "lead" } as const;
  await assert.rejects(send({ ...down, ticket: { ...ticket, reviewRounds: 1 } }), /审前/);
  await assert.rejects(send({ ...down, session: { ...session, consecutiveFailures: 1 } }), /健康/);
  for (let i = 0; i < FUSION_LIMITS.maxImplReuses; i++) {
    const r = await send({ ...down, eventId: String(i) });
    await finish(r.key);
    assert.equal((await send({ ...down, eventId: String(i) })).duplicate, true);
  }
  await assert.rejects(send(down), /复用次数/);
  await assert.rejects(send({}), /无法继续复用/);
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
  const names = ["route_delegate", "route_report", "route_ask_lead", "route_steer", "route_resume"];
  assert.deepEqual(names.filter(n => allowedFusionTool(n, true, true)), ["route_report"]);
  assert.deepEqual(names.filter(n => allowedFusionTool(n, true, false)), ["route_report", "route_ask_lead"]);
  assert.deepEqual(names.filter(n => allowedFusionTool(n, false, false)), ["route_delegate", "route_steer", "route_resume"]);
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
