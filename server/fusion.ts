import { resolveCollaborationModeFromMetadata } from "../shared/instructions.ts";
import type { RouterCollaborationMode } from "../shared/settings.ts";
import {
  FUSION_LIMITS,
  deriveFusionScopeId,
  hasUncertainFusionRecords,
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

export interface FusionBindSessionResult {
  record: FusionTicketRecord;
  binding: FusionSessionBinding | undefined;
  created: boolean;
}

function appendReservation(
  record: FusionTicketRecord,
  input: FusionBindSessionInput,
  scopeId: string,
): FusionTicketRecord {
  const reservationId = input.creationId;
  return {
    ...record,
    updatedAt: input.now,
    reservations: {
      ...(record.reservations ?? {}),
      [reservationId]: {
        reservationId,
        role: input.role,
        sessionGeneration: record.sessionGeneration + 1,
        scopeId,
        createdAt: input.now,
      },
    },
  };
}

function nextSessionGeneration(existing: FusionTicketRecord): number {
  const generations = Object.values(existing.sessions ?? {}).map(
    (binding) => binding.sessionGeneration,
  );
  return Math.max(0, ...generations) + 1;
}

export function createFusionService(deps: {
  store: FusionStateStore;
  resolveMode?: (
    defaultMode: RouterCollaborationMode,
    metadata: Readonly<Record<string, unknown>>,
  ) => RouterCollaborationMode;
}) {
  const resolveMode = deps.resolveMode ?? resolveCollaborationModeFromMetadata;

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
      const nextGeneration = existing === undefined ? 1 : nextSessionGeneration(existing);
      const reserved = appendReservation(base, input, scopeId);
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
    bindSession,
    resolveTicketMode,
    assertCollaborationAllowed,
    recordTurn,
    freeze,
    deleteTicket,
    reserveWakeup,
    findSessionBinding,
  };
}

export type FusionService = ReturnType<typeof createFusionService>;
