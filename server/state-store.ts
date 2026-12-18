import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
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
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`状态文件 JSON 解析失败：${filePath}：${errorMessage(error)}`);
    }
    const result = routerStateSchema.safeParse(parsed);
    if (!result.success) {
      throw new Error(
        `状态文件校验失败：${filePath}：${formatValidationIssues(result.error.issues)}`,
      );
    }
    return result.data;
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

  const update = <T>(mutator: (state: RouterState) => T | Promise<T>): Promise<T> =>
    enqueue(async () => {
      const state = await readState();
      const result = await mutator(state);
      state.updatedAt = new Date().toISOString();
      await writeState(state);
      return result;
    });

  return {
    load: () => enqueue(readState),
    save: (state) => enqueue(() => writeState(state)),
    update,
    getTicket: (ticketId) => enqueue(async () => (await readState()).tickets[ticketId]),
    upsertTicket: (ticket) =>
      update((state) => {
        state.tickets[ticket.ticketId] = ticket;
      }),
    listTickets: () => enqueue(async () => Object.values((await readState()).tickets)),
    getActiveRun: (agentId) => enqueue(async () => (await readState()).activeRuns[agentId]),
    setActiveRun: (run) =>
      update((state) => {
        state.activeRuns[run.agentId] = run;
      }),
    deleteActiveRun: (agentId) =>
      update((state) => {
        if (state.activeRuns[agentId] === undefined) return;
        delete state.activeRuns[agentId];
      }),
    listActiveRuns: () => enqueue(async () => Object.values((await readState()).activeRuns)),
  };
}
