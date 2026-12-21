import type { PaseoAgentStream, PaseoAgentTimelineEvent } from "@getpaseo/client";
import {
  classifyToolCall,
  mapToolStatus,
  sanitizeActivity,
  type Activity,
  type ActivityCategory,
  type ActivityOutcome,
  type ActivityRunState,
  type ObservationGranularity,
  type ObservationState,
} from "./model.ts";
import type { RouterRole } from "../../shared/settings.ts";

type TimelineItem = Extract<PaseoAgentStream["event"], { type: "timeline" }>["item"];
type RewindEvent = Extract<PaseoAgentTimelineEvent, { event: { type: "rewind" } }>;

function isRewindEvent(event: PaseoAgentTimelineEvent): event is RewindEvent {
  return "event" in event && event.event.type === "rewind";
}

export const ACTIVITY_WINDOW_MS = 500;
export const ACTIVITY_MAX_PER_SESSION = 30;
export const ACTIVITY_TAIL_LIMIT = 30;
export const ACTIVITY_RECENT_LIMIT = 8;

export interface TimelineRefetchEntry {
  item: TimelineItem;
  turnId?: string;
  timestamp: string;
  seqStart: number;
  seqEnd: number;
}

export interface TimelineRefetchResult {
  epoch: string;
  gap: boolean;
  reset: boolean;
  staleCursor: boolean;
  entries: readonly TimelineRefetchEntry[];
  retirements?: readonly { seq: number; retireFromSeq: number }[];
}

export interface TimelineSubscriptionHandle {
  readonly ready: Promise<void>;
  release(): Promise<void>;
}

export interface ActivityTimelineSource {
  subscribe(handler: (event: PaseoAgentTimelineEvent) => void): TimelineSubscriptionHandle;
  refetch(options?: {
    direction?: "tail";
    limit?: number;
    wholeTurns?: boolean;
    projection?: "projected";
  }): Promise<TimelineRefetchResult>;
}

export interface ActivityTrackerAgent {
  agentId: string;
  ticketId: string;
  role: RouterRole;
  modelLabel: string;
  startedAt: string;
  agentStatus: string;
  pendingPermissions: number;
  attentionReason: "finished" | "error" | "permission" | null | undefined;
  lastActivityAt: string;
}

export interface ActivityTrackerInput {
  agents: readonly ActivityTrackerAgent[];
  connected: boolean;
}

export interface SessionActivityView {
  agentId: string;
  ticketId: string;
  role: RouterRole;
  modelLabel: string;
  startedAt: string;
  lastActivityAt: string;
  runState: ActivityRunState;
  observation: ObservationState;
  granularity: ObservationGranularity;
  pendingPermissions: number;
  recent: readonly Activity[];
  historyIncomplete: boolean;
}

interface TrackedActivity extends Activity {
  turnId?: string;
  seqStart: number;
  seqEnd: number;
}

interface TurnState {
  turnId: string;
  runState: ActivityRunState;
  terminal: boolean;
  updatedAt: string;
}

interface SessionState {
  agentId: string;
  ticketId: string;
  role: RouterRole;
  modelLabel: string;
  startedAt: string;
  lastActivityAt: string;
  agentStatus: string;
  pendingPermissions: number;
  attentionReason: "finished" | "error" | "permission" | null | undefined;
  subscription?: TimelineSubscriptionHandle;
  subscriptionFailed: boolean;
  ready: boolean;
  epoch?: string;
  historyIncomplete: boolean;
  generation: number;
  activities: TrackedActivity[];
  currentTurn: TurnState | undefined;
  retiredBeforeSeq: number;
  connected: boolean;
}

function timelineItemKey(
  item: TimelineItem,
  turnId: string | undefined,
  seqStart: number,
  seqEnd: number,
): string {
  if (item.type === "tool_call") return `call:${turnId ?? "no-turn"}:${item.callId}`;
  return `item:${turnId ?? "no-turn"}:${seqStart}:${seqEnd}`;
}

function categoryForItem(item: TimelineItem): ActivityCategory | undefined {
  if (item.type !== "tool_call") return undefined;
  const detailType =
    typeof item.detail === "object" && item.detail !== null
      ? (item.detail as { type?: string }).type
      : undefined;
  return classifyToolCall(item.name, detailType);
}

function outcomeForItem(item: TimelineItem): ActivityOutcome | undefined {
  if (item.type !== "tool_call") return undefined;
  return mapToolStatus(item.status);
}

