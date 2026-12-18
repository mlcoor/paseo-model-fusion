import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildDelegatedPrompt,
  buildWatchdogAlert,
  ORCHESTRATOR_APPEND_PROMPT,
} from "../server/prompts.ts";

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
    assert.match(text, /独立只读查找尽量合并/);
    assert.match(text, /测试详细日志落盘/);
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

  it("uses role-specific read-only instructions", () => {
    assert.match(buildDelegatedPrompt({ ...baseInput, role: "research" }), /只读调研/);
    assert.match(buildDelegatedPrompt({ ...baseInput, role: "plan" }), /只读规划/);
    assert.match(buildDelegatedPrompt({ ...baseInput, role: "review" }), /只读审查/);
  });
});

describe("buildWatchdogAlert", () => {
  it("renders a compact Chinese reminder with metrics and handling options", () => {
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
    assert.match(text, /get_agent_activity/);
    assert.match(text, /cancel_agent/);
    assert.match(text, /挂起/);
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

describe("ORCHESTRATOR_APPEND_PROMPT", () => {
  it("contains concise routing and watchdog instructions", () => {
    const lines = ORCHESTRATOR_APPEND_PROMPT.split("\n");
    assert.ok(lines.length >= 5 && lines.length <= 6);
    assert.match(ORCHESTRATOR_APPEND_PROMPT, /route_delegate/);
    assert.match(ORCHESTRATOR_APPEND_PROMPT, /不.*轮询/);
    assert.match(ORCHESTRATOR_APPEND_PROMPT, /get_agent_activity/);
    assert.match(ORCHESTRATOR_APPEND_PROMPT, /仅在用户明确要求交接时/);
    assert.match(ORCHESTRATOR_APPEND_PROMPT, /不要自动交接/);
    assert.match(ORCHESTRATOR_APPEND_PROMPT, /config\.json/);
  });
});
