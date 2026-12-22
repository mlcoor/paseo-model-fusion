import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PaseoAgentTimelineEvent } from "@getpaseo/client";
import { useAgents, useHosts, usePaseo } from "@getpaseo/plugin/client";
import {
  safeModelLabel,
  selectFusionSidekicks,
  shortTicketRef,
  sortRows,
  summarizeRows,
  type ActivityRow,
  type ActivitySnapshot,
  type ActivitySummary,
} from "./model.ts";
import type { RouterRole } from "../../shared/settings.ts";
import {
  type ActivityTimelineSource,
  type SessionActivityView,
  type TimelineRefetchResult,
  type TimelineSubscriptionHandle,
} from "./tracker.ts";
import {
  acquireActivityTracker,
  releaseActivityTracker,
  type ActivityRegistryEntry,
} from "./registry.ts";

export interface UseActivitySnapshotInput {
  leadAgentId: string | null;
  hostId: string;
}

export interface ActivitySnapshotState {
  snapshot: ActivitySnapshot;
  summary: ActivitySummary;
}

interface ResolvedSidekick {
  hostId: string;
  agentId: string;
  ticketId: string;
  role: RouterRole;
  model: string | null;
  createdAt: string;
  status: string;
  attentionReason: "finished" | "error" | "permission" | null | undefined;
  lastActivityAt: string;
  pendingPermissions: number;
}

function toResolvedSidekick(
  entry: ReturnType<typeof selectFusionSidekicks>[number],
  hostId: string,
): ResolvedSidekick {
  const agent = entry.agent;
  return {
    hostId,
    agentId: agent.id,
    ticketId: entry.ticketId,
    role: entry.role,
    model: agent.model,
    createdAt: agent.createdAt,
    status: agent.status,
    attentionReason: agent.attentionReason ?? null,
    lastActivityAt: agent.lastActivityAt,
    pendingPermissions: agent.attentionReason === "permission" ? 1 : 0,
  };
}

function buildSnapshot(
  sessions: readonly SessionActivityView[],
  connected: boolean,
): Pick<ActivitySnapshot, "rows" | "connection"> {
  const rows: ActivityRow[] = sortRows(
    sessions.map((session) => ({
      hostId: session.hostId,
      ticketRef: session.ticketId,
      ticketShort: shortTicketRef(session.ticketId),
      sessionRef: session.agentId,
      sessionGeneration: `${session.hostId}:${session.startedAt}`,
      role: session.role,
      modelLabel: session.modelLabel,
      startedAt: session.startedAt,
      lastActivityAt: session.lastActivityAt,
      runState: session.runState,
      observation: session.observation,
      granularity: session.granularity,
      pendingPermissions: session.pendingPermissions,
      pendingDecisions: 0,
      recent: session.recent,
    })),
  );
  return { rows, connection: connected ? "live" : "interrupted" };
}

function toTrackerAgent(sidekick: ResolvedSidekick) {
  return {
    hostId: sidekick.hostId,
    agentId: sidekick.agentId,
    ticketId: sidekick.ticketId,
    role: sidekick.role,
    modelLabel: safeModelLabel(sidekick.model),
    startedAt: sidekick.createdAt,
    agentStatus: sidekick.status,
    pendingPermissions: sidekick.pendingPermissions,
    attentionReason: sidekick.attentionReason,
    lastActivityAt: sidekick.lastActivityAt,
  };
}

export function useActivitySnapshot(input: UseActivitySnapshotInput): ActivitySnapshotState {
  const hosts = useHosts();
  const paseo = usePaseo();
  const { hostId, leadAgentId } = input;
  // useAgents 只返回引用；按白名单投影分组，让状态变化也触发更新。
  const groups = useAgents({
    hosts: [hostId],
    where: (agent) => Boolean(hostId && leadAgentId) && agent.hostId === hostId &&
      agent.parentAgentId === leadAgentId,
    groupBy: (agent) => {
      if (!leadAgentId) return [];
      const child = selectFusionSidekicks(leadAgentId, [agent])[0];
      return child ? JSON.stringify(toResolvedSidekick(child, hostId)) : [];
    },
  });
  const sidekicks = useMemo(() => groups.map(({ key }) => JSON.parse(key) as ResolvedSidekick), [groups]);
  const refs = useMemo(() => new Map(groups.flatMap(group => group.items.map(ref => [ref.id, ref] as const))), [groups]);
  const refsRef = useRef(refs);
  useEffect(() => { refsRef.current = refs; }, [refs]);
  const streamIdRef = useRef(`client-${Math.random().toString(36).slice(2, 10)}`);
  const revisionRef = useRef(0);
  const entryRef = useRef<ActivityRegistryEntry | null>(null);
  const [snapshot, setSnapshot] = useState<ActivitySnapshot>(() => ({
    streamId: streamIdRef.current,
    revision: 0,
    observedAt: new Date().toISOString(),
    rows: [],
    connection: "live",
  }));
  const [summary, setSummary] = useState<ActivitySummary>(() => summarizeRows([]));

  const connected = useMemo(() => {
    if (hosts.length === 0) return true;
    if (input.hostId.length === 0) return hosts.some((host) => host.status === "online");
    const host = hosts.find((entry) => entry.serverId === input.hostId);
    return host === undefined ? true : host.status === "online";
  }, [hosts, input.hostId]);

  const sourceFor = useCallback(
    (agentId: string, hostId: string): ActivityTimelineSource | null => {
      if (hostId.length === 0) return null;
      const ref = refsRef.current.get(agentId);
      if (!ref || ref.hostId !== hostId) return null;
      let handle;
      try {
        handle = paseo.agents.ref(ref);
      } catch {
        return null;
      }
      if (handle.address.serverId !== hostId) return null;
      return {
        subscribe(handler: (event: PaseoAgentTimelineEvent) => void) {
          const subscription = handle.timeline.subscribe(handler);
          const wrapped: TimelineSubscriptionHandle = {
            ready: subscription.ready,
            release: () => subscription.release(),
          };
          return wrapped;
        },
        refetch(options) {
          return handle.timeline.refetch(options) as Promise<TimelineRefetchResult>;
        },
      };
    },
    [paseo],
  );

  const refresh = useCallback(() => {
    const entry = entryRef.current;
    const sessions = entry === null ? [] : entry.tracker.getSessions();
    const nextRevision = revisionRef.current + 1;
    revisionRef.current = nextRevision;
    const next = buildSnapshot(sessions, connected);
    setSnapshot({
      streamId: streamIdRef.current,
      revision: nextRevision,
      observedAt: new Date().toISOString(),
      ...next,
    });
    setSummary(summarizeRows(next.rows));
  }, [connected]);

  const key = JSON.stringify([hostId, leadAgentId]);
  const [snapshotKey, setSnapshotKey] = useState(key);
  useEffect(() => {
    setSnapshotKey(key);
    const entry = acquireActivityTracker(key, sourceFor);
    entry.listeners.add(refresh);
    entryRef.current = entry;
    refresh();
    return () => {
      entry.listeners.delete(refresh);
      releaseActivityTracker(key, entry, sourceFor);
      if (entryRef.current === entry) entryRef.current = null;
    };
  }, [key, refresh, sourceFor]);

  useEffect(() => {
    entryRef.current?.tracker.update({ agents: sidekicks.map(toTrackerAgent), connected });
  }, [key, connected, sidekicks, sourceFor]);

  if (snapshotKey !== key || snapshot.rows.some(row => !refs.has(row.sessionRef))) {
    return { snapshot: { ...snapshot, rows: [] }, summary: summarizeRows([]) };
  }

  return { snapshot, summary };
}
