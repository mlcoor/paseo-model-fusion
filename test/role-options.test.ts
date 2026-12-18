import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildSelectOptions, resolveRoleCascade, type ProviderOption } from "../shared/role-options.ts";
import type { RoleProfile } from "../shared/settings.ts";

const providers: ProviderOption[] = [
  {
    provider: "pi",
    label: "Pi",
    models: [
      {
        id: "magpie/group/deepseep-flash",
        label: "DeepSeek Flash",
        isDefault: true,
        thinkingOptions: [
          { id: "high", label: "High", isDefault: true },
          { id: "low", label: "Low" },
        ],
      },
      { id: "pi/other", label: "Other" },
    ],
  },
  {
    provider: "codex",
    label: "Codex",
    defaultModeId: "full-access",
    modes: [
      { id: "read-only", label: "Read only" },
      { id: "full-access", label: "Full access" },
    ],
    models: [
      { id: "company/gpt-6.2-sol", label: "GPT 6.2 Sol", isDefault: true },
      { id: "company/gpt-6.2-mini", label: "GPT 6.2 Mini" },
    ],
  },
];

describe("buildSelectOptions", () => {
  it("keeps empty option and appends a custom current value", () => {
    const options = buildSelectOptions(
      [
        { value: "", label: "省略" },
        { value: "a", label: "A" },
        { value: "a", label: "重复" },
      ],
      "custom/model",
    );
    assert.deepEqual(options, [
      { value: "", label: "省略" },
      { value: "a", label: "A" },
      { value: "custom/model", label: "custom/model" },
    ]);
  });

  it("does not duplicate current value when present", () => {
    const options = buildSelectOptions([{ value: "a", label: "A" }], "a");
    assert.deepEqual(options, [{ value: "a", label: "A" }]);
  });
});

describe("resolveRoleCascade", () => {
  it("falls back to new provider defaults when switching provider", () => {
    const profile: RoleProfile = {
      provider: "pi",
      model: "magpie/group/deepseep-flash",
      thinkingOptionId: "high",
    };
    const next = resolveRoleCascade(profile, { provider: "codex" }, providers);
    assert.deepEqual(next, {
      provider: "codex",
      model: "company/gpt-6.2-sol",
      modeId: "full-access",
    });
  });

  it("keeps model, mode and thinking option that exist on the new provider", () => {
    const profile: RoleProfile = {
      provider: "codex",
      model: "company/gpt-6.2-mini",
      modeId: "read-only",
    };
    const next = resolveRoleCascade(
      profile,
      { provider: "codex" },
      providers,
    );
    assert.deepEqual(next, {
      provider: "codex",
      model: "company/gpt-6.2-mini",
      modeId: "read-only",
    });
  });

  it("omits modeId when the provider has no modes", () => {
    const profile: RoleProfile = {
      provider: "codex",
      model: "company/gpt-6.2-sol",
      modeId: "full-access",
      thinkingOptionId: "high",
    };
    const next = resolveRoleCascade(profile, { provider: "pi" }, providers);
    assert.deepEqual(next, {
      provider: "pi",
      model: "magpie/group/deepseep-flash",
      thinkingOptionId: "high",
    });
  });

  it("picks model default thinking option when model changes", () => {
    const profile: RoleProfile = {
      provider: "pi",
      model: "magpie/group/deepseep-flash",
      thinkingOptionId: "high",
    };
    const next = resolveRoleCascade(
      profile,
      { model: "pi/other" },
      providers,
    );
    assert.deepEqual(next, {
      provider: "pi",
      model: "pi/other",
    });
  });

  it("preserves custom model and thinking option when model is typed manually", () => {
    const profile: RoleProfile = {
      provider: "pi",
      model: "magpie/group/deepseep-flash",
      thinkingOptionId: "high",
    };
    const next = resolveRoleCascade(profile, { model: "custom/model" }, providers);
    assert.deepEqual(next, {
      provider: "pi",
      model: "custom/model",
      thinkingOptionId: "high",
    });
  });

  it("honours explicit empty modeId and thinkingOptionId", () => {
    const profile: RoleProfile = {
      provider: "codex",
      model: "company/gpt-6.2-sol",
      modeId: "full-access",
      thinkingOptionId: "high",
    };
    const next = resolveRoleCascade(profile, { modeId: "", thinkingOptionId: "" }, providers);
    assert.deepEqual(next, {
      provider: "codex",
      model: "company/gpt-6.2-sol",
    });
  });

  it("keeps values when provider catalog is unavailable", () => {
    const profile: RoleProfile = {
      provider: "custom-provider",
      model: "custom/model",
      modeId: "custom-mode",
      thinkingOptionId: "custom-thinking",
    };
    const next = resolveRoleCascade(profile, { provider: "custom-provider" }, []);
    assert.deepEqual(next, profile);
  });

  it("keeps an explicitly omitted mode when only the model changes", () => {
    const profile: RoleProfile = {
      provider: "codex",
      model: "company/gpt-6.2-sol",
    };
    const next = resolveRoleCascade(profile, { model: "company/gpt-6.2-mini" }, providers);
    assert.deepEqual(next, {
      provider: "codex",
      model: "company/gpt-6.2-mini",
    });
  });
});
