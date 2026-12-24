import { cleanupResultSchema, type CleanupResult } from "../shared/cleanup.ts";
import { z } from "zod";
import {
  ROUTER_ROLES,
  roleProfileSchema,
  type RoleProfile,
  type RouterRole,
} from "../shared/settings.ts";

export { ROUTER_ROLES, type RoleProfile, type RouterRole } from "../shared/settings.ts";

export const SESSION_FAILURE_KINDS = ["output_truncated", "context_overflow"] as const;

export type SessionFailureKind = (typeof SESSION_FAILURE_KINDS)[number];

export interface TicketSession {
  agentId: string;
  role: RouterRole;
  profile: RoleProfile;
  workspaceId?: string;
  createdAt: string;
  consecutiveFailures: number;
  lastFailureAlertAt?: string;
  lastFailureKind?: SessionFailureKind;
  lastFailureMessage?: string;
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
  sessions: Record<string, TicketSession>;
  parentAgentId?: string;
  workspaceId?: string;
  reviewRounds: number;
  baseBranch?: string;
  branchName?: string;
  cleanupPending?: CleanupResult;
  cleanupRepoDir?: string;
  cleanupWorkspaceId?: string;
  createdAt: string;
  updatedAt: string;
  cleanedAt?: string;
}

export const WATCHDOG_ALERT_KINDS = [
  "consecutive_failures",
  "silence_timeout",
  "turn_timeout",
  "repeated_reads",
  "permission_waiting",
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
  updatedAt: string;
}

const ticketSessionSchema = z.strictObject({
  agentId: z.string().min(1),
  role: z.enum(ROUTER_ROLES),
  profile: roleProfileSchema,
  workspaceId: z.string().min(1).optional(),
  createdAt: z.string().min(1),
  consecutiveFailures: z.number().int().min(0),
  lastFailureAlertAt: z.string().min(1).optional(),
  lastFailureKind: z.enum(SESSION_FAILURE_KINDS).optional(),
  lastFailureMessage: z.string().min(1).optional(),
  fallbackUsed: z.boolean().optional(),
  fallbackReason: z.string().optional(),
  triedProfiles: z.array(roleProfileSchema).optional(),
});

const ticketRecordSchema = z.strictObject({
  ticketId: z.string().min(1),
  title: z.string(),
  status: z.enum(TICKET_STATUSES),
  sessions: z.record(z.string(), ticketSessionSchema),
  parentAgentId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  reviewRounds: z.number().int().min(0),
  baseBranch: z.string().min(1).optional(),
  branchName: z.string().min(1).optional(),
  cleanupPending: cleanupResultSchema.optional(),
  cleanupRepoDir: z.string().min(1).optional(),
  cleanupWorkspaceId: z.string().min(1).optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  cleanedAt: z.string().min(1).optional(),
});

const watchdogAlertKindSet = new Set<string>(WATCHDOG_ALERT_KINDS);

// 读取时丢弃已废弃的历史告警键，避免告警枚举变更阻断整个状态文件校验。
const lastAlertAtSchema = z
  .record(z.string(), z.string().min(1))
  .transform((entries) => {
    const filtered: Partial<Record<WatchdogAlertKind, string>> = {};
    for (const [key, value] of Object.entries(entries)) {
      if (watchdogAlertKindSet.has(key)) {
        filtered[key as WatchdogAlertKind] = value;
      }
    }
    return filtered;
  });

const activeRunSchema = z.strictObject({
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
  lastAlertAt: lastAlertAtSchema.optional(),
  consecutiveFailures: z.number().int().min(0),
});

export const routerStateSchema = z.strictObject({
  version: z.literal(1),
  tickets: z.record(z.string(), ticketRecordSchema),
  activeRuns: z.record(z.string(), activeRunSchema),
  updatedAt: z.string().min(1),
}) satisfies z.ZodType<RouterState>;

export { ROUTER_LABELS } from "../shared/instructions.ts";
