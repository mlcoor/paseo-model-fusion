import type { ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import { ROLE_CATALOG, ROUTER_LABELS } from "../../shared/instructions.ts";
import { ROUTER_ROLES, type RouterRole } from "../../shared/settings.ts";

export const FUSION_ACTIVITY_PANEL_ID = "fusion-activity";

export const ACTIVITY_CATEGORIES = [
  "read",
  "search",
  "edit",
  "execute",
  "verify",
  "message",
  "other",
] as const;

export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];

export const ACTIVITY_OUTCOMES = ["started", "succeeded", "failed", "unknown"] as const;

export type ActivityOutcome = (typeof ACTIVITY_OUTCOMES)[number];

export type ObservationState = "live" | "stale" | "partial";

export type ObservationGranularity = "timeline" | "snapshot";

export type ActivityRunState = "running" | "waiting_permission" | "failed" | "ended";

export interface Activity {
  key: string;
  category: ActivityCategory;
  at: string;
  outcome: ActivityOutcome;
  toolName: string;
  label?: string;
  summary: string;
  error?: string;
}

export interface ActivityCounts {
  read: number;
  search: number;
  edit: number;
  execute: number;
  verify: number;
  message: number;
  other: number;
  failed: number;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  kind: string;
  branch: string | null;
  diffStat: {
    additions: number;
    deletions: number;
  } | null;
}

export interface ActivityRow {
  hostId: string;
  ticketRef: string;
  sessionRef: string;
  sessionGeneration: string;
  title: string | null;
  role: RouterRole;
  modelLabel: string;
  thinkingOptionId: string | null;
  workspaceId: string | null;
  workspace: WorkspaceSummary | null;
  startedAt: string;
  lastActivityAt: string;
  runState: ActivityRunState;
  observation: ObservationState;
  granularity: ObservationGranularity;
  pendingPermissions: number;
  pendingDecisions: number;
  counts: ActivityCounts;
  recent: readonly Activity[];
  latestMessage?: string;
  lastError?: string;
}

export interface TicketGroup {
  ticketRef: string;
  rows: readonly ActivityRow[];
  workspace: WorkspaceSummary | null;
  runState: ActivityRunState;
  lastActivityAt: string;
}

export interface ActivitySnapshot {
  streamId: string;
  revision: number;
  observedAt: string;
  rows: readonly ActivityRow[];
  connection: "live" | "interrupted";
}

export interface DelegatedSidekickSelection {
  agent: DelegatedAgentLike;
  ticketId: string;
  role: RouterRole;
  generation: string;
}

export interface DelegatedAgentLike {
  readonly id: string;
  readonly parentAgentId: string | null;
  readonly workspaceId?: string | null;
  readonly title?: string | null;
  readonly createdAt: string;
  readonly status: string;
  readonly model: string | null;
  readonly thinkingOptionId?: string | null;
  readonly labels: Readonly<Record<string, string>>;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly lastActivityAt: string;
  readonly requiresAttention?: boolean;
  readonly attentionReason?: "finished" | "error" | "permission" | null;
  readonly archivedAt?: string | null;
}

// 仅信任宿主快照的 parentAgentId，避免依据可修改标签误判父子归属。
export function resolveParentAgentId(
  agent: { parentAgentId?: string | null },
): string | null {
  if (typeof agent.parentAgentId === "string" && agent.parentAgentId.length > 0) {
    return agent.parentAgentId;
  }
  return null;
}

const CATEGORY_LABELS: Readonly<Record<ActivityCategory, string>> = {
  read: "读取",
  search: "搜索",
  edit: "编辑",
  execute: "执行",
  verify: "验证",
  message: "消息",
  other: "工具",
};

const RUN_STATE_ORDER: Readonly<Record<ActivityRunState, number>> = {
  waiting_permission: 0,
  running: 1,
  failed: 2,
  ended: 3,
};