function boundedActivities(activities: readonly TrackedActivity[]): TrackedActivity[] {
  if (activities.length <= ACTIVITY_MAX_PER_SESSION) return [...activities];
  return [...activities]
    .sort((left, right) => left.at.localeCompare(right.at) || left.seqStart - right.seqStart)
    .slice(activities.length - ACTIVITY_MAX_PER_SESSION);
}

export interface ActivityTrackerOptions {
  now?: () => number;
  onChange?: (sessions: readonly SessionActivityView[]) => void;
  windowMs?: number;
  sourceFor: (agentId: string) => ActivityTimelineSource;
}

export interface ActivityTracker {
  update(input: ActivityTrackerInput): void;
  getSessions(): SessionActivityView[];
  dispose(): void;
}

export function createActivityTracker(options: ActivityTrackerOptions): ActivityTracker {
  const now = options.now ?? (() => Date.now());
  const windowMs = options.windowMs ?? ACTIVITY_WINDOW_MS;
  const sessions = new Map<string, SessionState>();
  let disposed = false;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  let connected = false;

  const notify = (): void => {
    if (disposed || options.onChange === undefined) return;
    options.onChange(projectSessions());
  };

  const markDirty = (): void => {
    dirty = true;
    if (flushTimer !== undefined) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      if (!dirty) return;
      dirty = false;
      notify();
    }, windowMs);
  };

  const notifyImmediately = (): void => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    dirty = false;
    notify();
  };

  const releaseSession = (session: SessionState): void => {
    session.generation += 1;
    const subscription = session.subscription;
    session.subscription = undefined;
    if (subscription !== undefined) {
      void subscription.release().catch(() => undefined);
    }
  };

  const projectSessions = (): SessionActivityView[] => {
    return [...sessions.values()].map((session) => {
      const recent = [...session.activities]
        .sort((left, right) => right.at.localeCompare(left.at) || right.seqStart - left.seqStart)
        .slice(0, ACTIVITY_RECENT_LIMIT)
        .map((activity) => sanitizeActivity(activity));
      return {
        agentId: session.agentId,
        ticketId: session.ticketId,
        role: session.role,
        modelLabel: session.modelLabel,
        startedAt: session.startedAt,
        lastActivityAt: session.lastActivityAt,
        runState: resolveSessionRunState(session),
        observation: resolveSessionObservation(session),
        granularity: session.subscriptionFailed || !session.ready ? "snapshot" : "timeline",
        pendingPermissions: session.pendingPermissions,
        recent,
        historyIncomplete: session.historyIncomplete,
      };
    });
  };

  const upsertActivity = (
    session: SessionState,
    input: {
      key: string;
      category: ActivityCategory;
      at: string;
      outcome: ActivityOutcome;
      turnId?: string;
      seqStart: number;
      seqEnd: number;
    },
  ): void => {
    if (input.seqStart < session.retiredBeforeSeq) return;
    const existingIndex = session.activities.findIndex((activity) => activity.key === input.key);
    const existing = existingIndex >= 0 ? session.activities[existingIndex] : undefined;
    if (existing !== undefined) {
      const outcome =
        existing.outcome === "succeeded" || existing.outcome === "failed"
          ? existing.outcome
          : input.outcome;
      session.activities[existingIndex] = {
        ...existing,
        at: input.at,
        outcome,
        seqStart: Math.min(existing.seqStart, input.seqStart),
        seqEnd: Math.max(existing.seqEnd, input.seqEnd),
        ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      };
      return;
    }
    session.activities.push({
      key: input.key,
      category: input.category,
      at: input.at,
      outcome: input.outcome,
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      seqStart: input.seqStart,
      seqEnd: input.seqEnd,
    });
    session.activities = boundedActivities(session.activities);
  };

  const applyTimelineItem = (
    session: SessionState,
    item: TimelineItem,
    turnId: string | undefined,
    timestamp: string,
    seqStart: number,
    seqEnd: number,
  ): boolean => {
    const category = categoryForItem(item);
    if (category === undefined) return false;
    upsertActivity(session, {
      key: timelineItemKey(item, turnId, seqStart, seqEnd),
      category,
      at: timestamp,
      outcome: outcomeForItem(item) ?? "unknown",
      ...(turnId !== undefined ? { turnId } : {}),
      seqStart,
      seqEnd,
    });
    session.lastActivityAt =
      session.lastActivityAt > timestamp ? session.lastActivityAt : timestamp;
    return true;
  };

  const setTurnState = (
    session: SessionState,
    turnId: string | undefined,
    runState: ActivityRunState,
    terminal: boolean,
    timestamp: string,
  ): void => {
    const key = turnId ?? "current";
    if (terminal && session.currentTurn !== undefined && session.currentTurn.turnId !== key) {
      // 迟到事件不能恢复已被新回合替换的旧回合终态。
      return;
    }
    session.currentTurn = { turnId: key, runState, terminal, updatedAt: timestamp };
    session.lastActivityAt =
      session.lastActivityAt > timestamp ? session.lastActivityAt : timestamp;
  };

  const applyRefetch = (session: SessionState, result: TimelineRefetchResult): void => {
    const epochChanged = session.epoch !== undefined && session.epoch !== result.epoch;
    const replaceWindow = result.reset || result.gap || result.staleCursor || epochChanged;
    if (replaceWindow) {
      session.activities = [];
      session.historyIncomplete = true;
    }
    session.epoch = result.epoch;
    if (result.gap) session.historyIncomplete = true;
    for (const retirement of result.retirements ?? []) {
      session.retiredBeforeSeq = Math.max(session.retiredBeforeSeq, retirement.retireFromSeq);
      session.activities = session.activities.filter(
        (activity) =>
          !(activity.seqStart >= retirement.retireFromSeq && activity.seqStart < retirement.seq),
      );
    }
    let changed = replaceWindow;
    for (const entry of result.entries) {
      const applied = applyTimelineItem(
        session,
        entry.item,
        entry.turnId,
        entry.timestamp,
        entry.seqStart,
        entry.seqEnd,
      );
      if (applied) changed = true;
    }
    if (changed) markDirty();
  };

  const requestTailRead = (session: SessionState): void => {
    const generation = session.generation;
    void options
      .sourceFor(session.agentId)
      .refetch({
        direction: "tail",
        limit: ACTIVITY_TAIL_LIMIT,
        wholeTurns: true,
        projection: "projected",
      })
      .then((result) => {
        if (disposed || session.generation !== generation) return;
        applyRefetch(session, result);
        notifyImmediately();
      })
      .catch(() => {
        if (disposed || session.generation !== generation) return;
        session.subscriptionFailed = true;
        session.historyIncomplete = true;
        notifyImmediately();
      });
  };

  const handleTimelineEvent = (session: SessionState, event: PaseoAgentTimelineEvent): void => {
    if (disposed || session.generation === 0) return;
    if ("event" in event && event.event.type === "subscription_restored") {
      requestTailRead(session);
      return;
    }
    if ("event" in event && event.event.type === "replacement") {
      session.epoch = event.event.epoch;
      session.activities = [];
      session.historyIncomplete = true;
      session.retiredBeforeSeq = 0;
      requestTailRead(session);
      return;
    }
    if (isRewindEvent(event)) {
      const rewind = event.event;
      session.retiredBeforeSeq = Math.max(session.retiredBeforeSeq, rewind.retireFromSeq);
      session.activities = session.activities.filter(
        (activity) =>
          !(activity.seqStart >= rewind.retireFromSeq && activity.seqStart < rewind.seq),
      );
      markDirty();
      return;
    }
    if ("event" in event && event.event.type === "error") {
      session.subscriptionFailed = true;
      session.historyIncomplete = true;
      notifyImmediately();
      return;
    }
    const stream = event as PaseoAgentStream;
    const timestamp =
      typeof stream.timestamp === "string" && stream.timestamp.length > 0
        ? stream.timestamp
        : new Date(now()).toISOString();
    const seq = typeof stream.seq === "number" ? stream.seq : 0;
    const turnId =
      "turnId" in stream.event && typeof stream.event.turnId === "string"
        ? stream.event.turnId
        : undefined;
    switch (stream.event.type) {
      case "turn_started":
        setTurnState(session, turnId, "running", false, timestamp);
        session.pendingPermissions = 0;
        markDirty();
        return;
      case "turn_completed":
        setTurnState(session, turnId, "ended", true, timestamp);
        session.pendingPermissions = 0;
        notifyImmediately();
        return;
      case "turn_failed":
        setTurnState(session, turnId, "failed", true, timestamp);
        session.pendingPermissions = 0;
        notifyImmediately();
        return;
      case "turn_canceled":
        setTurnState(session, turnId, "ended", true, timestamp);
        session.pendingPermissions = 0;
        notifyImmediately();
        return;
      case "permission_requested":
        session.pendingPermissions = Math.max(session.pendingPermissions, 1);
        notifyImmediately();
        return;
      case "permission_resolved":
        session.pendingPermissions = Math.max(0, session.pendingPermissions - 1);
        notifyImmediately();
        return;
      case "timeline":
        applyTimelineItem(session, stream.event.item, turnId, timestamp, seq, seq);
        markDirty();
        return;
      default:
        return;
    }
  };

  const ensureSubscription = (session: SessionState): void => {
    if (!connected || session.subscription !== undefined || session.subscriptionFailed) return;
    session.generation += 1;
    const generation = session.generation;
    try {
      const subscription = options.sourceFor(session.agentId).subscribe((event) => {
        if (session.generation !== generation) return;
        handleTimelineEvent(session, event);
      });
      session.subscription = subscription;
      void subscription.ready
        .then(() => {
          if (disposed || session.generation !== generation) return;
          session.ready = true;
          requestTailRead(session);
        })
        .catch(() => {
          if (disposed || session.generation !== generation) return;
          session.subscriptionFailed = true;
          session.ready = false;
          releaseSession(session);
          notifyImmediately();
        });
    } catch {
      session.subscriptionFailed = true;
      session.ready = false;
    }
  };

  const onConnectivityChanged = (session: SessionState, nextConnected: boolean): void => {
    if (nextConnected) {
      if (session.subscriptionFailed) {
        session.subscriptionFailed = false;
        session.ready = false;
        ensureSubscription(session);
      }
      return;
    }
    session.subscriptionFailed = true;
    session.ready = false;
    releaseSession(session);
    notifyImmediately();
  };

  return {
    update(input) {
      if (disposed) return;
      connected = input.connected;
      const incoming = new Set(input.agents.map((agent) => agent.agentId));
      for (const [agentId, session] of sessions) {
        if (!incoming.has(agentId)) {
          releaseSession(session);
          sessions.delete(agentId);
        }
      }
      for (const agent of input.agents) {
        const existing = sessions.get(agent.agentId);
        if (existing === undefined) {
          const session: SessionState = {
            agentId: agent.agentId,
            ticketId: agent.ticketId,
            role: agent.role,
            modelLabel: agent.modelLabel,
            startedAt: agent.startedAt,
            lastActivityAt: agent.lastActivityAt,
            agentStatus: agent.agentStatus,
            pendingPermissions: agent.pendingPermissions,
            attentionReason: agent.attentionReason,
            connected: input.connected,
            subscriptionFailed: false,
            ready: false,
            historyIncomplete: false,
            generation: 0,
            activities: [],
            currentTurn: undefined,
            retiredBeforeSeq: 0,
          };
          sessions.set(agent.agentId, session);
          ensureSubscription(session);
          continue;
        }
        existing.ticketId = agent.ticketId;
        existing.role = agent.role;
        existing.modelLabel = agent.modelLabel;
        existing.startedAt = agent.startedAt;
        existing.agentStatus = agent.agentStatus;
        const wasConnected = existing.connected;
        existing.connected = input.connected;
        if (wasConnected !== input.connected) {
          onConnectivityChanged(existing, input.connected);
        }
        existing.pendingPermissions =
          agent.pendingPermissions > 0 ? agent.pendingPermissions : existing.pendingPermissions;
        existing.attentionReason = agent.attentionReason;
        existing.lastActivityAt =
          existing.lastActivityAt > agent.lastActivityAt
            ? existing.lastActivityAt
            : agent.lastActivityAt;
        if (agent.agentStatus !== "running" && agent.agentStatus !== "initializing") {
          existing.subscriptionFailed = false;
          ensureSubscription(existing);
        }
      }
      markDirty();
    },
    getSessions() {
      return projectSessions();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      for (const session of sessions.values()) releaseSession(session);
      sessions.clear();
    },
  };
}

function resolveSessionRunState(session: SessionState): ActivityRunState {
  if (session.currentTurn?.terminal === true) return session.currentTurn.runState;
  if (session.pendingPermissions > 0 || session.attentionReason === "permission") {
    return "waiting_permission";
  }
  if (session.attentionReason === "error" || session.agentStatus === "error") return "failed";
  if (session.attentionReason === "finished") return "ended";
  if (session.agentStatus === "running" || session.agentStatus === "initializing") return "running";
  if (session.currentTurn !== undefined) return session.currentTurn.runState;
  return "ended";
}

function resolveSessionObservation(session: SessionState): ObservationState {
  if (!session.connected || session.subscriptionFailed) return "stale";
  if (!session.ready || session.historyIncomplete) return "partial";
  return "live";
}
