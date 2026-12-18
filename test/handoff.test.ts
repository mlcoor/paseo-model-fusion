import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  HANDOFF_REMINDER_MARKER,
  assertValidForwardEdge,
  computeContextUsagePct,
  isHandoffReminderMessage,
  resolveOrchestratorTarget,
  shouldRemindHandoff,
} from "../shared/handoff.ts";
import { buildHandoffPrompt } from "../server/prompts.ts";

describe("resolveOrchestratorTarget", () => {
  it("returns the same agent when no forward edge exists", () => {
    assert.equal(resolveOrchestratorTarget("A", {}), "A");
    assert.equal(resolveOrchestratorTarget("A", undefined), "A");
  });

  it("resolves single-hop and multi-hop chains", () => {
    assert.equal(resolveOrchestratorTarget("A", { A: "B" }), "B");
    assert.equal(resolveOrchestratorTarget("A", { A: "B", B: "C" }), "C");
    assert.equal(resolveOrchestratorTarget("B", { A: "B", B: "C" }), "C");
  });

  it("stops immediately when a cycle is encountered", () => {
    assert.equal(resolveOrchestratorTarget("A", { A: "B", B: "A" }), "A");
    assert.equal(resolveOrchestratorTarget("X", { X: "Y", Y: "Z", Z: "Y" }), "Y");
  });
});

describe("assertValidForwardEdge", () => {
  it("rejects self forward edges", () => {
    assert.throws(() => assertValidForwardEdge("A", "A", {}), /自身/);
  });

  it("rejects edges that would close a cycle", () => {
    assert.throws(
      () => assertValidForwardEdge("A", "C", { B: "A", C: "B" }),
      /环路/,
    );
  });

  it("rejects edges whose target chain reaches an existing cycle or returns to the source", () => {
    assert.throws(
      () => assertValidForwardEdge("A", "C", { A: "B", B: "A", C: "B" }),
      /环路/,
    );
    assert.throws(
      () => assertValidForwardEdge("X", "C", { C: "D", D: "C" }),
      /环路/,
    );
  });

  it("accepts acyclic forward edges", () => {
    assert.doesNotThrow(() => assertValidForwardEdge("A", "B", {}));
    assert.doesNotThrow(() => assertValidForwardEdge("A", "C", { A: "B", B: "C" }));
  });
});

describe("isHandoffReminderMessage", () => {
  it("detects messages prefixed with the handoff reminder marker", () => {
    assert.equal(isHandoffReminderMessage(`${HANDOFF_REMINDER_MARKER} 提醒`), true);
    assert.equal(isHandoffReminderMessage(`  ${HANDOFF_REMINDER_MARKER} 提醒`), true);
    assert.equal(isHandoffReminderMessage("普通用户消息"), false);
    assert.equal(isHandoffReminderMessage(`普通消息 ${HANDOFF_REMINDER_MARKER}`), false);
    assert.equal(isHandoffReminderMessage(undefined), false);
  });
});

describe("computeContextUsagePct", () => {
  it("computes one-decimal percentage and caps at 100", () => {
    assert.deepEqual(computeContextUsagePct({ contextWindowUsedTokens: 800, contextWindowMaxTokens: 1000 }), {
      used: 800,
      max: 1000,
      pct: 80,
    });
    assert.deepEqual(computeContextUsagePct({ contextWindowUsedTokens: 1, contextWindowMaxTokens: 3 }), {
      used: 1,
      max: 3,
      pct: 33.3,
    });
    assert.deepEqual(computeContextUsagePct({ contextWindowUsedTokens: 1200, contextWindowMaxTokens: 1000 }), {
      used: 1200,
      max: 1000,
      pct: 100,
    });
  });

  it("returns undefined when usage is missing or max is not positive", () => {
    assert.equal(computeContextUsagePct(undefined), undefined);
    assert.equal(computeContextUsagePct(null), undefined);
    assert.equal(computeContextUsagePct({}), undefined);
    assert.equal(computeContextUsagePct({ contextWindowUsedTokens: 100 }), undefined);
    assert.equal(
      computeContextUsagePct({ contextWindowUsedTokens: 100, contextWindowMaxTokens: 0 }),
      undefined,
    );
    assert.equal(
      computeContextUsagePct({ contextWindowUsedTokens: 100, contextWindowMaxTokens: -1 }),
      undefined,
    );
    assert.equal(
      computeContextUsagePct({ contextWindowUsedTokens: -1, contextWindowMaxTokens: 100 }),
      undefined,
    );
  });
});

describe("shouldRemindHandoff", () => {
  const base = {
    pct: 80,
    threshold: 80,
    cooldownMinutes: 10,
    nowMs: Date.parse("2025-01-01T10:00:00.000Z"),
  };

  it("disables when threshold is zero or negative", () => {
    assert.equal(shouldRemindHandoff({ ...base, threshold: 0 }), false);
    assert.equal(shouldRemindHandoff({ ...base, threshold: -5 }), false);
  });

  it("suppresses below threshold and allows at or above threshold", () => {
    assert.equal(shouldRemindHandoff({ ...base, pct: 79.9 }), false);
    assert.equal(shouldRemindHandoff({ ...base, pct: 80 }), true);
    assert.equal(shouldRemindHandoff({ ...base, pct: 95 }), true);
  });

  it("suppresses within cooldown and allows after cooldown", () => {
    assert.equal(
      shouldRemindHandoff({
        ...base,
        lastRemindedAt: "2025-01-01T09:55:00.000Z",
      }),
      false,
    );
    assert.equal(
      shouldRemindHandoff({
        ...base,
        lastRemindedAt: "2025-01-01T09:50:00.000Z",
      }),
      true,
    );
    assert.equal(
      shouldRemindHandoff({
        ...base,
        lastRemindedAt: "2025-01-01T09:49:59.999Z",
      }),
      true,
    );
  });
});

describe("buildHandoffPrompt", () => {
  it("includes briefing, old agent id, and route status snapshot", () => {
    const now = "2025-01-01T10:00:00.000Z";
    const text = buildHandoffPrompt({
      briefing: "目标：完成交接；待办：回归测试",
      oldAgentId: "old-orchestrator",
      tickets: [
        {
          ticketId: "T-1",
          title: "示例工单",
          status: "running",
          sessions: {},
          reviewRounds: 0,
          createdAt: now,
          updatedAt: now,
        },
      ],
      activeRuns: [
        {
          ticketId: "T-1",
          role: "impl",
          agentId: "agent-1",
          parentAgentId: "old-orchestrator",
          startedAt: now,
          lastActivityAt: now,
          consecutiveFailures: 0,
        },
      ],
    });
    assert.match(text, /old-orchestrator/);
    assert.match(text, /目标：完成交接；待办：回归测试/);
    assert.match(text, /route_status/);
    assert.match(text, /"tickets"/);
    assert.match(text, /"activeRuns"/);
    assert.match(text, /T-1/);
    assert.match(text, /无需重复派发/);
    assert.match(text, /自动路由到本会话/);
  });
});
