import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  REPORT_LIMITS,
  ROLE_CATALOG,
  ROUTER_LABELS,
  ROUTER_SLASH_COMMAND_NAME,
  ROUTER_TOOL_NAMES,
  buildCompactOrchestratorInstructions,
  buildFullOrchestratorInstructions,
  buildSlashCommandPrompt,
  formatInstructionModeName,
  formatInstructionModePillLabel,
  formatReportLimitText,
  parseRouterSettingsOrDefault,
  resolveEffectiveInstructionMode,
  toggleFullGuideOverride,
} from "../shared/instructions.ts";
import {
  DEFAULT_ROUTER_SETTINGS,
  ROUTER_ROLES,
  routerSettingsSchema,
  type RouterSettings,
} from "../shared/settings.ts";

const customSettings: RouterSettings = routerSettingsSchema.parse({
  instructionMode: "off",
  limits: {
    maxConcurrentWriteReview: 3,
    maxConcurrentResearch: 4,
    maxReviewRounds: 2,
    minRemainingQuotaPct: 15,
  },
  watchdog: {
    pollIntervalMinutes: 7,
    silenceTimeoutMinutes: 33,
    maxTurnMinutes: 90,
    maxConsecutiveFailures: 4,
    alertCooldownMinutes: 45,
  },
  roleFallbacks: {
    impl: [{ provider: "codex", model: "company/gpt-6.2-sol" }],
  },
});

const disabledSettings: RouterSettings = routerSettingsSchema.parse({
  watchdog: { enabled: false },
});

function assertAllToolNames(text: string): void {
  for (const name of Object.values(ROUTER_TOOL_NAMES)) {
    assert.ok(text.includes(name), `missing tool name: ${name}`);
  }
}

function assertAllRoles(text: string): void {
  for (const role of ROUTER_ROLES) {
    assert.ok(text.includes(`\`${role}\``), `missing role: ${role}`);
  }
}

describe("formatReportLimitText", () => {
  it("renders the 20–30 line and 3,500 character limits", () => {
    assert.equal(formatReportLimitText(), "20–30 行且不超过 3,500 字");
    assert.equal(REPORT_LIMITS.minLines, 20);
    assert.equal(REPORT_LIMITS.maxLines, 30);
    assert.equal(REPORT_LIMITS.maxChars, 3500);
  });
});

describe("instruction mode labels", () => {
  it("renders pill labels by effective level", () => {
    assert.equal(formatInstructionModePillLabel("full"), "路由指引：完整");
    assert.equal(formatInstructionModePillLabel("compact"), "路由指引：精简");
    assert.equal(formatInstructionModePillLabel("off"), "路由指引：关");
  });

  it("renders mode names for toasts", () => {
    assert.equal(formatInstructionModeName("full"), "完整");
    assert.equal(formatInstructionModeName("compact"), "精简");
    assert.equal(formatInstructionModeName("off"), "关闭");
  });
});

describe("buildCompactOrchestratorInstructions", () => {
  it("stays compact and embeds dynamic limits and report text", () => {
    const text = buildCompactOrchestratorInstructions(customSettings);
    const lines = text.split("\n");
    assert.ok(lines.length >= 8 && lines.length <= 12, `unexpected line count ${lines.length}`);
    assertAllToolNames(text);
    assert.ok(text.includes(String(customSettings.limits.maxConcurrentWriteReview)));
    assert.ok(text.includes(String(customSettings.limits.maxConcurrentResearch)));
    assert.ok(text.includes(String(customSettings.limits.maxReviewRounds)));
    assert.ok(text.includes(formatReportLimitText()));
    assert.ok(text.includes(`/${ROUTER_SLASH_COMMAND_NAME}`));
  });

  it("covers delegation, waiting, watchdog, upgrade, and recovery rules", () => {
    const text = buildCompactOrchestratorInstructions(customSettings);
    assert.ok(text.includes("[Delegated Subagent]"));
    assert.match(text, /不轮询/);
    assert.match(text, /get_agent_activity/);
    assert.match(text, /approvedUpgrade: true/);
    assert.match(text, /config\.json/);
  });

  it("reflects custom concurrency numbers", () => {
    const text = buildCompactOrchestratorInstructions(customSettings);
    assert.match(text, /单主控写入与审查并发上限 3/);
    assert.match(text, /调研并发上限 4/);
    assert.match(text, /复审上限 2 轮/);
  });

  it("exposes the five router tools and the full-guide metadata label", () => {
    assert.deepEqual(ROUTER_TOOL_NAMES, {
      delegate: "route_delegate",
      review: "route_review",
      resume: "route_resume",
      status: "route_status",
      cleanup: "route_cleanup",
    });
    assert.equal(ROUTER_LABELS.fullGuide, "paseo-model-router.full-guide");
  });
});

