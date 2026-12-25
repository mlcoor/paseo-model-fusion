import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createFileFusionStateStore } from "../server/fusion-state.ts";
import { createFileStateStore } from "../server/state-store.ts";
import {
  createPaseoAccessor,
  createRouterWatchdog,
  detectImplSpin,
  hasRepeatedReads,
  readsOnlyShellCommand,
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

  it("alerts once after configured implSpinMinutes and scales tail limit with implSpinReadThreshold", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-watchdog-spin-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const stateStore = createFileStateStore(join(dir, "state.json"));
    const fusionStore = createFileFusionStateStore(join(dir, "fusion-state.json"));
    const now = Date.now();
    const customSettings = {
      ...DEFAULT_ROUTER_SETTINGS,
      watchdog: {
        ...DEFAULT_ROUTER_SETTINGS.watchdog,
        implSpinMinutes: 25,
        implSpinReadThreshold: 30,
      },
    };
    const startedAt = new Date(now - 27 * 60_000).toISOString();
    await stateStore.setActiveRun(
      makeRun({
        startedAt,
        lastActivityAt: startedAt,
        turnStartedAt: startedAt,
      }),
    );
    const spinEntries = Array.from({ length: 30 }, (_, i) => ({
      timestamp: new Date(now - (30 - i) * 1000).toISOString(),
      item: {
        type: "tool_call",
        callId: `c-${i}`,
        name: "search",
        status: "completed",
        error: null,
        detail: { type: "search", toolName: "grep", query: `sym_${i}` },
      },
    }));
    const alerts: string[] = [];
    const refetchLimits: number[] = [];
    let seq = 30;
    const paseo = createPaseoAccessor();
    paseo.set({
      agents: {
        list: async () => ({
          entries: [{ agent: { id: "agent-1", status: "running", archivedAt: null } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (id: string) => ({
          timeline: {
            refetch: async (opts: { limit: number }) => {
              refetchLimits.push(opts.limit);
              return {
                endCursor: { epoch: 1, seq: seq++ },
                entries: spinEntries,
              };
            },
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
        read: async () => ({ status: "ready", revision: "1", values: customSettings }),
        subscribe: () => () => undefined,
      } as never,
      paseo,
      notifications: { send: async () => undefined } as never,
    });

    await watchdog.tick();
    assert.equal(refetchLimits[0], 60);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /repeated_reads/);
    assert.match(alerts[0], /近 30 步均为只读探索/);

    // 同一回合只提醒一次，避免重复打扰主控。
    await watchdog.tick();
    assert.equal(alerts.length, 1);
  });
});

describe("hasRepeatedReads and detectImplSpin", () => {
  it("requires sustained repeats or configured consecutive read-only steps and resets on edit or test", () => {
    const start = Date.now();
    const threshold = DEFAULT_ROUTER_SETTINGS.watchdog.implSpinReadThreshold;
    const entries = Array.from({ length: 8 }, (_, i) => ({
      timestamp: new Date(start + i).toISOString(), turnId: "one", seqStart: i, seqEnd: i,
      item: { type: "tool_call", callId: String(i), name: "shell", status: "completed", error: null,
        detail: { type: "shell", command: `sed -n 1,20p file${i % 6}; head file` } } as const,
    }));
    assert.equal(hasRepeatedReads(entries, start, threshold), true);
    assert.deepEqual(detectImplSpin(entries, start, threshold), { reads: 8, repeats: 2 });
    assert.equal(hasRepeatedReads(entries, start + 1, threshold), false);
    const commands = (name: string) => entries.map((e, i) => ({ ...e, item: {
      ...e.item, detail: { ...e.item.detail, command: name + i },
    } }));
    assert.equal(hasRepeatedReads(commands("cat file"), start, threshold), false);
    assert.equal(hasRepeatedReads([...entries, ...commands("npm test ")], start, threshold), false);

    // Distinct read-only steps below threshold do not trigger; reaching threshold triggers, and an edit resets it.
    const longReads = Array.from({ length: threshold }, (_, i) => ({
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
    assert.equal(detectImplSpin(longReads.slice(0, threshold - 1), start, threshold), undefined);
    assert.deepEqual(detectImplSpin(longReads, start, threshold), { reads: threshold, repeats: 0 });
    assert.equal(
      detectImplSpin(
        [
          ...longReads,
          {
            timestamp: new Date(start + threshold + 5).toISOString(),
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
        threshold,
      ),
      undefined,
    );
  });

  it("classifies quoted regexes, stderr redirects, and chained read-only bash commands without misclassifying writes", () => {
    const readOnlyCmds = [
      `rg -n "func A|func B" msc/ 2>/dev/null | head -40`,
      `cd server && rg -n "x > 0|y < 1" sipserver/ 2>&1 | sort -u | tail -n 20`,
      `echo '=== section ==='; sed -n '1,120p' a.go; git diff --stat`,
      `pwd && git branch --show-current && git rev-parse --short HEAD`,
      `find msc -name '*.go' | wc -l`,
    ];
    for (const cmd of readOnlyCmds) {
      assert.equal(readsOnlyShellCommand(cmd), true, `expected read-only: ${cmd}`);
    }

    const nonReadOnlyCmds = [
      `rg -n "foo" msc/ > /tmp/out.txt`,
      `echo "line" >> a.go`,
      `sed -n -i 's/a/b/p' a.go`,
      `find . -name '*.tmp' -delete`,
      `find . -name '*.go' -exec gofmt -w {} +`,
      `git branch -D old-branch`,
      `git branch new-branch`,
      `python3 - <<'EOF'\nprint(1)\nEOF`,
      `go test ./msc 2>&1 | tail -30`,
      `echo "$(touch /tmp/x)"`,
      `rg -n foo msc/ &`,
      `rg -n "unclosed msc/`,
    ];
    for (const cmd of nonReadOnlyCmds) {
      assert.equal(readsOnlyShellCommand(cmd), false, `expected non-read-only: ${cmd}`);
    }

    // Consecutive read-only bash calls containing quoted "|" and "2>&1" still trigger spin detection.
    const start = Date.now();
    const threshold = DEFAULT_ROUTER_SETTINGS.watchdog.implSpinReadThreshold;
    const bashReads = Array.from({ length: threshold }, (_, i) => ({
      timestamp: new Date(start + i).toISOString(),
      item: {
        type: "tool_call" as const,
        callId: `b-${i}`,
        name: "bash",
        status: "completed" as const,
        error: null,
        detail: {
          type: "shell" as const,
          command: `cd server && rg -n "sym${i}|other${i}" sipserver/ 2>&1 | head -n 30`,
        },
      },
    }));
    assert.deepEqual(detectImplSpin(bashReads, start, threshold), { reads: threshold, repeats: 0 });
  });
});