const MAX_TOOL_SUMMARY_CHARS = 4000;
const MAX_ERROR_CHARS = 2000;
const MAX_MESSAGE_EXCERPT_CHARS = 4000;

export function categoryLabel(category: ActivityCategory): string {
  return CATEGORY_LABELS[category];
}

export function roleLabel(role: RouterRole): string {
  return ROLE_CATALOG[role].label;
}

export function formatTicketRef(ticketId: string): string {
  const trimmed = ticketId.trim();
  return trimmed.length > 0 ? trimmed : "未标注工单";
}

export function formatAgentTitle(row: Pick<ActivityRow, "title" | "role">): string {
  const trimmed = row.title?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : `${roleLabel(row.role)}子会话`;
}

export function formatModelLabel(model: string | null | undefined): string {
  if (typeof model !== "string") return "未标注模型";
  const trimmed = model.trim();
  if (trimmed.length === 0) return "未标注模型";
  const lastSegment = trimmed.split("/").filter(Boolean).pop() ?? trimmed;
  return lastSegment.length > 0 ? lastSegment : "未标注模型";
}

function stringField(
  labels: Readonly<Record<string, string>>,
  metadata: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const fromLabels = labels[key];
  if (typeof fromLabels === "string" && fromLabels.length > 0) return fromLabels;
  const fromMetadata = metadata[key];
  if (typeof fromMetadata === "string" && fromMetadata.length > 0) return fromMetadata;
  return undefined;
}

function isRouterRole(value: string | undefined): value is RouterRole {
  return value !== undefined && ROUTER_ROLES.some((role) => role === value);
}

export function isDelegatedSidekick(agent: DelegatedAgentLike): boolean {
  if (stringField(agent.labels, agent.metadata, ROUTER_LABELS.delegated) !== "true") return false;
  if (!stringField(agent.labels, agent.metadata, ROUTER_LABELS.ticket)) return false;
  if (resolveParentAgentId(agent) === null) return false;
  const role = stringField(agent.labels, agent.metadata, ROUTER_LABELS.role);
  return isRouterRole(role);
}

export function selectDelegatedSidekicks(
  leadAgentId: string,
  agents: readonly DelegatedAgentLike[],
): DelegatedSidekickSelection[] {
  return agents
    .filter((agent) => resolveParentAgentId(agent) === leadAgentId)
    .filter((agent) => agent.archivedAt === undefined || agent.archivedAt === null)
    .filter(isDelegatedSidekick)
    .map((agent) => {
      const role = stringField(agent.labels, agent.metadata, ROUTER_LABELS.role);
      if (!isRouterRole(role)) return undefined;
      return {
        agent,
        ticketId: stringField(agent.labels, agent.metadata, ROUTER_LABELS.ticket) ?? "",
        role,
        generation: agent.createdAt,
      };
    })
    .filter((entry): entry is DelegatedSidekickSelection => entry !== undefined)
    .sort((left, right) => left.agent.createdAt.localeCompare(right.agent.createdAt));
}

export function classifyToolCall(
  toolName: string,
  detailType: string | undefined,
  hasAgentMessage = false,
): ActivityCategory {
  if (hasAgentMessage) return "message";
  const normalizedName = toolName.trim().toLowerCase();
  if (/(^|[_-])(test|tests|verify|lint|typecheck|check)([_-]|$)/.test(normalizedName)) {
    return "verify";
  }
  if (/(^|[_-])(message|prompt|notify)([_-]|$)/.test(normalizedName)) {
    return "message";
  }
  switch (detailType) {
    case "read":
      return "read";
    case "search":
    case "fetch":
      return "search";
    case "edit":
    case "write":
      return "edit";
    case "shell":
    case "worktree_setup":
      return "execute";
    case "sub_agent":
    case "plan":
    case "plain_text":
    case "unknown":
    default:
      return "other";
  }
}

