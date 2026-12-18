import { z } from "zod";
import {
  ROUTER_ROLES,
  roleProfileSchema,
  type RoleProfile,
  type RouterRole,
} from "../shared/settings.ts";

export { ROUTER_ROLES, type RoleProfile, type RouterRole } from "../shared/settings.ts";

export interface TicketSession {
  agentId: string;
  profile: RoleProfile;
  workspaceId?: string;
  consecutiveFailures: number;
  lastFailureAlertAt?: string;
  fallbackUsed?: boolean;
  fallbackReason?: string;
  triedProfiles?: RoleProfile[];
}

export const TICKET_STATUSES = [
  "open",
  "running",
  "review",
  "suspended",
  "completed",
  "failed",
] as const;

export type TicketStatus = (typeof TICKET_STATUSES)[number];

export interface TicketRecord {
  ticketId: string;
  title: string;
  status: TicketStatus;
  sessions: Partial<Record<RouterRole, TicketSession>>;
  workspaceId?: string;
  orchestratorAgentId?: string;
  reviewRounds: number;
  baseBranch?: string;
  branchName?: string;
  createdAt: string;
  updatedAt: string;
  cleanedAt?: string;
}

export const WATCHDOG_ALERT_KINDS = [
  "consecutive_failures",
  "silence_timeout",
  "turn_timeout",
] as const;

export type WatchdogAlertKind = (typeof WATCHDOG_ALERT_KINDS)[number];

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
  orchestratorForwardMap?: Record<string, string>;
  handoffReminders?: Record<string, string>;
  updatedAt: string;
}

const ticketSessionSchema = z
  .strictObject({
    agentId: z.string().min(1),
    profile: roleProfileSchema,
    workspaceId: z.string().min(1).optional(),
    consecutiveFailures: z.number().int().min(0),
    lastFailureAlertAt: z.string().min(1).optional(),
    fallbackUsed: z.boolean().optional(),
    fallbackReason: z.string().optional(),
    triedProfiles: z.array(roleProfileSchema).optional(),
  });

const ticketRecordSchema = z
  .strictObject({
    ticketId: z.string().min(1),
    title: z.string(),
    status: z.enum(TICKET_STATUSES),
    sessions: z.partialRecord(z.enum(ROUTER_ROLES), ticketSessionSchema),
    workspaceId: z.string().min(1).optional(),
    orchestratorAgentId: z.string().min(1).optional(),
    reviewRounds: z.number().int().min(0),
    baseBranch: z.string().min(1).optional(),
    branchName: z.string().min(1).optional(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    cleanedAt: z.string().min(1).optional(),
  });

const activeRunSchema = z
  .strictObject({
    ticketId: z.string().min(1),
    role: z.enum(ROUTER_ROLES),
    agentId: z.string().min(1),
    workspaceId: z.string().min(1).optional(),
    parentAgentId: z.string().nullable(),
    startedAt: z.string().min(1),
    lastActivityAt: z.string().min(1),
    turnStartedAt: z.string().min(1).optional(),
    lastEndCursor: z.string().optional(),
    lastCursorChangedAt: z.string().min(1).optional(),
    lastAlertAt: z
      .partialRecord(z.enum(WATCHDOG_ALERT_KINDS), z.string().min(1))
      .optional(),
    consecutiveFailures: z.number().int().min(0),
  });

export const routerStateSchema = z.strictObject({
  version: z.literal(1),
  tickets: z.record(z.string(), ticketRecordSchema),
  activeRuns: z.record(z.string(), activeRunSchema),
  orchestratorForwardMap: z.record(z.string(), z.string().min(1)).optional(),
  handoffReminders: z.record(z.string(), z.string().min(1)).optional(),
  updatedAt: z.string().min(1),
}) satisfies z.ZodType<RouterState>;

export const ROUTER_LABELS = {
  delegated: "paseo-model-router.delegated",
  ticket: "paseo-model-router.ticket",
  role: "paseo-model-router.role",
} as const;
