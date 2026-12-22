import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PaseoAgentTimelineEvent } from "@getpaseo/client";
import { useAgents, useHosts, usePaseo } from "@getpaseo/plugin/client";
import {
  isLeadEnabledForFusion,
  safeModelLabel,
  selectFusionSidekicks,
  shortTicketRef,
  sortRows,
  summarizeRows,
  type ActivityRow,
  type ActivitySnapshot,
  type ActivitySummary,
  type FusionAgentLike,
} from "./model.ts";
import type { RouterCollaborationMode, RouterRole } from "../../shared/settings.ts";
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
  defaultMode: RouterCollaborationMode;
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

interface RawAgentSnapshot {
  id: string;
  parentAgentId?: string | null;
  hostId?: string;
  workspaceId?: string;
  model: string | null;
  createdAt: string;
  updatedAt: string;
  status: string;
  title: string | null;
  labels?: Record<string, string>;
  metadata?: Record<string, unknown>;
  requiresAttention?: boolean;
  attentionReason?: "finished" | "error" | "permission" | null;
  archivedAt?: string | null;
  pendingPermissions?: readonly unknown[];
}

interface AgentSnapshotSource {
  list(options: { subscribe: {} }): Promise<{
    entries: readonly { agent: RawAgentSnapshot }[];
    subscription: { release(): Promise<void> };
  }>;
  subscribe(handler: (update: {
    kind: "upsert" | "remove";
    agent?: RawAgentSnapshot;
    agentId?: string;
  }) => void): () => void;
}

function toFusionAgent(agent: RawAgentSnapshot, hostId: string): FusionAgentLike {
  return {
    id: agent.id,
    parentAgentId: agent.parentAgentId ?? null,
    createdAt: agent.createdAt,
    status: agent.status,
    model: agent.model,
    labels: agent.labels ?? {},
    metadata: agent.metadata ?? {},
    lastActivityAt: agent.updatedAt,
    requiresAttention: agent.requiresAttention ?? false,
    attentionReason: agent.attentionReason ?? null,
    archivedAt: agent.archivedAt ?? null,
  };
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
  const allRefs = useAgents(
    input.leadAgentId === null
      ? { where: () => false }
      : {
          hosts: [input.hostId],
          where: (agent) =>
            agent.hostId === input.hostId && agent.parentAgentId === input.leadAgentId,
        },
  );
  const streamIdRef = useRef(`client-${Math.random().toString(36).slice(2, 10)}`);
  const revisionRef = useRef(0);
  const entryRef = useRef<ActivityRegistryEntry | null>(null);
  const [rawAgents, setRawAgents] = useState<readonly RawAgentSnapshot[]>([]);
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

  useEffect(() => {
    const source = paseo.agents as unknown as AgentSnapshotSource;
    let cancelled = false;
    let subscription: { release(): Promise<void> } | undefined;
    const entries = new Map<string, RawAgentSnapshot>();
    const publish = (): void => {
      if (!cancelled) setRawAgents([...entries.values()]);
    };
    void source
      .list({ subscribe: {} })
      .then((result) => {
        if (cancelled) {
          void result.subscription.release().catch(() => undefined);
          return;
        }
        subscription = result.subscription;
        for (const entry of result.entries) {
          entries.set(entry.agent.id, entry.agent);
        }
        publish();
      })
      .catch(() => {
        if (!cancelled) setRawAgents([]);
      });
    const unsubscribe = source.subscribe((update) => {
      if (update.kind === "upsert" && update.agent !== undefined) {
        entries.set(update.agent.id, update.agent);
        publish();
      } else if (update.kind === "remove" && update.agentId !== undefined) {
        entries.delete(update.agentId);
        publish();
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
      if (subscription !== undefined) {
        void subscription.release().catch(() => undefined);
      }
    };
  }, [paseo]);

  const directChildIds = useMemo(
    () => new Set(allRefs.map((ref) => ref.id)),
    [allRefs],
  );
  const agents = useMemo<readonly FusionAgentLike[]>(() => {
    if (input.leadAgentId === null || input.hostId.length === 0) return [];
    const result: FusionAgentLike[] = [];
    for (const rawAgent of rawAgents) {
      if (!directChildIds.has(rawAgent.id)) continue;
      result.push(toFusionAgent(rawAgent, input.hostId));
    }
    return result;
  }, [directChildIds, input.hostId, input.leadAgentId, rawAgents]);

  const sidekicks = useMemo<readonly ResolvedSidekick[]>(() => {
    if (input.leadAgentId === null) return [];
    if (!isLeadEnabledForFusion(input.leadAgentId, agents, input.defaultMode)) return [];
    return selectFusionSidekicks(input.leadAgentId, agents).map((entry) =>
      toResolvedSidekick(entry, input.hostId),
    );
  }, [agents, input.defaultMode, input.hostId, input.leadAgentId]);

  const sourceFor = useCallback(
    (agentId: string, hostId: string): ActivityTimelineSource | null => {
      if (hostId.length === 0) return null;
      const handle = paseo.agents.ref(agentId);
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

  const sidekickKey = sidekicks
    .map((sidekick) => `${sidekick.hostId}:${sidekick.agentId}`)
    .sort()
    .join("|");

  useEffect(() => {
    if (input.leadAgentId === null || input.hostId.length === 0 || sidekickKey.length === 0) {
      refresh();
      return;
    }
    const key = JSON.stringify([input.hostId, input.leadAgentId]);
    const entry = acquireActivityTracker(key, sourceFor);
    entry.listeners.add(refresh);
    entryRef.current = entry;
    entry.tracker.update({ agents: sidekicks.map(toTrackerAgent), connected });
    refresh();
    return () => {
      entry.listeners.delete(refresh);
      releaseActivityTracker(key, entry);
      if (entryRef.current === entry) entryRef.current = null;
    };
  }, [connected, input.hostId, input.leadAgentId, refresh, sidekickKey, sidekicks, sourceFor]);

  return { snapshot, summary };
}
