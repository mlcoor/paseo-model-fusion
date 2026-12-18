export const ROUTER_ROLES = ["research", "plan", "impl", "review"] as const;

export type RouterRole = (typeof ROUTER_ROLES)[number];

export interface RoleProfile {
  provider: string;
  model: string;
  modeId?: string;
  thinkingOptionId?: string;
  features?: Record<string, unknown>;
}

export type TicketStatus = "open" | "running" | "review" | "completed" | "failed";

export interface TicketRecord {
  ticketId: string;
  role: RouterRole;
  title: string;
  prompt: string;
  status: TicketStatus;
  baseBranch?: string;
  branchName?: string;
  agentId?: string;
  workspaceId?: string;
  reviewRounds: number;
  createdAt: string;
  updatedAt: string;
}

export interface ActiveRun {
  ticketId: string;
  role: RouterRole;
  agentId: string;
  workspaceId?: string;
  startedAt: string;
  lastActivityAt: string;
  turnStartedAt?: string;
  consecutiveFailures: number;
}

export interface RouterState {
  version: 1;
  tickets: Record<string, TicketRecord>;
  activeRuns: Record<string, ActiveRun>;
  updatedAt: string;
}

export type WatchdogAlertKind = "consecutive_failures" | "silence_timeout" | "turn_timeout";

export const ROUTER_LABELS = {
  delegated: "paseo-model-router.delegated",
  ticket: "paseo-model-router.ticket",
  role: "paseo-model-router.role",
} as const;
