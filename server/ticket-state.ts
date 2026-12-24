import type { FusionService } from "./fusion.ts";
import type { RouterStateStore } from "./state-store.ts";
import type { RouterState, TicketRecord } from "./types.ts";
import { transitionTicketStatus } from "./policy.ts";

export const DEFAULT_MAX_COMPLETED_TICKETS = 100;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function deleteFusionRecordAfterCleanup(input: {
  fusionService: FusionService | undefined;
  ticketId: string;
}): Promise<{ kind: "deleted" } | { kind: "failed"; message: string }> {
  if (input.fusionService === undefined) return { kind: "deleted" };
  try {
    await input.fusionService.deleteTicket(input.ticketId);
    return { kind: "deleted" };
  } catch (error) {
    console.error("paseo-model-fusion cleanup delete failed", error);
    return { kind: "failed", message: errorMessage(error) };
  }
}

// 限制已清理历史工单数量，避免 state.json 随运行天数无限膨胀。
export function pruneCompletedTickets(
  state: RouterState,
  maxCompleted: number,
): string[] {
  if (!Number.isInteger(maxCompleted) || maxCompleted < 0) return [];
  const activeTicketIds = new Set(Object.values(state.activeRuns).map((run) => run.ticketId));
  const removable = Object.values(state.tickets)
    .filter(
      (ticket) =>
        ticket.status === "completed" &&
        ticket.cleanedAt !== undefined &&
        ticket.cleanupPending === undefined &&
        !activeTicketIds.has(ticket.ticketId),
    )
    .sort((left, right) => {
      const leftTime = left.cleanedAt ?? left.updatedAt;
      const rightTime = right.cleanedAt ?? right.updatedAt;
      return rightTime.localeCompare(leftTime);
    });
  if (removable.length <= maxCompleted) return [];
  const pruned: string[] = [];
  for (const ticket of removable.slice(maxCompleted)) {
    delete state.tickets[ticket.ticketId];
    pruned.push(ticket.ticketId);
  }
  return pruned;
}

export async function markCleaned(
  stateStore: RouterStateStore,
  ticketId: string,
  maxCompleted: number = DEFAULT_MAX_COMPLETED_TICKETS,
): Promise<TicketRecord> {
  const now = new Date().toISOString();
  return stateStore.update((state) => {
    const current = state.tickets[ticketId];
    if (current === undefined) throw new Error(`工单不存在：${ticketId}`);
    const {
      workspaceId: _cleared,
      cleanupWorkspaceId: preservedWorkspaceId,
      ...rest
    } = current;
    const next: TicketRecord = {
      ...rest,
      ...(preservedWorkspaceId !== undefined
        ? { cleanupWorkspaceId: preservedWorkspaceId }
        : {}),
      status: transitionTicketStatus(current.status, "cleaned_up", false),
      updatedAt: now,
      cleanedAt: now,
    };
    state.tickets[ticketId] = next;
    pruneCompletedTickets(state, maxCompleted);
    return next;
  });
}
