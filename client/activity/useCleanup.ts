import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { cleanupRpc, type CleanupResult } from "../../shared/cleanup.ts";

export function useCleanup(leadAgentId: string | null) {
  const pending = useRpc(cleanupRpc.pending);
  const plan = useRpc(cleanupRpc.plan);
  const single = useRpc(cleanupRpc.runTicket);
  const batch = useRpc(cleanupRpc.runBatch);
  const [results, setResults] = useState<CleanupResult[]>([]);
  const [error, setError] = useState<string | null>(null);
  const revision = useRef(0);

  const refresh = useCallback(async () => {
    if (!leadAgentId) return;
    const request = ++revision.current;
    try {
      const response = await pending({ leadAgentId });
      if (request !== revision.current) return;
      setResults(response.results);
      setError(null);
    } catch (cause) {
      if (request === revision.current) setError(String(cause));
    }
  }, [leadAgentId, pending]);

  useEffect(() => {
    setResults([]);
    setError(null);
    void refresh();
    return () => { revision.current++; };
  }, [refresh]);

  async function execute(ticketIds: string[], isBatch: boolean) {
    if (!leadAgentId) throw new Error("缺少所属主控");
    try {
      if (isBatch) return (await batch({ leadAgentId, ticketIds })).results;
      return [await single({ leadAgentId, ticketId: ticketIds[0] })];
    } finally {
      await refresh();
    }
  }

  return { results, error, refresh, plan, execute };
}
