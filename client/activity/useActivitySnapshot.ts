import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PaseoAgentTimelineEvent } from "@getpaseo/client";
import { useAgents, useHosts, usePaseo, useTranslation, useWorkspaces } from "@getpaseo/plugin/client";
import { resolveAppLocale, type AppLocale } from "../../shared/locale.ts";
import { fusionMessages } from "../i18n/messages";
import {
  formatModelLabel,
  groupRowsByTicket,
  isDelegatedSidekick,
  selectDelegatedSidekicks,
  sortRows,
  summarizeOtherLeads,
  summarizeRows,
  type ActivityRow,
  type ActivitySnapshot,
  type ActivitySummary,
  type DelegatedAgentLike,
  type OtherLeadSummary,
  type TicketGroup,
  type WorkspaceSummary,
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
  groups: readonly TicketGroup[];
}

interface ResolvedSidekick {
  hostId: string;
  agentId: string;
  ticketId: string;
  title: string | null;
  role: RouterRole;
  model: string | null;
  thinkingOptionId: string | null;
  workspaceId: string | null;
  createdAt: string;
  status: string;
  attentionReason: "finished" | "error" | "permission" | null | undefined;
  lastActivityAt: string;
  pendingPermissions: number;
}

function toResolvedSidekick(
  entry: ReturnType<typeof selectDelegatedSidekicks>[number],
  hostId: string,
): ResolvedSidekick {
  const agent = entry.agent;
  return {
    hostId,
    agentId: agent.id,
    ticketId: entry.ticketId,
    title: agent.title ?? null,
    role: entry.role,
    model: agent.model,
    thinkingOptionId: agent.thinkingOptionId ?? null,
    workspaceId: agent.workspaceId ?? null,
    createdAt: agent.createdAt,
    status: agent.status,
    attentionReason: agent.attentionReason ?? null,
    lastActivityAt: agent.lastActivityAt,
    pendingPermissions: agent.attentionReason === "permission" ? 1 : 0,
  };
}

function buildSnapshot(
  sessions: readonly SessionActivityView[],
  workspacesById: ReadonlyMap<string, WorkspaceSummary>,
  connected: boolean,
): Pick<ActivitySnapshot, "rows" | "connection"> {
  const rows: ActivityRow[] = sortRows(
    sessions.map((session) => ({
      hostId: session.hostId,
      ticketRef: session.ticketId,
      sessionRef: session.agentId,
      sessionGeneration: `${session.hostId}:${session.startedAt}`,
      title: session.title,
      role: session.role,
      modelLabel: session.modelLabel,
      thinkingOptionId: session.thinkingOptionId,
      workspaceId: session.workspaceId,
      workspace:
        session.workspaceId !== null ? workspacesById.get(session.workspaceId) ?? null : null,
      startedAt: session.startedAt,
      lastActivityAt: session.lastActivityAt,
      runState: session.runState,
      observation: session.observation,
      granularity: session.granularity,
      pendingPermissions: session.pendingPermissions,
      pendingDecisions: 0,
      counts: session.counts,
      recent: session.recent,
      ...(session.latestMessage !== undefined ? { latestMessage: session.latestMessage } : {}),
      ...(session.lastError !== undefined ? { lastError: session.lastError } : {}),
    })),
  );
  return { rows, connection: connected ? "live" : "interrupted" };
}

