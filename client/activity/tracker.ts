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
export const ACTIVITY_RETRY_BASE_MS = 1000;
export const ACTIVITY_RETRY_MAX_MS = 30000;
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
  hostId: string;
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
  hostId: string;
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

export interface TrackedActivity extends Activity {
  turnId?: string;
  seqStart: number;
  seqEnd: number;
}

export interface TrackedActivityInput {
  key: string;
  category: ActivityCategory;
  at: string;
  outcome: ActivityOutcome;
  turnId?: string;
  seqStart: number;
  seqEnd: number;
}

export interface ActivityWindowState {
  activities: TrackedActivity[];
  epoch?: string;
  historyIncomplete: boolean;
  retirements: readonly { seq: number; retireFromSeq: number }[];
}

interface TurnState {
  turnId: string;
  runState: ActivityRunState;
  terminal: boolean;
  updatedAt: string;
}

interface SessionState {
  hostId: string;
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
  timelineUnavailable: boolean;
  ready: boolean;
  epoch?: string;
  historyIncomplete: boolean;
  generation: number;
  retryAttempt: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  activities: TrackedActivity[];
  currentTurn: TurnState | undefined;
  retirements: readonly { seq: number; retireFromSeq: number }[];
  connected: boolean;
}

export function sessionKey(hostId: string, agentId: string): string {
  return JSON.stringify([hostId, agentId]);
}

export function nextRetryDelay(attempt: number, baseMs: number, maxMs: number): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const delay = baseMs * 2 ** safeAttempt;
  return Math.min(maxMs, Math.max(baseMs, delay));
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

export function mergeTrackedActivity(
  activities: readonly TrackedActivity[],
  input: TrackedActivityInput,
): TrackedActivity[] {
  const existingIndex = activities.findIndex((activity) => activity.key === input.key);
  if (existingIndex >= 0) {
    const existing = activities[existingIndex];
    if (existing === undefined) return [...activities];
    const outcome =
      existing.outcome === "succeeded" || existing.outcome === "failed"
        ? existing.outcome
        : input.outcome;
    const next: TrackedActivity = {
      ...existing,
      at: input.at,
      outcome,
      seqStart: Math.min(existing.seqStart, input.seqStart),
      seqEnd: Math.max(existing.seqEnd, input.seqEnd),
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
    };
    if (
      next.at === existing.at &&
      next.outcome === existing.outcome &&
      next.seqStart === existing.seqStart &&
      next.seqEnd === existing.seqEnd &&
      next.turnId === existing.turnId
    ) {
      return [...activities];
    }
    const copy = [...activities];
    copy[existingIndex] = next;
    return boundedActivities(copy);
  }
  return boundedActivities([
    ...activities,
    {
      key: input.key,
      category: input.category,
      at: input.at,
      outcome: input.outcome,
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      seqStart: input.seqStart,
      seqEnd: input.seqEnd,
    },
  ]);
}

export function applyRewindToActivities(
  activities: readonly TrackedActivity[],
  retireFromSeq: number,
  seq: number,
): TrackedActivity[] {
  return activities.filter(
    (activity) => !(activity.seqStart >= retireFromSeq && activity.seqStart < seq),
  );
}

function isRetired(seq: number, ranges: ActivityWindowState["retirements"]): boolean {
  return ranges.some(range => seq >= range.retireFromSeq && seq < range.seq);
}

export function applyTimelineRefetch(
  state: ActivityWindowState,
  result: TimelineRefetchResult,
): { state: ActivityWindowState; changed: boolean } {
  const epochChanged = state.epoch !== undefined && state.epoch !== result.epoch;
  const replaceWindow = result.reset || result.gap || result.staleCursor || epochChanged;
  let activities = replaceWindow ? [] : [...state.activities];
  const retirements = [...(epochChanged ? [] : state.retirements)];
  const historyIncomplete = state.historyIncomplete || replaceWindow || result.gap;
  let changed = replaceWindow;
  for (const retirement of result.retirements ?? []) {
    if (!retirements.some(range => range.seq === retirement.seq)) retirements.push(retirement);
    const next = activities.filter(
      (activity) =>
        !(activity.seqStart >= retirement.retireFromSeq && activity.seqStart < retirement.seq),
    );
    if (next.length !== activities.length) changed = true;
    activities = next;
  }
  for (const entry of result.entries) {
    const category = categoryForItem(entry.item);
    if (category === undefined || isRetired(entry.seqStart, retirements)) continue;
    const next = mergeTrackedActivity(activities, {
      key: timelineItemKey(entry.item, entry.turnId, entry.seqStart, entry.seqEnd),
      category,
      at: entry.timestamp,
      outcome: outcomeForItem(entry.item) ?? "unknown",
      ...(entry.turnId !== undefined ? { turnId: entry.turnId } : {}),
      seqStart: entry.seqStart,
      seqEnd: entry.seqEnd,
    });
    if (next.length !== activities.length || next.some((item, index) => item !== activities[index])) {
      changed = true;
    }
    activities = next;
  }
  return {
    state: { activities, epoch: result.epoch, historyIncomplete, retirements: retirements.slice(-ACTIVITY_MAX_PER_SESSION) },
    changed,
  };
}

