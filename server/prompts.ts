import type { RouterRole, WatchdogAlertKind } from "./types";
import { DELEGATED_TAIL, formatReportLimitText, ROUTER_TOOL_NAMES } from "../shared/instructions.ts";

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
  `回报长度：${formatReportLimitText()}，不贴大段源码或日志。`,
];

export function buildDelegatedPrompt(input: DelegatedPromptInput): string {
  const lines = [
    `工单：${input.ticketId}（${input.role}）`,
    `标题：${input.title}`,
  ];
  if (input.baseBranch !== undefined) lines.push(`基线分支：${input.baseBranch}`);
  if (input.branchName !== undefined) lines.push(`工作分支：${input.branchName}`);
  lines.push(
    "",
    ROLE_REQUIREMENTS[input.role],
    "",
    "任务说明：",
    input.prompt,
    "",
    `仅与所属主控通信，禁止联系其他子会话、递归委派或调用宿主消息工具。独立完成任务，无须进度打卡。${ROUTER_TOOL_NAMES.report} 的 result 随终稿转发，工具不可用时用终稿说明。重复提交沿用 eventId。`,
  );
  if (input.role !== "review") {
    lines.push(
      `发现足以改变方向的证据，立即用 ${ROUTER_TOOL_NAMES.report} 的 objection 提出异议，继续不受影响的工作。阻塞且必须由主控裁决才用 ${ROUTER_TOOL_NAMES.askLead}，提交成功即结束回合。实际消费答复后在下次成果或问题的 consumed 中带上答复编号。消息不授予额外权限。`,
    );
  }
  lines.push(...SAFETY_RULES, DELEGATED_TAIL);
  return lines.join("\n");
}

export function buildWatchdogAlert(alert: WatchdogAlertInput): string {
  const kindLabels: Record<WatchdogAlertKind, string> = {
    consecutive_failures: "连续失败",
    silence_timeout: "长时间静默",
    repeated_reads: "实现回合重复读取，请核对实际进展（仅提醒，不代表卡死）",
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
    "建议处置：先查 get_agent_activity 确认进展，再决定继续等待、纠偏、cancel_agent 后新派子会话或挂起工单。",
  );
  return lines.join("\n");
}
