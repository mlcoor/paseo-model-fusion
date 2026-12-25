import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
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
  it("写入校验失败保留原文件，后续写入仍可完成", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "fusion-invalid-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, "state.json");
    const store = createFileStateStore(file);
    await store.upsertTicket(makeTicket("T"));
    if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o077, 0);
    const original = await readFile(file, "utf8");
    await assert.rejects(store.update(async (state) => {
      assert.deepEqual(await readdir(dir), ["state.json"]);
      state.tickets.T.status = "invalid" as never;
    }), /tickets.T.status/);
    assert.equal(await readFile(file, "utf8"), original);
    await store.upsertTicket(makeTicket("next"));
    assert.equal((await store.listTickets()).length, 2);
    const snapshot = await store.load();
    await assert.rejects(store.save({ ...snapshot, updatedAt: "" }), /updatedAt/);
    assert.deepEqual(await store.load(), snapshot);
    assert.deepEqual(await readdir(dir), ["state.json"]);
  });

  it("returns an empty v1 state when the state file is missing", async () => {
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
      const raw = JSON.parse(await readFile(filePath, "utf8")) as {
        version: number;
        tickets: Record<string, unknown>;
      };
      assert.equal(raw.version, 1);
      assert.ok(raw.tickets["T-1"] !== undefined);

      await reloaded.deleteActiveRun("agent-1");
      assert.equal(await reloaded.getActiveRun("agent-1"), undefined);
      await reloaded.save({
        version: 1,
        tickets: {},
        activeRuns: {},
        updatedAt: new Date().toISOString(),
      });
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

  it("persists multiple sessions per role keyed by agentId with failure state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-state-"));
    try {
      const filePath = join(dir, "state.json");
      const store = createFileStateStore(filePath);
      const now = new Date().toISOString();
      const ticket = makeTicket("T-multi");
      ticket.sessions["agent-impl-1"] = {
        agentId: "agent-impl-1",
        role: "impl",
        profile: { provider: "pi", model: "magpie/group/deepseep-flash" },
        workspaceId: "ws-1",
        createdAt: "2026-12-21T00:00:01.000Z",
        consecutiveFailures: 2,
        lastFailureAlertAt: now,
      };
      ticket.sessions["agent-impl-2"] = {
        agentId: "agent-impl-2",
        role: "impl",
        profile: { provider: "codex", model: "company/gpt-6.2-sol" },
        workspaceId: "ws-1",
        createdAt: "2026-12-21T00:00:05.000Z",
        consecutiveFailures: 0,
      };
      await store.upsertTicket(ticket);

      const reloaded = createFileStateStore(filePath);
      const loaded = await reloaded.getTicket("T-multi");
      assert.equal(loaded?.sessions["agent-impl-1"]?.consecutiveFailures, 2);
      assert.equal(loaded?.sessions["agent-impl-1"]?.lastFailureAlertAt, now);
      assert.equal(loaded?.sessions["agent-impl-2"]?.role, "impl");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("loads a valid v1 state with all optional ticket, session, and run fields", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-state-"));
    try {
      const filePath = join(dir, "state.json");
      const now = new Date().toISOString();
      const validState = {
        version: 1,
        tickets: {
          "T-1": {
            ticketId: "T-1",
            title: "Ticket 1",
            status: "review",
            sessions: {
              "agent-research": {
                agentId: "agent-research",
                role: "research",
                profile: { provider: "pi", model: "model-a", features: { fast: true } },
                workspaceId: "ws-1",
                createdAt: now,
                consecutiveFailures: 0,
                lastFailureAlertAt: now,
              },
              "agent-review": {
                agentId: "agent-review",
                role: "review",
                profile: { provider: "codex", model: "model-b", modeId: "full-access" },
                workspaceId: "ws-1",
                createdAt: now,
                consecutiveFailures: 1,
                lastFailureKind: "output_truncated",
                lastFailureMessage: "Incomplete response returned, reason: max_output_tokens",
                fallbackUsed: true,
                fallbackReason: "provider unavailable",
                triedProfiles: [{ provider: "pi", model: "model-a" }],
              },
            },
            workspaceId: "ws-1",
            baseBranch: "refs/heads/main",
            branchName: "feat/x",
            createdAt: now,
            updatedAt: now,
            cleanedAt: now,
          },
        },
        activeRuns: {
          "agent-review": {
            ticketId: "T-1",
            role: "review",
            agentId: "agent-review",
            workspaceId: "ws-1",
            parentAgentId: null,
            startedAt: now,
            lastActivityAt: now,
            turnStartedAt: now,
            lastEndCursor: "1:2",
            lastCursorChangedAt: now,
            lastAlertAt: { silence_timeout: now },
            consecutiveFailures: 1,
          },
        },
        updatedAt: now,
      };
      await writeFile(filePath, JSON.stringify(validState), "utf8");
      const loaded = await createFileStateStore(filePath).load();
      assert.deepEqual(loaded, validState);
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

  it("strips legacy reviewRounds from existing state files without failing validation", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-legacy-rr-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const filePath = join(dir, "state.json");
    const now = new Date().toISOString();
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        tickets: {
          "T-legacy": {
            ticketId: "T-legacy",
            title: "Legacy ticket",
            status: "open",
            sessions: {},
            reviewRounds: 3,
            createdAt: now,
            updatedAt: now,
          },
        },
        activeRuns: {},
        updatedAt: now,
      }),
      "utf8",
    );
    const store = createFileStateStore(filePath);
    const loaded = await store.load();
    assert.equal("reviewRounds" in loaded.tickets["T-legacy"], false);
    await store.save(loaded);
    assert.doesNotMatch(await readFile(filePath, "utf8"), /reviewRounds/);
  });

  it("rejects a state file missing a required ticket field with path and reason", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-state-"));
    try {
      const filePath = join(dir, "state.json");
      const now = new Date().toISOString();
      const broken = {
        version: 1,
        tickets: {
          "T-1": {
            ticketId: "T-1",
            title: "Ticket 1",
            sessions: {},
            createdAt: now,
            updatedAt: now,
          },
        },
        activeRuns: {},
        updatedAt: now,
      };
      await writeFile(filePath, JSON.stringify(broken), "utf8");
      const store = createFileStateStore(filePath);
      await assert.rejects(
        () => store.load(),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /状态文件校验失败/);
          assert.ok(error.message.includes(filePath));
          assert.ok(error.message.includes("tickets.T-1.status"));
          return true;
        },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects a state file with a wrong field type", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-state-"));
    try {
      const filePath = join(dir, "state.json");
      const now = new Date().toISOString();
      const broken = {
        version: 1,
        tickets: {},
        activeRuns: {
          "agent-1": {
            ticketId: "T-1",
            role: "impl",
            agentId: "agent-1",
            parentAgentId: "parent",
            startedAt: now,
            lastActivityAt: now,
            consecutiveFailures: "many",
          },
        },
        updatedAt: now,
      };
      await writeFile(filePath, JSON.stringify(broken), "utf8");
      await assert.rejects(
        () => createFileStateStore(filePath).load(),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.ok(error.message.includes(filePath));
          assert.ok(error.message.includes("activeRuns.agent-1.consecutiveFailures"));
          return true;
        },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects an unknown version and never overwrites the original file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-state-"));
    try {
      const filePath = join(dir, "state.json");
      const raw = JSON.stringify(
        { version: 2, tickets: {}, activeRuns: {}, updatedAt: new Date().toISOString() },
        null,
        2,
      );
      await writeFile(filePath, raw, "utf8");
      const store = createFileStateStore(filePath);
      await assert.rejects(
        () => store.load(),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.ok(error.message.includes(filePath));
          assert.ok(error.message.includes("version"));
          return true;
        },
      );
      await assert.rejects(() =>
        store.update((state) => {
          state.tickets["T-1"] = makeTicket("T-1");
        }),
      );
      assert.equal(await readFile(filePath, "utf8"), raw);
      assert.deepEqual(await readdir(dir), ["state.json"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes ticket and active run updates in one atomic update call", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-state-"));
    try {
      const filePath = join(dir, "state.json");
      const store = createFileStateStore(filePath);
      const ticket = makeTicket("T-batch");
      const run = makeRun("T-batch", "agent-batch");
      const result = await store.update((state) => {
        state.tickets[ticket.ticketId] = ticket;
        state.activeRuns[run.agentId] = run;
        return "updated";
      });
      assert.equal(result, "updated");
      const reloaded = createFileStateStore(filePath);
      assert.deepEqual(await reloaded.getTicket("T-batch"), ticket);
      assert.deepEqual(await reloaded.getActiveRun("agent-batch"), run);
      assert.deepEqual(await readdir(dir), ["state.json"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not persist anything when an update mutator fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-state-"));
    try {
      const filePath = join(dir, "state.json");
      const store = createFileStateStore(filePath);
      await store.upsertTicket(makeTicket("T-1"));
      const before = await readFile(filePath, "utf8");
      await assert.rejects(
        () =>
          store.update((state) => {
            state.tickets["T-2"] = makeTicket("T-2");
            throw new Error("mutator failed");
          }),
        /mutator failed/,
      );
      assert.equal(await readFile(filePath, "utf8"), before);
      assert.deepEqual(await readdir(dir), ["state.json"]);
      assert.deepEqual(
        (await store.listTickets()).map((ticket) => ticket.ticketId),
        ["T-1"],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("drops deprecated alert keys in activeRuns.lastAlertAt while keeping valid keys and rejecting non-string values", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-state-"));
    try {
      const filePath = join(dir, "state.json");
      const now = new Date().toISOString();
      const raw = {
        version: 1,
        tickets: {},
        activeRuns: {
          "agent-1": {
            ticketId: "T-1",
            role: "impl",
            agentId: "agent-1",
            parentAgentId: "lead",
            startedAt: now,
            lastActivityAt: now,
            lastAlertAt: {
              turn_timeout: now,
              impl_soft_timeout: now,
              fragmented_reads: now,
            },
            consecutiveFailures: 0,
          },
        },
        updatedAt: now,
      };
      await writeFile(filePath, JSON.stringify(raw), "utf8");
      const loaded = await createFileStateStore(filePath).load();
      assert.deepEqual(loaded.activeRuns["agent-1"]?.lastAlertAt, { turn_timeout: now });

      raw.activeRuns["agent-1"].lastAlertAt = { turn_timeout: 123 as unknown as string } as never;
      await writeFile(filePath, JSON.stringify(raw), "utf8");
      await assert.rejects(() => createFileStateStore(filePath).load());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
