import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PluginAttachmentSearchPayloadSchema } from "@getpaseo/plugin";
import { pendingGuidanceReminder, searchGuidance } from "../shared/guidance-sync.ts";
import { allowsRouting, guidancePatch, resolveGuidance } from "../shared/metadata.ts";
import {
  buildGuidanceModeQuery,
  buildOrchestratorInstructions,
  ROUTER_TOOL_NAMES,
} from "../shared/instructions.ts";
import { DEFAULT_ROUTER_SETTINGS, routerSettingsSchema } from "../shared/settings.ts";

describe("guidance mode query and conditional instructions", () => {
  it("returns a lightweight mode-only response without instructions by default", () => {
    const settings = routerSettingsSchema.parse({ collaborationMode: "classic" });
    const result = buildGuidanceModeQuery("classic", settings, false);
    assert.equal(result.mode, "classic");
    assert.match(result.modeQuery, /Classic 路由/);
    assert.match(result.modeQuery, /includeInstructions: true/);
    assert.equal(result.modeInstructions, undefined);
  });

  it("returns full instructions only when requested for an enabled mode", () => {
    const settings = routerSettingsSchema.parse({ collaborationMode: "fusion" });
    const result = buildGuidanceModeQuery("fusion", settings, true);
    assert.equal(result.mode, "fusion");
    assert.equal(result.modeInstructions, buildOrchestratorInstructions(settings));
  });

  it("keeps off lightweight even when includeInstructions is true", () => {
    const result = buildGuidanceModeQuery("off", DEFAULT_ROUTER_SETTINGS, true);
    assert.equal(result.mode, "off");
    assert.match(result.modeQuery, /关闭（off）/);
    assert.match(result.modeQuery, /manual: true/);
    assert.equal(result.modeInstructions, undefined);
  });

  it("mentions modeOnly and includeInstructions in the orchestrator instructions", () => {
    const text = buildOrchestratorInstructions(DEFAULT_ROUTER_SETTINGS);
    assert.ok(text.includes(`${ROUTER_TOOL_NAMES.status}({ modeOnly: true })`));
    assert.ok(
      text.includes(`${ROUTER_TOOL_NAMES.status}({ modeOnly: true, includeInstructions: true })`),
    );
  });
});

describe("dynamic guidance", () => {
  it("gates automatic routing on the latest mode across all global defaults", () => {
    for (const autoInstructions of [true, false]) {
      for (const collaborationMode of ["classic", "fusion"] as const) {
        const defaults = { autoInstructions, collaborationMode };
        for (const mode of ["off", "classic", "fusion", "off"] as const) {
          const current = resolveGuidance(defaults, guidancePatch(defaults, mode));
          assert.equal(current, mode);
          assert.equal(allowsRouting(current, undefined), mode !== "off");
          assert.equal(allowsRouting(current, false), mode !== "off");
          assert.equal(allowsRouting(current, true), true);
        }
      }
    }
  });

  it("only adds one mode-neutral reminder to existing agent composers", () => {
    assert.equal(pendingGuidanceReminder("draft", []), undefined);
    assert.equal(pendingGuidanceReminder("new-workspace", []), undefined);
    const reminder = pendingGuidanceReminder("agent", []);
    assert.ok(reminder);
    assert.match(reminder.item.text, /route_status\(\{ modeOnly: true \}\)/);
    assert.equal(pendingGuidanceReminder("agent", [reminder]), undefined);
    const result = PluginAttachmentSearchPayloadSchema.parse(searchGuidance({ query: "路由" }));
    assert.deepEqual(result.items, [reminder.item]);
    assert.deepEqual(searchGuidance({ query: "none" }).items, []);
  });
});