export function describeToolCallLabel(
  item: ToolCallTimelineItem,
  category: ActivityCategory,
): string {
  if (item.agentMessage !== undefined) {
    const sender = item.agentMessage.sender.title?.trim();
    return sender && sender.length > 0 ? `消息（${sender}）` : "会话消息";
  }
  const detail = item.detail;
  switch (detail.type) {
    case "sub_agent": {
      const subType = detail.subAgentType?.trim();
      return subType && subType.length > 0 ? `子代理（${subType}）` : "子代理";
    }
    case "plan":
      return "计划";
    case "plain_text": {
      const label = detail.label?.trim();
      if (label && label.length > 0) return label;
      const name = item.name.trim();
      if (name.length > 0) return name;
      return detail.text?.trim().startsWith("工单：") ? "派发消息" : "文本说明";
    }
    default:
      break;
  }
  if (category !== "other") return CATEGORY_LABELS[category];
  if (item.mcp !== undefined) return `${item.mcp.server}:${item.mcp.tool}`;
  const name = item.name.trim();
  return name.length > 0 ? name : CATEGORY_LABELS.other;
}

export function activityDisplayLabel(activity: Pick<Activity, "category" | "label" | "toolName">): string {
  const explicit = activity.label?.trim();
  if (explicit && explicit.length > 0) return explicit;
  if (activity.category === "other" && activity.toolName.trim().length > 0) {
    return activity.toolName.trim();
  }
  return CATEGORY_LABELS[activity.category];
}

export function mapToolStatus(status: string | undefined): ActivityOutcome {
  switch (status) {
    case "running":
      return "started";
    case "completed":
      return "succeeded";
    case "failed":
      return "failed";
    case "canceled":
      return "unknown";
    default:
      return "unknown";
  }
}

