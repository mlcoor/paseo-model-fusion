import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { cleanupRpc, type CleanupResult } from "../../shared/cleanup.ts";
import type { AppLocale } from "../../shared/locale.ts";

export function useCleanup(leadAgentId: string | null, locale: AppLocale, missingLeadMessage: string) {
  const pending = useRpc(cleanupRpc.pending);
  const planRpc = useRpc(cleanupRpc.plan);
  const single = useRpc(cleanupRpc.runTicket);
  const batch = useRpc(cleanupRpc.runBatch);
  const [results, setResults] = useState<CleanupResult[]>([]);
  const [error, setError] = useState<string | null>(null);
  const revision = useRef(0);

  const refresh = useCallback(async () => {
    if (!leadAgentId) return;
    const request = ++revision.current;
    try {
      const response = await pending({ leadAgentId, locale });
      if (request !== revision.current) return;
      setResults(response.results);
      setError(null);
    } catch (cause) {
      if (request === revision.current) setError(String(cause));
    }
  }, [leadAgentId, locale, pending]);

  useEffect(() => {
    setResults([]);
    setError(null);
    void refresh();
    return () => {
      revision.current++;
    };
  }, [refresh]);

  const plan = useCallback(
    async (ticketIds: string[]) => {
      if (!leadAgentId) throw new Error(missingLeadMessage);
      return planRpc({ leadAgentId, ticketIds, locale });
    },
    [leadAgentId, locale, missingLeadMessage, planRpc],
  );

  const runTicket = useCallback(
    async (ticketId: string, force: boolean) => {
      if (!leadAgentId) throw new Error(missingLeadMessage);
      try {
        return await single({ leadAgentId, ticketId, force, locale });
      } finally {
        await refresh();
      }
    },
    [leadAgentId, locale, missingLeadMessage, refresh, single],
  );

  const runBatch = useCallback(
    async (ticketIds: string[]) => {
      if (!leadAgentId) throw new Error(missingLeadMessage);
      try {
        return (await batch({ leadAgentId, ticketIds, locale })).results;
      } finally {
        await refresh();
      }
    },
    [batch, leadAgentId, locale, missingLeadMessage, refresh],
  );

  return { results, error, refresh, plan, runTicket, runBatch };
}
