import { useCallback, useEffect, useMemo, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import {
  cleanupRpc,
  fusionStateRpc,
  type CleanupPlan,
  type CleanupResult,
  type CleanupTicketPreview,
  type FusionTicketSummary,
} from "../../shared/cleanup.ts";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface CleanupController {
  plan: CleanupPlan | null;
  tickets: readonly FusionTicketSummary[];
  loading: boolean;
  running: boolean;
  error: string | null;
  results: Readonly<Record<string, CleanupResult>>;
  lastBatch: CleanupResult[] | null;
  planTicketIds: ReadonlySet<string>;
  refresh(): Promise<CleanupPlan | null>;
  preview(ticketId: string): Promise<CleanupTicketPreview>;
  cleanupTicket(ticketId: string): Promise<CleanupResult>;
  cleanupBatch(ticketIds: string[]): Promise<CleanupResult[]>;
  clearResults(): void;
}

export function useCleanup(leadAgentId: string | null): CleanupController {
  const readPlan = useRpc(cleanupRpc.plan);
  const previewTicket = useRpc(cleanupRpc.preview);
  const runTicket = useRpc(cleanupRpc.runTicket);
  const runBatch = useRpc(cleanupRpc.runBatch);
  const readState = useRpc(fusionStateRpc);
  const [plan, setPlan] = useState<CleanupPlan | null>(null);
  const [tickets, setTickets] = useState<readonly FusionTicketSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<Readonly<Record<string, CleanupResult>>>({});
  const [lastBatch, setLastBatch] = useState<CleanupResult[] | null>(null);

  const refresh = useCallback(async (): Promise<CleanupPlan | null> => {
    if (leadAgentId === null) return null;
    setLoading(true);
    setError(null);
    try {
      const [nextPlan, state] = await Promise.all([
        readPlan({ leadAgentId }),
        readState({ leadAgentId }),
      ]);
      setPlan(nextPlan);
      setTickets(state.tickets);
      return nextPlan;
    } catch (cause) {
      setError(errorMessage(cause));
      return null;
    } finally {
      setLoading(false);
    }
  }, [leadAgentId, readPlan, readState]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const preview = useCallback(
    async (ticketId: string): Promise<CleanupTicketPreview> => {
      if (leadAgentId === null) throw new Error("缺少所属主控");
      return previewTicket({ leadAgentId, ticketId });
    },
    [leadAgentId, previewTicket],
  );

  const cleanupTicket = useCallback(
    async (ticketId: string): Promise<CleanupResult> => {
      if (leadAgentId === null) throw new Error("缺少所属主控");
      setRunning(true);
      setError(null);
      try {
        const result = await runTicket({ leadAgentId, ticketId });
        setResults((current) => ({ ...current, [ticketId]: result }));
        setLastBatch([result]);
        return result;
      } catch (cause) {
        setError(errorMessage(cause));
        throw cause;
      } finally {
        setRunning(false);
        void refresh();
      }
    },
    [leadAgentId, refresh, runTicket],
  );

  const cleanupBatch = useCallback(
    async (ticketIds: string[]): Promise<CleanupResult[]> => {
      if (leadAgentId === null) throw new Error("缺少所属主控");
      setRunning(true);
      setError(null);
      try {
        const response = await runBatch({ leadAgentId, ticketIds });
        setResults((current) => {
          const next = { ...current };
          for (const result of response.results) next[result.ticketId] = result;
          return next;
        });
        setLastBatch(response.results);
        return response.results;
      } catch (cause) {
        setError(errorMessage(cause));
        throw cause;
      } finally {
        setRunning(false);
        void refresh();
      }
    },
    [leadAgentId, refresh, runBatch],
  );

  const planTicketIds = useMemo(
    () => new Set((plan?.tickets ?? []).map((ticket) => ticket.ticketId)),
    [plan],
  );

  const clearResults = useCallback(() => {
    setResults({});
    setLastBatch(null);
  }, []);

  return useMemo(
    () => ({
      plan,
      tickets,
      loading,
      running,
      error,
      results,
      lastBatch,
      planTicketIds,
      refresh,
      preview,
      cleanupTicket,
      cleanupBatch,
      clearResults,
    }),
    [
      plan,
      tickets,
      loading,
      running,
      error,
      results,
      lastBatch,
      planTicketIds,
      refresh,
      preview,
      cleanupTicket,
      cleanupBatch,
      clearResults,
    ],
  );
}
