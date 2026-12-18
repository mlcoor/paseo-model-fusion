import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_ROUTER_SETTINGS,
  routerSettingsSchema,
} from "../server/settings.ts";

describe("routerSettingsSchema", () => {
  it("defaults autoInstructions to true and allows disabling it", () => {
    assert.equal(routerSettingsSchema.parse({}).autoInstructions, true);
    assert.equal(DEFAULT_ROUTER_SETTINGS.autoInstructions, true);
    assert.equal(
      routerSettingsSchema.parse({ autoInstructions: false }).autoInstructions,
      false,
    );
  });

  it("applies all v1 defaults when config is empty", () => {
    const values = routerSettingsSchema.parse({});
    assert.deepEqual(values.limits, {
      maxConcurrentWriteReview: 5,
      maxConcurrentResearch: 6,
      maxReviewRounds: 2,
      minRemainingQuotaPct: 0,
    });
    assert.deepEqual(values.roleFallbacks, {
      research: [],
      plan: [],
      impl: [],
      review: [],
    });
    assert.deepEqual(values.contextHandoff, {
      enabled: true,
      cooldownMinutes: 10,
      thresholds: {
        orchestrator: 80,
        research: 80,
        plan: 80,
        impl: 80,
        review: 80,
      },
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
      minRemainingQuotaPct: 0,
    });
    assert.equal(values.watchdog.pollIntervalMinutes, 5);
    assert.equal(values.watchdog.forwardCompletion, false);
    assert.equal(values.watchdog.silenceTimeoutMinutes, 20);
    assert.equal(values.watchdog.maxConsecutiveFailures, 3);
  });

  it("accepts minRemainingQuotaPct within 0-100 and rejects out-of-range values", () => {
    const zero = routerSettingsSchema.parse({ limits: { minRemainingQuotaPct: 0 } });
    assert.equal(zero.limits.minRemainingQuotaPct, 0);
    const hundred = routerSettingsSchema.parse({ limits: { minRemainingQuotaPct: 100 } });
    assert.equal(hundred.limits.minRemainingQuotaPct, 100);
    const fractional = routerSettingsSchema.parse({ limits: { minRemainingQuotaPct: 12.5 } });
    assert.equal(fractional.limits.minRemainingQuotaPct, 12.5);
    assert.equal(routerSettingsSchema.safeParse({ limits: { minRemainingQuotaPct: -1 } }).success, false);
    assert.equal(routerSettingsSchema.safeParse({ limits: { minRemainingQuotaPct: 101 } }).success, false);
  });

  it("fills partial roleFallbacks overrides with empty arrays per role", () => {
    const values = routerSettingsSchema.parse({
      roleFallbacks: {
        impl: [
          { provider: "codex", model: "company/gpt-6.2-sol" },
          { provider: "antigravity", model: "gemini-4-neon", modeId: "full-access" },
        ],
        review: [{ provider: "pi", model: "magpie/group/deepseep-flash" }],
      },
    });
    assert.deepEqual(values.roleFallbacks.research, []);
    assert.deepEqual(values.roleFallbacks.plan, []);
    assert.deepEqual(values.roleFallbacks.impl, [
      { provider: "codex", model: "company/gpt-6.2-sol" },
      { provider: "antigravity", model: "gemini-4-neon", modeId: "full-access" },
    ]);
    assert.deepEqual(values.roleFallbacks.review, [
      { provider: "pi", model: "magpie/group/deepseep-flash" },
    ]);
  });

  it("keeps existing v1 settings compatible without roleFallbacks or quota threshold", () => {
    const values = routerSettingsSchema.parse({
      limits: {
        maxConcurrentWriteReview: 3,
        maxConcurrentResearch: 4,
        maxReviewRounds: 1,
      },
      watchdog: { enabled: false },
      roles: {
        research: { provider: "pi", model: "magpie/group/deepseep-flash", thinkingOptionId: "high" },
        plan: { provider: "antigravity", model: "gemini-4-neon", modeId: "full-access", thinkingOptionId: "high" },
        impl: { provider: "pi", model: "magpie/group/deepseep-flash", thinkingOptionId: "high" },
        review: { provider: "codex", model: "company/gpt-6.2-sol", modeId: "full-access", thinkingOptionId: "high" },
      },
    });
    assert.equal(values.limits.minRemainingQuotaPct, 0);
    assert.equal(values.autoInstructions, true);
    assert.deepEqual(values.roleFallbacks, {
      research: [],
      plan: [],
      impl: [],
      review: [],
    });
  });

  it("fills partial contextHandoff overrides with defaults", () => {
    const values = routerSettingsSchema.parse({
      contextHandoff: {
        enabled: false,
        thresholds: { orchestrator: 70, impl: 0 },
      },
    });
    assert.equal(values.contextHandoff.enabled, false);
    assert.equal(values.contextHandoff.cooldownMinutes, 10);
    assert.deepEqual(values.contextHandoff.thresholds, {
      orchestrator: 70,
      research: 80,
      plan: 80,
      impl: 0,
      review: 80,
    });
  });

  it("accepts contextHandoff thresholds within 0-100 integers and rejects invalid values", () => {
    const zero = routerSettingsSchema.parse({ contextHandoff: { thresholds: { review: 0 } } });
    assert.equal(zero.contextHandoff.thresholds.review, 0);
    const hundred = routerSettingsSchema.parse({ contextHandoff: { thresholds: { review: 100 } } });
    assert.equal(hundred.contextHandoff.thresholds.review, 100);
    assert.equal(routerSettingsSchema.safeParse({ contextHandoff: { thresholds: { review: -1 } } }).success, false);
    assert.equal(routerSettingsSchema.safeParse({ contextHandoff: { thresholds: { review: 101 } } }).success, false);
    assert.equal(routerSettingsSchema.safeParse({ contextHandoff: { thresholds: { review: 80.5 } } }).success, false);
    assert.equal(routerSettingsSchema.safeParse({ contextHandoff: { cooldownMinutes: 0 } }).success, false);
    assert.equal(routerSettingsSchema.safeParse({ contextHandoff: { cooldownMinutes: -1 } }).success, false);
  });
});
