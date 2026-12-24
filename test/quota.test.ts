import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildRoleCandidates,
  evaluateProfileAvailability,
  isContextOverflowError,
  isOutputTruncationError,
  isQuotaOrUnavailableError,
  profileKey,
  selectNextFallback,
  type ProviderSnapshotLike,
  type ProviderUsageListLike,
} from "../shared/quota.ts";
import { routerSettingsSchema, type RoleProfile } from "../shared/settings.ts";

const piProfile: RoleProfile = {
  provider: "pi",
  model: "magpie/group/deepseep-flash",
  thinkingOptionId: "high",
};

const antigravityGemini: RoleProfile = {
  provider: "antigravity",
  model: "gemini-4-neon",
  modeId: "full-access",
};

const antigravityClaude: RoleProfile = {
  provider: "antigravity",
  model: "claude-sonnet",
  modeId: "full-access",
};

const codexProfile: RoleProfile = {
  provider: "codex",
  model: "company/gpt-6.2-sol",
};

function snapshotWith(
  entries: ProviderSnapshotLike["entries"],
): ProviderSnapshotLike {
  return { entries };
}

function usageWith(providers: ProviderUsageListLike["providers"]): ProviderUsageListLike {
  return { providers };
}

describe("profileKey", () => {
  it("treats undefined features and empty features as the same profile", () => {
    assert.equal(
      profileKey({ provider: "pi", model: "m" }),
      profileKey({ provider: "pi", model: "m", features: {} }),
    );
  });

  it("treats features with different key order as the same profile", () => {
    assert.equal(
      profileKey({ provider: "pi", model: "m", features: { a: 1, b: { c: 2, d: 3 } } }),
      profileKey({ provider: "pi", model: "m", features: { b: { d: 3, c: 2 }, a: 1 } }),
    );
  });

  it("模型名中的分隔符不会让可用候选被错误去重", () => {
    const primary = { provider: "pi", model: "a::b", modeId: "c" };
    const fallback = { provider: "pi", model: "a", modeId: "b::c" };
    assert.equal(selectNextFallback([primary, fallback], primary, []), fallback);
    assert.notEqual(profileKey(primary), profileKey({ ...primary, model: "a%3A%3Ab" }));
  });

  it("normalizes optional mode and thinking fields", () => {
    assert.equal(
      profileKey({ provider: "pi", model: "m" }),
      profileKey({ provider: "pi", model: "m", modeId: "", thinkingOptionId: "" }),
    );
    assert.notEqual(
      profileKey({ provider: "pi", model: "m", modeId: "full", thinkingOptionId: "high" }),
      profileKey({ provider: "pi", model: "m", modeId: "full", thinkingOptionId: "low" }),
    );
    assert.notEqual(
      profileKey({ provider: "pi", model: "m", modeId: "a" }),
      profileKey({ provider: "pi", model: "m", modeId: "b" }),
    );
  });
});

describe("buildRoleCandidates", () => {
  it("returns primary then roleFallbacks in order, deduplicated", () => {
    const settings = routerSettingsSchema.parse({
      roles: { impl: piProfile },
      roleFallbacks: {
        impl: [
          { ...piProfile },
          codexProfile,
          codexProfile,
          antigravityGemini,
        ],
      },
    });
    assert.deepEqual(buildRoleCandidates(settings, "impl"), [
      piProfile,
      codexProfile,
      antigravityGemini,
    ]);
  });

  it("keeps candidates that differ only by features", () => {
    const settings = routerSettingsSchema.parse({
      roles: { impl: { ...piProfile, features: { fast: true } } },
      roleFallbacks: {
        impl: [{ ...piProfile, features: { fast: false } }],
      },
    });
    assert.equal(buildRoleCandidates(settings, "impl").length, 2);
  });

  it("dedupes fallback candidates with reordered feature keys", () => {
    const settings = routerSettingsSchema.parse({
      roles: { impl: { ...piProfile, features: { a: 1, b: 2 } } },
      roleFallbacks: {
        impl: [{ ...piProfile, features: { b: 2, a: 1 } }],
      },
    });
    assert.deepEqual(buildRoleCandidates(settings, "impl"), [
      { ...piProfile, features: { a: 1, b: 2 } },
    ]);
  });

  it("returns only the primary when roleFallbacks is empty", () => {
    const settings = routerSettingsSchema.parse({});
    assert.deepEqual(buildRoleCandidates(settings, "review"), [
      settings.roles.review,
    ]);
  });

  it("dedupes exact fallback duplicates and keeps distinct thinking options", () => {
    const settings = routerSettingsSchema.parse({
      roles: { research: piProfile },
      roleFallbacks: {
        research: [
          { ...piProfile },
          { provider: "pi", model: piProfile.model, thinkingOptionId: "low" },
        ],
      },
    });
    assert.deepEqual(buildRoleCandidates(settings, "research"), [
      piProfile,
      { provider: "pi", model: piProfile.model, thinkingOptionId: "low" },
    ]);
  });

  it("keeps fallback profiles that differ only by missing optional fields", () => {
    const settings = routerSettingsSchema.parse({
      roles: { research: piProfile },
      roleFallbacks: {
        research: [{ provider: "pi", model: piProfile.model }],
      },
    });
    assert.deepEqual(buildRoleCandidates(settings, "research"), [
      piProfile,
      { provider: "pi", model: piProfile.model },
    ]);
  });
});

