import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PaseoAgentTimelineEvent } from "@getpaseo/client";
import { useAgent, useAgents, useHosts, usePaseo } from "@getpaseo/plugin/client";
import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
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
} from "./model.ts";
import type { RouterCollaborationMode, RouterRole } from "../../shared/settings.ts";
import {
  createActivityTracker,
  type ActivityTimelineSource,
  type ActivityTracker,
  type SessionActivityView,
  type TimelineRefetchResult,
  type TimelineSubscriptionHandle,
} from "./tracker.ts";

export interface UseActivitySnapshotInput {
  defaultMode: RouterCollaborationMode;
  leadAgentId: string | null;
  hostId: string;
}

export interface ActivitySnapshotState {
  snapshot: ActivitySnapshot;
  summary: ActivitySummary;
}

interface TimelineAgentHandle {
  readonly timeline: {
    subscribe(handler: (event: PaseoAgentTimelineEvent) => void): {
      readonly ready: Promise<void>;
      release(): Promise<void>;
    };
    refetch(options?: {
      direction?: "tail";
      limit?: number;
      wholeTurns?: boolean;
      projection?: "projected";
    }): Promise<TimelineRefetchResult>;
  };
}

interface RawAgentSnapshot {
  id: string;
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

interface ResolvedSidekick {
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

function toFusionAgent(
  agent: RawAgentSnapshot,
  parentAgentId: string,
  hostId: string,
): PluginAgentSnapshot & {
  lastActivityAt: string;
  pendingPermissionCount: number;
  archivedAt: string | null;
} {
  const labels = agent.labels ?? {};
  const metadata = agent.metadata ?? {};
  return {
    ref: { kind: "agent", key: JSON.stringify([hostId, agent.id]), hostId, id: agent.id },
    hostId,
    workspace: {
      kind: "workspace",
      key: JSON.stringify([hostId, agent.workspaceId ?? ""]),
      hostId,
      id: agent.workspaceId ?? "",
    },
    parentAgent: null,
    id: agent.id,
    workspaceId: agent.workspaceId ?? "",
    provider: "",
    status: agent.status as PluginAgentSnapshot["status"],
    backgroundWork: { count: 0 },
    background: false,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    lastActivityAt: agent.updatedAt,
    title: agent.title,
    cwd: "",
    model: agent.model,
    currentModeId: null,
    thinkingOptionId: null,
    requiresAttention: agent.requiresAttention ?? false,
    attentionReason: agent.attentionReason ?? null,
    parentAgentId,
    labels,
    metadata: metadata as Record<string, JsonValue>,
    pendingPermissionCount: agent.pendingPermissions?.length ?? 0,
    archivedAt: agent.archivedAt ?? null,
  };
}

function toResolvedSidekick(
  entry: ReturnType<typeof selectFusionSidekicks>[number],
): ResolvedSidekick {
  const agent = entry.agent as ReturnType<typeof toFusionAgent>;
  return {
    agentId: agent.id,
    ticketId: entry.ticketId,
    role: entry.role,
    model: agent.model,
    createdAt: agent.createdAt,
    status: agent.status,
    attentionReason: agent.attentionReason ?? null,
    lastActivityAt: agent.lastActivityAt,
    pendingPermissions:
      agent.pendingPermissionCount > 0
        ? agent.pendingPermissionCount
        : agent.attentionReason === "permission"
          ? 1
          : 0,
  };
}

function buildSnapshot(
  sessions: readonly SessionActivityView[],
  connected: boolean,
): Pick<ActivitySnapshot, "rows" | "connection"> {
  const rows: ActivityRow[] = sortRows(
    sessions.map((session) => ({
      ticketRef: session.ticketId,
      ticketShort: shortTicketRef(session.ticketId),
      sessionRef: session.agentId,
      sessionGeneration: session.agentId,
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

export function useActivitySnapshot(input: UseActivitySnapshotInput): ActivitySnapshotState {
  const hosts = useHosts();
  const paseo = usePaseo();
  const leadAgent = useAgent(input.leadAgentId ?? "");
  const directChildRefs = useAgents(
    input.leadAgentId === null
      ? { where: () => false }
      : { where: (agent) => agent.parentAgentId === input.leadAgentId },
  );
  const streamIdRef = useRef(`client-${Math.random().toString(36).slice(2, 10)}`);
  const revisionRef = useRef(0);
  const trackerRef = useRef<ActivityTracker | null>(null);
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
    () => new Set(directChildRefs.map((ref) => ref.id)),
    [directChildRefs],
  );
  const agents = useMemo<readonly PluginAgentSnapshot[]>(() => {
    const result: PluginAgentSnapshot[] = [];
    if (leadAgent !== null) result.push(leadAgent);
    if (input.leadAgentId === null) return result;
    for (const rawAgent of rawAgents) {
      if (!directChildIds.has(rawAgent.id)) continue;
      result.push(toFusionAgent(rawAgent, input.leadAgentId, input.hostId));
    }
    return result;
  }, [directChildIds, input.hostId, input.leadAgentId, leadAgent, rawAgents]);

  const sidekicks = useMemo<readonly ResolvedSidekick[]>(() => {
    if (input.leadAgentId === null) return [];
    if (!isLeadEnabledForFusion(input.leadAgentId, agents, input.defaultMode)) return [];
    return selectFusionSidekicks(input.leadAgentId, agents).map(toResolvedSidekick);
  }, [agents, input.defaultMode, input.leadAgentId]);

  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const refresh = useCallback(() => {
    const tracker = trackerRef.current;
    const nextRevision = revisionRef.current + 1;
    revisionRef.current = nextRevision;
    const sessions = tracker === null ? [] : tracker.getSessions();
    const next = buildSnapshot(sessions, connectedRef.current);
    setSnapshot({
      streamId: streamIdRef.current,
      revision: nextRevision,
      observedAt: new Date().toISOString(),
      ...next,
    });
    setSummary(summarizeRows(next.rows));
  }, []);

  const sourceFor = useCallback(
    (agentId: string): ActivityTimelineSource => {
      const handle = paseo.agents.ref(agentId) as unknown as TimelineAgentHandle;
      return {
        subscribe(handler) {
          const subscription = handle.timeline.subscribe(handler);
          const wrapped: TimelineSubscriptionHandle = {
            ready: subscription.ready,
            release: () => subscription.release(),
          };
          return wrapped;
        },
        refetch(options) {
          return handle.timeline.refetch(options);
        },
      };
    },
    [paseo],
  );

  const sidekickKey = sidekicks
    .map((sidekick) => sidekick.agentId)
    .sort()
    .join("|");

  useEffect(() => {
    trackerRef.current?.dispose();
    trackerRef.current = null;
    if (sidekickKey.length === 0) {
      refresh();
      return;
    }
    const tracker = createActivityTracker({ sourceFor, onChange: refresh });
    trackerRef.current = tracker;
    tracker.update({ agents: sidekicks.map(toTrackerAgent), connected: connectedRef.current });
    return () => {
      tracker.dispose();
      if (trackerRef.current === tracker) trackerRef.current = null;
    };
  }, [refresh, sidekickKey, sourceFor]);

  useEffect(() => {
    const tracker = trackerRef.current;
    if (tracker === null) return;
    tracker.update({ agents: sidekicks.map(toTrackerAgent), connected });
  }, [connected, sidekicks]);

  return { snapshot, summary };
}

function toTrackerAgent(sidekick: ResolvedSidekick) {
  return {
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
