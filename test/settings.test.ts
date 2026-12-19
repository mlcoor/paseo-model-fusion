import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_ROUTER_SETTINGS,
  routerSettingsSchema,
} from "../server/settings.ts";

describe("routerSettingsSchema", () => {
  it("defaults instructionMode to compact and validates allowed modes", () => {
    assert.equal(routerSettingsSchema.parse({}).instructionMode, "compact");
    assert.equal(DEFAULT_ROUTER_SETTINGS.instructionMode, "compact");
    assert.equal(routerSettingsSchema.parse({ instructionMode: "off" }).instructionMode, "off");
    assert.equal(routerSettingsSchema.parse({ instructionMode: "full" }).instructionMode, "full");
    assert.equal(routerSettingsSchema.safeParse({ instructionMode: "invalid" }).success, false);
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
    assert.equal(values.instructionMode, "compact");
    assert.deepEqual(values.roleFallbacks, {
      research: [],
      plan: [],
      impl: [],
      review: [],
    });
  });
});
