import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hasRepeatedReads, resolveRunAnchorMs } from "../server/watchdog.ts";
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

describe("hasRepeatedReads", () => {
  it("requires sustained repeats in this turn and resets after other tools", () => {
    const start = Date.now();
    const entries = Array.from({ length: 8 }, (_, i) => ({
      timestamp: new Date(start + i).toISOString(), turnId: "one", seqStart: i, seqEnd: i,
      item: { type: "tool_call", callId: String(i), name: "shell", status: "completed", error: null,
        detail: { type: "shell", command: `sed -n 1,20p file${i % 6}; head file` } } as const,
    }));
    assert.equal(hasRepeatedReads(entries, start), true);
    assert.equal(hasRepeatedReads(entries, start + 1), false);
    const commands = (name: string) => entries.map((e, i) => ({ ...e, item: {
      ...e.item, detail: { ...e.item.detail, command: name + i },
    } }));
    assert.equal(hasRepeatedReads(commands("cat file"), start), false);
    assert.equal(hasRepeatedReads([...entries, ...commands("npm test ")], start), false);
  });
});
