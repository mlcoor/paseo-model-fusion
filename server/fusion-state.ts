import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createStateFile } from "./state-file.ts";
import { z } from "zod";
import { ROUTER_ROLES } from "../shared/settings.ts";

export const FUSION_STATE_VERSION = 1 as const;
export const FUSION_STATE_FILE_NAME = "fusion-state.json";

export const FUSION_LIMITS = {
  maxWakeupsPerTicket: 8,
  maxPendingPerSession: 1,
} as const;

export const FUSION_DELIVERY_STATES = [
  "pending",
  "sending",
  "submitted",
  "failed",
  "unknown",
] as const;

export type FusionDeliveryState = (typeof FUSION_DELIVERY_STATES)[number];

export const FUSION_PENDING_STATES = ["open", "submitted", "unknown", "resolved"] as const;

export type FusionPendingState = (typeof FUSION_PENDING_STATES)[number];

export const FUSION_PENDING_KINDS = ["ask", "checkpoint", "objection"] as const;

export type FusionPendingKind = (typeof FUSION_PENDING_KINDS)[number];

export const FUSION_EVENT_KINDS = ["result", "objection", "ask", "checkpoint", "steer"] as const;

export type FusionEventKind = (typeof FUSION_EVENT_KINDS)[number];

export const FUSION_RESERVATION_STATES = ["reserved", "bound", "abandoned"] as const;

export type FusionReservationState = (typeof FUSION_RESERVATION_STATES)[number];

export interface FusionReservationRecord {
  reservationId: string;
  role: (typeof ROUTER_ROLES)[number];
  sessionGeneration: number;
  scopeId: string;
  createdAt: string;
  state: FusionReservationState;
}

export interface FusionSessionBinding {
  agentId: string;
  role: (typeof ROUTER_ROLES)[number];
  sessionGeneration: number;
  scopeId: string;
  modelProvider: string;
  model: string;
  boundAt: string;
  notice?: "ask" | "checkpoint" | "objection";
  lastCompletion?: string;
}

export interface FusionPendingRecord {
  eventKey: string;
  kind: FusionPendingKind;
  replyKey?: string;
  agentId: string;
  sessionGeneration: number;
  state: FusionPendingState;
  createdAt: string;
  updatedAt: string;
}

