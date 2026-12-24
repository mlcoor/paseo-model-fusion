import type { ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import { ROLE_CATALOG, ROUTER_LABELS } from "../../shared/instructions.ts";
import { isZhLocale, type AppLocale } from "../../shared/locale.ts";
import { ROUTER_ROLES, type RouterRole } from "../../shared/settings.ts";
import { type ActivityEditDetail } from "./edit-detail.ts";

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
  edit?: ActivityEditDetail;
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

const CATEGORY_LABELS_ZH: Readonly<Record<ActivityCategory, string>> = {
  read: "读取",
  search: "搜索",
  edit: "编辑",
  execute: "执行",
  verify: "验证",
  message: "消息",
  other: "工具",
};

const CATEGORY_LABELS_EN: Readonly<Record<ActivityCategory, string>> = {
  read: "Read",
  search: "Search",
  edit: "Edit",
  execute: "Run",
  verify: "Verify",
  message: "Message",
  other: "Tool",
};

const ROLE_LABELS_EN: Readonly<Record<RouterRole, string>> = {
  research: "Research",
  plan: "Plan",
  impl: "Impl",
  review: "Review",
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

export function categoryLabel(category: ActivityCategory, locale: AppLocale = "zh-CN"): string {
  return isZhLocale(locale) ? CATEGORY_LABELS_ZH[category] : CATEGORY_LABELS_EN[category];
}

export function roleLabel(role: RouterRole, locale: AppLocale = "zh-CN"): string {
  return isZhLocale(locale) ? ROLE_CATALOG[role].label : ROLE_LABELS_EN[role];
}

export function formatTicketRef(ticketId: string, locale: AppLocale = "zh-CN"): string {
  const trimmed = ticketId.trim();
  return trimmed.length > 0 ? trimmed : isZhLocale(locale) ? "未标注工单" : "Unlabeled ticket";
}

export function formatAgentTitle(
  row: Pick<ActivityRow, "title" | "role">,
  locale: AppLocale = "zh-CN",
): string {
  const trimmed = row.title?.trim() ?? "";
  if (trimmed.length > 0) return trimmed;
  return isZhLocale(locale) ? `${roleLabel(row.role, locale)}子会话` : `${roleLabel(row.role, locale)} subsession`;
}

export function formatModelLabel(
  model: string | null | undefined,
  locale: AppLocale = "zh-CN",
): string {
  const fallback = isZhLocale(locale) ? "未标注模型" : "Unknown model";
  if (typeof model !== "string") return fallback;
  const trimmed = model.trim();
  if (trimmed.length === 0) return fallback;
  const lastSegment = trimmed.split("/").filter(Boolean).pop() ?? trimmed;
  return lastSegment.length > 0 ? lastSegment : fallback;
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
  if (category !== "other") return CATEGORY_LABELS_ZH[category];
  const leafName = toolLeafName(item);
  const fusionLabel = FUSION_TOOL_LABELS[leafName];
  if (fusionLabel !== undefined) {
    if (leafName === "fusion_report" && detail.type === "unknown") {
      const input = unknownInputRecord(detail.input);
      if (input?.kind === "objection") return "提交异议";
    }
    return fusionLabel;
  }
  if (item.mcp !== undefined) return `${item.mcp.server}:${item.mcp.tool}`;
  const name = item.name.trim();
  return name.length > 0 ? name : CATEGORY_LABELS_ZH.other;
}

const KNOWN_STEP_LABELS_EN: Readonly<Record<string, string>> = {
  读取: "Read",
  搜索: "Search",
  编辑: "Edit",
  执行: "Run",
  验证: "Verify",
  消息: "Message",
  工具: "Tool",
  会话消息: "Session message",
  子代理: "Subagent",
  计划: "Plan",
  派发消息: "Delegation prompt",
  文本说明: "Text",
  成果回报: "Report",
  提交异议: "Objection",
  请示主控: "Ask lead",
  指导搭档: "Steer",
  派发任务: "Delegate",
  续聊搭档: "Resume",
  查询状态: "Status",
  回收工单: "Cleanup",
};

export function activityDisplayLabel(
  activity: Pick<Activity, "category" | "label" | "toolName">,
  locale: AppLocale = "zh-CN",
): string {
  const explicit = activity.label?.trim();
  if (explicit && explicit.length > 0) {
    if (isZhLocale(locale)) return explicit;
    if (KNOWN_STEP_LABELS_EN[explicit] !== undefined) return KNOWN_STEP_LABELS_EN[explicit];
    if (explicit.startsWith("消息（") && explicit.endsWith("）")) {
      return `Message (${explicit.slice(3, -1)})`;
    }
    if (explicit.startsWith("子代理（") && explicit.endsWith("）")) {
      return `Subagent (${explicit.slice(4, -1)})`;
    }
    return explicit;
  }
  if (activity.category === "other" && activity.toolName.trim().length > 0) {
    return activity.toolName.trim();
  }
  return categoryLabel(activity.category, locale);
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

function boundedMultiline(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function textFromContentBlocks(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const parts: string[] = [];
  for (const block of value) {
    if (typeof block === "string") {
      const text = stringValue(block);
      if (text !== undefined) parts.push(text);
      continue;
    }
    if (!isRecord(block)) continue;
    const text = stringValue(block.text);
    if (text !== undefined) parts.push(text);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function toolLeafName(item: ToolCallTimelineItem): string {
  const mcpTool = item.mcp?.tool?.trim();
  if (mcpTool && mcpTool.length > 0) return mcpTool;
  const raw = item.name.trim();
  if (raw.startsWith("mcp__")) {
    const rest = raw.slice("mcp__".length);
    const separator = rest.indexOf("__");
    if (separator >= 0) return rest.slice(separator + 2);
  }
  if (raw.startsWith("paseo:")) return raw.slice("paseo:".length);
  if (raw.startsWith("paseo__")) return raw.slice("paseo__".length);
  return raw;
}

const FUSION_TOOL_LABELS: Readonly<Record<string, string>> = {
  fusion_report: "成果回报",
  fusion_ask_lead: "请示主控",
  fusion_steer: "指导搭档",
  fusion_delegate: "派发任务",
  fusion_resume: "续聊搭档",
  fusion_status: "查询状态",
  fusion_cleanup: "回收工单",
};

function unknownInputRecord(input: unknown): Record<string, unknown> | undefined {
  const parsed = parseJsonValue(input);
  return isRecord(parsed) ? parsed : undefined;
}

function summarizeUnknownFields(record: Record<string, unknown>): string | undefined {
  const textKeys = [
    "text",
    "prompt",
    "query",
    "command",
    "message",
    "summary",
    "content",
    "question",
    "title",
    "path",
    "filePath",
    "url",
  ];
  for (const key of textKeys) {
    const value = stringValue(record[key]);
    if (value !== undefined) return value;
  }
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      continue;
    }
    const rendered = String(value).trim();
    if (rendered.length > 0) pairs.push(`${key}: ${rendered}`);
  }
  return pairs.length > 0 ? pairs.join(" · ") : undefined;
}

function summarizeUnknownInput(input: unknown): string | undefined {
  const parsed = parseJsonValue(input);
  const text = stringValue(parsed);
  if (text !== undefined) return text;
  const blocks = textFromContentBlocks(parsed);
  if (blocks !== undefined) return blocks;
  if (!isRecord(parsed)) return undefined;
  return summarizeUnknownFields(parsed);
}

function summarizeUnknownOutput(output: unknown): string | undefined {
  const parsed = parseJsonValue(output);
  const text = stringValue(parsed);
  if (text !== undefined) return text;
  const blocks = textFromContentBlocks(parsed);
  if (blocks !== undefined) return blocks;
  if (!isRecord(parsed)) return undefined;
  const contentText = stringValue(parsed.content) ?? textFromContentBlocks(parsed.content);
  if (contentText !== undefined) return contentText;
  const directText = stringValue(parsed.text);
  if (directText !== undefined) return directText;
  if (parsed.structuredContent !== undefined) {
    const structured = summarizeUnknownOutput(parsed.structuredContent);
    if (structured !== undefined) return structured;
  }
  return summarizeUnknownFields(parsed);
}

function buildFusionToolSummary(
  leafName: string,
  input: Record<string, unknown>,
): string | undefined {
  switch (leafName) {
    case "fusion_report": {
      const summary = stringValue(input.summary);
      if (summary === undefined) return undefined;
      const kind = input.kind === "objection" ? "异议" : "成果";
      const lines = [`${kind}：${summary}`];
      const evidence = stringValue(input.evidence);
      if (evidence !== undefined) lines.push(`证据：${evidence}`);
      return lines.join("\n");
    }
    case "fusion_ask_lead": {
      const question = stringValue(input.question);
      if (question === undefined) return undefined;
      const lines = [question];
      const options = Array.isArray(input.options)
        ? input.options
            .map((option) => stringValue(option))
            .filter((option): option is string => option !== undefined)
        : [];
      if (options.length > 0) lines.push(`选项：${options.join(" / ")}`);
      const recommendation = stringValue(input.recommendation);
      if (recommendation !== undefined) lines.push(`建议：${recommendation}`);
      return lines.join("\n");
    }
    case "fusion_steer": {
      const text = stringValue(input.text);
      if (text === undefined) return undefined;
      const target = [
        stringValue(input.ticketId) !== undefined ? `工单 ${stringValue(input.ticketId)}` : undefined,
        stringValue(input.agentId) !== undefined ? `搭档 ${stringValue(input.agentId)}` : undefined,
      ].filter((part): part is string => part !== undefined);
      return target.length > 0 ? `${target.join(" · ")}\n${text}` : text;
    }
    case "fusion_delegate": {
      const prompt = stringValue(input.prompt);
      const head = [
        stringValue(input.ticketId) !== undefined ? `工单 ${stringValue(input.ticketId)}` : undefined,
        stringValue(input.role) !== undefined ? `角色 ${stringValue(input.role)}` : undefined,
        stringValue(input.title),
      ].filter((part): part is string => part !== undefined);
      if (head.length === 0 && prompt === undefined) return undefined;
      if (head.length === 0) return prompt;
      return prompt !== undefined ? `${head.join(" · ")}\n${prompt}` : head.join(" · ");
    }
    case "fusion_resume": {
      const agentId = stringValue(input.agentId);
      const prompt = stringValue(input.prompt);
      if (agentId === undefined && prompt === undefined) return undefined;
      const head = agentId !== undefined ? `搭档 ${agentId}` : undefined;
      if (head !== undefined && prompt !== undefined) return `${head}\n${prompt}`;
      return head ?? prompt;
    }
    case "fusion_cleanup": {
      const ticketId = stringValue(input.ticketId);
      if (ticketId === undefined) return undefined;
      const targetBranch = stringValue(input.targetBranch);
      const target = targetBranch !== undefined ? ` → ${targetBranch}` : "";
      const dryRun = input.dryRun === true ? "（预检）" : "";
      return `工单 ${ticketId}${target}${dryRun}`;
    }
    case "fusion_status": {
      if (input.modeOnly === true) {
        return input.includeInstructions === true ? "查询指引模式（含完整指引）" : "查询指引模式";
      }
      const ticketId = stringValue(input.ticketId);
      if (ticketId !== undefined) return `工单 ${ticketId}`;
      const includeCompleted = input.includeCompleted === true ? "（含已完成）" : "";
      return `工单列表${includeCompleted}`;
    }
    default:
      return undefined;
  }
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
      return describeUnknownToolCall(item, detail.input, detail.output);
    default:
      return compactText(item.name, MAX_TOOL_SUMMARY_CHARS);
  }
}

function describeUnknownToolCall(
  item: ToolCallTimelineItem,
  input: unknown,
  output: unknown,
): string {
  const leafName = toolLeafName(item);
  const inputRecord = unknownInputRecord(input);
  if (inputRecord !== undefined) {
    const fusionSummary = buildFusionToolSummary(leafName, inputRecord);
    if (fusionSummary !== undefined) return boundedMultiline(fusionSummary, MAX_TOOL_SUMMARY_CHARS);
  }
  const fromInput = summarizeUnknownInput(input);
  if (fromInput !== undefined) return boundedMultiline(fromInput, MAX_TOOL_SUMMARY_CHARS);
  const fromOutput = summarizeUnknownOutput(output);
  if (fromOutput !== undefined) return boundedMultiline(fromOutput, MAX_TOOL_SUMMARY_CHARS);
  return compactText(item.name, MAX_TOOL_SUMMARY_CHARS);
}

function tailExcerpt(raw: string, maxChars: number): string | undefined {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return undefined;
  return compactText(lines.slice(-3).join(" | "), maxChars);
}

function appendErrorCode(base: string, code: string | undefined): string {
  if (code === undefined || code.length === 0 || base.includes(code)) return base;
  return compactText(`${base} (code: ${code})`, MAX_ERROR_CHARS);
}

function extractToolErrorAtDepth(error: unknown, depth: number): string | undefined {
  if (depth > 5) return undefined;
  if (typeof error === "string") {
    const trimmed = error.trim();
    if (trimmed.length === 0) return undefined;
    const parsed = parseJsonValue(trimmed);
    if (parsed !== trimmed && (isRecord(parsed) || Array.isArray(parsed))) {
      const nested = extractToolErrorAtDepth(parsed, depth + 1);
      if (nested !== undefined) return nested;
    }
    return compactText(trimmed, MAX_ERROR_CHARS);
  }
  if (Array.isArray(error)) {
    const blocks = textFromContentBlocks(error);
    if (blocks === undefined) return undefined;
    const extracted = extractToolErrorAtDepth(blocks, depth + 1) ?? blocks;
    return compactText(extracted, MAX_ERROR_CHARS);
  }
  if (!isRecord(error)) return undefined;
  const code =
    typeof error.code === "string" || typeof error.code === "number"
      ? String(error.code).trim() || undefined
      : undefined;
  const rawMessage =
    stringValue(error.message) ??
    stringValue(error.error) ??
    stringValue(error.reason) ??
    stringValue(error.stderr);
  if (rawMessage !== undefined) {
    return appendErrorCode(compactText(rawMessage, MAX_ERROR_CHARS), code);
  }
  if (error.error !== undefined && typeof error.error !== "string") {
    const nested = extractToolErrorAtDepth(error.error, depth + 1);
    if (nested !== undefined) return appendErrorCode(nested, code);
  }
  const contentText = stringValue(error.content) ?? textFromContentBlocks(error.content);
  if (contentText !== undefined) {
    const extracted = extractToolErrorAtDepth(contentText, depth + 1) ?? contentText;
    return appendErrorCode(compactText(extracted, MAX_ERROR_CHARS), code);
  }
  const text = stringValue(error.text);
  if (text !== undefined) {
    const extracted = extractToolErrorAtDepth(text, depth + 1) ?? text;
    return appendErrorCode(compactText(extracted, MAX_ERROR_CHARS), code);
  }
  if (error.structuredContent !== undefined) {
    const structured = extractToolErrorAtDepth(error.structuredContent, depth + 1);
    if (structured !== undefined) return appendErrorCode(structured, code);
    if (isRecord(error.structuredContent) || Array.isArray(error.structuredContent)) {
      const serialized = JSON.stringify(error.structuredContent);
      if (serialized.length > 2) {
        return appendErrorCode(compactText(serialized, MAX_ERROR_CHARS), code);
      }
    }
  }
  if (code !== undefined) return `code: ${code}`;
  return undefined;
}

export function extractToolError(error: unknown): string | undefined {
  return extractToolErrorAtDepth(error, 0);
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
    return shortenPathDisplay(summary).replace(/\s+/g, " ").trim();
  }
  if (activity.category === "execute") {
    // 紧凑展示去掉前导目录切换与纯路径变量赋值，完整命令留在展开态与复制中。
    const stripped = summary
      .replace(/^(?:cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;)\s*)+/, "")
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"\/[^"]*"|'\/[^']*'|\/[^\s;]+)\s*(?:&&|;)\s*)+/, "");
    return (stripped.length > 0 ? stripped : summary).replace(/\s+/g, " ").trim();
  }
  return summary.replace(/\s+/g, " ").trim();
}

function visualColumnWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    width += char.charCodeAt(0) > 0x7f ? 2 : 1;
  }
  return width;
}

export function isSummaryTextExpandable(
  compactText: string,
  fullText: string,
  maxLines: number,
  secondaryError?: string,
): boolean {
  if (maxLines <= 0) return false;
  if (fullText !== compactText) return true;
  if (compactText.includes("\n")) return true;
  if (secondaryError !== undefined && secondaryError.length > 0) return true;
  const threshold = maxLines === 1 ? 24 : 56;
  return visualColumnWidth(compactText) > threshold;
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

export function formatCountsText(counts: ActivityCounts, locale: AppLocale = "zh-CN"): string {
  const parts: string[] = [];
  for (const category of ACTIVITY_CATEGORIES) {
    const value = counts[category];
    if (value > 0) parts.push(`${categoryLabel(category, locale)} ${value}`);
  }
  if (counts.failed > 0) {
    parts.push(isZhLocale(locale) ? `失败 ${counts.failed}` : `Failed ${counts.failed}`);
  }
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
  locale?: AppLocale;
}): OtherLeadSummary[] {
  const locale = input.locale ?? "zh-CN";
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
    const title = lead.title?.trim() || (isZhLocale(locale) ? "未命名主会话" : "Untitled session");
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

export function formatRelativeTime(at: string, nowMs: number, locale: AppLocale = "zh-CN"): string {
  const atMs = Date.parse(at);
  if (!Number.isFinite(atMs)) return isZhLocale(locale) ? "时间未知" : "unknown time";
  const diffMs = Math.max(0, nowMs - atMs);
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return isZhLocale(locale) ? `${seconds} 秒前` : `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return isZhLocale(locale) ? `${minutes} 分钟前` : `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return isZhLocale(locale) ? `${hours} 小时前` : `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return isZhLocale(locale) ? `${days} 天前` : `${days}d ago`;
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

export function formatDuration(
  startedAt: string,
  nowMs: number,
  endedAt?: string,
  locale: AppLocale = "zh-CN",
): string {
  const startMs = Date.parse(startedAt);
  const endMs = endedAt === undefined ? nowMs : Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return isZhLocale(locale) ? "耗时未知" : "unknown duration";
  }
  const totalSeconds = Math.max(0, Math.floor((endMs - startMs) / 1000));
  if (totalSeconds < 60) return isZhLocale(locale) ? `${totalSeconds} 秒` : `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) {
    return isZhLocale(locale) ? `${minutes} 分 ${totalSeconds % 60} 秒` : `${minutes}m ${totalSeconds % 60}s`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return isZhLocale(locale) ? `${hours} 小时 ${minutes % 60} 分` : `${hours}h ${minutes % 60}m`;
  }
  return isZhLocale(locale)
    ? `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`
    : `${Math.floor(hours / 24)}d ${hours % 24}h`;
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

export function formatRunStateBadge(row: ActivityRow, locale: AppLocale = "zh-CN"): string {
  if (row.runState === "waiting_permission") {
    return isZhLocale(locale)
      ? `待授权 ${row.pendingPermissions}`
      : `Approval ${row.pendingPermissions}`;
  }
  if (row.runState === "failed") return isZhLocale(locale) ? "失败" : "Failed";
  if (row.runState === "running") return isZhLocale(locale) ? "运行中" : "Running";
  return isZhLocale(locale) ? "已结束" : "Ended";
}

export function formatRunStateText(
  row: ActivityRow,
  nowMs: number,
  locale: AppLocale = "zh-CN",
): string {
  if (row.runState === "waiting_permission") {
    return isZhLocale(locale)
      ? `等待授权 · ${row.pendingPermissions} 项`
      : `Awaiting approval · ${row.pendingPermissions}`;
  }
  if (row.runState === "failed") return isZhLocale(locale) ? "执行失败" : "Execution failed";
  if (row.runState === "ended") return isZhLocale(locale) ? "已结束" : "Ended";
  const latest = latestActivity(row.recent);
  if (latest === undefined) {
    return isZhLocale(locale) ? "运行中，暂无可见步骤" : "Running, no visible steps yet";
  }
  const label = activityDisplayLabel(latest, locale);
  const target = latest.summary.length > 0 ? ` · ${latest.summary}` : "";
  if (latest.outcome === "started") {
    return isZhLocale(locale) ? `正在${label}${target}` : `Running ${label}${target}`;
  }
  return isZhLocale(locale)
    ? `最近：${label}${target} · ${formatRelativeTime(latest.at, nowMs, locale)}`
    : `Latest: ${label}${target} · ${formatRelativeTime(latest.at, nowMs, locale)}`;
}

export function formatObservationText(row: ActivityRow, locale: AppLocale = "zh-CN"): string {
  const parts: string[] = [];
  if (row.observation === "stale") parts.push(isZhLocale(locale) ? "观测中断" : "Disconnected");
  if (row.observation === "partial") parts.push(isZhLocale(locale) ? "历史不完整" : "Partial history");
  if (row.granularity === "snapshot") parts.push(isZhLocale(locale) ? "快照粒度" : "Snapshot");
  if (parts.length === 0) parts.push(isZhLocale(locale) ? "实时" : "Live");
  return parts.join(" · ");
}

export function formatRowActionText(row: ActivityRow, locale: AppLocale = "zh-CN"): string {
  if (row.runState === "waiting_permission") return isZhLocale(locale) ? "前往处理" : "Review";
  return isZhLocale(locale) ? "打开" : "Open";
}

export function formatSummaryText(summary: ActivitySummary, locale: AppLocale = "zh-CN"): string {
  const parts: string[] = [];
  if (summary.waitingPermission > 0) {
    parts.push(
      isZhLocale(locale)
        ? `${summary.waitingPermission} 待授权`
        : `${summary.waitingPermission} awaiting approval`,
    );
  }
  if (summary.running > 0) {
    parts.push(isZhLocale(locale) ? `${summary.running} 运行中` : `${summary.running} running`);
  }
  if (summary.failed > 0) {
    parts.push(isZhLocale(locale) ? `${summary.failed} 失败` : `${summary.failed} failed`);
  }
  if (summary.ended > 0) {
    parts.push(isZhLocale(locale) ? `${summary.ended} 已结束` : `${summary.ended} ended`);
  }
  return parts.length > 0 ? parts.join(" · ") : isZhLocale(locale) ? "暂无协作工单" : "No collaboration tickets";
}

export function formatPillLabel(
  summary: ActivitySummary,
  ticketCount: number,
  locale: AppLocale = "zh-CN",
): string {
  const active: string[] = [];
  if (summary.waitingPermission > 0) {
    active.push(
      isZhLocale(locale)
        ? `${summary.waitingPermission} 待授权`
        : `${summary.waitingPermission} approval`,
    );
  }
  if (summary.running > 0) {
    active.push(isZhLocale(locale) ? `${summary.running} 运行中` : `${summary.running} running`);
  }
  if (summary.failed > 0 && active.length === 0) {
    active.push(isZhLocale(locale) ? `${summary.failed} 失败` : `${summary.failed} failed`);
  }
  if (active.length > 0) return active.join(" · ");
  if (ticketCount > 0) {
    return isZhLocale(locale) ? `${ticketCount} 工单` : `${ticketCount} tickets`;
  }
  return isZhLocale(locale) ? "协作" : "Fusion";
}
