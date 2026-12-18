import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { routerSettingsSchema } from "../server/settings.ts";

describe("routerSettingsSchema", () => {
  it("applies all v1 defaults when config is empty", () => {
    const values = routerSettingsSchema.parse({});
    assert.deepEqual(values.limits, {
      maxConcurrentWriteReview: 5,
      maxConcurrentResearch: 6,
      maxReviewRounds: 2,
    });
    assert.deepEqual(values.watchdog, {
      enabled: true,
      pollIntervalMinutes: 2,
      silenceTimeoutMinutes: 20,
      maxTurnMinutes: 120,
      maxConsecutiveFailures: 3,
      alertCooldownMinutes: 30,
      forwardCompletion: true,
    });
    assert.deepEqual(values.roles.research, {
      provider: "pi",
      model: "magpie/group/deepseep-flash",
      thinkingOptionId: "high",
    });
    assert.deepEqual(values.roles.plan, {
      provider: "antigravity",
      model: "gemini-4-neon",
      modeId: "full-access",
      thinkingOptionId: "high",
    });
    assert.deepEqual(values.roles.impl, {
      provider: "pi",
      model: "magpie/group/deepseep-flash",
      thinkingOptionId: "high",
    });
    assert.deepEqual(values.roles.review, {
      provider: "codex",
      model: "company/gpt-6.2-sol",
      modeId: "full-access",
      thinkingOptionId: "high",
    });
  });

  it("allows overriding a single role while keeping other role defaults", () => {
    const values = routerSettingsSchema.parse({
      roles: {
        research: { provider: "pi", model: "custom/model" },
      },
    });
    assert.deepEqual(values.roles.research, { provider: "pi", model: "custom/model" });
    assert.deepEqual(values.roles.plan, {
      provider: "antigravity",
      model: "gemini-4-neon",
      modeId: "full-access",
      thinkingOptionId: "high",
    });
    assert.deepEqual(values.roles.impl, {
      provider: "pi",
      model: "magpie/group/deepseep-flash",
      thinkingOptionId: "high",
    });
    assert.deepEqual(values.roles.review, {
      provider: "codex",
      model: "company/gpt-6.2-sol",
      modeId: "full-access",
      thinkingOptionId: "high",
    });
  });

  it("fills partial limits and watchdog overrides with defaults", () => {
    const values = routerSettingsSchema.parse({
      limits: { maxReviewRounds: 4 },
      watchdog: { pollIntervalMinutes: 5, forwardCompletion: false },
    });
    assert.deepEqual(values.limits, {
      maxConcurrentWriteReview: 5,
      maxConcurrentResearch: 6,
      maxReviewRounds: 4,
    });
    assert.equal(values.watchdog.pollIntervalMinutes, 5);
    assert.equal(values.watchdog.forwardCompletion, false);
    assert.equal(values.watchdog.silenceTimeoutMinutes, 20);
    assert.equal(values.watchdog.maxConsecutiveFailures, 3);
  });
});
