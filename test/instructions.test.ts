import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  REPORT_LIMITS,
  ROLE_CATALOG,
  ROUTER_SLASH_COMMAND_NAME,
  ROUTER_TOOL_NAMES,
  buildCompactOrchestratorInstructions,
  buildFullOrchestratorInstructions,
  buildSlashCommandPrompt,
  formatReportLimitText,
  parseRouterSettingsOrDefault,
} from "../shared/instructions.ts";
import {
  DEFAULT_ROUTER_SETTINGS,
  ROUTER_ROLES,
  routerSettingsSchema,
  type RouterSettings,
} from "../shared/settings.ts";

const customSettings: RouterSettings = routerSettingsSchema.parse({
  autoInstructions: false,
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
  contextHandoff: {
    enabled: true,
    cooldownMinutes: 12,
    thresholds: {
      orchestrator: 65,
      research: 61,
      plan: 62,
      impl: 63,
      review: 64,
    },
  },
});

const disabledSettings: RouterSettings = routerSettingsSchema.parse({
  watchdog: { enabled: false },
  contextHandoff: { enabled: false },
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

  it("covers delegation, waiting, watchdog, upgrade, handoff, and recovery rules", () => {
    const text = buildCompactOrchestratorInstructions(customSettings);
    assert.ok(text.includes("[Delegated Subagent]"));
    assert.match(text, /不轮询/);
    assert.match(text, /get_agent_activity/);
    assert.match(text, /approvedUpgrade: true/);
    assert.match(text, /不要自动交接/);
    assert.match(text, /config\.json/);
  });

  it("reflects custom concurrency numbers and the handoff threshold", () => {
    const text = buildCompactOrchestratorInstructions(customSettings);
    assert.match(text, /写入与审查并发上限 3/);
    assert.match(text, /调研并发上限 4/);
    assert.match(text, /复审上限 2 轮/);
    assert.match(text, /65%/);
  });

  it("omits the handoff note when context handoff is disabled", () => {
    const enabled = buildCompactOrchestratorInstructions(DEFAULT_ROUTER_SETTINGS);
    const disabled = buildCompactOrchestratorInstructions(disabledSettings);
    assert.match(enabled, /仅发送桌面通知/);
    assert.doesNotMatch(disabled, /仅发送桌面通知/);
    assert.equal(disabled.split("\n").length, enabled.split("\n").length - 1);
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
    assert.match(text, /写入与审查并发上限 3/);
    assert.match(text, /调研并发上限 4/);
    assert.match(text, /复审上限 2 轮/);
    assert.match(text, /静默超过 33 分钟/);
    assert.match(text, /单轮超过 90 分钟/);
    assert.match(text, /连续失败 4 次/);
    assert.match(text, /冷却 12 分钟/);
    assert.match(text, /主控阈值 65%/);
    assert.match(text, /research 61%/);
    assert.match(text, /review 64%/);
    assert.match(text, /配额阈值 15%/);
  });

  it("marks the watchdog as disabled when settings disable it", () => {
    const text = buildFullOrchestratorInstructions(disabledSettings);
    assert.match(text, /看门狗已关闭/);
    assert.doesNotMatch(text, /看门狗已启用/);
  });

  it("marks context handoff as disabled and omits the fallback hint without fallbacks", () => {
    const text = buildFullOrchestratorInstructions(disabledSettings);
    assert.match(text, /上下文 Handoff 已关闭/);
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
      values: { limits: { maxReviewRounds: 3 }, autoInstructions: false },
    });
    assert.equal(fromRpc.limits.maxReviewRounds, 3);
    assert.equal(fromRpc.autoInstructions, false);

    const fromRaw = parseRouterSettingsOrDefault({ limits: { maxConcurrentResearch: 9 } });
    assert.equal(fromRaw.limits.maxConcurrentResearch, 9);
    assert.equal(fromRaw.autoInstructions, true);
    assert.equal(fromRaw.limits.maxConcurrentWriteReview, 5);
  });
});
