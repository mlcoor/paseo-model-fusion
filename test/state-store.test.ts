import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createFileStateStore } from "../server/state-store.ts";
import type { ActiveRun, TicketRecord } from "../server/types.ts";

function makeTicket(ticketId: string): TicketRecord {
  const now = new Date().toISOString();
  return {
    ticketId,
    title: `Ticket ${ticketId}`,
    status: "running",
    sessions: {},
    reviewRounds: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function makeRun(ticketId: string, agentId: string): ActiveRun {
  const now = new Date().toISOString();
  return {
    ticketId,
    role: "impl",
    agentId,
    parentAgentId: "parent-1",
    startedAt: now,
    lastActivityAt: now,
    consecutiveFailures: 0,
  };
}

describe("createFileStateStore", () => {
  it("returns an empty state when the state file is missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-state-"));
    try {
      const store = createFileStateStore(join(dir, "missing", "state.json"));
      const state = await store.load();
      assert.equal(state.version, 1);
      assert.deepEqual(state.tickets, {});
      assert.deepEqual(state.activeRuns, {});
      assert.equal(await store.getTicket("none"), undefined);
      assert.equal(await store.getActiveRun("none"), undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("creates directories and persists tickets and active runs atomically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-state-"));
    try {
      const filePath = join(dir, "nested", "state.json");
      const store = createFileStateStore(filePath);
      await store.upsertTicket(makeTicket("T-1"));
      await store.setActiveRun(makeRun("T-1", "agent-1"));

      const reloaded = createFileStateStore(filePath);
      const ticket = await reloaded.getTicket("T-1");
      assert.equal(ticket?.title, "Ticket T-1");
      const run = await reloaded.getActiveRun("agent-1");
      assert.equal(run?.ticketId, "T-1");
      assert.deepEqual(await reloaded.listTickets(), [ticket]);
      assert.deepEqual(await reloaded.listActiveRuns(), [run]);

      const files = await readdir(join(dir, "nested"));
      assert.deepEqual(files, ["state.json"]);
      const raw = JSON.parse(await readFile(filePath, "utf8")) as { tickets: Record<string, unknown> };
      assert.ok(raw.tickets["T-1"] !== undefined);

      await reloaded.deleteActiveRun("agent-1");
      assert.equal(await reloaded.getActiveRun("agent-1"), undefined);
      await reloaded.save({ version: 1, tickets: {}, activeRuns: {}, updatedAt: new Date().toISOString() });
      assert.deepEqual(await reloaded.listTickets(), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serializes concurrent upserts without losing tickets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-state-"));
    try {
      const filePath = join(dir, "state.json");
      const store = createFileStateStore(filePath);
      const ids = Array.from({ length: 12 }, (_, index) => `T-${index}`);
      await Promise.all(ids.map((ticketId) => store.upsertTicket(makeTicket(ticketId))));

      const tickets = await store.listTickets();
      assert.equal(tickets.length, ids.length);
      assert.deepEqual(
        tickets.map((ticket) => ticket.ticketId).sort(),
        [...ids].sort(),
      );
      const files = await readdir(dir);
      assert.deepEqual(files, ["state.json"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("persists per-session consecutive failure state and alert cooldown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-state-"));
    try {
      const filePath = join(dir, "state.json");
      const store = createFileStateStore(filePath);
      const now = new Date().toISOString();
      const ticket = makeTicket("T-fail");
      ticket.sessions.impl = {
        agentId: "agent-impl",
        profile: { provider: "pi", model: "magpie/group/deepseep-flash" },
        workspaceId: "ws-1",
        consecutiveFailures: 2,
        lastFailureAlertAt: now,
      };
      await store.upsertTicket(ticket);

      const reloaded = createFileStateStore(filePath);
      const loaded = await reloaded.getTicket("T-fail");
      assert.equal(loaded?.sessions.impl?.consecutiveFailures, 2);
      assert.equal(loaded?.sessions.impl?.lastFailureAlertAt, now);

      await reloaded.upsertTicket({
        ...ticket,
        sessions: {
          ...ticket.sessions,
          impl: { ...ticket.sessions.impl, consecutiveFailures: 0 },
        },
      });
      const cleared = await reloaded.getTicket("T-fail");
      assert.equal(cleared?.sessions.impl?.consecutiveFailures, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps active runs indexed independently by agentId", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-state-"));
    try {
      const store = createFileStateStore(join(dir, "state.json"));
      const first = makeRun("T-1", "agent-a");
      const second = { ...makeRun("T-1", "agent-b"), role: "review" as const };
      await Promise.all([store.setActiveRun(first), store.setActiveRun(second)]);
      await store.deleteActiveRun("agent-a");
      assert.equal(await store.getActiveRun("agent-a"), undefined);
      assert.equal((await store.getActiveRun("agent-b"))?.role, "review");
      assert.equal((await store.listActiveRuns()).length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid JSON state files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-state-"));
    try {
      const filePath = join(dir, "state.json");
      await writeFile(filePath, "{broken", "utf8");
      const store = createFileStateStore(filePath);
      await assert.rejects(() => store.load());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
