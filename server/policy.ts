import type { RouterSettings } from "./settings";
import type {
  ActiveRun,
  RoleProfile,
  RouterRole,
  RouterState,
  TicketRecord,
  TicketSession,
  TicketStatus,
} from "./types";

export type TicketTransitionEventName =
  | "turn_started"
  | "turn_completed"
  | "turn_failed"
  | "turn_canceled"
  | "agent_archived"
  | "cleaned_up";

export type TicketTransitionEvent =
  | TicketTransitionEventName
  | { type: TicketTransitionEventName; role?: RouterRole };

export type ActiveRunCountsByRole = Record<RouterRole, number>;

export interface UpgradeProfileRequest {
  targetModel?: string;
  targetProvider?: string;
  approvedUpgrade?: boolean;
}

export interface DelegateCheckContext {
  ticketId: string;
  existingTicket?: TicketRecord;
  targetWorkspaceId?: string;
}

export function countActiveByRole(runs: ActiveRun[]): ActiveRunCountsByRole {
  const counts: ActiveRunCountsByRole = { research: 0, plan: 0, impl: 0, review: 0 };
  for (const run of runs) {
    counts[run.role] += 1;
  }
  return counts;
}

export function findLatestRoleSession(
  ticket: TicketRecord,
  role: RouterRole,
): TicketSession | undefined {
  let latest: TicketSession | undefined;
  for (const session of Object.values(ticket.sessions)) {
    if (session.role !== role) continue;
    if (latest === undefined || session.createdAt >= latest.createdAt) {
      latest = session;
    }
  }
  return latest;
}

export function findSessionByAgentId(
  state: RouterState,
  agentId: string,
): { ticket: TicketRecord; session: TicketSession } | undefined {
  for (const ticket of Object.values(state.tickets)) {
    const session = ticket.sessions[agentId];
    if (session !== undefined) return { ticket, session };
  }
  return undefined;
}

export function filterStatusView(
  state: RouterState,
  options: { callerAgentId: string; scope: "mine" | "all"; includeCompleted: boolean },
): { tickets: TicketRecord[]; activeRuns: ActiveRun[] } {
  const allRuns = Object.values(state.activeRuns);
  const activeRuns =
    options.scope === "mine"
      ? allRuns.filter((run) => run.parentAgentId === options.callerAgentId)
      : allRuns;
  const tickets = Object.values(state.tickets).filter((ticket) => {
    if (!options.includeCompleted && ticket.status === "completed") return false;
    if (options.scope === "all") return true;
    if (ticket.parentAgentId === options.callerAgentId) return true;
    return activeRuns.some((run) => run.ticketId === ticket.ticketId);
  });
  return { tickets, activeRuns };
}

export function assertWithinConcurrencyLimit(
  runs: ActiveRun[],
  role: RouterRole,
  limits: RouterSettings["limits"],
  parentAgentId: string,
): void {
  const roleRuns = runs.filter(
    (run) => run.parentAgentId === parentAgentId && run.role === role,
  );
  const active = roleRuns.length;
  const limit = limits.maxConcurrentByRole[role];
  if (active < limit) return;

  const agentIds = roleRuns.map((run) => run.agentId).join(", ") || "无";
  throw new Error(
    `当前主控 ${role} 并发已达上限：活跃 ${active}/${limit}，当前 agentId：${agentIds}`,
  );
}

export function assertTicketNotTerminal(ticket: TicketRecord): void {
  if (ticket.status === "completed") {
    throw new Error(`工单 ${ticket.ticketId} 已清理完成，请使用新的 ticketId 重新派发`);
  }
  if (ticket.status === "suspended") {
    throw new Error(`工单 ${ticket.ticketId} 已挂起，待用户裁决后再继续`);
  }
}

