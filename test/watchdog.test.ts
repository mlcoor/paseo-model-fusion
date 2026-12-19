import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveRunAnchorMs } from "../server/watchdog.ts";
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