describe("selectNextFallback", () => {
  const candidates: RoleProfile[] = [piProfile, codexProfile, antigravityGemini];

  it("returns the first candidate that is neither current nor tried", () => {
    assert.deepEqual(selectNextFallback(candidates, piProfile, []), codexProfile);
    assert.deepEqual(
      selectNextFallback(candidates, piProfile, [codexProfile]),
      antigravityGemini,
    );
  });

  it("skips candidates equal to current by normalized key", () => {
    const current = { ...piProfile };
    assert.deepEqual(selectNextFallback(candidates, current, []), codexProfile);
  });

  it("selects candidates that differ only by features", () => {
    const plain = { provider: "pi", model: "m" };
    const withFeatures = { provider: "pi", model: "m", features: { fast: true } };
    assert.deepEqual(selectNextFallback([plain, withFeatures], plain, []), withFeatures);
    assert.equal(selectNextFallback([plain, withFeatures], plain, [withFeatures]), undefined);
  });

  it("returns undefined when no untried candidate remains", () => {
    assert.equal(
      selectNextFallback(candidates, piProfile, [codexProfile, antigravityGemini]),
      undefined,
    );
    assert.equal(selectNextFallback([piProfile], piProfile, []), undefined);
    assert.equal(selectNextFallback([], piProfile, []), undefined);
  });
});

describe("isQuotaOrUnavailableError", () => {
  it("matches explicit quota, rate limit, credit and unavailability errors", () => {
    const positives = [
      "quota exceeded for model",
      "Rate limit reached",
      "HTTP 429 Too Many Requests",
      "You have exhausted your credits",
      "Out of credits",
      "insufficient balance",
      "credit balance is too low",
      "billing account disabled",
      "provider unavailable",
      "Service Unavailable",
      "503 upstream error",
      "INSUFFICIENT_QUOTA",
      "CREDIT_EXHAUSTED",
      "RESOURCE_EXHAUSTED",
      "too many requests",
      "rate_limit_exceeded",
    ];
    for (const message of positives) {
      assert.equal(isQuotaOrUnavailableError(message), true, message);
    }
  });

  it("excludes ordinary stream closure and process interruption errors", () => {
    const negatives = [
      "upstream stream closed unexpectedly",
      "request aborted",
      "Aborted",
      "process terminated by SIGTERM",
      "unexpected EOF",
      "socket hang up",
      "insufficient permissions",
      "retry budget exhausted",
      "job 14290 failed",
      "port 5031 refused",
      "context window exceeded",
      "invalid model id",
    ];
    for (const message of negatives) {
      assert.equal(isQuotaOrUnavailableError(message), false, message);
    }
  });

  it("excludes messages that also contain a non-quota interruption marker", () => {
    assert.equal(isQuotaOrUnavailableError("upstream stream closed after 503"), false);
    assert.equal(isQuotaOrUnavailableError("aborted: quota check canceled"), false);
  });
});

describe("isOutputTruncationError", () => {
  it("matches output token truncation errors across codex and provider formats", () => {
    const positives = [
      "Incomplete response returned, reason: max_output_tokens",
      "[System Error] Incomplete response returned, reason: max_output_tokens\n\ncode: other",
      "incomplete: max_output_tokens",
      '{"incomplete_details":{"reason":"max_output_tokens"}}',
      "finish_reason: length",
      '{"stop_reason": "max_tokens"}',
      "max_output_tokens limit reached",
      "response stopped due to output token limit",
    ];
    for (const message of positives) {
      assert.equal(isOutputTruncationError(message), true, message);
    }
  });

  it("excludes context-window errors, content filters, and shell tool max_output_tokens params", () => {
    const negatives = [
      '{"cmd":"sed -n 1,50p foo.go","max_output_tokens":12000}',
      "Incomplete response returned, reason: content_filter",
      "context window exceeded",
      "maximum context length reached: reason: max_output_tokens",
      "quota exceeded for model",
      "write EPIPE",
    ];
    for (const message of negatives) {
      assert.equal(isOutputTruncationError(message), false, message);
    }
  });
});

