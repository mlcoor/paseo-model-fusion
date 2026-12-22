import {
  ROUTER_LABELS,
  ROLE_CATALOG,
  resolveCollaborationModeFromMetadata,
} from "../../shared/instructions.ts";
import {
  ROUTER_ROLES,
  type RouterCollaborationMode,
  type RouterRole,
} from "../../shared/settings.ts";

export const FUSION_ACTIVITY_SCREEN_ID = "fusion-activity";
export const FUSION_ACTIVITY_PANEL_ID = "fusion-activity";

export const ACTIVITY_CATEGORIES = [
  "read",
  "search",
  "edit",
  "execute",
  "verify",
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
}

export interface ActivityRow {
  hostId: string;
  ticketRef: string;
  ticketShort: string;
  sessionRef: string;
  sessionGeneration: string;
  role: RouterRole;
  modelLabel: string;
  startedAt: string;
  lastActivityAt: string;
  runState: ActivityRunState;
  observation: ObservationState;
  granularity: ObservationGranularity;
  pendingPermissions: number;
  pendingDecisions: number;
  recent: readonly Activity[];
}

export interface ActivitySnapshot {
  streamId: string;
  revision: number;
  observedAt: string;
  rows: readonly ActivityRow[];
  connection: "live" | "interrupted";
}

export interface FusionSidekickSelection {
  agent: FusionAgentLike;
  ticketId: string;
  role: RouterRole;
  generation: string;
}

export interface FusionAgentLike {
  readonly id: string;
  readonly parentAgentId: string | null;
  readonly createdAt: string;
  readonly status: string;
  readonly model: string | null;
  readonly labels: Readonly<Record<string, string>>;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly lastActivityAt: string;
  readonly requiresAttention?: boolean;
  readonly attentionReason?: "finished" | "error" | "permission" | null;
  readonly archivedAt?: string | null;
}

// 仅信任宿主快照的 parentAgentId；标签可被伪造，不能用于确认直属关系。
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
  other: "其他",
};

const RUN_STATE_ORDER: Readonly<Record<ActivityRunState, number>> = {
  waiting_permission: 0,
  running: 1,
  failed: 2,
  ended: 3,
};

export function categoryLabel(category: ActivityCategory): string {
  return CATEGORY_LABELS[category];
}

export function roleLabel(role: RouterRole): string {
  return ROLE_CATALOG[role].label;
}

export function shortTicketRef(ticketId: string): string {
  const trimmed = ticketId.trim();
  if (trimmed.length === 0) return "历史不完整";
  const lastSegment = trimmed.split("/").filter(Boolean).pop() ?? trimmed;
  if (lastSegment.length <= 8) return lastSegment;
  return `${lastSegment.slice(0, 8)}…`;
}

export function safeModelLabel(model: string | null | undefined): string {
  if (typeof model !== "string") return "未标注模型";
  const lastSegment = model.trim().split("/").filter(Boolean).pop() ?? "";
  const safe = lastSegment.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40);
  return safe.length > 0 ? safe : "未标注模型";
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

export function isFusionDelegatedAgent(agent: FusionAgentLike): boolean {
  const delegated =
    agent.labels[ROUTER_LABELS.delegated] !== undefined ||
    agent.metadata[ROUTER_LABELS.delegated] !== undefined;
  if (!delegated) return false;
  const mode = stringField(agent.labels, agent.metadata, ROUTER_LABELS.collaborationMode);
  // 旧票缺少协作模式字段时按 Classic 处理，避免升级后误展示历史子会话。
  if (mode !== "fusion") return false;
  if (resolveParentAgentId(agent) === null) return false;
  const role = stringField(agent.labels, agent.metadata, ROUTER_LABELS.role);
  return isRouterRole(role);
}

export function resolveLeadMode(
  defaultMode: RouterCollaborationMode,
  leadMetadata: Readonly<Record<string, unknown>>,
): RouterCollaborationMode {
  return resolveCollaborationModeFromMetadata(defaultMode, leadMetadata);
}

export function isLeadEnabledForFusion(
  leadAgentId: string,
  agents: readonly FusionAgentLike[],
  defaultMode: RouterCollaborationMode,
): boolean {
  const lead = agents.find((agent) => agent.id === leadAgentId);
  if (lead === undefined) return false;
  if (resolveParentAgentId(lead) !== null) return false;
  return resolveLeadMode(defaultMode, lead.metadata) === "fusion";
}

export function selectFusionSidekicks(
  leadAgentId: string,
  agents: readonly FusionAgentLike[],
): FusionSidekickSelection[] {
  return agents
    .filter((agent) => resolveParentAgentId(agent) === leadAgentId)
    .filter((agent) => agent.archivedAt === undefined || agent.archivedAt === null)
    .filter(isFusionDelegatedAgent)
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
    .filter((entry): entry is FusionSidekickSelection => entry !== undefined)
    .sort((left, right) => left.agent.createdAt.localeCompare(right.agent.createdAt));
}

export function classifyToolCall(toolName: string, detailType: string | undefined): ActivityCategory {
  const normalizedName = toolName.trim().toLowerCase();
  if (/(^|[_-])(test|tests|verify|lint|typecheck|check)([_-]|$)/.test(normalizedName)) {
    return "verify";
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

export function sortRows(rows: readonly ActivityRow[]): ActivityRow[] {
  return [...rows].sort((left, right) => {
    const order = RUN_STATE_ORDER[left.runState] - RUN_STATE_ORDER[right.runState];
    if (order !== 0) return order;
    return right.lastActivityAt.localeCompare(left.lastActivityAt);
  });
}

export interface ActivitySummary {
  running: number;
  waitingPermission: number;
  ended: number;
}

export function summarizeRows(rows: readonly ActivityRow[]): ActivitySummary {
  let running = 0;
  let waitingPermission = 0;
  let ended = 0;
  for (const row of rows) {
    if (row.runState === "running") running += 1;
    else if (row.runState === "waiting_permission") waitingPermission += 1;
    else ended += 1;
  }
  return { running, waitingPermission, ended };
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

export function latestActivity(recent: readonly Activity[]): Activity | undefined {
  let latest: Activity | undefined;
  for (const activity of recent) {
    if (latest === undefined || activity.at > latest.at) latest = activity;
  }
  return latest;
}

export function formatRunStateText(row: ActivityRow, nowMs: number): string {
  if (row.runState === "waiting_permission") {
    return `等待授权 · ${row.pendingPermissions} 项`;
  }
  if (row.runState === "failed") return "执行失败";
  if (row.runState === "ended") return "已结束";
  const latest = latestActivity(row.recent);
  if (latest === undefined) return "运行中，暂无可见步骤";
  if (latest.outcome === "started") {
    return `执行中 · ${categoryLabel(latest.category)}`;
  }
  return `最近：${categoryLabel(latest.category)} · ${formatRelativeTime(latest.at, nowMs)}`;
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
  return "打开会话";
}

export function formatSummaryText(summary: ActivitySummary): string {
  const parts: string[] = [];
  if (summary.running > 0) parts.push(`${summary.running} 运行中`);
  if (summary.waitingPermission > 0) parts.push(`${summary.waitingPermission} 待授权`);
  if (parts.length === 0 && summary.ended > 0) parts.push(`${summary.ended} 已结束`);
  return parts.length > 0 ? parts.join(" · ") : "暂无活跃协作";
}

export function sanitizeActivity(activity: Activity): Activity {
  return {
    key: activity.key,
    category: activity.category,
    at: activity.at,
    outcome: activity.outcome,
  };
}
