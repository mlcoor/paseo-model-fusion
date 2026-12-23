import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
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

export const FUSION_PENDING_KINDS = ["ask", "objection"] as const;

export type FusionPendingKind = (typeof FUSION_PENDING_KINDS)[number];

export const FUSION_EVENT_KINDS = ["result", "objection", "ask", "steer"] as const;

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
  notice?: "ask" | "objection";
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

export interface FusionTicketFrozenState {
  reason: string;
  at: string;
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
  frozen?: FusionTicketFrozenState;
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
  notice: z.enum(["ask", "objection"]).optional(),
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
  implReuses: z.number().int().min(0).optional(),
  reservations: z.record(z.string(), reservationSchema).optional(),
  sessions: z.record(z.string(), sessionBindingSchema).optional(),
  pending: z.record(z.string(), pendingSchema).optional(),
  deliveries: z.record(z.string(), deliverySchema).optional(),
  events: z.record(z.string(), eventSummarySchema).optional(),
  lastCollaborationAlertAt: z.string().datetime().optional(),
  frozen: frozenSchema.optional(),
}).transform(({ implReuses: _legacy, ...current }) => current);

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

interface LockFilePayload {
  pid: number;
  nonce: string;
  acquiredAt: string;
}

function emptyState(): FusionState {
  return {
    version: FUSION_STATE_VERSION,
    updatedAt: new Date().toISOString(),
    tickets: {},
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatValidationIssues(
  issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>,
): string {
  return issues
    .map((issue) => {
      const path =
        issue.path.length > 0
          ? issue.path.map((segment) => String(segment)).join(".")
          : "(root)";
      return `${path}：${issue.message}`;
    })
    .join("；");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseLockPayload(raw: string): LockFilePayload | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<LockFilePayload>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.nonce !== "string" ||
      typeof parsed.acquiredAt !== "string"
    ) {
      return undefined;
    }
    return { pid: parsed.pid, nonce: parsed.nonce, acquiredAt: parsed.acquiredAt };
  } catch {
    return undefined;
  }
}

export function deriveFusionScopeId(workspaceId: string | undefined): string {
  return workspaceId ?? "no-workspace";
}

export function createFileFusionStateStore(
  filePath: string,
  options: FileFusionStateStoreOptions = {},
): FusionStateStore {
  const lockPath = `${filePath}.lock`;
  const lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
  let queue: Promise<void> = Promise.resolve();

  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.then(operation, operation);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const acquireLock = async (): Promise<() => Promise<void>> => {
    await mkdir(dirname(filePath), { recursive: true });
    const deadline = Date.now() + lockTimeoutMs;
    const nonce = randomUUID();
    for (;;) {
      try {
        const handle = await open(lockPath, "wx");
        try {
          const payload: LockFilePayload = {
            pid: process.pid,
            nonce,
            acquiredAt: new Date().toISOString(),
          };
          await handle.writeFile(`${JSON.stringify(payload)}\n`, "utf8");
        } finally {
          await handle.close();
        }
        return async () => {
          try {
            const raw = await readFile(lockPath, "utf8");
            const payload = parseLockPayload(raw);
            if (payload?.nonce !== nonce) return;
            await unlink(lockPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (Date.now() >= deadline) {
          throw new Error(
            `协作状态文件被其他写者占用：${lockPath}；请确认无并发写者后人工清理该锁文件`,
          );
        }
        await sleep(10);
      }
    }
  };

  const withLock = async <T>(operation: () => Promise<T>): Promise<T> => {
    const release = await acquireLock();
    try {
      return await operation();
    } finally {
      await release();
    }
  };

  const readState = async (): Promise<FusionState> => {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`协作状态文件 JSON 解析失败：${filePath}：${errorMessage(error)}`);
    }
    const result = fusionStateSchema.safeParse(parsed);
    if (!result.success) {
      throw new Error(
        `协作状态文件校验失败：${filePath}：${formatValidationIssues(result.error.issues)}`,
      );
    }
    return result.data;
  };

  const writeState = async (state: FusionState): Promise<void> => {
    const validated = fusionStateSchema.parse(state);
    await mkdir(dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
      await rename(tempPath, filePath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  };

  const run = <T>(operation: () => Promise<T>): Promise<T> =>
    enqueue(() => withLock(operation));

  const update = <T>(mutator: (state: FusionState) => T | Promise<T>): Promise<T> =>
    run(async () => {
      const state = await readState();
      const result = await mutator(state);
      state.updatedAt = new Date().toISOString();
      await writeState(state);
      return result;
    });

  return {
    load: () => run(readState),
    save: (state) => run(() => writeState(state)),
    update,
    getTicket: (ticketId) => run(async () => (await readState()).tickets[ticketId]),
    listTickets: () => run(async () => Object.values((await readState()).tickets)),
    upsertTicket: (ticket) =>
      update((state) => {
        state.tickets[ticket.ticketId] = ticket;
      }),
    deleteTicket: (ticketId) =>
      update((state) => {
        if (state.tickets[ticketId] === undefined) return;
        delete state.tickets[ticketId];
      }),
    close: async () => {
      await queue;
    },
  };
}

export function hasUncertainFusionRecords(record: FusionTicketRecord): boolean {
  if (record.frozen !== undefined) return true;
  const deliveries = Object.values(record.deliveries ?? {});
  if (
    deliveries.some(
      (delivery) => delivery.state === "sending" || delivery.state === "unknown",
    )
  ) {
    return true;
  }
  const pending = Object.values(record.pending ?? {});
  if (pending.some((item) => item.state === "unknown")) return true;
  const sessions = Object.values(record.sessions ?? {});
  if (sessions.some((binding) => binding.sessionGeneration > record.sessionGeneration)) {
    return true;
  }
  const reservations = Object.values(record.reservations ?? {});
  return reservations.some(
    (reservation) =>
      reservation.state === "reserved" &&
      !sessions.some(
        (binding) => binding.sessionGeneration === reservation.sessionGeneration,
      ),
  );
}
