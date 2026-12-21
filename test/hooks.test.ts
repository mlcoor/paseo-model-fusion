import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildFailureRecoveryHint,
  classifyTurnFailure,
  formatOutcomeError,
} from "../server/hooks.ts";
import { routerSettingsSchema, type RoleProfile } from "../shared/settings.ts";
import type { TicketSession } from "../server/types.ts";

const primaryImpl: RoleProfile = {
  provider: "codex",
  model: "group/deepseep-flash",
  modeId: "full-access",
  thinkingOptionId: "high",
};

const fallbackImpl: RoleProfile = {
  provider: "codex",
  model: "company/gpt-6.2-sol",
  modeId: "full-access",
  thinkingOptionId: "medium",
};

const sessionWithoutFallback: TicketSession = {
  agentId: "agent-impl-1",
  role: "impl",
  profile: primaryImpl,
  workspaceId: "ws-1",
  createdAt: "2026-12-21T00:00:00.000Z",
  consecutiveFailures: 1,
};

describe("formatOutcomeError and classifyTurnFailure", () => {
  it("formats error message with optional code without duplicating code", () => {
    assert.equal(
      formatOutcomeError({
        message: "Incomplete response returned, reason: max_output_tokens",
        code: "other",
      }),
      "Incomplete response returned, reason: max_output_tokens (code: other)",
    );
    assert.equal(
      formatOutcomeError({ message: "failed with code: other", code: "other" }),
      "failed with code: other",
    );
    assert.equal(formatOutcomeError({ message: "", code: "other" }), "code: other");
  });

  it("classifies output truncation from either outcome error or timeline summary", () => {
    const fromOutcome = classifyTurnFailure(
      "Incomplete response returned, reason: max_output_tokens (code: other)",
      "",
    );
    assert.equal(fromOutcome.kind, "output_truncated");
    assert.match(fromOutcome.message ?? "", /max_output_tokens/);

    const fromSummary = classifyTurnFailure(
      "turn failed",
      "[System Error] Incomplete response returned, reason: max_output_tokens\n\ncode: other",
    );
    assert.equal(fromSummary.kind, "output_truncated");
    assert.equal(fromSummary.message, "turn failed");
  });

  it("keeps ordinary failures unclassified and compacts long messages", () => {
    const longMessage = `write EPIPE ${"x".repeat(300)}`;
    const result = classifyTurnFailure(longMessage, "");
    assert.equal(result.kind, undefined);
    assert.ok(result.message !== undefined);
    assert.ok(result.message.length <= 241);
    assert.ok(result.message.endsWith("…"));
  });
});

describe("buildFailureRecoveryHint", () => {
  it("directs orchestrator to start a fresh route_delegate session on output truncation without fallback", () => {
    const settings = routerSettingsSchema.parse({
      roles: { impl: primaryImpl },
      roleFallbacks: { impl: [] },
    });
    const hint = buildFailureRecoveryHint({
      settings,
      session: sessionWithoutFallback,
      role: "impl",
      ticketId: "899",
      failureKind: "output_truncated",
      errorText: "Incomplete response returned, reason: max_output_tokens",
    });
    assert.match(hint, /单步输出截断/);
    assert.match(hint, /禁止继续 route_resume/);
    assert.match(hint, /route_delegate\(\{ ticketId: "899", role: "impl", prompt: "\.\.\." \}\)/);
    assert.doesNotMatch(hint, /useFallback: true/);
  });

  it("mentions useFallback option on output truncation when an untried fallback exists", () => {
    const settings = routerSettingsSchema.parse({
      roles: { impl: primaryImpl },
      roleFallbacks: { impl: [fallbackImpl] },
    });
    const hint = buildFailureRecoveryHint({
      settings,
      session: sessionWithoutFallback,
      role: "impl",
      ticketId: "899",
      failureKind: "output_truncated",
      errorText: "Incomplete response returned, reason: max_output_tokens",
    });
    assert.match(hint, /单步输出截断/);
    assert.match(hint, /useFallback: true/);

    const exhaustedHint = buildFailureRecoveryHint({
      settings,
      session: { ...sessionWithoutFallback, triedProfiles: [fallbackImpl] },
      role: "impl",
      ticketId: "899",
      failureKind: "output_truncated",
      errorText: "Incomplete response returned, reason: max_output_tokens",
    });
    assert.doesNotMatch(exhaustedHint, /useFallback: true/);
  });

  it("preserves quota fallback hint for quota errors and returns empty for unrelated errors", () => {
    const settings = routerSettingsSchema.parse({
      roles: { impl: primaryImpl },
      roleFallbacks: { impl: [fallbackImpl] },
    });
    const quotaHint = buildFailureRecoveryHint({
      settings,
      session: sessionWithoutFallback,
      role: "impl",
      ticketId: "899",
      failureKind: undefined,
      errorText: "HTTP 429 rate limit exceeded",
    });
    assert.match(quotaHint, /额度\/可用性错误/);
    assert.match(quotaHint, /useFallback: true/);

    const ordinaryHint = buildFailureRecoveryHint({
      settings,
      session: sessionWithoutFallback,
      role: "impl",
      ticketId: "899",
      failureKind: undefined,
      errorText: "write EPIPE",
    });
    assert.equal(ordinaryHint, "");
  });
});
