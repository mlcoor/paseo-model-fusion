import type { PluginNotificationSendResult } from "@getpaseo/plugin/server";
import type { RouterSettings } from "./settings";
import { resolveOrchestratorTarget } from "../shared/handoff.ts";
import type {
  ActiveRun,
  RoleProfile,
  RouterState,
  RouterRole,
  TicketRecord,
  TicketStatus,
} from "./types";

export type TicketTransitionEventName =
  | "turn_started"
  | "turn_completed"
  | "turn_failed"
  | "turn_canceled"
  | "agent_archived"
  | "review_exhausted"
  | "cleaned_up";

export type TicketTransitionEvent =
  | TicketTransitionEventName
  | { type: TicketTransitionEventName; role?: RouterRole };

export interface ActiveRunCounts {
  research: number;
  writeReview: number;
}

export interface ResumeUpgradeRequest {
  targetModel?: string;
  targetProvider?: string;
  approvedUpgrade?: boolean;
}

export interface DelegateCheckContext {
  ticketId: string;
  existingTicket?: TicketRecord;
}

export function shouldKeepHandoffCooldown(
  status: PluginNotificationSendResult["status"],
): boolean {
  return status === "sent" || status === "deduplicated";
}

export function isRoutingOrchestrator(state: RouterState, agentId: string): boolean {
  if (state.orchestratorForwardMap?.[agentId] !== undefined) return false;
  const forwards = state.orchestratorForwardMap ?? {};
  const activeParentMatch = Object.values(state.activeRuns).some(
    (run) =>
      run.parentAgentId !== null &&
      resolveOrchestratorTarget(run.parentAgentId, state.orchestratorForwardMap) === agentId,
  );
  if (activeParentMatch) return true;
  const ticketMatch = Object.values(state.tickets).some(
    (ticket) =>
      ticket.status !== "completed" &&
      ticket.orchestratorAgentId !== undefined &&
      resolveOrchestratorTarget(ticket.orchestratorAgentId, state.orchestratorForwardMap) ===
        agentId,
  );
  if (ticketMatch) return true;
  return Object.values(forwards).includes(agentId);
}

export function selectUnfinishedTickets(
  tickets: Readonly<Record<string, TicketRecord>>,
): TicketRecord[] {
  return Object.values(tickets).filter((ticket) => ticket.status !== "completed");
}

export interface TicketOrchestratorRedirect {
  tickets: Record<string, TicketRecord>;
  previousOrchestratorAgents: Record<string, string>;
}

export function redirectTicketOrchestrators(
  tickets: Readonly<Record<string, TicketRecord>>,
  forwardMap: Readonly<Record<string, string>> | undefined,
  oldOrchestratorId: string,
  newOrchestratorId: string,
): TicketOrchestratorRedirect {
  const nextTickets: Record<string, TicketRecord> = { ...tickets };
  const previousOrchestratorAgents: Record<string, string> = {};
  for (const [ticketId, ticket] of Object.entries(tickets)) {
    if (ticket.status === "completed") continue;
    if (ticket.orchestratorAgentId === undefined) continue;
    const resolved = resolveOrchestratorTarget(ticket.orchestratorAgentId, forwardMap);
    if (resolved !== oldOrchestratorId) continue;
    previousOrchestratorAgents[ticketId] = ticket.orchestratorAgentId;
    nextTickets[ticketId] = { ...ticket, orchestratorAgentId: newOrchestratorId };
  }
  return { tickets: nextTickets, previousOrchestratorAgents };
}

export function restoreTicketOrchestrators(
  tickets: Readonly<Record<string, TicketRecord>>,
  previousOrchestratorAgents: Readonly<Record<string, string | undefined>>,
): Record<string, TicketRecord> {
  const nextTickets: Record<string, TicketRecord> = { ...tickets };
  for (const [ticketId, previousOrchestratorAgentId] of Object.entries(
    previousOrchestratorAgents,
  )) {
    const ticket = tickets[ticketId];
    if (ticket === undefined) continue;
    if (previousOrchestratorAgentId === undefined) {
      const { orchestratorAgentId: _removed, ...rest } = ticket;
      nextTickets[ticketId] = rest;
      continue;
    }
    nextTickets[ticketId] = { ...ticket, orchestratorAgentId: previousOrchestratorAgentId };
  }
  return nextTickets;
}

function isWriteReviewRole(role: RouterRole): boolean {
  return role === "impl" || role === "review";
}

export function countActiveByBucket(runs: ActiveRun[]): ActiveRunCounts {
  const counts: ActiveRunCounts = { research: 0, writeReview: 0 };
  for (const run of runs) {
    if (isWriteReviewRole(run.role)) {
      counts.writeReview += 1;
      continue;
    }
    counts.research += 1;
  }
  return counts;
}

