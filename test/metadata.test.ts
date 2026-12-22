import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GUIDANCE_OPTIONS, guidancePatch, guidanceSettings, resolveGuidance } from "../shared/metadata.ts";
import { ROUTER_LABELS } from "../shared/instructions.ts";
import { DEFAULT_ROUTER_SETTINGS } from "../shared/settings.ts";

describe("routing guidance selector", () => {
  it("defaults to Fusion and respects disabled legacy guidance", () => {
    assert.equal(resolveGuidance(DEFAULT_ROUTER_SETTINGS, {}), "fusion");
    assert.equal(resolveGuidance(DEFAULT_ROUTER_SETTINGS, {
      [ROUTER_LABELS.instructions]: false,
      [ROUTER_LABELS.collaborationMode]: "fusion",
    }), "off");
    assert.deepEqual(guidanceSettings("off"), { autoInstructions: false, collaborationMode: "classic" });
  });

  for (const preset of GUIDANCE_OPTIONS) {
    it(`switches all three modes atomically from ${preset.value}`, () => {
      const defaults = guidanceSettings(preset.value);
      for (const { value } of GUIDANCE_OPTIONS) {
        const patch = guidancePatch(defaults, value);
        assert.equal(resolveGuidance(defaults, patch), value);
        assert.equal(Object.keys(patch).length, 2);
        if (value === preset.value) {
          assert.deepEqual(Object.values(patch), [null, null]);
          continue;
        }
        assert.equal(resolveGuidance(guidanceSettings("off"), patch), value);
        assert.equal(resolveGuidance(guidanceSettings("fusion"), patch), value);
      }
    });
  }
});
