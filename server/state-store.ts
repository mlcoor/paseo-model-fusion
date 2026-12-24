import { createStateFile } from "./state-file.ts";
import { routerStateSchema } from "./types.ts";
import type { ActiveRun, RouterState, TicketRecord } from "./types.ts";

export interface RouterStateStore {
  load(): Promise<RouterState>;
  save(state: RouterState): Promise<void>;
  update<T>(mutator: (state: RouterState) => T | Promise<T>): Promise<T>;
  getTicket(ticketId: string): Promise<TicketRecord | undefined>;
  upsertTicket(ticket: TicketRecord): Promise<void>;
  listTickets(): Promise<TicketRecord[]>;
  getActiveRun(agentId: string): Promise<ActiveRun | undefined>;
  setActiveRun(run: ActiveRun): Promise<void>;
  deleteActiveRun(agentId: string): Promise<void>;
  listActiveRuns(): Promise<ActiveRun[]>;
}

function emptyState(): RouterState {
  return {
    version: 1,
    tickets: {},
    activeRuns: {},
    updatedAt: new Date().toISOString(),
  };
}

export function createFileStateStore(filePath: string): RouterStateStore {
  const { load, save, update } = createStateFile<RouterState>({
    filePath, label: "状态文件", schema: routerStateSchema, emptyState,
    acquireLock: null,
  });
  return {
    load, save, update,
    getTicket: async (ticketId) => (await load()).tickets[ticketId],
    upsertTicket: (ticket) =>
      update((state) => {
        state.tickets[ticket.ticketId] = ticket;
      }),
    listTickets: async () => Object.values((await load()).tickets),
    getActiveRun: async (agentId) => (await load()).activeRuns[agentId],
    setActiveRun: (run) =>
      update((state) => {
        state.activeRuns[run.agentId] = run;
      }),
    deleteActiveRun: (agentId) =>
      update((state) => {
        if (state.activeRuns[agentId] === undefined) return;
        delete state.activeRuns[agentId];
      }),
    listActiveRuns: async () => Object.values((await load()).activeRuns),
  };
}