export function assertCanDelegate(
  runs: ActiveRun[],
  role: RouterRole,
  limits: RouterSettings["limits"],
  context?: DelegateCheckContext,
): void {
  if (context !== undefined) {
    if (context.existingTicket?.status === "completed") {
      throw new Error(`工单 ${context.ticketId} 已清理完成，请使用新的 ticketId 重新派发`);
    }
    if (context.existingTicket?.status === "suspended") {
      throw new Error(`工单 ${context.ticketId} 已挂起，待用户裁决后再继续`);
    }
    if (role !== "research" && context.existingTicket?.sessions[role] !== undefined) {
      throw new Error(
        `工单 ${context.ticketId} 已存在 ${role} 会话，请改用 route_resume 续办，不要覆盖现有会话`,
      );
    }
    if (role === "impl") {
      const conflict = runs.find(
        (run) =>
          run.ticketId === context.ticketId && (run.role === "impl" || run.role === "review"),
      );
      if (conflict !== undefined) {
        throw new Error(
          `工单 ${context.ticketId} 已有运行中的 ${conflict.role}（agentId：${conflict.agentId}），不能重复委派 impl`,
        );
      }
    }
  }
  const counts = countActiveByBucket(runs);
  const isWriteReview = isWriteReviewRole(role);
  const bucketRuns = runs.filter((run) => isWriteReviewRole(run.role) === isWriteReview);
  const active = isWriteReview ? counts.writeReview : counts.research;
  const limit = isWriteReview ? limits.maxConcurrentWriteReview : limits.maxConcurrentResearch;
  if (active < limit) return;

  const agentIds = bucketRuns.map((run) => run.agentId).join(", ") || "无";
  throw new Error(
    `并发已达上限：${isWriteReview ? "写入/审查" : "只读"}活跃 ${active}/${limit}，当前 agentId：${agentIds}`,
  );
}

export function assertCanReview(
  ticket: TicketRecord,
  runs: ActiveRun[],
  maxReviewRounds: number,
): void {
  if (ticket.workspaceId === undefined) {
    throw new Error(`工单 ${ticket.ticketId} 缺少 impl 托管工作区，无法发起审查`);
  }
  const writer = runs.find(
    (run) => run.role === "impl" && run.workspaceId === ticket.workspaceId,
  );
  if (writer !== undefined) {
    throw new Error(
      `工单 ${ticket.ticketId} 的同一工作区仍有 impl 写者运行中（agentId：${writer.agentId}），需等待其结束`,
    );
  }
  if (ticket.reviewRounds >= maxReviewRounds) {
    throw new Error(
      `工单 ${ticket.ticketId} 复审轮次已达上限 ${ticket.reviewRounds}/${maxReviewRounds}，请挂起该工单交用户裁决`,
    );
  }
}

export function resolveResumeProfile(
  existing: RoleProfile,
  requestedUpgrade: ResumeUpgradeRequest,
): RoleProfile {
  const requestedModel = requestedUpgrade.targetModel;
  const requestedProvider = requestedUpgrade.targetProvider;
  const hasUpgrade = requestedModel !== undefined || requestedProvider !== undefined;
  if (!hasUpgrade) return existing;
  if (requestedUpgrade.approvedUpgrade !== true) {
    throw new Error("切换模型或 provider 前需先获得用户显式确认（approvedUpgrade: true）");
  }
  return {
    ...existing,
    ...(requestedProvider !== undefined ? { provider: requestedProvider } : {}),
    ...(requestedModel !== undefined ? { model: requestedModel } : {}),
  };
}

export function transitionTicketStatus(
  current: TicketStatus,
  event: TicketTransitionEvent,
  hasOtherActiveRuns: boolean,
): TicketStatus {
  const eventType = typeof event === "string" ? event : event.type;
  const role = typeof event === "string" ? undefined : event.role;
  switch (eventType) {
    case "turn_started": {
      if (current === "suspended" || current === "completed") return current;
      if (role === "review") return "review";
      if (current === "review" && role !== "impl") return "review";
      return "running";
    }
    case "turn_completed":
      if (hasOtherActiveRuns) return current;
      if (current === "running") return "open";
      return current;
    case "turn_failed":
      if (current === "suspended" || current === "completed") return current;
      if (hasOtherActiveRuns) return current;
      return "failed";
    case "turn_canceled":
      if (current === "suspended" || current === "completed") return current;
      if (hasOtherActiveRuns) return current;
      if (current === "running") return "open";
      return current;
    case "agent_archived":
      if (hasOtherActiveRuns) return current;
      if (current === "running") return "open";
      return current;
    case "review_exhausted":
      return "suspended";
    case "cleaned_up":
      return current === "suspended" ? "suspended" : "completed";
  }
}