function compactText(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars)}…`;
}

export function describeToolCall(item: ToolCallTimelineItem): string {
  if (item.agentMessage !== undefined && item.agentMessage.text.trim().length > 0) {
    return compactText(item.agentMessage.text, MAX_TOOL_SUMMARY_CHARS);
  }
  const detail = item.detail;
  switch (detail.type) {
    case "read": {
      const range =
        detail.offset !== undefined && detail.limit !== undefined
          ? `:${detail.offset}-${detail.offset + detail.limit}`
          : detail.offset !== undefined
            ? `:${detail.offset}`
            : "";
      return compactText(`${detail.filePath}${range}`, MAX_TOOL_SUMMARY_CHARS);
    }
    case "edit":
    case "write":
      return compactText(detail.filePath, MAX_TOOL_SUMMARY_CHARS);
    case "search":
      return compactText(detail.query, MAX_TOOL_SUMMARY_CHARS);
    case "shell":
      return compactText(detail.command, MAX_TOOL_SUMMARY_CHARS);
    case "fetch":
      return compactText(detail.url, MAX_TOOL_SUMMARY_CHARS);
    case "worktree_setup":
      return compactText(detail.branchName || detail.worktreePath, MAX_TOOL_SUMMARY_CHARS);
    case "sub_agent":
      return compactText(detail.description || detail.subAgentType || item.name, MAX_TOOL_SUMMARY_CHARS);
    case "plain_text":
      return compactText(detail.text || detail.label || item.name, MAX_TOOL_SUMMARY_CHARS);
    case "plan":
      return compactText(detail.text, MAX_TOOL_SUMMARY_CHARS);
    case "unknown":
    default:
      return compactText(item.name, MAX_TOOL_SUMMARY_CHARS);
  }
}

function tailExcerpt(raw: string, maxChars: number): string | undefined {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return undefined;
  return compactText(lines.slice(-3).join(" | "), maxChars);
}

export function extractToolError(error: unknown): string | undefined {
  if (typeof error === "string") {
    const text = compactText(error, MAX_ERROR_CHARS);
    return text.length > 0 ? text : undefined;
  }
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    const rawMessage =
      typeof record.message === "string"
        ? record.message
        : typeof record.error === "string"
          ? record.error
          : typeof record.reason === "string"
            ? record.reason
            : typeof record.stderr === "string"
              ? record.stderr
              : undefined;
    const code =
      typeof record.code === "string" || typeof record.code === "number"
        ? String(record.code).trim()
        : undefined;
    if (rawMessage !== undefined && rawMessage.trim().length > 0) {
      const base = compactText(rawMessage, MAX_ERROR_CHARS);
      return code !== undefined && code.length > 0 && !base.includes(code)
        ? compactText(`${base} (code: ${code})`, MAX_ERROR_CHARS)
        : base;
    }
    if (code !== undefined && code.length > 0) return `code: ${code}`;
  }
  return undefined;
}

export function describeToolCallError(item: ToolCallTimelineItem): string | undefined {
  const fromError = extractToolError(item.error);
  const detail = item.detail;
  let fromDetail: string | undefined;
  switch (detail.type) {
    case "shell": {
      fromDetail = describeShellFailure(detail.output, detail.exitCode);
      break;
    }
    case "fetch": {
      const parts = [
        typeof detail.code === "number" ? `HTTP ${detail.code}` : undefined,
        detail.codeText,
        detail.result !== undefined ? tailExcerpt(detail.result, MAX_ERROR_CHARS) : undefined,
      ].filter((part): part is string => typeof part === "string" && part.trim().length > 0);
      if (parts.length > 0) fromDetail = compactText(parts.join(" · "), MAX_ERROR_CHARS);
      break;
    }
    case "worktree_setup": {
      const failedCmd = detail.commands.find((cmd) => cmd.status === "failed");
      if (failedCmd !== undefined) {
        const log = tailExcerpt(failedCmd.log, MAX_ERROR_CHARS);
        const exit =
          typeof failedCmd.exitCode === "number" ? `退出码 ${failedCmd.exitCode}` : undefined;
        fromDetail = compactText(
          [exit, log ?? failedCmd.command].filter(Boolean).join("："),
          MAX_ERROR_CHARS,
        );
      }
      break;
    }
    case "unknown": {
      fromDetail = extractToolError(detail.output);
      break;
    }
    default:
      break;
  }
  if (fromError !== undefined && fromDetail !== undefined) {
    if (fromDetail.includes(fromError)) return fromDetail;
    if (fromError.includes(fromDetail)) return fromError;
    return compactText(`${fromError} · ${fromDetail}`, MAX_ERROR_CHARS);
  }
  return fromError ?? fromDetail;
}

const SHELL_EXIT_PATTERNS = [
  /^Command exited with code (\d+)$/i,
  /^(?:process )?exited with (?:status|code) (\d+)$/i,
  /^exit status (\d+)$/i,
];

const SHELL_ERROR_PATTERNS = [
  /\berror:/i,
  /\bfatal:/i,
  /\bexception\b/i,
  /\btraceback\b/i,
  /\bpanic:/i,
  /\bfailed\b/i,
  /permission denied/i,
  /no such file/i,
  /command not found/i,
  /\bnot found\b/i,
  /syntax error/i,
  /\binvalid\b/i,
  /\bcannot\s/i,
  /\bunable to\s/i,
  /segmentation fault/i,
  /\bassertion\b/i,
  /npm err!/i,
  /\beacces\b/i,
  /\benoent\b/i,
];

function parseShellExitLine(line: string): number | undefined {
  for (const pattern of SHELL_EXIT_PATTERNS) {
    const match = pattern.exec(line);
    if (match !== null) return Number.parseInt(match[1], 10);
  }
  return undefined;
}

function isShellErrorLine(line: string): boolean {
  return SHELL_ERROR_PATTERNS.some((pattern) => pattern.test(line));
}

function formatShellFailure(exitCode: number | undefined, errorLines: readonly string[]): string | undefined {
  const exit = exitCode !== undefined ? `退出码 ${exitCode}` : undefined;
  const excerpt = errorLines.length > 0 ? errorLines.slice(-3).join(" | ") : undefined;
  if (exit !== undefined && excerpt !== undefined) return compactText(`${exit}：${excerpt}`, MAX_ERROR_CHARS);
  return exit ?? excerpt;
}

function describeShellFailure(
  output: string | undefined,
  detailExitCode: number | null | undefined,
): string | undefined {
  const lines = (output ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  let exitCode = typeof detailExitCode === "number" ? detailExitCode : undefined;
  const contentLines: string[] = [];
  for (const line of lines) {
    const parsed = parseShellExitLine(line);
    if (parsed === undefined) {
      contentLines.push(line);
      continue;
    }
    // 输出里的末尾状态行可补充缺失的退出码；显式 exitCode 优先。
    if (exitCode === undefined) exitCode = parsed;
  }
  const errorLines = contentLines.filter(isShellErrorLine);
  if (errorLines.length > 0) return formatShellFailure(exitCode, errorLines);
  if (exitCode !== undefined) return `退出码 ${exitCode}`;
  if (contentLines.length === 0 || contentLines.length > 3) return undefined;
  const fallback = contentLines.join(" | ");
  if (fallback.length > 300) return undefined;
  return compactText(fallback, MAX_ERROR_CHARS);
}

export function latestFailedActivity(recent: readonly Activity[]): Activity | undefined {
  let latest: Activity | undefined;
  for (const activity of recent) {
    if (activity.outcome !== "failed") continue;
    if (latest === undefined || activity.at > latest.at) latest = activity;
  }
  return latest;
}

function shortenPathDisplay(raw: string): string {
  const trimmed = raw.trim();
  const isAbsolute = trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed);
  if (!isAbsolute) return trimmed;
  const separator = trimmed.includes("\\") && !trimmed.includes("/") ? "\\" : "/";
  const segments = trimmed.split(/[\\/]+/).filter(Boolean);
  if (segments.length <= 3) return trimmed;
  return `…${separator}${segments.slice(-3).join(separator)}`;
}

export function formatCompactActivitySummary(
  activity: Pick<Activity, "category" | "summary" | "toolName">,
): string {
  const summary = activity.summary.trim();
  if (summary.length === 0) return activity.toolName;
  if (activity.category === "read" || activity.category === "edit") {
    return shortenPathDisplay(summary);
  }
  if (activity.category === "execute") {
    // 紧凑展示去掉前导目录切换与纯路径变量赋值，完整命令留在展开态与复制中。
    const stripped = summary
      .replace(/^(?:cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;)\s*)+/, "")
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"\/[^"]*"|'\/[^']*'|\/[^\s;]+)\s*(?:&&|;)\s*)+/, "");
    return stripped.length > 0 ? stripped : summary;
  }
  return summary;
}

export function shouldShowGroupWorkspace(
  workspace: WorkspaceSummary | null,
  currentWorkspaceId: string,
): boolean {
  if (workspace === null) return false;
  if (currentWorkspaceId.length > 0 && workspace.id === currentWorkspaceId) return false;
  return (
    workspace.branch !== null ||
    workspace.diffStat !== null ||
    workspace.kind === "worktree"
  );
}

export function summarizeMessageText(raw: string): string | undefined {
  // 同时过滤已闭合与流式未闭合的 thinking 片段，避免思考草稿泄露到侧边栏摘要。
  const withoutThinking = raw
    .replace(/<thinking[\s\S]*?<\/thinking>\s*/gi, "")
    .replace(/^[\s\S]*?<\/thinking>\s*/i, "")
    .replace(/<thinking[\s\S]*$/i, "");
  const compact = compactText(withoutThinking, MAX_MESSAGE_EXCERPT_CHARS);
  return compact.length > 0 ? compact : undefined;
}

export function resolveRunState(input: {
  agentStatus: string;
  attentionReason: "finished" | "error" | "permission" | null | undefined;
  pendingPermissions: number;
  timelineRunState: ActivityRunState | undefined;
  hasTerminalTimelineState: boolean;
}): ActivityRunState {
  // 时间线终态优先，避免宿主快照延迟把已结束回合重新标成运行中。
  if (input.hasTerminalTimelineState && input.timelineRunState !== undefined) {
    return input.timelineRunState;
  }
  if (input.pendingPermissions > 0 || input.attentionReason === "permission") {
    return "waiting_permission";
  }
  if (input.attentionReason === "error" || input.agentStatus === "error") {
    return "failed";
  }
  if (input.attentionReason === "finished") return "ended";
  if (input.agentStatus === "running" || input.agentStatus === "initializing") return "running";
  if (input.timelineRunState === "waiting_permission" || input.timelineRunState === "running") {
    return input.timelineRunState;
  }
  return input.timelineRunState ?? "ended";
}

export function resolveObservation(input: {
  connected: boolean;
  granularity: ObservationGranularity;
  historyIncomplete: boolean;
  subscriptionFailed: boolean;
}): ObservationState {
  if (!input.connected || input.subscriptionFailed) return "stale";
  if (input.granularity === "snapshot" || input.historyIncomplete) return "partial";
  return "live";
}

export function emptyActivityCounts(): ActivityCounts {
  return {
    read: 0,
    search: 0,
    edit: 0,
    execute: 0,
    verify: 0,
    message: 0,
    other: 0,
    failed: 0,
  };
}

export function countActivities(activities: readonly Pick<Activity, "category" | "outcome">[]): ActivityCounts {
  const counts = emptyActivityCounts();
  for (const activity of activities) {
    counts[activity.category] += 1;
    if (activity.outcome === "failed") counts.failed += 1;
  }
  return counts;
}

export function formatCountsText(counts: ActivityCounts): string {
  const parts: string[] = [];
  for (const category of ACTIVITY_CATEGORIES) {
    const value = counts[category];
    if (value > 0) parts.push(`${CATEGORY_LABELS[category]} ${value}`);
  }
  if (counts.failed > 0) parts.push(`失败 ${counts.failed}`);
  return parts.join(" · ");
}

export function isActiveRunState(runState: ActivityRunState): boolean {
  return runState === "waiting_permission" || runState === "running";
}

export function partitionTicketGroups(groups: readonly TicketGroup[]): {
  active: TicketGroup[];
  historical: TicketGroup[];
} {
  const active: TicketGroup[] = [];
  const historical: TicketGroup[] = [];
  for (const group of groups) {
    if (isActiveRunState(group.runState)) active.push(group);
    else historical.push(group);
  }
  return { active, historical };
}

export interface OtherLeadSummary {
  leadAgentId: string;
  title: string;
  ticketCount: number;
  sessionCount: number;
  running: number;
  waitingPermission: number;
  failed: number;
  lastActivityAt: string;
}

export function summarizeOtherLeads(input: {
  workspaceLeads: readonly { id: string; title: string | null; lastActivityAt: string }[];
  sidekicks: readonly DelegatedAgentLike[];
  excludeLeadAgentId: string | null;
}): OtherLeadSummary[] {
  const leadById = new Map<string, { id: string; title: string | null; lastActivityAt: string }>();
  for (const lead of input.workspaceLeads) {
    if (lead.id === input.excludeLeadAgentId) continue;
    leadById.set(lead.id, lead);
  }
  const buckets = new Map<string, DelegatedAgentLike[]>();
  for (const agent of input.sidekicks) {
    if (agent.archivedAt !== undefined && agent.archivedAt !== null) continue;
    if (!isDelegatedSidekick(agent)) continue;
    const parentId = resolveParentAgentId(agent);
    if (parentId === null || !leadById.has(parentId)) continue;
    const list = buckets.get(parentId);
    if (list !== undefined) list.push(agent);
    else buckets.set(parentId, [agent]);
  }
  const summaries: OtherLeadSummary[] = [];
  for (const [leadAgentId, children] of buckets) {
    const lead = leadById.get(leadAgentId);
    if (lead === undefined) continue;
    const tickets = new Set<string>();
    let running = 0;
    let waitingPermission = 0;
    let failed = 0;
    let lastActivityAt = lead.lastActivityAt;
    for (const child of children) {
      const ticket = stringField(child.labels, child.metadata, ROUTER_LABELS.ticket);
      if (ticket !== undefined) tickets.add(ticket);
      if (child.lastActivityAt > lastActivityAt) lastActivityAt = child.lastActivityAt;
      if (child.attentionReason === "permission") waitingPermission += 1;
      else if (child.attentionReason === "error" || child.status === "error") failed += 1;
      else if (child.status === "running" || child.status === "initializing") running += 1;
    }
    const title = lead.title?.trim() || "未命名主会话";
    summaries.push({
      leadAgentId,
      title,
      ticketCount: tickets.size,
      sessionCount: children.length,
      running,
      waitingPermission,
      failed,
      lastActivityAt,
    });
  }
  return summaries.sort((left, right) => {
    const leftActive = left.waitingPermission + left.running;
    const rightActive = right.waitingPermission + right.running;
    if (leftActive !== rightActive) return rightActive - leftActive;
    return right.lastActivityAt.localeCompare(left.lastActivityAt);
  });
}

export function sortRows(rows: readonly ActivityRow[]): ActivityRow[] {
  return [...rows].sort((left, right) => {
    const order = RUN_STATE_ORDER[left.runState] - RUN_STATE_ORDER[right.runState];
    if (order !== 0) return order;
    return right.lastActivityAt.localeCompare(left.lastActivityAt);
  });
}

function pickGroupWorkspace(rows: readonly ActivityRow[]): WorkspaceSummary | null {
  const worktree = rows.find((row) => row.workspace?.kind === "worktree")?.workspace;
  if (worktree !== undefined && worktree !== null) return worktree;
  return rows.find((row) => row.workspace !== null)?.workspace ?? null;
}

export function groupRowsByTicket(rows: readonly ActivityRow[]): TicketGroup[] {
  const buckets = new Map<string, ActivityRow[]>();
  for (const row of sortRows(rows)) {
    const key = formatTicketRef(row.ticketRef);
    const existing = buckets.get(key);
    if (existing !== undefined) {
      existing.push(row);
    } else {
      buckets.set(key, [row]);
    }
  }
  const groups: TicketGroup[] = [];
  for (const [ticketRef, groupRows] of buckets) {
    let runState: ActivityRunState = "ended";
    let lastActivityAt = groupRows[0]?.lastActivityAt ?? "";
    for (const row of groupRows) {
      if (RUN_STATE_ORDER[row.runState] < RUN_STATE_ORDER[runState]) {
        runState = row.runState;
      }
      if (row.lastActivityAt > lastActivityAt) {
        lastActivityAt = row.lastActivityAt;
      }
    }
    groups.push({
      ticketRef,
      rows: groupRows,
      workspace: pickGroupWorkspace(groupRows),
      runState,
      lastActivityAt,
    });
  }
  return groups.sort((left, right) => {
    const order = RUN_STATE_ORDER[left.runState] - RUN_STATE_ORDER[right.runState];
    if (order !== 0) return order;
    return right.lastActivityAt.localeCompare(left.lastActivityAt);
  });
}

export interface ActivitySummary {
  running: number;
  waitingPermission: number;
  failed: number;
  ended: number;
}

export function summarizeRows(rows: readonly ActivityRow[]): ActivitySummary {
  let running = 0;
  let waitingPermission = 0;
  let failed = 0;
  let ended = 0;
  for (const row of rows) {
    if (row.runState === "running") running += 1;
    else if (row.runState === "waiting_permission") waitingPermission += 1;
    else if (row.runState === "failed") failed += 1;
    else ended += 1;
  }
  return { running, waitingPermission, failed, ended };
}

export function formatRelativeTime(at: string, nowMs: number): string {
  const atMs = Date.parse(at);
  if (!Number.isFinite(atMs)) return "时间未知";
  const diffMs = Math.max(0, nowMs - atMs);
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

export function formatCompactRelativeTime(at: string, nowMs: number): string {
  const atMs = Date.parse(at);
  if (!Number.isFinite(atMs)) return "";
  const diffMs = Math.max(0, nowMs - atMs);
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatDuration(startedAt: string, nowMs: number, endedAt?: string): string {
  const startMs = Date.parse(startedAt);
  const endMs = endedAt === undefined ? nowMs : Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return "耗时未知";
  const totalSeconds = Math.max(0, Math.floor((endMs - startMs) / 1000));
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes} 分 ${totalSeconds % 60} 秒`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时 ${minutes % 60} 分`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

export function formatCompactDuration(startedAt: string, nowMs: number, endedAt?: string): string {
  const startMs = Date.parse(startedAt);
  const endMs = endedAt === undefined ? nowMs : Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return "";
  const totalSeconds = Math.max(0, Math.floor((endMs - startMs) / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) {
    const seconds = totalSeconds % 60;
    return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const remMinutes = minutes % 60;
    return remMinutes > 0 ? `${hours}h${remMinutes}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