describe("isContextOverflowError", () => {
  it("matches prompt-too-long and context-window overflow errors across providers", () => {
    const positives = [
      'company: {"code":11115,"msg":"prompt is too long: 1112628 tokens > 1048576 maximum"}',
      "context window exceeded",
      "This model's maximum context length is 272000 tokens",
      "Input is too long for requested model",
      "request too large: 500000 tokens",
    ];
    for (const message of positives) {
      assert.equal(isContextOverflowError(message), true, message);
      assert.equal(isOutputTruncationError(message), false, message);
    }
  });

  it("excludes output truncation, quota errors, and ordinary failures", () => {
    const negatives = [
      "Incomplete response returned, reason: max_output_tokens",
      "HTTP 429 Too Many Requests",
      "write EPIPE",
    ];
    for (const message of negatives) {
      assert.equal(isContextOverflowError(message), false, message);
    }
  });
});

describe("evaluateProfileAvailability", () => {
  it("skips snapshot checks when snapshot is missing or has no entries", () => {
    assert.deepEqual(
      evaluateProfileAvailability(piProfile, undefined, undefined, 0),
      { available: true },
    );
    assert.deepEqual(
      evaluateProfileAvailability(piProfile, snapshotWith([]), undefined, 0),
      { available: true },
    );
  });

  it("rejects disabled, non-ready, or missing snapshot providers", () => {
    const disabled = snapshotWith([
      { provider: "pi", enabled: false, status: "ready" },
    ]);
    const notReady = snapshotWith([
      { provider: "pi", enabled: true, status: "loading" },
    ]);
    const missing = snapshotWith([
      { provider: "codex", enabled: true, status: "ready" },
    ]);
    assert.equal(
      evaluateProfileAvailability(piProfile, disabled, undefined, 0).available,
      false,
    );
    assert.equal(
      evaluateProfileAvailability(piProfile, notReady, undefined, 0).available,
      false,
    );
    assert.equal(
      evaluateProfileAvailability(piProfile, missing, undefined, 0).available,
      false,
    );
    assert.equal(
      evaluateProfileAvailability(
        piProfile,
        snapshotWith([{ provider: "pi", enabled: true, status: "ready" }]),
        undefined,
        0,
      ).available,
      true,
    );
  });

  it("reports a reason when the snapshot rejects a provider", () => {
    const result = evaluateProfileAvailability(
      piProfile,
      snapshotWith([{ provider: "pi", enabled: false, status: "ready" }]),
      undefined,
      0,
    );
    assert.equal(result.available, false);
    if (!result.available) assert.match(result.reason, /pi/);
  });

  it("does not treat unsupported, unavailable, or missing usage reports as exhausted", () => {
    const unavailableUsage = usageWith([
      { providerId: "pi", status: "unavailable", windows: [{ id: "5h", label: "5h", remainingPct: 0 }] },
      { providerId: "codex", status: "error", windows: [{ id: "5h", label: "5h", remainingPct: 0 }] },
    ]);
    assert.deepEqual(
      evaluateProfileAvailability(piProfile, undefined, unavailableUsage, 50),
      { available: true },
    );
    assert.deepEqual(
      evaluateProfileAvailability(codexProfile, undefined, unavailableUsage, 50),
      { available: true },
    );
    assert.deepEqual(
      evaluateProfileAvailability(
        piProfile,
        undefined,
        usageWith([]),
        50,
      ),
      { available: true },
    );
    assert.deepEqual(
      evaluateProfileAvailability(
        piProfile,
        undefined,
        usageWith([{ providerId: "codex", status: "available", windows: [] }]),
        50,
      ),
      { available: true },
    );
  });

  it("triggers fallback when remainingPct is at or below the threshold", () => {
    const usage = usageWith([
      {
        providerId: "codex",
        status: "available",
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 10 }],
      },
    ]);
    assert.equal(
      evaluateProfileAvailability(codexProfile, undefined, usage, 10).available,
      false,
    );
    assert.equal(
      evaluateProfileAvailability(codexProfile, undefined, usage, 20).available,
      false,
    );
    assert.equal(
      evaluateProfileAvailability(codexProfile, undefined, usage, 9).available,
      true,
    );
  });

  it("treats 0 threshold as exhausted only at 0%", () => {
    const zero = usageWith([
      {
        providerId: "codex",
        status: "available",
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 0 }],
      },
    ]);
    const positive = usageWith([
      {
        providerId: "codex",
        status: "available",
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 0.5 }],
      },
    ]);
    assert.equal(
      evaluateProfileAvailability(codexProfile, undefined, zero, 0).available,
      false,
    );
    assert.equal(
      evaluateProfileAvailability(codexProfile, undefined, positive, 0).available,
      true,
    );
  });

  it("ignores windows with missing, null, or non-finite remainingPct", () => {
    const usage = usageWith([
      {
        providerId: "codex",
        status: "available",
        windows: [
          { id: "a", label: "A" },
          { id: "b", label: "B", remainingPct: null },
          { id: "c", label: "C", remainingPct: Number.NaN },
          { id: "d", label: "D", remainingPct: Number.POSITIVE_INFINITY },
        ],
      },
    ]);
    assert.deepEqual(
      evaluateProfileAvailability(codexProfile, undefined, usage, 100),
      { available: true },
    );
  });

  it("matches only non-gemini windows for antigravity gemini models", () => {
    const usage = usageWith([
      {
        providerId: "antigravity",
        status: "available",
        windows: [
          { id: "gemini-3p", label: "Gemini 3P", remainingPct: 0 },
          { id: "third-party-gemini", label: "Gemini Third-Party", remainingPct: 0 },
          { id: "gemini-pro", label: "Gemini Pro", remainingPct: 80 },
        ],
      },
    ]);
    assert.equal(
      evaluateProfileAvailability(antigravityGemini, undefined, usage, 10).available,
      true,
    );
    const geminiLow = usageWith([
      {
        providerId: "antigravity",
        status: "available",
        windows: [{ id: "gemini-pro", label: "Gemini Pro", remainingPct: 5 }],
      },
    ]);
    assert.equal(
      evaluateProfileAvailability(antigravityGemini, undefined, geminiLow, 10).available,
      false,
    );
  });

  it("matches only 3p, claude, or gpt windows for antigravity non-gemini models", () => {
    const geminiOnly = usageWith([
      {
        providerId: "antigravity",
        status: "available",
        windows: [{ id: "gemini-pro", label: "Gemini Pro", remainingPct: 0 }],
      },
    ]);
    assert.equal(
      evaluateProfileAvailability(antigravityClaude, undefined, geminiOnly, 10).available,
      true,
    );
    const thirdParty = usageWith([
      {
        providerId: "antigravity",
        status: "available",
        windows: [{ id: "3p-claude", label: "Claude 3P", remainingPct: 0 }],
      },
    ]);
    assert.equal(
      evaluateProfileAvailability(antigravityClaude, undefined, thirdParty, 10).available,
      false,
    );
    const gptWindow = usageWith([
      {
        providerId: "antigravity",
        status: "available",
        windows: [{ id: "gpt-usage", label: "GPT", remainingPct: 2 }],
      },
    ]);
    assert.equal(
      evaluateProfileAvailability(
        { provider: "antigravity", model: "gpt-6" },
        undefined,
        gptWindow,
        10,
      ).available,
      false,
    );
  });

  it("excludes third-party windows for non-antigravity providers", () => {
    const usage = usageWith([
      {
        providerId: "codex",
        status: "available",
        windows: [
          { id: "3p", label: "Third Party", remainingPct: 0 },
          { id: "weekly", label: "Weekly", remainingPct: 50 },
        ],
      },
    ]);
    assert.equal(
      evaluateProfileAvailability(codexProfile, undefined, usage, 10).available,
      true,
    );
  });

  it("reports snapshot rejection before quota checks", () => {
    const snapshot = snapshotWith([
      { provider: "codex", enabled: true, status: "error" },
    ]);
    const usage = usageWith([
      {
        providerId: "codex",
        status: "available",
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 0 }],
      },
    ]);
    const result = evaluateProfileAvailability(codexProfile, snapshot, usage, 10);
    assert.equal(result.available, false);
    if (!result.available) assert.match(result.reason, /状态/);
  });
});
