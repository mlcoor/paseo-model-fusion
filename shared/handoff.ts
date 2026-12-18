export const HANDOFF_REMINDER_MARKER = "[paseo-model-router:handoff-reminder]";

export function isHandoffReminderMessage(text: string | undefined | null): boolean {
  if (typeof text !== "string") return false;
  return text.trimStart().startsWith(HANDOFF_REMINDER_MARKER);
}

export interface ContextUsageLike {
  contextWindowUsedTokens?: number | null;
  contextWindowMaxTokens?: number | null;
}

export interface ContextUsagePct {
  used: number;
  max: number;
  pct: number;
}

export interface RemindHandoffInput {
  pct: number;
  threshold: number;
  lastRemindedAt?: string;
  cooldownMinutes: number;
  nowMs: number;
}

export function resolveOrchestratorTarget(
  agentId: string,
  forwardMap: Readonly<Record<string, string>> | undefined,
): string {
  if (forwardMap === undefined) return agentId;
  const visited = new Set<string>();
  let current = agentId;
  while (!visited.has(current)) {
    visited.add(current);
    const next = forwardMap[current];
    if (next === undefined) return current;
    current = next;
  }
  return current;
}

export function assertValidForwardEdge(
  fromId: string,
  toId: string,
  forwardMap: Readonly<Record<string, string>>,
): void {
  if (fromId === toId) {
    throw new Error(`主控交接不能指向自身：${fromId}`);
  }
  const visited = new Set<string>();
  let current: string | undefined = toId;
  while (current !== undefined) {
    if (current === fromId) {
      throw new Error(`主控交接会形成环路：${fromId} → ${toId}`);
    }
    if (visited.has(current)) {
      throw new Error(`主控交接目标链已存在环路：${toId}（节点 ${current}）`);
    }
    visited.add(current);
    current = forwardMap[current];
  }
}

export function computeContextUsagePct(
  lastUsage: ContextUsageLike | null | undefined,
): ContextUsagePct | undefined {
  if (lastUsage === null || lastUsage === undefined) return undefined;
  const used = lastUsage.contextWindowUsedTokens;
  const max = lastUsage.contextWindowMaxTokens;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return undefined;
  if (typeof max !== "number" || !Number.isFinite(max) || max <= 0) return undefined;
  const pct = Math.min(100, Math.round((used / max) * 1000) / 10);
  return { used, max, pct };
}

export function shouldRemindHandoff(input: RemindHandoffInput): boolean {
  if (input.threshold <= 0) return false;
  if (input.pct < input.threshold) return false;
  if (input.lastRemindedAt !== undefined) {
    const lastMs = Date.parse(input.lastRemindedAt);
    if (Number.isFinite(lastMs) && input.nowMs - lastMs < input.cooldownMinutes * 60_000) {
      return false;
    }
  }
  return true;
}