export function latestActivity(recent: readonly Activity[]): Activity | undefined {
  let latest: Activity | undefined;
  for (const activity of recent) {
    if (latest === undefined || activity.at > latest.at) latest = activity;
  }
  return latest;
}

export function formatRunStateBadge(row: ActivityRow): string {
  if (row.runState === "waiting_permission") return `待授权 ${row.pendingPermissions}`;
  if (row.runState === "failed") return "失败";
  if (row.runState === "running") return "运行中";
  return "已结束";
}

export function formatRunStateText(row: ActivityRow, nowMs: number): string {
  if (row.runState === "waiting_permission") {
    return `等待授权 · ${row.pendingPermissions} 项`;
  }
  if (row.runState === "failed") return "执行失败";
  if (row.runState === "ended") return "已结束";
  const latest = latestActivity(row.recent);
  if (latest === undefined) return "运行中，暂无可见步骤";
  const label = activityDisplayLabel(latest);
  const target = latest.summary.length > 0 ? ` · ${latest.summary}` : "";
  if (latest.outcome === "started") {
    return `正在${label}${target}`;
  }
  return `最近：${label}${target} · ${formatRelativeTime(latest.at, nowMs)}`;
}

export function formatObservationText(row: ActivityRow): string {
  const parts: string[] = [];
  if (row.observation === "stale") parts.push("观测中断");
  if (row.observation === "partial") parts.push("历史不完整");
  if (row.granularity === "snapshot") parts.push("快照粒度");
  if (parts.length === 0) parts.push("实时");
  return parts.join(" · ");
}

export function formatRowActionText(row: ActivityRow): string {
  if (row.runState === "waiting_permission") return "前往处理";
  return "打开";
}

export function formatSummaryText(summary: ActivitySummary): string {
  const parts: string[] = [];
  if (summary.waitingPermission > 0) parts.push(`${summary.waitingPermission} 待授权`);
  if (summary.running > 0) parts.push(`${summary.running} 运行中`);
  if (summary.failed > 0) parts.push(`${summary.failed} 失败`);
  if (summary.ended > 0) parts.push(`${summary.ended} 已结束`);
  return parts.length > 0 ? parts.join(" · ") : "暂无协作工单";
}

export function formatPillLabel(summary: ActivitySummary, ticketCount: number): string {
  const active: string[] = [];
  if (summary.waitingPermission > 0) active.push(`${summary.waitingPermission} 待授权`);
  if (summary.running > 0) active.push(`${summary.running} 运行中`);
  if (summary.failed > 0 && active.length === 0) active.push(`${summary.failed} 失败`);
  if (active.length > 0) return active.join(" · ");
  if (ticketCount > 0) return `${ticketCount} 工单`;
  return "协作";
}