function toTrackerAgent(sidekick: ResolvedSidekick, locale: AppLocale) {
  return {
    hostId: sidekick.hostId,
    agentId: sidekick.agentId,
    ticketId: sidekick.ticketId,
    title: sidekick.title,
    role: sidekick.role,
    modelLabel: formatModelLabel(sidekick.model, locale),
    thinkingOptionId: sidekick.thinkingOptionId,
    workspaceId: sidekick.workspaceId,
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
  const { locale } = useTranslation(fusionMessages);
  const appLocale = resolveAppLocale(locale);
  const { hostId, leadAgentId } = input;
  // useAgents 只返回引用；按投影字段分组，让标题、状态、模型等变更都能触发更新。
  const agentGroups = useAgents({
    hosts: [hostId],
    where: (agent) =>
      Boolean(hostId && leadAgentId) &&
      agent.hostId === hostId &&
      agent.parentAgentId === leadAgentId,
    groupBy: (agent) => {
      if (!leadAgentId) return [];
      const child = selectDelegatedSidekicks(leadAgentId, [agent])[0];
      return child ? JSON.stringify(toResolvedSidekick(child, hostId)) : [];
    },
  });
  const sidekicks = useMemo(
    () => agentGroups.map(({ key }) => JSON.parse(key) as ResolvedSidekick),
    [agentGroups],
  );
  const refs = useMemo(
    () => new Map(agentGroups.flatMap((group) => group.items.map((ref) => [ref.id, ref] as const))),
    [agentGroups],
  );
  const refsRef = useRef(refs);
  useEffect(() => {
    refsRef.current = refs;
  }, [refs]);

  const workspaceIds = useMemo(() => {
    const ids = new Set<string>();
    for (const sidekick of sidekicks) {
      if (sidekick.workspaceId !== null) ids.add(sidekick.workspaceId);
    }
    return ids;
  }, [sidekicks]);

  const workspaceGroups = useWorkspaces({
    hosts: [hostId],
    where: (ws) => Boolean(hostId) && ws.hostId === hostId && workspaceIds.has(ws.id),
    groupBy: (ws) => {
      const summary: WorkspaceSummary = {
        id: ws.id,
        name: ws.name,
        kind: ws.kind,
        branch: ws.branch,
        diffStat: ws.diffStat,
      };
      return JSON.stringify(summary);
    },
  });
  const workspacesById = useMemo(() => {
    const map = new Map<string, WorkspaceSummary>();
    for (const group of workspaceGroups) {
      const parsed = JSON.parse(group.key) as WorkspaceSummary;
      map.set(parsed.id, parsed);
    }
    return map;
  }, [workspaceGroups]);
  const workspacesRef = useRef(workspacesById);
  useEffect(() => {
    workspacesRef.current = workspacesById;
  }, [workspacesById]);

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

  const connected = useMemo(() => {
    if (hosts.length === 0) return true;
    if (input.hostId.length === 0) return hosts.some((host) => host.status === "online");
    const host = hosts.find((entry) => entry.serverId === input.hostId);
    return host === undefined ? true : host.status === "online";
  }, [hosts, input.hostId]);

  const sourceFor = useCallback(
    (agentId: string, targetHostId: string): ActivityTimelineSource | null => {
      if (targetHostId.length === 0) return null;
      const ref = refsRef.current.get(agentId);
      if (!ref || ref.hostId !== targetHostId) return null;
      let handle;
      try {
        handle = paseo.agents.ref(ref);
      } catch {
        return null;
      }
      if (handle.address.serverId !== targetHostId) return null;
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
    const next = buildSnapshot(sessions, workspacesRef.current, connected);
    setSnapshot({
      streamId: streamIdRef.current,
      revision: nextRevision,
      observedAt: new Date().toISOString(),
      ...next,
    });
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
    entryRef.current?.tracker.update({
      agents: sidekicks.map((sidekick) => toTrackerAgent(sidekick, appLocale)),
      connected,
    });
  }, [appLocale, key, connected, sidekicks, sourceFor]);

  useEffect(() => {
    refresh();
  }, [workspacesById, refresh]);

  const visibleSnapshot = useMemo(() => {
    if (snapshotKey !== key || snapshot.rows.some((row) => !refs.has(row.sessionRef))) {
      return { ...snapshot, rows: [] as readonly ActivityRow[] };
    }
    return snapshot;
  }, [key, refs, snapshot, snapshotKey]);

  const summary = useMemo(() => summarizeRows(visibleSnapshot.rows), [visibleSnapshot.rows]);
  const groups = useMemo(() => groupRowsByTicket(visibleSnapshot.rows), [visibleSnapshot.rows]);

  return { snapshot: visibleSnapshot, summary, groups };
}

type WorkspaceLeadProjection =
  | {
      kind: "lead";
      id: string;
      title: string | null;
      lastActivityAt: string;
    }
  | {
      kind: "sidekick";
      agent: DelegatedAgentLike;
    };

export function useWorkspaceOtherLeads(input: {
  hostId: string;
  workspaceId: string;
  activeLeadAgentId: string | null;
}): readonly OtherLeadSummary[] {
  const { hostId, workspaceId, activeLeadAgentId } = input;
  const { locale } = useTranslation(fusionMessages);
  const appLocale = resolveAppLocale(locale);
  // 仅从客户端快照投影其他主会话的计数，折叠时不建立任何时间线订阅。
  const groups = useAgents({
    hosts: [hostId],
    where: (agent) =>
      Boolean(hostId && workspaceId) &&
      agent.hostId === hostId &&
      (agent.workspaceId === workspaceId || isDelegatedSidekick(agent)),
    groupBy: (agent) => {
      if (isDelegatedSidekick(agent)) {
        const entry: WorkspaceLeadProjection = {
          kind: "sidekick",
          agent: {
            id: agent.id,
            parentAgentId: agent.parentAgentId,
            workspaceId: agent.workspaceId,
            title: agent.title,
            createdAt: agent.createdAt,
            status: agent.status,
            model: agent.model,
            thinkingOptionId: agent.thinkingOptionId,
            labels: agent.labels,
            metadata: agent.metadata,
            lastActivityAt: agent.lastActivityAt,
            attentionReason: agent.attentionReason,
          },
        };
        return JSON.stringify(entry);
      }
      if (agent.workspaceId !== workspaceId) return [];
      const entry: WorkspaceLeadProjection = {
        kind: "lead",
        id: agent.id,
        title: agent.title,
        lastActivityAt: agent.lastActivityAt,
      };
      return JSON.stringify(entry);
    },
  });

  return useMemo(() => {
    const workspaceLeads: { id: string; title: string | null; lastActivityAt: string }[] = [];
    const sidekicks: DelegatedAgentLike[] = [];
    for (const group of groups) {
      const parsed = JSON.parse(group.key) as WorkspaceLeadProjection;
      if (parsed.kind === "lead") workspaceLeads.push(parsed);
      else sidekicks.push(parsed.agent);
    }
    return summarizeOtherLeads({
      workspaceLeads,
      sidekicks,
      excludeLeadAgentId: activeLeadAgentId,
      locale: appLocale,
    });
  }, [activeLeadAgentId, appLocale, groups]);
}
