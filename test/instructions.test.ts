import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  GUIDANCE_MODE_LABELS,
  REPORT_LIMITS,
  ROLE_CATALOG,
  ROUTER_LABELS,
  ROUTER_SLASH_COMMAND_NAME,
  ROUTER_TOOL_NAMES,
  buildOrchestratorInstructions,
  buildSlashCommandPrompt,
  formatReportLimitText,
  parseRouterSettingsOrDefault,
  resolveInstructionsEnabled,
  toggleInstructionsOverride,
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
    maxConcurrentByRole: {
      research: 7,
      plan: 2,
      impl: 4,
      review: 3,
    },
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

function assertLeadToolNames(text: string): void {
  const leadTools = [
    ROUTER_TOOL_NAMES.delegate,
    ROUTER_TOOL_NAMES.status,
    ROUTER_TOOL_NAMES.cleanup,
    ROUTER_TOOL_NAMES.steer,
  ];
  for (const name of leadTools) {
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

describe("shared instruction constants", () => {
  it("exposes the six fusion tools, labels, and slash command name", () => {
    assert.deepEqual(ROUTER_TOOL_NAMES, {
      delegate: "fusion_delegate",
      status: "fusion_status",
      cleanup: "fusion_cleanup",
      report: "fusion_report",
      askLead: "fusion_ask_lead",
      steer: "fusion_steer",
    });
    assert.deepEqual(ROUTER_LABELS, {
      delegated: "paseo-model-fusion.delegated",
      ticket: "paseo-model-fusion.ticket",
      role: "paseo-model-fusion.role",
      instructions: "paseo-model-fusion.instructions",
    });
    assert.equal(ROUTER_SLASH_COMMAND_NAME, "paseo-model-fusion");
    assert.deepEqual(GUIDANCE_MODE_LABELS, {
      off: "关闭",
      on: "开启",
    });
  });
});

describe("resolveInstructionsEnabled and toggleInstructionsOverride", () => {
  it("respects boolean metadata overrides and falls back to default", () => {
    assert.equal(resolveInstructionsEnabled(true, undefined), true);
    assert.equal(resolveInstructionsEnabled(true, null), true);
    assert.equal(resolveInstructionsEnabled(true, false), false);
    assert.equal(resolveInstructionsEnabled(false, undefined), false);
    assert.equal(resolveInstructionsEnabled(false, true), true);
    assert.equal(resolveInstructionsEnabled(false, "other"), false);
  });

  it("writes null when matching default and explicit boolean when overriding", () => {
    assert.equal(toggleInstructionsOverride(true, false), false);
    assert.equal(toggleInstructionsOverride(true, true), null);
    assert.equal(toggleInstructionsOverride(false, true), true);
    assert.equal(toggleInstructionsOverride(false, false), null);
  });
});

describe("buildOrchestratorInstructions", () => {
  it("includes lead tool names and roles with a rendered role table", () => {
    const text = buildOrchestratorInstructions(customSettings);
    assertLeadToolNames(text);
    assertAllRoles(text);
    assert.doesNotMatch(text, /route_delegate|route_review|classic/i);
    for (const role of ROUTER_ROLES) {
      assert.ok(text.includes(ROLE_CATALOG[role].label), `missing role label: ${role}`);
      assert.ok(text.includes(ROLE_CATALOG[role].whenToUse), `missing whenToUse: ${role}`);
      assert.ok(text.includes(ROLE_CATALOG[role].promptPoints), `missing promptPoints: ${role}`);
    }
    assert.match(text, /\| 角色 \| 适用场景 \| 提示词要点 \|/);
    assert.match(text, /\| --- \| --- \| --- \|/);
  });

  it("derives every number from settings instead of hardcoding defaults", () => {
    const text = buildOrchestratorInstructions(customSettings);
    assert.match(text, /research 7、plan 2、impl 4、review 3/);
    assert.doesNotMatch(text, /审查上限|reReviewReason|replyTo|confirmConsumed|fusion_resume/);
    assert.match(text, /静默超过 33 分钟/);
    assert.match(text, /单轮超过 90 分钟/);
    assert.match(text, /连续失败 4 次/);
    assert.match(text, /配额阈值 15%/);
    assert.match(text, /config\.json/);
  });

  it("marks the watchdog as disabled when settings disable it", () => {
    const text = buildOrchestratorInstructions(disabledSettings);
    assert.match(text, /看门狗已关闭/);
    assert.doesNotMatch(text, /看门狗已启用/);
  });

  it("omits the fallback hint without fallbacks or a quota threshold", () => {
    const text = buildOrchestratorInstructions(disabledSettings);
    assert.doesNotMatch(text, /useFallback: true/);
  });

  it("keeps orchestration instructions concise and delegates session reuse choices to the lead", () => {
    const text = buildOrchestratorInstructions(customSettings);
    assert.match(text, /fusion_delegate\(\.\.\., useFallback: true\)/);
    assert.match(text, /fusion_steer\(\{ agentId, text \}\)/);
    assert.match(text, /主控自主决策/);
    assert.match(text, /新派还是继续原会话由主控结合上下文自行判断/);
    assert.doesNotMatch(text, /默认优先用|禁止发送下行消息|仅紧耦合追问|主 checkout|main checkout|不受上限|fusion_resume/i);
    assert.match(text, /refs\/heads\/<branch>/);
    assert.match(text, /origin\/<branch>/);
    assert.doesNotMatch(text, /planning-with-files|PLAN_ID|PWF_PLAN_ROOT|progress\.md|4–5 张票/);
    assert.ok(text.includes(formatReportLimitText()));
  });
});

describe("buildSlashCommandPrompt", () => {
  it("appends trimmed args to the instructions", () => {
    const text = buildSlashCommandPrompt(customSettings, "  修复登录流程  ");
    assert.ok(text.startsWith(buildOrchestratorInstructions(customSettings)));
    assert.ok(text.endsWith("\n\n修复登录流程"));
    assert.doesNotMatch(text, /请简短确认已加载模型协作指引/);
  });

  it("falls back to an acknowledgement request for empty args", () => {
    const text = buildSlashCommandPrompt(customSettings, "   ");
    assert.ok(text.startsWith(buildOrchestratorInstructions(customSettings)));
    assert.ok(text.endsWith("\n\n请简短确认已加载模型协作指引，并等待下一步任务。"));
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
      parseRouterSettingsOrDefault({ limits: { minRemainingQuotaPct: -5 } }),
      DEFAULT_ROUTER_SETTINGS,
    );
  });

  it("parses ready settings RPC payloads and raw settings objects while ignoring legacy maxReviewRounds", () => {
    const fromRpc = parseRouterSettingsOrDefault({
      status: "ready",
      revision: "r1",
      values: { limits: { maxReviewRounds: 3, minRemainingQuotaPct: 10 }, autoInstructions: false },
    });
    assert.equal(fromRpc.limits.minRemainingQuotaPct, 10);
    assert.equal("maxReviewRounds" in fromRpc.limits, false);
    assert.equal(fromRpc.autoInstructions, false);

    const fromRaw = parseRouterSettingsOrDefault({
      limits: { maxConcurrentByRole: { research: 9 } },
    });
    assert.equal(fromRaw.limits.maxConcurrentByRole.research, 9);
    assert.equal(fromRaw.limits.maxConcurrentByRole.plan, 3);
    assert.equal(fromRaw.limits.maxConcurrentByRole.impl, 5);
    assert.equal(fromRaw.autoInstructions, true);
  });
});
