import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_ROUTER_SETTINGS,
  resolveCollaborationMode,
  routerSettingsSchema,
  toggleCollaborationModeOverride,
} from "../server/settings.ts";
import { resolveCollaborationModeFromMetadata, ROUTER_LABELS } from "../shared/instructions.ts";

describe("routerSettingsSchema", () => {
  it("defaults autoInstructions to true and allows disabling it", () => {
    assert.equal(routerSettingsSchema.parse({}).autoInstructions, true);
    assert.equal(DEFAULT_ROUTER_SETTINGS.autoInstructions, true);
    assert.equal(
      routerSettingsSchema.parse({ autoInstructions: false }).autoInstructions,
      false,
    );
  });

  it("applies all defaults including per-role concurrency limits when config is empty", () => {
    const values = routerSettingsSchema.parse({});
    assert.deepEqual(values.limits, {
      maxConcurrentByRole: {
        research: 6,
        plan: 3,
        impl: 5,
        review: 5,
      },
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

  it("fills partial per-role limits and watchdog overrides with defaults", () => {
    const values = routerSettingsSchema.parse({
      limits: {
        maxConcurrentByRole: { plan: 2, review: 4 },
        maxReviewRounds: 4,
      },
      watchdog: { pollIntervalMinutes: 5, forwardCompletion: false },
    });
    assert.deepEqual(values.limits, {
      maxConcurrentByRole: {
        research: 6,
        plan: 2,
        impl: 5,
        review: 4,
      },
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

  it("rejects non-positive or non-integer per-role concurrency limits", () => {
    assert.equal(
      routerSettingsSchema.safeParse({ limits: { maxConcurrentByRole: { impl: 0 } } }).success,
      false,
    );
    assert.equal(
      routerSettingsSchema.safeParse({ limits: { maxConcurrentByRole: { review: 1.5 } } }).success,
      false,
    );
  });
});

describe("collaboration mode settings", () => {
  it("defaults collaborationMode to fusion when the field is missing", () => {
    assert.equal(routerSettingsSchema.parse({}).collaborationMode, "fusion");
    assert.equal(DEFAULT_ROUTER_SETTINGS.collaborationMode, "fusion");
  });

  it("persists an explicit classic choice and rejects unknown modes", () => {
    const values = routerSettingsSchema.parse({ collaborationMode: "classic" });
    assert.equal(values.collaborationMode, "classic");
    assert.equal(routerSettingsSchema.safeParse({ collaborationMode: "hybrid" }).success, false);
  });

  it("lets a valid session override win over the default mode", () => {
    assert.equal(resolveCollaborationMode("fusion", "classic"), "classic");
    assert.equal(resolveCollaborationMode("classic", "fusion"), "fusion");
    assert.equal(resolveCollaborationMode("fusion", undefined), "fusion");
    assert.equal(resolveCollaborationMode("classic", null), "classic");
    assert.equal(resolveCollaborationMode("fusion", "other"), "fusion");
  });

  it("reads the session override from metadata and writes null when it matches default", () => {
    assert.equal(
      resolveCollaborationModeFromMetadata("fusion", {
        [ROUTER_LABELS.collaborationMode]: "classic",
      }),
      "classic",
    );
    assert.equal(resolveCollaborationModeFromMetadata("classic", {}), "classic");
    assert.equal(toggleCollaborationModeOverride("fusion", "classic"), "classic");
    assert.equal(toggleCollaborationModeOverride("fusion", "fusion"), null);
    assert.equal(toggleCollaborationModeOverride("classic", "fusion"), "fusion");
    assert.equal(toggleCollaborationModeOverride("classic", "classic"), null);
  });
});

describe("collaboration mode persistence with real files", () => {
  it("round-trips an explicit classic choice and keeps missing fields on fusion", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-settings-"));
    try {
      const filePath = join(dir, "settings.json");
      await writeFile(
        filePath,
        JSON.stringify({ collaborationMode: "classic", autoInstructions: false }),
        "utf8",
      );
      const explicit = routerSettingsSchema.parse(JSON.parse(await readFile(filePath, "utf8")));
      assert.equal(explicit.collaborationMode, "classic");
      assert.equal(explicit.autoInstructions, false);

      await writeFile(filePath, JSON.stringify({ limits: { maxReviewRounds: 3 } }), "utf8");
      const upgraded = routerSettingsSchema.parse(JSON.parse(await readFile(filePath, "utf8")));
      assert.equal(upgraded.collaborationMode, "fusion");
      assert.equal(upgraded.limits.maxReviewRounds, 3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
