import type { RouterRole, WatchdogAlertKind } from "./types";
import {
  delegatedTailText,
  formatReportLimitText,
  ROUTER_TOOL_NAMES,
} from "../shared/instructions.ts";
import { isZhLocale, type AppLocale } from "../shared/locale.ts";

export type ReviewScope = "checkpoint" | "full";

export interface DelegatedPromptInput {
  ticketId: string;
  role: RouterRole;
  title: string;
  prompt: string;
  handoff?: string;
  acceptance?: string;
  checkpoint?: string;
  reviewScope?: ReviewScope;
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
  plan: "只读规划：禁止修改任何文件，返回可执行计划与风险；涉及跨模块状态机、并发契约或协议改造时，按结构化实施契约输出：基线与目标符号范围、现有/目标状态转换与并发不变量、异常路径（超时/重入/取消/乱序）、实施顺序、验证矩阵、非目标与升级条件。",
  impl: "实现任务：有前置方案/契约时先做短基线核验（确认目标符号、调用关系与当前代码版本一致，发现偏差直接调用 fusion_ask_lead 交回主控转 plan，禁止盲目扩散探索）；先列待定位符号与路径，合并独立 rg 查询与相邻 sed 区间，限定目录与输出行数；连续 6 次纯只读后复核假设，达 12 次仍无编辑或验证进展，或发现前置设计不清无法落笔第一处核心修改时，调用 fusion_ask_lead 交回主控转 plan 或澄清；测试详细日志落盘，每批验证通过后在当前 worktree 提交批次 commit（除非任务要求不提交），阶段终稿优先列完成项、commit SHA、修改路径与符号、契约决策、验证结果、剩余问题与下一步（≤1,200 字），禁止贴大段源码、历史对话或完整日志。",
  review: "只读审查：禁止修改任何文件，只指出问题、风险与结论；每条阻断项明确标注分类：局部实现缺陷（local_bug）/ 契约理解偏差（contract_drift）/ 设计级缺陷（design_flaw）。",
};

const ROLE_REQUIREMENTS_EN: Record<RouterRole, string> = {
  research: "Read-only research: do not modify any files; return only conclusions and evidence.",
  plan: "Read-only planning: do not modify any files; return an actionable plan and risks; for cross-module state-machine, concurrency-contract, or protocol work, output a structured implementation contract covering baseline & target symbols, current/target state transitions & concurrency invariants, failure/edge paths (timeout/re-entry/cancel/out-of-order), execution order, verification matrix, non-goals, and escalation triggers.",
  impl: "Implementation task: when following a settled plan/contract, run a brief pre-edit baseline check first (confirm target symbols, call paths, and current files match; if mismatched, call fusion_ask_lead immediately to route back to plan instead of broad exploration); list target symbols and paths first, batch independent rg queries and adjacent sed ranges, and bound search directories and output lines; re-check assumptions after 6 consecutive read-only steps, and after 12 without edit or verification progress—or when unclear design blocks the first core edit—call fusion_ask_lead so the lead can clarify or route to plan; write verbose test logs to disk, create a batch commit in the worktree after verification passes (unless instructed otherwise), and keep phase reports concise (<= 1,200 chars: completed items, commit SHA, modified paths/symbols, contract decisions, verification, remaining issues, next step) without pasting large source snippets, prior transcripts, or full logs.",
  review: "Read-only review: do not modify any files; report only issues, risks, and verdict; label every FIX blocker as local_bug / contract_drift / design_flaw.",
};

const CHECKPOINT_REVIEW_REQUIREMENT_ZH =
  "只读增量快审（checkpoint）：禁止修改任何文件；仅审查本批增量 diff 及直接受影响文件，只关注方向性偏差、契约破坏与并发/状态机阻断项；首行明确给出 PASS（放行）/ FIX（先修再继续）/ STOP（方向需裁决），每条 FIX 标注局部实现缺陷（local_bug）/ 契约理解偏差（contract_drift）/ 设计级缺陷（design_flaw）。";

const CHECKPOINT_REVIEW_REQUIREMENT_EN =
  "Read-only incremental checkpoint review: do not modify any files; inspect only this batch's incremental diff and directly affected files for direction drift, contract breaks, and concurrency/state-machine blockers; start the first line with PASS / FIX / STOP and classify every FIX as local_bug / contract_drift / design_flaw.";

function safetyRules(locale: AppLocale, compactReport: boolean): string[] {
  const limitText = compactReport
    ? isZhLocale(locale)
      ? "不超过 15 行且不超过 1,500 字"
      : "at most 15 lines and 1,500 characters"
    : formatReportLimitText(locale);
  if (isZhLocale(locale)) {
    return [
      "安全红线：未获显式授权不得推送、建 MR、改工单、写入工作区外路径、破坏性删除、改写历史、系统安装或读取敏感凭据。",
      `回报长度：${limitText}，禁止贴大段源码或日志。`,
    ];
  }
  return [
    "Safety boundaries: without explicit approval, never push, create MRs/PRs, edit external tickets, write outside the workspace, run destructive deletes, rewrite history, install system packages, or read sensitive credentials.",
    `Report length: ${limitText}; never paste large source snippets or logs.`,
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
  const isCheckpointReview = input.role === "review" && input.reviewScope === "checkpoint";
  const roleRequirement = isCheckpointReview
    ? zh
      ? CHECKPOINT_REVIEW_REQUIREMENT_ZH
      : CHECKPOINT_REVIEW_REQUIREMENT_EN
    : zh
      ? ROLE_REQUIREMENTS_ZH[input.role]
      : ROLE_REQUIREMENTS_EN[input.role];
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
  if (input.checkpoint !== undefined && input.checkpoint.trim().length > 0) {
    lines.push(
      "",
      zh
        ? `关键检查点（到达后必须暂停复核）：\n${input.checkpoint.trim()}\n到达上述节点时停止展开后续下游改动，调用 ${ROUTER_TOOL_NAMES.askLead}({ kind: "checkpoint", question: "..." }) 汇报已改路径与符号、核心契约假设及剩余范围，并立即结束本轮等待放行。`
        : `Mid-batch checkpoint (pause here for verification):\n${input.checkpoint.trim()}\nStop expanding downstream changes upon reaching this point, call ${ROUTER_TOOL_NAMES.askLead}({ kind: "checkpoint", question: "..." }) with modified paths/symbols, core contract assumptions, and remaining scope, and end the turn immediately to await clearance.`,
    );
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
    ...safetyRules(locale, isCheckpointReview),
    delegatedTailText(locale),
  );
  return lines.join("\n");
}

const ALERT_LABELS_ZH: Record<WatchdogAlertKind, string> = {
  consecutive_failures: "连续失败",
  silence_timeout: "长时间静默",
  repeated_reads: "实现回合持续只读探索且缺少编辑/验证进展，请核对是否阻塞或需转 plan（仅提醒，不自动中断）",
  turn_timeout: "回合超时",
  permission_waiting: "等待权限审批",
};

const ALERT_LABELS_EN: Record<WatchdogAlertKind, string> = {
  consecutive_failures: "Consecutive failures",
  silence_timeout: "Extended silence",
  repeated_reads: "Sustained read-only exploration without edit or test progress; check if blocked or needs plan (advisory only)",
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
