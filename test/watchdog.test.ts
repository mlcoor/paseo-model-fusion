import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createFileFusionStateStore } from "../server/fusion-state.ts";
import { createFileStateStore } from "../server/state-store.ts";
import {
  IMPL_SPIN_CHECK_MIN_MINUTES,
  createPaseoAccessor,
  createRouterWatchdog,
  detectImplSpin,
  hasRepeatedReads,
  resolveObservedCursorTime,
  resolveRunAnchorMs,
} from "../server/watchdog.ts";
import { DEFAULT_ROUTER_SETTINGS } from "../shared/settings.ts";
import type { ActiveRun } from "../server/types.ts";

function makeRun(overrides: Partial<ActiveRun> = {}): ActiveRun {
  const now = new Date().toISOString();
  return {
    ticketId: "T-1",
    role: "impl",
    agentId: "agent-1",
    parentAgentId: "parent",
    startedAt: now,
    lastActivityAt: now,
    consecutiveFailures: 0,
    ...overrides,
  };
}

describe("resolveRunAnchorMs", () => {
  it("prefers turnStartedAt over startedAt", () => {
    const turn = Date.parse("2026-01-02T00:00:00.000Z");
    const result = resolveRunAnchorMs(
      makeRun({
        turnStartedAt: "2026-01-02T00:00:00.000Z",
        startedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    assert.equal(result, turn);
  });

  it("falls back to startedAt when turnStartedAt is not parsable", () => {
    const started = Date.parse("2026-01-01T00:00:00.000Z");
    assert.equal(
      resolveRunAnchorMs(
        makeRun({ turnStartedAt: "not-a-date", startedAt: "2026-01-01T00:00:00.000Z" }),
      ),
      started,
    );
    assert.equal(
      resolveRunAnchorMs(makeRun({ startedAt: "2026-01-01T00:00:00.000Z" })),
      started,
    );
  });

  it("returns undefined when both timestamps are unparsable", () => {
    assert.equal(
      resolveRunAnchorMs(makeRun({ turnStartedAt: "bad", startedAt: "also-bad" })),
      undefined,
    );
  });
});

describe("resolveObservedCursorTime", () => {
  it("uses the latest valid timeline entry timestamp within [anchor, now]", () => {
    const anchor = Date.parse("2026-01-02T00:00:00.000Z");
    const entry = "2026-01-02T00:01:00.000Z";
    const now = Date.parse("2026-01-02T00:25:00.000Z");
    assert.equal(resolveObservedCursorTime([{ timestamp: entry }], anchor, now), entry);
    assert.equal(
      resolveObservedCursorTime([{ timestamp: "2026-01-01T23:59:00.000Z" }], anchor, now),
      new Date(now).toISOString(),
    );
    assert.equal(resolveObservedCursorTime([], anchor, now), new Date(now).toISOString());
  });
});

describe("createRouterWatchdog runtime alerts and reconciliation", () => {
  it("triggers silence_timeout on the first tick once silence reaches threshold without doubling delay", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-watchdog-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const stateStore = createFileStateStore(join(dir, "state.json"));
    const fusionStore = createFileFusionStateStore(join(dir, "fusion-state.json"));
    const now = Date.now();
    const startedAt = new Date(now - 25 * 60_000).toISOString();
    const lastEntryAt = new Date(now - 21 * 60_000).toISOString();
    await stateStore.setActiveRun(
      makeRun({
        startedAt,
        lastActivityAt: startedAt,
        turnStartedAt: startedAt,
      }),
    );
    const alerts: string[] = [];
    const paseo = createPaseoAccessor();
    paseo.set({
      agents: {
        list: async () => ({
          entries: [{ agent: { id: "agent-1", status: "running", archivedAt: null } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (id: string) => ({
          timeline: {
            refetch: async () => ({
              endCursor: { epoch: 1, seq: 3 },
              entries: [{ timestamp: lastEntryAt }],
            }),
          },
          send: async (message: string) => {
            alerts.push(`${id}:${message}`);
          },
        }),
      },
    } as never);
    const watchdog = createRouterWatchdog({
      stateStore,
      fusionStore,
      settings: {
        read: async () => ({ status: "ready", revision: "1", values: DEFAULT_ROUTER_SETTINGS }),
        subscribe: () => () => undefined,
      } as never,
      paseo,
      notifications: { send: async () => undefined } as never,
    });

    await watchdog.tick();
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /silence_timeout/);
    assert.match(alerts[0], /静默 21 分钟/);
  });

  it("alerts quickly on permission_waiting and enforces cooldown", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-watchdog-perm-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const stateStore = createFileStateStore(join(dir, "state.json"));
    const fusionStore = createFileFusionStateStore(join(dir, "fusion-state.json"));
    const now = Date.now();
    const startedAt = new Date(now - 3 * 60_000).toISOString();
    const recentEntryAt = new Date(now - 60_000).toISOString();
    await stateStore.setActiveRun(
      makeRun({
        startedAt,
        lastActivityAt: startedAt,
        turnStartedAt: startedAt,
      }),
    );
    const alerts: string[] = [];
    const paseo = createPaseoAccessor();
    paseo.set({
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "agent-1",
                status: "running",
                archivedAt: null,
                attentionReason: "permission",
                pendingPermissions: [{ id: "p1" }, { id: "p2" }],
              },
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (id: string) => ({
          timeline: {
            refetch: async () => ({
              endCursor: { epoch: 1, seq: 2 },
              entries: [{ timestamp: recentEntryAt }],
            }),
          },
          send: async (message: string) => {
            alerts.push(`${id}:${message}`);
          },
        }),
      },
    } as never);
    const watchdog = createRouterWatchdog({
      stateStore,
      fusionStore,
      settings: {
        read: async () => ({ status: "ready", revision: "1", values: DEFAULT_ROUTER_SETTINGS }),
        subscribe: () => () => undefined,
      } as never,
      paseo,
      notifications: { send: async () => undefined } as never,
    });

    await watchdog.tick();
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /permission_waiting/);
    assert.match(alerts[0], /有 2 项待审批权限请求/);
    assert.match(alerts[0], /list_pending_permissions/);

    // 冷却窗口内重复巡检不重复告警。
    await watchdog.tick();
    assert.equal(alerts.length, 1);
  });

  it("alerts on turn_timeout and reconciles stale active runs no longer running on host", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-watchdog-reconcile-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const stateStore = createFileStateStore(join(dir, "state.json"));
    const fusionStore = createFileFusionStateStore(join(dir, "fusion-state.json"));
    const now = Date.now();
    const longAgo = new Date(now - 130 * 60_000).toISOString();
    await stateStore.setActiveRun(
      makeRun({
        agentId: "agent-long",
        startedAt: longAgo,
        lastActivityAt: longAgo,
        turnStartedAt: longAgo,
      }),
    );
    await stateStore.setActiveRun(
      makeRun({
        agentId: "agent-gone",
        ticketId: "T-2",
        startedAt: longAgo,
        lastActivityAt: longAgo,
        turnStartedAt: longAgo,
      }),
    );
    const alerts: string[] = [];
    const paseo = createPaseoAccessor();
    paseo.set({
      agents: {
        list: async () => ({
          entries: [{ agent: { id: "agent-long", status: "running", archivedAt: null } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (id: string) => ({
          timeline: {
            refetch: async () => ({
              endCursor: { epoch: 1, seq: 9 },
              entries: [{ timestamp: new Date(now - 60_000).toISOString() }],
            }),
          },
          send: async (message: string) => {
            alerts.push(`${id}:${message}`);
          },
        }),
      },
    } as never);
    const watchdog = createRouterWatchdog({
      stateStore,
      fusionStore,
      settings: {
        read: async () => ({ status: "ready", revision: "1", values: DEFAULT_ROUTER_SETTINGS }),
        subscribe: () => () => undefined,
      } as never,
      paseo,
      notifications: { send: async () => undefined } as never,
    });

    await watchdog.tick();
    assert.equal(await stateStore.getActiveRun("agent-gone"), undefined);
    assert.ok(await stateStore.getActiveRun("agent-long"));
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /turn_timeout/);
  });

  it("alerts once after 20 minutes on high-confidence read-only impl spin without waiting for half-turn", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-watchdog-spin-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const stateStore = createFileStateStore(join(dir, "state.json"));
    const fusionStore = createFileFusionStateStore(join(dir, "fusion-state.json"));
    const now = Date.now();
    const startedAt = new Date(now - (IMPL_SPIN_CHECK_MIN_MINUTES + 2) * 60_000).toISOString();
    await stateStore.setActiveRun(
      makeRun({
        startedAt,
        lastActivityAt: startedAt,
        turnStartedAt: startedAt,
      }),
    );
    const spinEntries = Array.from({ length: 16 }, (_, i) => ({
      timestamp: new Date(now - (16 - i) * 1000).toISOString(),
      item: {
        type: "tool_call",
        callId: `c-${i}`,
        name: "search",
        status: "completed",
        error: null,
        detail: { type: "search", toolName: "grep", query: `sym_${i % 10}` },
      },
    }));
    const alerts: string[] = [];
    let seq = 16;
    const paseo = createPaseoAccessor();
    paseo.set({
      agents: {
        list: async () => ({
          entries: [{ agent: { id: "agent-1", status: "running", archivedAt: null } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (id: string) => ({
          timeline: {
            refetch: async () => ({
              endCursor: { epoch: 1, seq: seq++ },
              entries: spinEntries,
            }),
          },
          send: async (message: string) => {
            alerts.push(`${id}:${message}`);
          },
        }),
      },
    } as never);
    const watchdog = createRouterWatchdog({
      stateStore,
      fusionStore,
      settings: {
        read: async () => ({ status: "ready", revision: "1", values: DEFAULT_ROUTER_SETTINGS }),
        subscribe: () => () => undefined,
      } as never,
      paseo,
      notifications: { send: async () => undefined } as never,
    });

    await watchdog.tick();
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /repeated_reads/);
    assert.match(alerts[0], /近 16 步均为只读探索/);

    // 同一回合只提醒一次，避免重复打扰主控。
    await watchdog.tick();
    assert.equal(alerts.length, 1);
  });
});

describe("hasRepeatedReads and detectImplSpin", () => {
  it("requires sustained repeats or 16 consecutive read-only steps and resets on edit or test", () => {
    const start = Date.now();
    const entries = Array.from({ length: 8 }, (_, i) => ({
      timestamp: new Date(start + i).toISOString(), turnId: "one", seqStart: i, seqEnd: i,
      item: { type: "tool_call", callId: String(i), name: "shell", status: "completed", error: null,
        detail: { type: "shell", command: `sed -n 1,20p file${i % 6}; head file` } } as const,
    }));
    assert.equal(hasRepeatedReads(entries, start), true);
    assert.deepEqual(detectImplSpin(entries, start), { reads: 8, repeats: 2 });
    assert.equal(hasRepeatedReads(entries, start + 1), false);
    const commands = (name: string) => entries.map((e, i) => ({ ...e, item: {
      ...e.item, detail: { ...e.item.detail, command: name + i },
    } }));
    assert.equal(hasRepeatedReads(commands("cat file"), start), false);
    assert.equal(hasRepeatedReads([...entries, ...commands("npm test ")], start), false);

    // 16 distinct read-only steps (including git diff / search) trigger spin, while an edit resets it.
    const longReads = Array.from({ length: 16 }, (_, i) => ({
      timestamp: new Date(start + i).toISOString(),
      item: {
        type: "tool_call" as const,
        callId: `r-${i}`,
        name: i % 2 === 0 ? "shell" : "search",
        status: "completed" as const,
        error: null,
        detail:
          i % 2 === 0
            ? { type: "shell" as const, command: `git diff file${i}.go` }
            : { type: "search" as const, toolName: "grep" as const, query: `q${i}` },
      },
    }));
    assert.deepEqual(detectImplSpin(longReads, start), { reads: 16, repeats: 0 });
    assert.equal(
      detectImplSpin(
        [
          ...longReads,
          {
            timestamp: new Date(start + 20).toISOString(),
            item: {
              type: "tool_call" as const,
              callId: "edit-1",
              name: "edit",
              status: "completed" as const,
              error: null,
              detail: { type: "edit" as const, filePath: "a.go" },
            },
          },
        ],
        start,
      ),
      undefined,
    );
  });
});
