import {
  ACTIVITY_RETRY_BASE_MS,
  ACTIVITY_RETRY_MAX_MS,
  ACTIVITY_WINDOW_MS,
  createActivityTracker,
  type ActivityTimelineSource,
  type ActivityTracker,
} from "./tracker.ts";

export interface ActivityRegistryEntry {
  refCount: number;
  tracker: ActivityTracker;
  sourceRef: { current: (agentId: string, hostId: string) => ActivityTimelineSource | null };
  listeners: Set<() => void>;
}

const entries = new Map<string, ActivityRegistryEntry>();

export function acquireActivityTracker(
  key: string,
  sourceFor: (agentId: string, hostId: string) => ActivityTimelineSource | null,
): ActivityRegistryEntry {
  const existing = entries.get(key);
  if (existing !== undefined) {
    existing.sourceRef.current = sourceFor;
    existing.refCount += 1;
    return existing;
  }
  const sourceRef = { current: sourceFor };
  let entry: ActivityRegistryEntry;
  const tracker = createActivityTracker({
    now: () => Date.now(),
    windowMs: ACTIVITY_WINDOW_MS,
    retryBaseMs: ACTIVITY_RETRY_BASE_MS,
    retryMaxMs: ACTIVITY_RETRY_MAX_MS,
    onChange: () => {
      for (const listener of entry.listeners) listener();
    },
    sourceFor: (agentId, hostId) => entry.sourceRef.current(agentId, hostId),
  });
  entry = {
    refCount: 1,
    tracker,
    sourceRef,
    listeners: new Set(),
  };
  entries.set(key, entry);
  return entry;
}

export function releaseActivityTracker(key: string, entry: ActivityRegistryEntry): void {
  if (entries.get(key) !== entry) return;
  entry.refCount -= 1;
  if (entry.refCount > 0) return;
  entries.delete(key);
  entry.listeners.clear();
  entry.tracker.dispose();
}
