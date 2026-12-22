import { resolveCollaborationModeFromMetadata } from "../shared/instructions.ts";
import type { RouterCollaborationMode } from "../shared/settings.ts";
import {
  FUSION_LIMITS,
  deriveFusionScopeId,
  hasUncertainFusionRecords,
  type FusionReservationRecord,
  type FusionSessionBinding,
  type FusionStateStore,
  type FusionTicketRecord,
} from "./fusion-state.ts";
import type { RoleProfile, RouterRole } from "./types.ts";

export interface FusionBindSessionInput {
  ticketId: string;
  role: RouterRole;
  agentId: string;
  workspaceId: string;
  profile: RoleProfile;
  parentAgentId: string;
  now: string;
  defaultMode: RouterCollaborationMode;
  sourceMetadata: Readonly<Record<string, unknown>>;
  creationId: string;
  hasRouteTicket?: boolean;
}

export interface FusionReserveSessionInput {
  ticketId: string;
  role: RouterRole;
  reservationId: string;
  workspaceId: string;
  parentAgentId: string;
  now: string;
  defaultMode: RouterCollaborationMode;
  sourceMetadata: Readonly<Record<string, unknown>>;
  hasRouteTicket: boolean;
  ticketCreationId?: string;
}

export interface FusionReserveSessionResult {
  record: FusionTicketRecord;
  reservation: FusionReservationRecord;
  created: boolean;
  alreadyBound: boolean;
}

export interface FusionBindSessionResult {
  record: FusionTicketRecord;
  binding: FusionSessionBinding | undefined;
  created: boolean;
}

function nextSessionGeneration(existing: FusionTicketRecord): number {
  const generations = Object.values(existing.sessions ?? {}).map(
    (binding) => binding.sessionGeneration,
  );
  const reservations = Object.values(existing.reservations ?? {}).map(
    (reservation) => reservation.sessionGeneration,
  );
  return Math.max(existing.sessionGeneration, 0, ...generations, ...reservations) + 1;
}

