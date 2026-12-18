import type { ActiveRun, RouterState, TicketRecord } from "./types";

export interface RouterStateStore {
  load(): Promise<RouterState>;
  save(state: RouterState): Promise<void>;
  getTicket(ticketId: string): Promise<TicketRecord | undefined>;
  upsertTicket(ticket: TicketRecord): Promise<void>;
  listTickets(): Promise<TicketRecord[]>;
  getActiveRun(ticketId: string): Promise<ActiveRun | undefined>;
  setActiveRun(run: ActiveRun): Promise<void>;
  deleteActiveRun(ticketId: string): Promise<void>;
  listActiveRuns(): Promise<ActiveRun[]>;
}

export function createFileStateStore(filePath: string): RouterStateStore {
  const notImplemented = (operation: string): never => {
    throw new Error(`notImplemented: ${operation} (${filePath})`);
  };

  return {
    async load(): Promise<RouterState> {
      return notImplemented("load");
    },
    async save(_state: RouterState): Promise<void> {
      return notImplemented("save");
    },
    async getTicket(_ticketId: string): Promise<TicketRecord | undefined> {
      return notImplemented("getTicket");
    },
    async upsertTicket(_ticket: TicketRecord): Promise<void> {
      return notImplemented("upsertTicket");
    },
    async listTickets(): Promise<TicketRecord[]> {
      return notImplemented("listTickets");
    },
    async getActiveRun(_ticketId: string): Promise<ActiveRun | undefined> {
      return notImplemented("getActiveRun");
    },
    async setActiveRun(_run: ActiveRun): Promise<void> {
      return notImplemented("setActiveRun");
    },
    async deleteActiveRun(_ticketId: string): Promise<void> {
      return notImplemented("deleteActiveRun");
    },
    async listActiveRuns(): Promise<ActiveRun[]> {
      return notImplemented("listActiveRuns");
    },
  };
}