export interface ActivityTrackerOptions {
  now: () => number;
  windowMs: number;
  retryBaseMs: number;
  retryMaxMs: number;
  onChange?: (sessions: readonly SessionActivityView[]) => void;
  sourceFor: (agentId: string, hostId: string) => ActivityTimelineSource | null;
}

export interface ActivityTracker {
  update(input: ActivityTrackerInput): void;
  getSessions(): SessionActivityView[];
  dispose(): void;
}

export function createActivityTracker(options: ActivityTrackerOptions): ActivityTracker {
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
    if (disposed) return;
    dirty = true;
    if (flushTimer !== undefined) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      if (disposed || !dirty) return;
      dirty = false;
      notify();
    }, options.windowMs);
  };

  const notifyImmediately = (): void => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    dirty = false;
    notify();
  };

  const clearRetry = (session: SessionState): void => {
    if (session.retryTimer === undefined) return;
    clearTimeout(session.retryTimer);
    session.retryTimer = undefined;
  };

  const releaseSession = (session: SessionState): void => {
    session.generation += 1;
    clearRetry(session);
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
        hostId: session.hostId,
        agentId: session.agentId,
        ticketId: session.ticketId,
        role: session.role,
        modelLabel: session.modelLabel,
        startedAt: session.startedAt,
        lastActivityAt: session.lastActivityAt,
        runState: resolveSessionRunState(session),
        observation: resolveSessionObservation(session),
        granularity:
          session.timelineUnavailable || session.subscriptionFailed || !session.ready
            ? "snapshot"
            : "timeline",
        pendingPermissions: session.pendingPermissions,
        recent,
        historyIncomplete: session.historyIncomplete,
      };
    });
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
    if (isRetired(seqStart, session.retirements)) return false;
    session.activities = mergeTrackedActivity(session.activities, {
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
    const next = applyTimelineRefetch(
      {
        activities: session.activities,
        epoch: session.epoch,
        historyIncomplete: session.historyIncomplete,
        retirements: session.retirements,
      },
      result,
    );
    session.activities = next.state.activities;
    session.epoch = next.state.epoch;
    session.historyIncomplete = next.state.historyIncomplete;
    session.retirements = next.state.retirements;
    if (next.changed) markDirty();
  };

  const scheduleRetry = (session: SessionState): void => {
    if (
      disposed ||
      !connected ||
      session.retryTimer !== undefined ||
      session.timelineUnavailable ||
      session.subscription !== undefined
    ) {
      return;
    }
    const delay = nextRetryDelay(session.retryAttempt, options.retryBaseMs, options.retryMaxMs);
    session.retryAttempt += 1;
    session.retryTimer = setTimeout(() => {
      session.retryTimer = undefined;
      if (
        disposed ||
        !connected ||
        sessions.get(sessionKey(session.hostId, session.agentId)) !== session
      ) {
        return;
      }
      ensureSubscription(session, true);
    }, delay);
  };

  const requestTailRead = (session: SessionState): void => {
    const generation = session.generation;
    const source = options.sourceFor(session.agentId, session.hostId);
    if (source === null) {
      session.timelineUnavailable = true;
      return;
    }
    void source
      .refetch({
        direction: "tail",
        limit: ACTIVITY_TAIL_LIMIT,
        wholeTurns: false,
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
        session.ready = false;
        session.historyIncomplete = true;
        releaseSession(session);
        notifyImmediately();
        scheduleRetry(session);
      });
  };

  const handleTimelineEvent = (
    session: SessionState,
    event: PaseoAgentTimelineEvent,
    generation: number,
  ): void => {
    if (disposed || session.generation !== generation) return;
    if ("event" in event && event.event.type === "error") {
      session.subscriptionFailed = true;
      session.ready = false;
      session.historyIncomplete = true;
      releaseSession(session);
      notifyImmediately();
      scheduleRetry(session);
      return;
    }
    if ("event" in event && event.event.type === "subscription_restored") {
      session.subscriptionFailed = false;
      session.ready = true;
      session.retryAttempt = 0;
      clearRetry(session);
      requestTailRead(session);
      return;
    }
    if ("event" in event && event.event.type === "replacement") {
      session.epoch = event.event.epoch;
      session.activities = [];
      session.historyIncomplete = true;
      session.retirements = [];
      requestTailRead(session);
      return;
    }
    if (isRewindEvent(event)) {
      const rewind = event.event;
      session.retirements = [...session.retirements, {
        seq: rewind.seq, retireFromSeq: rewind.retireFromSeq,
      }].slice(-ACTIVITY_MAX_PER_SESSION);
      session.activities = applyRewindToActivities(
        session.activities,
        rewind.retireFromSeq,
        rewind.seq,
      );
      markDirty();
      return;
    }
    const stream = event as PaseoAgentStream;
    const timestamp =
      typeof stream.timestamp === "string" && stream.timestamp.length > 0
        ? stream.timestamp
        : new Date(options.now()).toISOString();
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

  const ensureSubscription = (session: SessionState, allowRetry: boolean): void => {
    if (disposed || !connected || session.subscription !== undefined) return;
    if (session.subscriptionFailed && !allowRetry) return;
    const source = options.sourceFor(session.agentId, session.hostId);
    if (source === null) {
      session.timelineUnavailable = true;
      session.subscriptionFailed = false;
      session.ready = false;
      return;
    }
    session.timelineUnavailable = false;
    session.generation += 1;
    const generation = session.generation;
    try {
      const subscription = source.subscribe((event) => {
        if (disposed || session.generation !== generation) return;
        handleTimelineEvent(session, event, generation);
      });
      session.subscription = subscription;
      void subscription.ready
        .then(() => {
          if (disposed || session.generation !== generation) return;
          session.ready = true;
          session.subscriptionFailed = false;
          session.retryAttempt = 0;
          clearRetry(session);
          requestTailRead(session);
        })
        .catch(() => {
          if (disposed || session.generation !== generation) return;
          session.subscriptionFailed = true;
          session.ready = false;
          releaseSession(session);
          notifyImmediately();
          scheduleRetry(session);
        });
    } catch {
      session.subscriptionFailed = true;
      session.ready = false;
      releaseSession(session);
      notifyImmediately();
      scheduleRetry(session);
    }
  };

  const onConnectivityChanged = (session: SessionState, nextConnected: boolean): void => {
    if (nextConnected) {
      session.ready = false;
      if (session.timelineUnavailable) return;
      ensureSubscription(session, session.subscriptionFailed);
      if (session.subscriptionFailed && session.retryTimer === undefined) {
        scheduleRetry(session);
      }
      return;
    }
    if (!session.timelineUnavailable) session.subscriptionFailed = true;
    session.ready = false;
    releaseSession(session);
    notifyImmediately();
  };

  const createSession = (agent: ActivityTrackerAgent, isConnected: boolean): SessionState => ({
    hostId: agent.hostId,
    agentId: agent.agentId,
    ticketId: agent.ticketId,
    role: agent.role,
    modelLabel: agent.modelLabel,
    startedAt: agent.startedAt,
    lastActivityAt: agent.lastActivityAt,
    agentStatus: agent.agentStatus,
    pendingPermissions: agent.pendingPermissions,
    attentionReason: agent.attentionReason,
    connected: isConnected,
    subscriptionFailed: false,
    timelineUnavailable: false,
    ready: false,
    historyIncomplete: false,
    generation: 0,
    retryAttempt: 0,
    activities: [],
    currentTurn: undefined,
    retirements: [],
  });

  return {
    update(input) {
      if (disposed) return;
      connected = input.connected;
      const incoming = new Set(
        input.agents.map((agent) => sessionKey(agent.hostId, agent.agentId)),
      );
      for (const [key, session] of sessions) {
        if (!incoming.has(key)) {
          releaseSession(session);
          sessions.delete(key);
        }
      }
      for (const agent of input.agents) {
        const key = sessionKey(agent.hostId, agent.agentId);
        const existing = sessions.get(key);
        if (existing === undefined || existing.startedAt !== agent.startedAt) {
          if (existing !== undefined) {
            releaseSession(existing);
            sessions.delete(key);
          }
          const session = createSession(agent, input.connected);
          sessions.set(key, session);
          ensureSubscription(session, false);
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
        existing.pendingPermissions = agent.pendingPermissions;
        existing.attentionReason = agent.attentionReason;
        existing.lastActivityAt =
          existing.lastActivityAt > agent.lastActivityAt
            ? existing.lastActivityAt
            : agent.lastActivityAt;
        if (input.connected && existing.subscription === undefined && !existing.subscriptionFailed) {
          ensureSubscription(existing, false);
        }
        if (
          input.connected &&
          existing.subscriptionFailed &&
          !existing.timelineUnavailable &&
          existing.retryTimer === undefined
        ) {
          scheduleRetry(existing);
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
  if (!session.ready || session.historyIncomplete || session.timelineUnavailable) return "partial";
  return "live";
}
