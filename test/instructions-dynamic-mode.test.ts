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
import { DEFAULT_ROUTER_SETTINGS } from "../shared/settings.ts";

describe("guidance mode query and conditional instructions", () => {
  it("returns a lightweight mode-only response without instructions by default", () => {
    const result = buildGuidanceModeQuery("on", DEFAULT_ROUTER_SETTINGS, false);
    assert.equal(result.mode, "on");
    assert.match(result.modeQuery, /开启（on）/);
    assert.match(result.modeQuery, /includeInstructions: true/);
    assert.equal(result.modeInstructions, undefined);
  });

  it("returns full instructions only when requested for an enabled mode", () => {
    const result = buildGuidanceModeQuery("on", DEFAULT_ROUTER_SETTINGS, true);
    assert.equal(result.mode, "on");
    assert.equal(result.modeInstructions, buildOrchestratorInstructions(DEFAULT_ROUTER_SETTINGS));
  });

  it("keeps off lightweight even when includeInstructions is true in both locales", () => {
    const zh = buildGuidanceModeQuery("off", DEFAULT_ROUTER_SETTINGS, true, "zh-CN");
    assert.equal(zh.mode, "off");
    assert.match(zh.modeQuery, /关闭（off）/);
    assert.match(zh.modeQuery, /manual: true/);
    assert.doesNotMatch(zh.modeQuery, /主控可直接处理/);
    assert.equal(zh.modeInstructions, undefined);

    const en = buildGuidanceModeQuery("off", DEFAULT_ROUTER_SETTINGS, true, "en");
    assert.equal(en.mode, "off");
    assert.match(en.modeQuery, /Guidance mode is Off \(off\)/);
    assert.match(en.modeQuery, /manual: true/);
    assert.equal(en.modeInstructions, undefined);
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
  it("gates automatic routing on the latest mode across global defaults", () => {
    for (const autoInstructions of [true, false]) {
      const defaults = { autoInstructions };
      for (const mode of ["off", "on", "off"] as const) {
        const current = resolveGuidance(defaults, guidancePatch(defaults, mode));
        assert.equal(current, mode);
        assert.equal(allowsRouting(current, undefined), mode !== "off");
        assert.equal(allowsRouting(current, false), mode !== "off");
        assert.equal(allowsRouting(current, true), true);
      }
    }
  });

  it("only adds one mode-neutral reminder to existing agent composers in zh-CN and en", () => {
    assert.equal(pendingGuidanceReminder("draft", []), undefined);
    assert.equal(pendingGuidanceReminder("new-workspace", []), undefined);
    const reminder = pendingGuidanceReminder("agent", []);
    assert.ok(reminder);
    assert.match(reminder.item.text, /fusion_status\(\{ modeOnly: true \}\)/);
    assert.doesNotMatch(reminder.item.text, /直接处理任务/);
    assert.equal(pendingGuidanceReminder("agent", [reminder]), undefined);
    const result = PluginAttachmentSearchPayloadSchema.parse(searchGuidance({ query: "协作" }));
    assert.deepEqual(result.items, [reminder.item]);
    assert.deepEqual(searchGuidance({ query: "none" }).items, []);

    const enReminder = pendingGuidanceReminder("agent", [], "en");
    assert.ok(enReminder);
    assert.equal(enReminder.item.title, "Sync Fusion guidance");
    assert.match(enReminder.item.text, /fusion_status\(\{ modeOnly: true \}\)/);
    const enResult = PluginAttachmentSearchPayloadSchema.parse(
      searchGuidance({ query: "sync" }, "en"),
    );
    assert.deepEqual(enResult.items, [enReminder.item]);
  });
});
