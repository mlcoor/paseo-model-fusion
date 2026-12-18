import type { ActiveRun, RouterRole, TicketRecord, WatchdogAlertKind } from "./types";

export interface DelegatedPromptInput {
  ticketId: string;
  role: RouterRole;
  title: string;
  prompt: string;
  baseBranch?: string;
  branchName?: string;
}

export interface WatchdogAlertInput {
  kind: WatchdogAlertKind;
  ticketId: string;
  agentId: string;
  role: RouterRole;
  elapsedMinutes?: number;
  silenceMinutes?: number;
  consecutiveFailures?: number;
  detail?: string;
}

const ROLE_REQUIREMENTS: Record<RouterRole, string> = {
  research: "只读调研：不要修改任何文件，只返回结论与证据。",
  plan: "只读规划：不要修改任何文件，只返回可执行计划与风险。",
  impl: "实现任务：独立只读查找尽量合并；测试详细日志落盘，只回报摘要。",
  review: "只读审查：不要修改任何文件，只指出问题、风险与结论。",
};

const SAFETY_RULES = [
  "安全红线：未获显式授权不得推送、建 MR、改工单、写入工作区外路径、破坏性删除、改写历史、系统安装或读取敏感凭据。",
  "回报长度：20–30 行且不超过 3,500 字，不贴大段源码或日志。",
];

const DELEGATED_TAIL = "[Delegated Subagent] 在当前会话内直接完成本任务。";

export const ORCHESTRATOR_APPEND_PROMPT = [
  "优先用 route_delegate、route_review、route_resume 派发与续办，用 route_status 查询状态，交付后用 route_cleanup 安全回收。",
  "派发后立即停止本轮并等待回调；同批只返回部分结果时继续停轮等待剩余。",
  "不要轮询、重复查询或重复修改同一工单。",
  "收到看门狗告警时先查 get_agent_activity，再决定继续等待、纠偏、cancel_agent 重建或挂起。",
  "仅在用户明确要求交接时，整理交接简报（目标、进展、决策、约束与待办）并调用 route_handoff({ briefing }) 交接给新主控；不要自动交接。",
  "遵守用户授权边界，不修改 ~/.paseo/config.json。",
].join("\n");

export function buildDelegatedPrompt(input: DelegatedPromptInput): string {
  const lines = [
    `工单：${input.ticketId}（${input.role}）`,
    `标题：${input.title}`,
  ];
  if (input.baseBranch !== undefined) lines.push(`基线分支：${input.baseBranch}`);
  if (input.branchName !== undefined) lines.push(`工作分支：${input.branchName}`);
  lines.push("", ROLE_REQUIREMENTS[input.role], "", "任务说明：", input.prompt, "");
  lines.push(...SAFETY_RULES, DELEGATED_TAIL);
  return lines.join("\n");
}

export function buildWatchdogAlert(alert: WatchdogAlertInput): string {
  const kindLabels: Record<WatchdogAlertKind, string> = {
    consecutive_failures: "连续失败",
    silence_timeout: "长时间静默",
    turn_timeout: "回合超时",
  };
  const metrics: string[] = [];
  if (alert.elapsedMinutes !== undefined) {
    metrics.push(`已耗时 ${Math.round(alert.elapsedMinutes)} 分钟`);
  }
  if (alert.silenceMinutes !== undefined) {
    metrics.push(`静默 ${Math.round(alert.silenceMinutes)} 分钟`);
  }
  if (alert.consecutiveFailures !== undefined) {
    metrics.push(`连续失败 ${alert.consecutiveFailures} 次`);
  }
  const lines = [
    `[看门狗告警] ${kindLabels[alert.kind]}（${alert.kind}）`,
    `agentId：${alert.agentId}；ticketId：${alert.ticketId}；role：${alert.role}`,
  ];
  if (metrics.length > 0) lines.push(`指标：${metrics.join("；")}`);
  if (alert.detail !== undefined) lines.push(`详情：${alert.detail}`);
  lines.push(
    "建议处置：先查 get_agent_activity 确认进展，再决定继续等待、纠偏、cancel_agent 重建或挂起工单。",
  );
  return lines.join("\n");
}


export interface HandoffPromptInput {
  briefing: string;
  oldAgentId: string;
  tickets: readonly TicketRecord[];
  activeRuns: readonly ActiveRun[];
}

export function buildHandoffPrompt(input: HandoffPromptInput): string {
  const snapshot = JSON.stringify(
    { tickets: input.tickets, activeRuns: input.activeRuns },
    null,
    2,
  );
  return [
    "[Handoff] 独立接手主控",
    `你是独立接手的新主控会话，原主控 agentId：${input.oldAgentId}。`,
    "后续托管子会话的完成回调与看门狗告警已自动路由到本会话；已在运行的子会话无需重复派发。",
    "",
    "交接简报：",
    input.briefing,
    "",
    "当前 route_status 快照（tickets 与 activeRuns）：",
    snapshot,
  ].join("\n");
}
