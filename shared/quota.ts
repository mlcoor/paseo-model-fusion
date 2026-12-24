import type { RoleProfile, RouterRole, RouterSettings } from "./settings";

export interface ProviderSnapshotEntryLike {
  provider: string;
  enabled?: boolean;
  status?: string;
}

export interface ProviderSnapshotLike {
  entries: readonly ProviderSnapshotEntryLike[];
}

export interface UsageWindowLike {
  id: string;
  label?: string;
  remainingPct?: number | null;
}

export interface ProviderUsageLike {
  providerId: string;
  status: string;
  windows?: readonly UsageWindowLike[];
}

export interface ProviderUsageListLike {
  providers: readonly ProviderUsageLike[];
}

export type ProfileAvailability =
  | { available: true }
  | { available: false; reason: string };

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : stableSerialize(item))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`);
  return `{${entries.join(",")}}`;
}

export function profileKey(profile: RoleProfile): string {
  return stableSerialize([
    profile.provider, profile.model, profile.modeId ?? "", profile.thinkingOptionId ?? "", profile.features ?? {},
  ]);
}

export function buildRoleCandidates(
  settings: RouterSettings,
  role: RouterRole,
): RoleProfile[] {
  const seen = new Set<string>();
  const candidates: RoleProfile[] = [];
  for (const profile of [settings.roles[role], ...settings.roleFallbacks[role]]) {
    const key = profileKey(profile);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(profile);
  }
  return candidates;
}

export function selectNextFallback(
  candidates: readonly RoleProfile[],
  current: RoleProfile,
  tried: readonly RoleProfile[],
): RoleProfile | undefined {
  const currentKey = profileKey(current);
  const triedKeys = new Set(tried.map(profileKey));
  return candidates.find((candidate) => {
    const key = profileKey(candidate);
    return key !== currentKey && !triedKeys.has(key);
  });
}

const NON_QUOTA_ERROR_PATTERN =
  /upstream stream closed|\baborted\b|sigterm|unexpected eof/i;

const QUOTA_OR_UNAVAILABLE_PATTERN =
  /\b(?:quota|rate\s*limit(?:ed|ing)?s?|credits?|billing|insufficient (?:funds|balance)|(?:provider|service) unavailable|resource exhausted|too many requests|429|503)\b/i;

export function isQuotaOrUnavailableError(message: string): boolean {
  if (NON_QUOTA_ERROR_PATTERN.test(message)) return false;
  return QUOTA_OR_UNAVAILABLE_PATTERN.test(message.replace(/[_-]+/g, " "));
}

const CONTEXT_OVERFLOW_ERROR_PATTERN =
  /prompt\s+is\s+too\s+long|context[\s_-]*window[\s_-]*exceeded|maximum\s+context\s+length|input\s+is\s+too\s+long|request\s+too\s+large[^\n]*tokens|tokens\s*>\s*\d+\s*maximum/i;

export function isContextOverflowError(message: string): boolean {
  return CONTEXT_OVERFLOW_ERROR_PATTERN.test(message);
}

const OUTPUT_TRUNCATION_PATTERN =
  /incomplete response[^\n]*max_output_tokens|incomplete\s*:\s*max_output_tokens|\breason["']?\s*[:=]\s*["']?max_output_tokens\b|\b(?:finish_reason|stop_reason)["']?\s*[:=]\s*["']?(?:length|max_tokens|max_output_tokens)\b|\bmax_output_tokens\s+(?:exceeded|reached|limit)\b|output\s+(?:token|length)\s+limit/i;

// 仅匹配结构化截断信号，避免误伤 shell 工具参数里的 max_output_tokens 字段。
export function isOutputTruncationError(message: string): boolean {
  if (isContextOverflowError(message)) return false;
  return OUTPUT_TRUNCATION_PATTERN.test(message);
}

function checkProviderSnapshot(
  profile: RoleProfile,
  snapshot: ProviderSnapshotLike | null | undefined,
): ProfileAvailability {
  if (snapshot === null || snapshot === undefined) return { available: true };
  if (snapshot.entries.length === 0) return { available: true };
  const entry = snapshot.entries.find((item) => item.provider === profile.provider);
  if (entry === undefined) {
    return {
      available: false,
      reason: `provider ${profile.provider} 不在可用 provider 快照中`,
    };
  }
  if (entry.enabled === false) {
    return { available: false, reason: `provider ${profile.provider} 已被禁用` };
  }
  if (entry.status !== "ready") {
    return {
      available: false,
      reason: `provider ${profile.provider} 状态为 ${entry.status ?? "unknown"}`,
    };
  }
  return { available: true };
}

function windowMatchesProfile(window: UsageWindowLike, profile: RoleProfile): boolean {
  const text = `${window.id} ${window.label ?? ""}`.toLowerCase();
  const thirdParty = text.includes("3p") || text.includes("third-party");
  if (profile.provider !== "antigravity") return !thirdParty;
  if (profile.model.toLowerCase().includes("gemini")) {
    return text.includes("gemini") && !thirdParty;
  }
  return (
    thirdParty ||
    text.includes("claude") ||
    text.includes("gpt")
  );
}

function checkUsageQuota(
  profile: RoleProfile,
  usage: ProviderUsageListLike | null | undefined,
  minRemainingQuotaPct: number,
): ProfileAvailability {
  const providers = usage?.providers;
  if (providers === undefined || providers === null) return { available: true };
  const providerUsage = providers.find((item) => item.providerId === profile.provider);
  if (providerUsage === undefined) return { available: true };
  if (providerUsage.status !== "available") return { available: true };
  const windows = providerUsage.windows ?? [];
  for (const window of windows) {
    if (!windowMatchesProfile(window, profile)) continue;
    const remainingPct = window.remainingPct;
    if (typeof remainingPct !== "number" || !Number.isFinite(remainingPct)) continue;
    if (remainingPct <= minRemainingQuotaPct) {
      return {
        available: false,
        reason: `provider ${profile.provider} 配额窗口 ${window.label ?? window.id} 剩余 ${remainingPct}% ≤ 阈值 ${minRemainingQuotaPct}%`,
      };
    }
  }
  return { available: true };
}

export function evaluateProfileAvailability(
  profile: RoleProfile,
  snapshot: ProviderSnapshotLike | null | undefined,
  usage: ProviderUsageListLike | null | undefined,
  minRemainingQuotaPct: number,
): ProfileAvailability {
  const snapshotResult = checkProviderSnapshot(profile, snapshot);
  if (!snapshotResult.available) return snapshotResult;
  return checkUsageQuota(profile, usage, minRemainingQuotaPct);
}
