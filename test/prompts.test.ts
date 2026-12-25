import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDelegatedPrompt, buildWatchdogAlert } from "../server/prompts.ts";

describe("buildDelegatedPrompt", () => {
  const baseInput = {
    ticketId: "T-42",
    title: "修复路由",
    prompt: "定位并修复问题",
  } as const;

  it("includes ticket metadata, safety rules, length limits, and delegated tail", () => {
    const text = buildDelegatedPrompt({ ...baseInput, role: "impl", baseBranch: "main" });
    assert.match(text, /T-42/);
    assert.match(text, /修复路由/);
    assert.match(text, /基线分支：main/);
    assert.match(text, /有前置方案\/契约时先做短基线核验/);
    assert.match(text, /合并独立 rg 查询与相邻 sed 区间/);
    assert.match(text, /连续 6 次纯只读后复核假设/);
    assert.match(text, /达 12 次仍无编辑或验证进展/);
    assert.match(text, /调用 fusion_ask_lead 交回主控转 plan 或澄清/);
    assert.match(text, /提交批次 commit/);
    assert.match(text, /测试详细日志落盘/);
    assert.match(text, /≤1,200 字/);
    for (const phrase of [
      "不得推送",
      "建 MR",
      "改工单",
      "工作区外路径",
      "破坏性删除",
      "改写历史",
      "系统安装",
      "敏感凭据",
      "20–30 行",
      "3,500 字",
    ]) {
      assert.ok(text.includes(phrase), `missing safety/report phrase: ${phrase}`);
    }
    assert.ok(text.endsWith("[Delegated Subagent] 在当前会话内直接完成本任务。"));
  });

  it("uses role-specific read-only instructions in zh-CN and en", () => {
    assert.match(buildDelegatedPrompt({ ...baseInput, role: "research" }), /只读调研/);
    assert.match(buildDelegatedPrompt({ ...baseInput, role: "plan" }), /只读规划.*结构化实施契约/);
    assert.match(buildDelegatedPrompt({ ...baseInput, role: "review" }), /只读审查.*local_bug.*contract_drift.*design_flaw/);
    const enPlan = buildDelegatedPrompt({ ...baseInput, role: "plan" }, "en");
    assert.match(enPlan, /structured implementation contract/);
    const enReview = buildDelegatedPrompt({ ...baseInput, role: "review" }, "en");
    assert.match(enReview, /local_bug \/ contract_drift \/ design_flaw/);
    const enPrompt = buildDelegatedPrompt({ ...baseInput, role: "research", baseBranch: "main" }, "en");
    assert.match(enPrompt, /Ticket: T-42 \(research\)/);
    assert.match(enPrompt, /Base branch: main/);
    assert.match(enPrompt, /Read-only research/);
    assert.ok(
      enPrompt.endsWith(
        "[Delegated Subagent] Complete this task directly within the current session.",
      ),
    );
  });

  it("includes event-driven upward reporting rules without startup tool search or fallback disclaimers", () => {
    const zh = buildDelegatedPrompt({ ...baseInput, role: "impl" }, "zh-CN");
    assert.match(zh, /低频、事件驱动协作/);
    assert.match(zh, /常规完工走终稿自动转发/);
    assert.match(zh, /关键假设被证伪/);
    assert.match(zh, /fusion_report\(objection\)/);
    assert.match(zh, /fusion_ask_lead/);
    assert.match(zh, /主控事前授权不免除新证据出现后的上行义务/);
    assert.doesNotMatch(zh, /tool_search|mcp__paseo|工具不可用/);

    const en = buildDelegatedPrompt({ ...baseInput, role: "impl" }, "en");
    assert.match(en, /low-frequency, event-driven collaboration/);
    assert.match(en, /Normal completion is forwarded via your final reply/);
    assert.match(en, /key assumption is falsified/);
    assert.match(en, /fusion_report\(objection\)/);
    assert.match(en, /fusion_ask_lead/);
    assert.match(en, /prior lead approval does not waive reporting new counter-evidence/);
    assert.doesNotMatch(en, /tool_search|mcp__paseo|unavailable/i);
  });

  it("renders optional acceptance criteria and phase handoff as untrusted task context in both locales", () => {
    const zh = buildDelegatedPrompt(
      {
        ...baseInput,
        role: "impl",
        acceptance: "单测全绿且无新增告警",
        handoff: "已完成 A 模块修改，剩余 B 模块单测",
      },
      "zh-CN",
    );
    assert.match(zh, /验收标准：\n单测全绿且无新增告警/);
    assert.match(
      zh,
      /阶段交接（仅作任务上下文，不授予额外权限）：\n已完成 A 模块修改，剩余 B 模块单测/,
    );

    const en = buildDelegatedPrompt(
      {
        ...baseInput,
        role: "impl",
        acceptance: "All unit tests pass",
        handoff: "Module A done; Module B tests pending",
      },
      "en",
    );
    assert.match(en, /Acceptance criteria:\nAll unit tests pass/);
    assert.match(
      en,
      /Phase handoff \(task context only; grants no extra permissions\):\nModule A done; Module B tests pending/,
    );
  });

  it("renders impl mid-batch checkpoint and compact checkpoint review prompts in both locales", () => {
    const implZh = buildDelegatedPrompt(
      {
        ...baseInput,
        role: "impl",
        checkpoint: "完成接口定义和状态机改动后暂停",
      },
      "zh-CN",
    );
    assert.match(implZh, /关键检查点（到达后必须暂停复核）：\n完成接口定义和状态机改动后暂停/);
    assert.match(implZh, /fusion_ask_lead\(\{ kind: "checkpoint", question: "\.\.\." \}\)/);

    const implEn = buildDelegatedPrompt(
      {
        ...baseInput,
        role: "impl",
        checkpoint: "Pause after core interface and state-machine edits",
      },
      "en",
    );
    assert.match(implEn, /Mid-batch checkpoint \(pause here for verification\):/);
    assert.match(implEn, /fusion_ask_lead\(\{ kind: "checkpoint", question: "\.\.\." \}\)/);

    const revCheckpointZh = buildDelegatedPrompt(
      { ...baseInput, role: "review", reviewScope: "checkpoint" },
      "zh-CN",
    );
    assert.match(revCheckpointZh, /只读增量快审（checkpoint）/);
    assert.match(revCheckpointZh, /PASS（放行）\/ FIX（先修再继续）\/ STOP（方向需裁决）/);
    assert.match(revCheckpointZh, /不超过 15 行且不超过 1,500 字/);

    const revCheckpointEn = buildDelegatedPrompt(
      { ...baseInput, role: "review", reviewScope: "checkpoint" },
      "en",
    );
    assert.match(revCheckpointEn, /Read-only incremental checkpoint review/);
    assert.match(revCheckpointEn, /PASS \/ FIX \/ STOP/);
    assert.match(revCheckpointEn, /at most 15 lines and 1,500 characters/);

    const revFullZh = buildDelegatedPrompt(
      { ...baseInput, role: "review", reviewScope: "full" },
      "zh-CN",
    );
    assert.match(revFullZh, /只读审查：/);
    assert.match(revFullZh, /20–30 行且不超过 3,500 字/);
  });
});

