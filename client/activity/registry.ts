import {
  ACTIVITY_RETRY_BASE_MS,
  ACTIVITY_RETRY_MAX_MS,
  ACTIVITY_WINDOW_MS,
  createActivityTracker,
  type ActivityTimelineSource,
  type ActivityTracker,
} from "./tracker.ts";

type SourceResolver = (agentId: string, hostId: string) => ActivityTimelineSource | null;

export interface ActivityRegistryEntry {
  tracker: ActivityTracker;
  sources: Set<SourceResolver>;
  listeners: Set<() => void>;
}

const entries = new Map<string, ActivityRegistryEntry>();

export function acquireActivityTracker(
  key: string,
  sourceFor: SourceResolver,
): ActivityRegistryEntry {
  const existing = entries.get(key);
  if (existing !== undefined) {
    existing.sources.add(sourceFor);
    return existing;
  }
  const sources = new Set([sourceFor]);
  let entry: ActivityRegistryEntry;
  const tracker = createActivityTracker({
    now: () => Date.now(),
    windowMs: ACTIVITY_WINDOW_MS,
    retryBaseMs: ACTIVITY_RETRY_BASE_MS,
    retryMaxMs: ACTIVITY_RETRY_MAX_MS,
    onChange: () => {
      for (const listener of entry.listeners) listener();
    },
    sourceFor(agentId, hostId) {
      for (const resolve of sources) {
        const source = resolve(agentId, hostId);
        if (source) return source;
      }
      return null;
    },
  });
  entry = {
    tracker,
    sources,
    listeners: new Set(),
  };
  entries.set(key, entry);
  return entry;
}

export function releaseActivityTracker(key: string, entry: ActivityRegistryEntry, sourceFor: SourceResolver): void {
  if (entries.get(key) !== entry) return;
  entry.sources.delete(sourceFor);
  if (entry.sources.size > 0) return;
  entries.delete(key);
  entry.listeners.clear();
  entry.tracker.dispose();
}
