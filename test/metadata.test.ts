import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GUIDANCE_OPTIONS, guidancePatch, guidanceSettings, resolveGuidance } from "../shared/metadata.ts";
import { ROUTER_LABELS } from "../shared/instructions.ts";
import { DEFAULT_ROUTER_SETTINGS } from "../shared/settings.ts";

describe("fusion guidance selector", () => {
  it("defaults to on and respects disabled session override", () => {
    assert.equal(resolveGuidance(DEFAULT_ROUTER_SETTINGS, {}), "on");
    assert.equal(
      resolveGuidance(DEFAULT_ROUTER_SETTINGS, {
        [ROUTER_LABELS.instructions]: false,
      }),
      "off",
    );
    assert.deepEqual(guidanceSettings("off"), { autoInstructions: false });
    assert.deepEqual(guidanceSettings("on"), { autoInstructions: true });
  });

  for (const preset of GUIDANCE_OPTIONS) {
    it(`switches both modes cleanly from ${preset.value}`, () => {
      const defaults = guidanceSettings(preset.value);
      for (const { value } of GUIDANCE_OPTIONS) {
        const patch = guidancePatch(defaults, value);
        assert.equal(resolveGuidance(defaults, patch), value);
        assert.equal(Object.keys(patch).length, 1);
        if (value === preset.value) {
          assert.deepEqual(Object.values(patch), [null]);
          continue;
        }
        assert.equal(resolveGuidance(guidanceSettings("off"), patch), value);
        assert.equal(resolveGuidance(guidanceSettings("on"), patch), value);
      }
    });
  }
});