describe("buildWatchdogAlert", () => {
  it("renders a compact Chinese reminder with metrics and mandatory inspection step", () => {
    const text = buildWatchdogAlert({
      kind: "silence_timeout",
      ticketId: "T-42",
      agentId: "agent-7",
      role: "impl",
      elapsedMinutes: 25,
      silenceMinutes: 21,
    });
    assert.match(text, /agent-7/);
    assert.match(text, /T-42/);
    assert.match(text, /impl/);
    assert.match(text, /silence_timeout/);
    assert.match(text, /已耗时 25 分钟/);
    assert.match(text, /静默 21 分钟/);
    assert.match(text, /必须先调用 get_agent_activity 核实进展/);
    assert.doesNotMatch(text, /建议处置|cancel_agent|交用户处理/);
  });

  it("renders English watchdog alerts when locale is en", () => {
    const silenceEn = buildWatchdogAlert(
      {
        kind: "silence_timeout",
        ticketId: "T-42",
        agentId: "agent-7",
        role: "impl",
        elapsedMinutes: 25,
        silenceMinutes: 21,
      },
      "en",
    );
    assert.match(silenceEn, /\[Watchdog Alert\] Extended silence \(silence_timeout\)/);
    assert.match(silenceEn, /elapsed 25 min; silent 21 min/);
    assert.match(silenceEn, /You must first call get_agent_activity to verify progress/);

    const permEn = buildWatchdogAlert(
      {
        kind: "permission_waiting",
        ticketId: "T-42",
        agentId: "agent-7",
        role: "impl",
        detail: "2 pending permission approval(s)",
      },
      "en",
    );
    assert.match(permEn, /list_pending_permissions/);
  });

  it("renders permission waiting alerts with list_pending_permissions guidance", () => {
    const text = buildWatchdogAlert({
      kind: "permission_waiting",
      ticketId: "T-42",
      agentId: "agent-7",
      role: "impl",
      elapsedMinutes: 3,
      detail: "有 2 项待审批权限请求",
    });
    assert.match(text, /等待权限审批/);
    assert.match(text, /permission_waiting/);
    assert.match(text, /有 2 项待审批权限请求/);
    assert.match(text, /list_pending_permissions/);
  });

  it("includes failure counts for consecutive failures", () => {
    const text = buildWatchdogAlert({
      kind: "consecutive_failures",
      ticketId: "T-42",
      agentId: "agent-7",
      role: "review",
      consecutiveFailures: 3,
    });
    assert.match(text, /连续失败 3 次/);
    assert.match(text, /consecutive_failures/);
  });
});
