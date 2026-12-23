import type { FusionService } from "./fusion.ts";
import type { RouterStateStore } from "./state-store.ts";
import type { TicketRecord } from "./types.ts";
import { transitionTicketStatus } from "./policy.ts";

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

export async function markCleaned(stateStore: RouterStateStore, ticketId: string): Promise<TicketRecord> {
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
    return next;
  });
}
