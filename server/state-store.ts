import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ActiveRun, RouterState, TicketRecord } from "./types";

export interface RouterStateStore {
  load(): Promise<RouterState>;
  save(state: RouterState): Promise<void>;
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
  let queue: Promise<void> = Promise.resolve();

  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.then(operation, operation);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const readState = async (): Promise<RouterState> => {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error(`状态文件格式无效：${filePath}`);
    }
    return parsed as RouterState;
  };

  const writeState = async (state: RouterState): Promise<void> => {
    await mkdir(dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
      await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
      await rename(tempPath, filePath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  };

  return {
    load: () => enqueue(readState),
    save: (state) => enqueue(() => writeState(state)),
    getTicket: (ticketId) => enqueue(async () => (await readState()).tickets[ticketId]),
    upsertTicket: (ticket) =>
      enqueue(async () => {
        const state = await readState();
        state.tickets[ticket.ticketId] = ticket;
        state.updatedAt = new Date().toISOString();
        await writeState(state);
      }),
    listTickets: () => enqueue(async () => Object.values((await readState()).tickets)),
    getActiveRun: (agentId) => enqueue(async () => (await readState()).activeRuns[agentId]),
    setActiveRun: (run) =>
      enqueue(async () => {
        const state = await readState();
        state.activeRuns[run.agentId] = run;
        state.updatedAt = new Date().toISOString();
        await writeState(state);
      }),
    deleteActiveRun: (agentId) =>
      enqueue(async () => {
        const state = await readState();
        if (state.activeRuns[agentId] === undefined) return;
        delete state.activeRuns[agentId];
        state.updatedAt = new Date().toISOString();
        await writeState(state);
      }),
    listActiveRuns: () => enqueue(async () => Object.values((await readState()).activeRuns)),
  };
}