describe("buildFullOrchestratorInstructions", () => {
  it("includes every tool name and role with a rendered role table", () => {
    const text = buildFullOrchestratorInstructions(customSettings);
    assertAllToolNames(text);
    assertAllRoles(text);
    for (const role of ROUTER_ROLES) {
      assert.ok(text.includes(ROLE_CATALOG[role].label), `missing role label: ${role}`);
      assert.ok(text.includes(ROLE_CATALOG[role].whenToUse), `missing whenToUse: ${role}`);
      assert.ok(text.includes(ROLE_CATALOG[role].promptPoints), `missing promptPoints: ${role}`);
    }
    assert.match(text, /\| 角色 \| 适用场景 \| 提示词要点 \|/);
    assert.match(text, /\| --- \| --- \| --- \|/);
  });

  it("derives every number from settings instead of hardcoding defaults", () => {
    const text = buildFullOrchestratorInstructions(customSettings);
    assert.match(text, /单主控写入与审查并发上限 3/);
    assert.match(text, /调研并发上限 4/);
    assert.match(text, /复审上限 2 轮/);
    assert.match(text, /静默超过 33 分钟/);
    assert.match(text, /单轮超过 90 分钟/);
    assert.match(text, /连续失败 4 次/);
    assert.match(text, /配额阈值 15%/);
  });

  it("marks the watchdog as disabled when settings disable it", () => {
    const text = buildFullOrchestratorInstructions(disabledSettings);
    assert.match(text, /看门狗已关闭/);
    assert.doesNotMatch(text, /看门狗已启用/);
  });

  it("omits the fallback hint without fallbacks or a quota threshold", () => {
    const text = buildFullOrchestratorInstructions(disabledSettings);
    assert.doesNotMatch(text, /useFallback: true/);
  });

  it("mentions useFallback only when fallbacks or a quota threshold are configured", () => {
    const text = buildFullOrchestratorInstructions(customSettings);
    assert.match(text, /useFallback: true/);
    assert.match(text, /refs\/heads\/<branch>/);
    assert.match(text, /origin\/<branch>/);
    assert.match(text, /\.planning\/<PLAN_ID>\//);
    assert.match(text, /planning-with-files-zh/);
    assert.match(text, /4–5 张票/);
    assert.ok(text.includes(formatReportLimitText()));
  });
});

describe("buildSlashCommandPrompt", () => {
  it("appends trimmed args to the full instructions", () => {
    const text = buildSlashCommandPrompt(customSettings, "  修复登录流程  ");
    assert.ok(text.startsWith(buildFullOrchestratorInstructions(customSettings)));
    assert.ok(text.endsWith("\n\n修复登录流程"));
    assert.doesNotMatch(text, /请简短确认已加载模型路由指引/);
  });

  it("falls back to an acknowledgement request for empty args", () => {
    const text = buildSlashCommandPrompt(customSettings, "   ");
    assert.ok(text.startsWith(buildFullOrchestratorInstructions(customSettings)));
    assert.ok(text.endsWith("\n\n请简短确认已加载模型路由指引，并等待下一步任务。"));
  });
});

describe("parseRouterSettingsOrDefault", () => {
  it("returns defaults for invalid or missing payloads", () => {
    assert.deepEqual(parseRouterSettingsOrDefault(undefined), DEFAULT_ROUTER_SETTINGS);
    assert.deepEqual(parseRouterSettingsOrDefault(null), DEFAULT_ROUTER_SETTINGS);
    assert.deepEqual(parseRouterSettingsOrDefault("broken"), DEFAULT_ROUTER_SETTINGS);
    assert.deepEqual(
      parseRouterSettingsOrDefault({ status: "invalid", error: "bad" }),
      DEFAULT_ROUTER_SETTINGS,
    );
    assert.deepEqual(
      parseRouterSettingsOrDefault({ limits: { maxReviewRounds: -5 } }),
      DEFAULT_ROUTER_SETTINGS,
    );
  });

  it("parses ready settings RPC payloads and raw settings objects", () => {
    const fromRpc = parseRouterSettingsOrDefault({
      status: "ready",
      revision: "r1",
      values: { limits: { maxReviewRounds: 3 }, instructionMode: "full" },
    });
    assert.equal(fromRpc.limits.maxReviewRounds, 3);
    assert.equal(fromRpc.instructionMode, "full");

    const fromRaw = parseRouterSettingsOrDefault({ limits: { maxConcurrentResearch: 9 } });
    assert.equal(fromRaw.limits.maxConcurrentResearch, 9);
    assert.equal(fromRaw.instructionMode, "compact");
    assert.equal(fromRaw.limits.maxConcurrentWriteReview, 5);
  });
});

describe("resolveEffectiveInstructionMode and toggleFullGuideOverride", () => {
  it("resolves metadata true/false overrides and falls back to settings mode", () => {
    assert.equal(resolveEffectiveInstructionMode("off", true), "full");
    assert.equal(resolveEffectiveInstructionMode("compact", true), "full");
    assert.equal(resolveEffectiveInstructionMode("full", false), "off");
    assert.equal(resolveEffectiveInstructionMode("compact", false), "off");
    assert.equal(resolveEffectiveInstructionMode("off", undefined), "off");
    assert.equal(resolveEffectiveInstructionMode("compact", null), "compact");
    assert.equal(resolveEffectiveInstructionMode("full", "unexpected"), "full");
  });

  it("toggles between full and non-full in one step for every default mode", () => {
    assert.equal(toggleFullGuideOverride("off", undefined), true);
    assert.equal(toggleFullGuideOverride("off", true), null);

    assert.equal(toggleFullGuideOverride("compact", undefined), true);
    assert.equal(toggleFullGuideOverride("compact", true), null);
    assert.equal(toggleFullGuideOverride("compact", false), true);

    assert.equal(toggleFullGuideOverride("full", undefined), false);
    assert.equal(toggleFullGuideOverride("full", false), true);
    assert.equal(toggleFullGuideOverride("full", true), false);
  });
});
