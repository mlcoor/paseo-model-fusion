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

  it("marks the watchdog as disabled without printing thresholds when settings disable it", () => {
    const text = buildOrchestratorInstructions(disabledSettings);
    assert.match(text, /看门狗已关闭。/);
    assert.doesNotMatch(text, /看门狗已启用|巡检一次/);
  });

  it("omits the fallback hint without fallbacks or a quota threshold", () => {
    const text = buildOrchestratorInstructions(disabledSettings);
    assert.doesNotMatch(text, /useFallback: true/);
  });

  it("focuses on mandatory rules, bidirectional collaboration, and avoids permissive phrasing", () => {
    const text = buildOrchestratorInstructions(customSettings);
    assert.match(text, /\*\*委派原则\*\*/);
    assert.match(text, /\*\*任务粒度与分批\*\*/);
    assert.match(text, /单批目标 20–45 分钟/);
    assert.match(text, /先派只读 `plan` 定稿结构化实施契约，再派 `impl` 按图施工/);
    assert.match(text, /允许并鼓励即刻提交批次 commit/);
    assert.match(text, /同一个实现只做一次审查/);
    assert.match(text, /设计级缺陷/);
    assert.match(text, /复用同仓库 worktree 的 `workspaceId`/);
    assert.match(text, /reviewScope: "checkpoint"/);
    assert.match(text, /`checkpoint`（≤400 字，单批最多 1 个）/);
    assert.match(text, /收到 `\[检查点复核\]` 时/);
    assert.match(text, /`handoff`（≤1,500 字）与 `acceptance`（≤500 字）/);
    assert.match(text, /fusion_status\(\{ compact: true \}\)/);
    assert.match(text, /默认必须通过 `fusion_delegate` 委派/);
    assert.match(text, /单票委派/);
    assert.match(text, /范围明确且低风险的局部修改可由主控直接完成/);
    assert.match(text, /当对话从咨询转向实现.*必须重新判断并转为委派/);
    assert.match(text, /fusion_delegate\(\.\.\., useFallback: true\)/);
    assert.match(text, /fusion_steer\(\{ agentId, text \}\)/);
    assert.match(text, /运行中默认 `steer` 立即插队、传 `mode: "queue"` 排队等待本轮结束/);
    assert.match(text, /禁止调用 `send_agent_prompt` 绕过/);
    assert.match(text, /收到 `\[待裁决\]` 时必须通过 `fusion_steer` 答复/);
    assert.match(text, /禁止循环轮询或 `sleep` 等待子会话完成/);
    assert.doesNotMatch(
      text,
      /主控自主决策|自行判断|自行决定|建议控制|主控可直接工作|角色参考|可选 `mode: "steer"`|targetBranch|默认优先用|禁止发送下行消息|仅紧耦合追问|主 checkout|main checkout|不受上限|fusion_resume/i,
    );
    assert.match(text, /refs\/heads\/<branch>/);
    assert.match(text, /origin\/<branch>/);
    assert.doesNotMatch(text, /planning-with-files|PLAN_ID|PWF_PLAN_ROOT|progress\.md|4–5 张票/);
    assert.ok(text.includes(formatReportLimitText()));
  });

  it("renders full English orchestration instructions when locale is en", () => {
    const text = buildOrchestratorInstructions(customSettings, "en");
    assertLeadToolNames(text);
    assertAllRoles(text);
    assert.match(text, /# Paseo Model Fusion Orchestration Guide/);
    assert.match(text, /\*\*Delegation policy\*\*/);
    assert.match(text, /\*\*Batch sizing & handoff\*\*/);
    assert.match(text, /targeting 20–45 min/);
    assert.match(text, /dispatch a read-only `plan` first to settle a structured implementation contract and feed it to `impl`/);
    assert.match(text, /allow and encourage a batch commit once each batch passes verification/);
    assert.match(text, /Review each implementation only once/);
    assert.match(text, /design_flaw/);
    assert.match(text, /`workspaceId` for reusing an existing same-repo worktree/);
    assert.match(text, /reviewScope: "checkpoint"/);
    assert.match(text, /\[Checkpoint Review\]/);
    assert.match(text, /fusion_status\(\{ compact: true \}\)/);
    assert.match(text, /must be delegated via `fusion_delegate` by default/);
    assert.match(text, /re-evaluate and switch to delegation/);
    assert.match(text, /research 7, plan 2, impl 4, review 3/);
    assert.match(text, /33 min of silence/);
    assert.match(text, /90 min in a single turn/);
    assert.match(text, /4 consecutive failures/);
    assert.match(text, /quota threshold is 15%/);
    assert.match(text, /defaults to `steer` to inject into a running turn/);
    assert.match(text, /passes `mode: "queue"` to wait until the turn ends/);
    assert.match(text, /never bypass it with `send_agent_prompt`/);
    assert.match(text, /Never poll in a loop or `sleep` waiting for completion/);
    assert.ok(text.includes(formatReportLimitText("en")));

    const disabledEn = buildOrchestratorInstructions(disabledSettings, "en");
    assert.match(disabledEn, /Watchdog is disabled\./);
    assert.doesNotMatch(disabledEn, /polling every/);
  });
});

describe("buildSlashCommandPrompt", () => {
  it("appends trimmed args to the instructions", () => {
    const text = buildSlashCommandPrompt(customSettings, "  修复登录流程  ");
    assert.ok(text.startsWith(buildOrchestratorInstructions(customSettings)));
    assert.ok(text.endsWith("\n\n修复登录流程"));
    assert.doesNotMatch(text, /请简短确认已加载模型协作指引/);
  });

  it("falls back to an acknowledgement request for empty args in both locales", () => {
    const zhText = buildSlashCommandPrompt(customSettings, "   ", "zh-CN");
    assert.ok(zhText.startsWith(buildOrchestratorInstructions(customSettings, "zh-CN")));
    assert.ok(zhText.endsWith("\n\n请简短确认已加载模型协作指引，并等待下一步任务。"));

    const enText = buildSlashCommandPrompt(customSettings, "   ", "en");
    assert.ok(enText.startsWith(buildOrchestratorInstructions(customSettings, "en")));
    assert.match(enText, /Briefly confirm that the Model Fusion orchestration guide is loaded/);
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