export function createFusionService(deps: {
  store: FusionStateStore;
  resolveMode?: (
    defaultMode: RouterCollaborationMode,
    metadata: Readonly<Record<string, unknown>>,
  ) => RouterCollaborationMode;
}) {
  const resolveMode = deps.resolveMode ?? resolveCollaborationModeFromMetadata;

  const reserveSession = (input: FusionReserveSessionInput): Promise<FusionReserveSessionResult> =>
    deps.store.update((state) => {
      const scopeId = deriveFusionScopeId(input.workspaceId);
      const existing = state.tickets[input.ticketId];
      const existingReservation = existing?.reservations?.[input.reservationId];
      if (existing !== undefined && existingReservation !== undefined) {
        return {
          record: existing,
          reservation: existingReservation,
          created: false,
          alreadyBound: existing.sessions?.[input.reservationId] !== undefined,
        };
      }
      if (existing !== undefined && hasUncertainFusionRecords(existing)) {
        throw new Error(`工单 ${input.ticketId} 的协作记录不确定，禁止新派会话`);
      }
      const mode =
        existing?.mode ??
        (input.hasRouteTicket === true
          ? "classic"
          : resolveMode(input.defaultMode, input.sourceMetadata));
      const base: FusionTicketRecord =
        existing ?? {
          ticketId: input.ticketId,
          mode,
          ticketCreationId: input.ticketCreationId ?? input.reservationId,
          createdAt: input.now,
          updatedAt: input.now,
          workspaceId: input.workspaceId,
          parentAgentId: input.parentAgentId,
          scopeId,
          sessionGeneration: 0,
          wakeups: 0,
          implReuses: 0,
        };
      const sessionGeneration = nextSessionGeneration(base);
      const reservation: FusionReservationRecord = {
        reservationId: input.reservationId,
        role: input.role,
        sessionGeneration,
        scopeId,
        createdAt: input.now,
        state: "reserved",
      };
      const next: FusionTicketRecord = {
        ...base,
        mode,
        workspaceId: base.workspaceId ?? input.workspaceId,
        parentAgentId: base.parentAgentId ?? input.parentAgentId,
        scopeId,
        sessionGeneration: Math.max(base.sessionGeneration, sessionGeneration),
        updatedAt: input.now,
        reservations: {
          ...(base.reservations ?? {}),
          [reservation.reservationId]: reservation,
        },
      };
      state.tickets[input.ticketId] = next;
      return {
        record: next,
        reservation,
        created: existing === undefined,
        alreadyBound: false,
      };
    });

  const abandonReservation = async (input: {
    ticketId: string;
    reservationId: string;
    now: string;
  }): Promise<void> => {
    await deps.store.update((state) => {
      const record = state.tickets[input.ticketId];
      const reservation = record?.reservations?.[input.reservationId];
      if (record === undefined || reservation === undefined) return;
      if (reservation.state !== "reserved") return;
      if (record.sessions?.[input.reservationId] !== undefined) return;
      state.tickets[input.ticketId] = {
        ...record,
        updatedAt: input.now,
        reservations: {
          ...(record.reservations ?? {}),
          [input.reservationId]: { ...reservation, state: "abandoned" },
        },
      };
    });
  };

  const bindSession = (input: FusionBindSessionInput): Promise<FusionBindSessionResult> =>
    deps.store.update((state) => {
      const scopeId = deriveFusionScopeId(input.workspaceId);
      const existing = state.tickets[input.ticketId];
      if (existing?.frozen !== undefined) {
        return { record: existing, binding: undefined, created: false };
      }
      const mode =
        existing?.mode ??
        (input.hasRouteTicket === true
          ? "classic"
          : resolveMode(input.defaultMode, input.sourceMetadata));
      const base: FusionTicketRecord =
        existing ?? {
          ticketId: input.ticketId,
          mode,
          ticketCreationId: input.creationId,
          createdAt: input.now,
          updatedAt: input.now,
          workspaceId: input.workspaceId,
          parentAgentId: input.parentAgentId,
          sessionGeneration: 0,
          wakeups: 0,
          implReuses: 0,
        };
      const existingReservation = base.reservations?.[input.creationId];
      const nextGeneration =
        existingReservation?.sessionGeneration ?? nextSessionGeneration(base);
      const reservation: FusionReservationRecord = existingReservation ?? {
        reservationId: input.creationId,
        role: input.role,
        sessionGeneration: nextGeneration,
        scopeId,
        createdAt: input.now,
        state: "reserved",
      };
      const reserved: FusionTicketRecord = {
        ...base,
        updatedAt: input.now,
        reservations: {
          ...(base.reservations ?? {}),
          [reservation.reservationId]: { ...reservation, state: "bound" },
        },
      };
      const reuseCount =
        existing !== undefined &&
        input.role === "impl" &&
        Object.values(existing.sessions ?? {}).some(
          (binding) => binding.role === "impl" && binding.scopeId === scopeId,
        )
          ? (existing.implReuses ?? 0) + 1
          : existing?.implReuses ?? 0;
      const binding: FusionSessionBinding = {
        agentId: input.agentId,
        role: input.role,
        sessionGeneration: nextGeneration,
        scopeId,
        modelProvider: input.profile.provider,
        model: input.profile.model,
        boundAt: input.now,
        reuseCount: input.role === "impl" ? reuseCount : 0,
      };
      const next: FusionTicketRecord = {
        ...reserved,
        mode,
        workspaceId: input.workspaceId,
        parentAgentId: reserved.parentAgentId ?? input.parentAgentId,
        scopeId,
        sessionGeneration: nextGeneration,
        implReuses: reuseCount,
        sessions: {
          ...(reserved.sessions ?? {}),
          [input.agentId]: binding,
        },
      };
      state.tickets[input.ticketId] = next;
      return {
        record: next,
        binding: next.mode === "fusion" ? binding : undefined,
        created: existing === undefined,
      };
    });

  const freezeTicket = (input: {
    ticketId: string;
    reason: string;
    now: string;
  }): Promise<void> => freeze(input.ticketId, input.reason, input.now);

  const resolveTicketMode = (input: {
    ticketId: string;
    hasRouteTicket: boolean;
    defaultMode: RouterCollaborationMode;
    sourceMetadata: Readonly<Record<string, unknown>>;
  }): Promise<RouterCollaborationMode> =>
    deps.store.update((state) => {
      const existing = state.tickets[input.ticketId];
      if (existing !== undefined) return existing.mode;
      // 升级前已存在的工单没有协作记录，按规格保持 Classic。
      if (input.hasRouteTicket) return "classic";
      return resolveMode(input.defaultMode, input.sourceMetadata);
    });

  const assertCollaborationAllowed = async (input: {
    ticketId: string;
    agentId: string;
  }): Promise<{ record: FusionTicketRecord; binding: FusionSessionBinding }> => {
    const record = await deps.store.getTicket(input.ticketId);
    if (record === undefined) throw new Error(`工单 ${input.ticketId} 缺少协作记录，按 Classic 处理`);
    if (record.mode !== "fusion") throw new Error(`工单 ${input.ticketId} 为 Classic 模式`);
    if (hasUncertainFusionRecords(record)) {
      throw new Error(`工单 ${input.ticketId} 的协作记录不确定，禁止协作操作`);
    }
    const binding = record.sessions?.[input.agentId];
    if (binding === undefined) throw new Error(`会话 ${input.agentId} 未绑定到工单 ${input.ticketId}`);
    return { record, binding };
  };

  const recordTurn = async (input: {
    ticketId: string;
    agentId: string;
    now: string;
    outcome: "completed" | "failed" | "canceled";
  }): Promise<void> => {
    await deps.store.update((state) => {
      const record = state.tickets[input.ticketId];
      if (record === undefined) return;
      const binding = record.sessions?.[input.agentId];
      if (binding === undefined) return;
      if (input.outcome === "completed") {
        state.tickets[input.ticketId] = {
          ...record,
          updatedAt: input.now,
          pending: Object.fromEntries(
            Object.entries(record.pending ?? {}).filter(
              ([, item]) =>
                !(item.agentId === input.agentId && item.state === "resolved"),
            ),
          ),
        };
        return;
      }
      state.tickets[input.ticketId] = { ...record, updatedAt: input.now };
    });
  };

  const freeze = async (ticketId: string, reason: string, now: string): Promise<void> => {
    await deps.store.update((state) => {
      const record = state.tickets[ticketId];
      if (record === undefined) return;
      state.tickets[ticketId] = { ...record, updatedAt: now, frozen: { reason, at: now } };
    });
  };

  const deleteTicket = async (ticketId: string): Promise<void> => {
    await deps.store.deleteTicket(ticketId);
  };

  const getTicket = (ticketId: string): Promise<FusionTicketRecord | undefined> =>
    deps.store.getTicket(ticketId);

  const reserveWakeup = async (ticketId: string, now: string): Promise<boolean> =>
    deps.store.update((state) => {
      const record = state.tickets[ticketId];
      if (record === undefined || record.mode !== "fusion") return false;
      if (record.wakeups >= FUSION_LIMITS.maxWakeupsPerTicket) return false;
      state.tickets[ticketId] = {
        ...record,
        updatedAt: now,
        wakeups: record.wakeups + 1,
      };
      return true;
    });

  const findSessionBinding = async (
    ticketId: string,
    agentId: string,
  ): Promise<FusionSessionBinding | undefined> => {
    const record = await deps.store.getTicket(ticketId);
    return record?.sessions?.[agentId];
  };

  return {
    reserveSession,
    abandonReservation,
    bindSession,
    resolveTicketMode,
    assertCollaborationAllowed,
    recordTurn,
    freeze,
    freezeTicket,
    deleteTicket,
    getTicket,
    reserveWakeup,
    findSessionBinding,
  };
}

export type FusionService = ReturnType<typeof createFusionService>;