export function assertDelegateGate(
  runs: ActiveRun[],
  role: RouterRole,
  context?: DelegateCheckContext,
): void {
  if (context === undefined) return;
  if (context.existingTicket !== undefined) {
    assertTicketNotTerminal(context.existingTicket);
  }
  const targetWorkspaceId = context.targetWorkspaceId ?? context.existingTicket?.workspaceId;
  if (role === "impl") {
    const conflict = runs.find((run) => {
      if (run.role !== "impl" && run.role !== "review") return false;
      if (run.ticketId === context.ticketId) return true;
      return targetWorkspaceId !== undefined && run.workspaceId === targetWorkspaceId;
    });
    if (conflict !== undefined) {
      throw new Error(
        `工单 ${context.ticketId} 所在工作区已有运行中的 ${conflict.role}（agentId：${conflict.agentId}），不能同时委派 impl`,
      );
    }
    return;
  }
  if (role === "review") {
    const ticket = context.existingTicket;
    if (ticket?.workspaceId !== undefined) {
      const reviewing = runs.some((run) => run.role === "review" &&
        (run.ticketId === ticket.ticketId || run.workspaceId === ticket.workspaceId));
      if (reviewing) throw new Error(`工单 ${ticket.ticketId} 正在审查，请等待本轮结果`);
    }
    const writer = runs.find((run) => {
      if (run.role !== "impl") return false;
      if (run.ticketId === context.ticketId) return true;
      return targetWorkspaceId !== undefined && run.workspaceId === targetWorkspaceId;
    });
    if (writer !== undefined) {
      throw new Error(
        `工单 ${context.ticketId} 所在工作区仍有运行中的 impl 写者（agentId：${writer.agentId}），需等待其结束后再发起审查`,
      );
    }
  }
}

export function assertCanDelegate(
  runs: ActiveRun[],
  role: RouterRole,
  limits: RouterSettings["limits"],
  parentAgentId: string,
  context?: DelegateCheckContext,
): void {
  assertDelegateGate(runs, role, context);
  assertWithinConcurrencyLimit(runs, role, limits, parentAgentId);
}

export function assertCanResume(
  ticket: TicketRecord,
  session: TicketSession,
  runs: ActiveRun[],
  limits: RouterSettings["limits"],
  parentAgentId: string,
): void {
  assertTicketNotTerminal(ticket);
  const targetWorkspaceId = session.workspaceId ?? ticket.workspaceId;
  if (session.role === "impl") {
    const reviewer = runs.find((run) => {
      if (run.role !== "review") return false;
      if (run.ticketId === ticket.ticketId) return true;
      return targetWorkspaceId !== undefined && run.workspaceId === targetWorkspaceId;
    });
    if (reviewer !== undefined) {
      throw new Error(
        `工单 ${ticket.ticketId} 所在工作区仍有 review 运行中（agentId：${reviewer.agentId}），需等待审查结束`,
      );
    }
    const otherWriter = runs.find((run) => {
      if (run.role !== "impl" || run.agentId === session.agentId) return false;
      if (run.ticketId === ticket.ticketId) return true;
      return targetWorkspaceId !== undefined && run.workspaceId === targetWorkspaceId;
    });
    if (otherWriter !== undefined) {
      throw new Error(
        `工单 ${ticket.ticketId} 所在工作区已有另一运行中的 impl（agentId：${otherWriter.agentId}），不能并发写入`,
      );
    }
  }
  if (session.role === "review") {
    const writer = runs.find((run) => {
      if (run.role !== "impl") return false;
      if (run.ticketId === ticket.ticketId) return true;
      return targetWorkspaceId !== undefined && run.workspaceId === targetWorkspaceId;
    });
    if (writer !== undefined) {
      throw new Error(
        `工单 ${ticket.ticketId} 所在工作区仍有运行中的 impl 写者（agentId：${writer.agentId}），需等待其结束后再与审查会话交互`,
      );
    }
  }
  const existingRun = runs.find((run) => run.agentId === session.agentId);
  if (existingRun !== undefined && existingRun.parentAgentId === parentAgentId) {
    return;
  }
  assertWithinConcurrencyLimit(runs, session.role, limits, parentAgentId);
}

export function resolveUpgradeProfile(
  baseProfile: RoleProfile,
  request: UpgradeProfileRequest,
): RoleProfile | undefined {
  const requestedModel = request.targetModel;
  const requestedProvider = request.targetProvider;
  const hasUpgrade = requestedModel !== undefined || requestedProvider !== undefined;
  if (!hasUpgrade) {
    if (request.approvedUpgrade === true) {
      throw new Error("传入 approvedUpgrade: true 时需同时指定 targetModel 或 targetProvider");
    }
    return undefined;
  }
  if (request.approvedUpgrade !== true) {
    throw new Error("切换模型或 provider 前需先获得用户显式确认（approvedUpgrade: true）");
  }
  return {
    ...baseProfile,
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
      if (hasOtherActiveRuns) return current;
      if (current === "suspended" || current === "completed") return current;
      return "failed";
    case "turn_canceled":
      if (hasOtherActiveRuns) return current;
      if (current === "running") return "open";
      return current;
    case "agent_archived":
      if (hasOtherActiveRuns) return current;
      if (current === "running") return "open";
      return current;
    case "cleaned_up":
      if (current === "suspended") return "suspended";
      return "completed";
  }
}
