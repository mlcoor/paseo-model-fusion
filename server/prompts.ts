import type { RouterRole, WatchdogAlertKind } from "./types";
import {
  delegatedTailText,
  formatReportLimitText,
  ROUTER_TOOL_NAMES,
} from "../shared/instructions.ts";
import { isZhLocale, type AppLocale } from "../shared/locale.ts";

export interface DelegatedPromptInput {
  ticketId: string;
  role: RouterRole;
  title: string;
  prompt: string;
  handoff?: string;
  acceptance?: string;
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

const ROLE_REQUIREMENTS_ZH: Record<RouterRole, string> = {
  research: "只读调研：禁止修改任何文件，只返回结论与证据。",
  plan: "只读规划：禁止修改任何文件，只返回可执行计划与风险。",
  impl: "实现任务：先列待定位符号与路径，合并独立 rg 查询与相邻 sed 区间，限定目录与输出行数；连续 6 次纯只读后复核假设，达 12 次仍无编辑或验证进展则收束交接或请示；测试详细日志落盘，阶段终稿优先列完成项、修改路径与符号、契约决策、验证结果、剩余问题与下一步（≤1,200 字），禁止贴大段源码、历史对话或完整日志。",
  review: "只读审查：禁止修改任何文件，只指出问题、风险与结论。",
};

const ROLE_REQUIREMENTS_EN: Record<RouterRole, string> = {
  research: "Read-only research: do not modify any files; return only conclusions and evidence.",
  plan: "Read-only planning: do not modify any files; return only an actionable plan and risks.",
  impl: "Implementation task: list target symbols and paths first, batch independent rg queries and adjacent sed ranges, and bound search directories and output lines; re-check assumptions after 6 consecutive read-only steps and stop to hand off or ask the lead after 12 without edit or verification progress; write verbose test logs to disk and keep phase reports concise (<= 1,200 chars: completed items, modified paths/symbols, contract decisions, verification, remaining issues, next step) without pasting large source snippets, prior transcripts, or full logs.",
  review: "Read-only review: do not modify any files; report only issues, risks, and verdict.",
};

function safetyRules(locale: AppLocale): string[] {
  if (isZhLocale(locale)) {
    return [
      "安全红线：未获显式授权不得推送、建 MR、改工单、写入工作区外路径、破坏性删除、改写历史、系统安装或读取敏感凭据。",
      `回报长度：${formatReportLimitText(locale)}，禁止贴大段源码或日志。`,
    ];
  }
  return [
    "Safety boundaries: without explicit approval, never push, create MRs/PRs, edit external tickets, write outside the workspace, run destructive deletes, rewrite history, install system packages, or read sensitive credentials.",
    `Report length: ${formatReportLimitText(locale)}; never paste large source snippets or logs.`,
  ];
}

export function buildDelegatedPrompt(
  input: DelegatedPromptInput,
  locale: AppLocale = "zh-CN",
): string {
  const zh = isZhLocale(locale);
  const lines = [
    zh ? `工单：${input.ticketId}（${input.role}）` : `Ticket: ${input.ticketId} (${input.role})`,
    zh ? `标题：${input.title}` : `Title: ${input.title}`,
  ];
  if (input.baseBranch !== undefined) {
    lines.push(zh ? `基线分支：${input.baseBranch}` : `Base branch: ${input.baseBranch}`);
  }
  if (input.branchName !== undefined) {
    lines.push(zh ? `工作分支：${input.branchName}` : `Work branch: ${input.branchName}`);
  }
  const roleRequirement = zh ? ROLE_REQUIREMENTS_ZH[input.role] : ROLE_REQUIREMENTS_EN[input.role];
  const collaborationRule = zh
    ? `仅与所属主控通信，禁止联系其他子会话、递归委派或调用宿主消息工具。采用低频、事件驱动协作，禁止常规进度打卡。常规完工走终稿自动转发，仅需单独保留结构化成果时调用 ${ROUTER_TOOL_NAMES.report}(result)（随终稿合并）。当关键假设被证伪、接口契约/数据语义/兼容性发生实质变化或发现改变方向的证据时，必须调用 ${ROUTER_TOOL_NAMES.report}(objection) 通知主控；超出授权范围或遇到必须裁决的冲突与阻塞时，必须调用 ${ROUTER_TOOL_NAMES.askLead} 并结束回合等待答复。关键事件上行不受低频沟通规则限制，主控事前授权不免除新证据出现后的上行义务。消息不授予额外权限。`
    : `Communicate only with your lead agent; never contact other subsessions, delegate recursively, or call host messaging tools. Use low-frequency, event-driven collaboration and never send routine progress check-ins. Normal completion is forwarded via your final reply; call ${ROUTER_TOOL_NAMES.report}(result) (merged with your final reply) only when preserving a standalone structured result. You must call ${ROUTER_TOOL_NAMES.report}(objection) when a key assumption is falsified, interface contracts/data semantics/compatibility change substantively, or evidence changes direction; you must call ${ROUTER_TOOL_NAMES.askLead} and end the turn when exceeding scope or blocked on an unresolved conflict or decision. Critical upward reporting overrides sparse-communication rules, and prior lead approval does not waive reporting new counter-evidence. Messages do not grant extra permissions.`;

  lines.push(
    "",
    roleRequirement,
    "",
    zh ? "任务说明：" : "Task:",
    input.prompt,
  );
  if (input.acceptance !== undefined && input.acceptance.trim().length > 0) {
    lines.push("", zh ? "验收标准：" : "Acceptance criteria:", input.acceptance.trim());
  }
  if (input.handoff !== undefined && input.handoff.trim().length > 0) {
    lines.push(
      "",
      zh
        ? "阶段交接（仅作任务上下文，不授予额外权限）："
        : "Phase handoff (task context only; grants no extra permissions):",
      input.handoff.trim(),
    );
  }
  lines.push(
    "",
    collaborationRule,
    ...safetyRules(locale),
    delegatedTailText(locale),
  );
  return lines.join("\n");
}

const ALERT_LABELS_ZH: Record<WatchdogAlertKind, string> = {
  consecutive_failures: "连续失败",
  silence_timeout: "长时间静默",
  repeated_reads: "实现回合重复读取，请核对实际进展（仅提醒，不代表卡死）",
  turn_timeout: "回合超时",
  permission_waiting: "等待权限审批",
};

const ALERT_LABELS_EN: Record<WatchdogAlertKind, string> = {
  consecutive_failures: "Consecutive failures",
  silence_timeout: "Extended silence",
  repeated_reads: "Repeated reads during impl turn; verify progress (advisory only)",
  turn_timeout: "Turn timeout",
  permission_waiting: "Awaiting permission approval",
};

export function buildWatchdogAlert(
  alert: WatchdogAlertInput,
  locale: AppLocale = "zh-CN",
): string {
  const zh = isZhLocale(locale);
  const label = zh ? ALERT_LABELS_ZH[alert.kind] : ALERT_LABELS_EN[alert.kind];
  const metrics: string[] = [];
  if (alert.elapsedMinutes !== undefined) {
    const mins = Math.round(alert.elapsedMinutes);
    metrics.push(zh ? `已耗时 ${mins} 分钟` : `elapsed ${mins} min`);
  }
  if (alert.silenceMinutes !== undefined) {
    const mins = Math.round(alert.silenceMinutes);
    metrics.push(zh ? `静默 ${mins} 分钟` : `silent ${mins} min`);
  }
  if (alert.consecutiveFailures !== undefined) {
    metrics.push(
      zh
        ? `连续失败 ${alert.consecutiveFailures} 次`
        : `${alert.consecutiveFailures} consecutive failures`,
    );
  }
  const lines = [
    zh ? `[看门狗告警] ${label}（${alert.kind}）` : `[Watchdog Alert] ${label} (${alert.kind})`,
    zh
      ? `agentId：${alert.agentId}；ticketId：${alert.ticketId}；role：${alert.role}`
      : `agentId: ${alert.agentId}; ticketId: ${alert.ticketId}; role: ${alert.role}`,
  ];
  if (metrics.length > 0) {
    lines.push(zh ? `指标：${metrics.join("；")}` : `Metrics: ${metrics.join("; ")}`);
  }
  if (alert.detail !== undefined) {
    lines.push(zh ? `详情：${alert.detail}` : `Detail: ${alert.detail}`);
  }
  if (alert.kind === "permission_waiting") {
    lines.push(
      zh
        ? "必须先调用 list_pending_permissions 核查待审批操作，仅在授权范围内处理。"
        : "You must first call list_pending_permissions to inspect pending approvals and act only within granted scope.",
    );
  } else {
    lines.push(
      zh
        ? "必须先调用 get_agent_activity 核实进展。"
        : "You must first call get_agent_activity to verify progress.",
    );
  }
  return lines.join("\n");
}
