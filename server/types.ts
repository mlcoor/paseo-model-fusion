export const ROUTER_ROLES = ["research", "plan", "impl", "review"] as const;

export type RouterRole = (typeof ROUTER_ROLES)[number];

export interface RoleProfile {
  provider: string;
  model: string;
  modeId?: string;
  thinkingOptionId?: string;
  features?: Record<string, unknown>;
}

export interface TicketSession {
  agentId: string;
  profile: RoleProfile;
  workspaceId?: string;
  consecutiveFailures: number;
  lastFailureAlertAt?: string;
}

export type TicketStatus = "open" | "running" | "review" | "completed" | "failed" | "suspended";

export interface TicketRecord {
  ticketId: string;
  title: string;
  status: TicketStatus;
  sessions: Partial<Record<RouterRole, TicketSession>>;
  workspaceId?: string;
  reviewRounds: number;
  baseBranch?: string;
  branchName?: string;
  createdAt: string;
  updatedAt: string;
  cleanedAt?: string;
}

export interface ActiveRun {
  ticketId: string;
  role: RouterRole;
  agentId: string;
  workspaceId?: string;
  parentAgentId: string | null;
  startedAt: string;
  lastActivityAt: string;
  turnStartedAt?: string;
  lastEndCursor?: string;
  lastCursorChangedAt?: string;
  lastAlertAt?: Partial<Record<WatchdogAlertKind, string>>;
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