export interface FusionDeliveryRecord {
  eventKey: string;
  state: FusionDeliveryState;
  agentId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FusionEventSummary {
  eventKey: string;
  kind: FusionEventKind;
  summaryDigest: string;
  createdAt: string;
}

export interface FusionTicketRecord {
  ticketId: string;
  ticketCreationId: string;
  createdAt: string;
  updatedAt: string;
  scopeId?: string;
  workspaceId?: string;
  parentAgentId?: string;
  sessionGeneration: number;
  wakeups: number;
  reservations?: Record<string, FusionReservationRecord>;
  sessions?: Record<string, FusionSessionBinding>;
  pending?: Record<string, FusionPendingRecord>;
  deliveries?: Record<string, FusionDeliveryRecord>;
  events?: Record<string, FusionEventSummary>;
  lastCollaborationAlertAt?: string;
}

export interface FusionState {
  version: typeof FUSION_STATE_VERSION;
  updatedAt: string;
  tickets: Record<string, FusionTicketRecord>;
}

const reservationSchema = z.strictObject({
  reservationId: z.string().min(1),
  role: z.enum(ROUTER_ROLES),
  sessionGeneration: z.number().int().positive(),
  scopeId: z.string().min(1),
  createdAt: z.string().min(1),
  state: z.enum(FUSION_RESERVATION_STATES),
});

const sessionBindingSchema = z.strictObject({
  agentId: z.string().min(1),
  role: z.enum(ROUTER_ROLES),
  sessionGeneration: z.number().int().positive(),
  scopeId: z.string().min(1),
  modelProvider: z.string().min(1),
  model: z.string().min(1),
  boundAt: z.string().min(1),
  // 旧版持久化仍带复用计数；读取时吸收并丢弃，避免旧文件无法加载。
  reuseCount: z.number().int().min(0).optional(),
  notice: z.enum(["ask", "checkpoint", "objection"]).optional(),
  lastCompletion: z.string().optional(),
}).transform(({ reuseCount: _legacy, ...current }) => current);

const pendingSchema = z.strictObject({
  eventKey: z.string().min(1),
  kind: z.enum(FUSION_PENDING_KINDS),
  replyKey: z.string().optional(),
  agentId: z.string().min(1),
  sessionGeneration: z.number().int().positive(),
  state: z.enum(FUSION_PENDING_STATES),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

const deliverySchema = z.strictObject({
  eventKey: z.string().min(1),
  state: z.enum(FUSION_DELIVERY_STATES),
  agentId: z.string().min(1).optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

const eventSummarySchema = z.strictObject({
  eventKey: z.string().min(1),
  kind: z.enum(FUSION_EVENT_KINDS),
  summaryDigest: z.string().min(1),
  createdAt: z.string().min(1),
});

const frozenSchema = z.strictObject({
  reason: z.string().min(1),
  at: z.string().min(1),
});

export const fusionTicketRecordSchema = z.strictObject({
  ticketId: z.string().min(1),
  ticketCreationId: z.string().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  scopeId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  parentAgentId: z.string().min(1).optional(),
  sessionGeneration: z.number().int().min(0),
  wakeups: z.number().int().min(0),
  // 旧版持久化字段在读取时丢弃，保持存量文件向后兼容。
  implReuses: z.number().int().min(0).optional(),
  frozen: frozenSchema.optional(),
  reservations: z.record(z.string(), reservationSchema).optional(),
  sessions: z.record(z.string(), sessionBindingSchema).optional(),
  pending: z.record(z.string(), pendingSchema).optional(),
  deliveries: z.record(z.string(), deliverySchema).optional(),
  events: z.record(z.string(), eventSummarySchema).optional(),
  lastCollaborationAlertAt: z.string().datetime().optional(),
}).transform(({ implReuses: _legacyReuses, frozen: _legacyFrozen, ...current }) => current);

export const fusionStateSchema = z.strictObject({
  version: z.literal(FUSION_STATE_VERSION),
  updatedAt: z.string().min(1),
  tickets: z.record(z.string(), fusionTicketRecordSchema),
}) satisfies z.ZodType<FusionState>;

export interface FusionStateStore {
  load(): Promise<FusionState>;
  save(state: FusionState): Promise<void>;
  update<T>(mutator: (state: FusionState) => T | Promise<T>): Promise<T>;
  getTicket(ticketId: string): Promise<FusionTicketRecord | undefined>;
  listTickets(): Promise<FusionTicketRecord[]>;
  upsertTicket(ticket: FusionTicketRecord): Promise<void>;
  deleteTicket(ticketId: string): Promise<void>;
  close(): Promise<void>;
}

export interface FileFusionStateStoreOptions {
  lockTimeoutMs?: number;
}

function emptyState(): FusionState {
  return {
    version: FUSION_STATE_VERSION,
    updatedAt: new Date().toISOString(),
    tickets: {},
  };
}

export function deriveFusionScopeId(workspaceId: string | undefined): string {
  return workspaceId ?? "no-workspace";
}

async function lockOwner(path: string): Promise<{ nonce?: string; pid?: number; acquiredAt?: string }> {
  try {
    return JSON.parse(await readFile(path, "utf8")) ?? {};
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

async function tryLock(path: string, nonce: string): Promise<boolean> {
  const handle = await open(path, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
    return undefined;
  });
  if (!handle) return false;
  const payload = { pid: process.pid, nonce, acquiredAt: new Date().toISOString() };
  try {
    await handle.writeFile(`${JSON.stringify(payload)}\n`);
  } catch (error) {
    await unlink(path).catch(() => undefined);
    throw error;
  } finally {
    await handle.close();
  }
  return true;
}

async function acquireLock(path: string, timeout: number) {
  await mkdir(dirname(path), { recursive: true });
  const deadline = performance.now() + timeout;
  const nonce = randomUUID();
  while (!(await tryLock(path, nonce))) {
    if (performance.now() >= deadline) {
      const owner = await lockOwner(path);
      throw new Error(`协作状态文件被其他写者占用：${path}（PID ${owner.pid ?? "未知"}，获取时间 ${owner.acquiredAt ?? "未知"}）；请确认无并发写者后人工清理该锁文件`);
    }
    await sleep(10);
  }
  return async () => {
    if ((await lockOwner(path)).nonce === nonce) await unlink(path);
  };
}

export function createFileFusionStateStore(
  filePath: string,
  options: FileFusionStateStoreOptions = {},
): FusionStateStore {
  const timeout = options.lockTimeoutMs ?? 5_000;
  if (!Number.isFinite(timeout) || timeout < 0) throw new RangeError("锁等待时间必须是非负有限数");
  const { load, save, update, close } = createStateFile<FusionState>({
    filePath, label: "协作状态文件", schema: fusionStateSchema, emptyState,
    acquireLock: () => acquireLock(`${filePath}.lock`, timeout),
  });
  return {
    load, save, update, close,
    getTicket: async (ticketId) => (await load()).tickets[ticketId],
    listTickets: async () => Object.values((await load()).tickets),
    upsertTicket: (ticket) =>
      update((state) => {
        state.tickets[ticket.ticketId] = ticket;
      }),
    deleteTicket: (ticketId) =>
      update((state) => {
        if (state.tickets[ticketId] === undefined) return;
        delete state.tickets[ticketId];
      }),
  };
}
