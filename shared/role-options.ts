import type { RoleProfile } from "./settings";

export interface ThinkingOption {
  id: string;
  label?: string;
  isDefault?: boolean;
}

export interface ModelOption {
  id: string;
  label?: string;
  isDefault?: boolean;
  thinkingOptions?: readonly ThinkingOption[];
  defaultThinkingOptionId?: string;
}

export interface ModeOption {
  id: string;
  label?: string;
}

export interface ProviderOption {
  provider: string;
  label?: string;
  models?: readonly ModelOption[];
  modes?: readonly ModeOption[];
  defaultModeId?: string | null;
}

export interface SelectOption {
  value: string;
  label: string;
}

export function buildSelectOptions(
  entries: readonly { value: string; label?: string }[],
  current: string | undefined,
): SelectOption[] {
  const seen = new Set<string>();
  const options: SelectOption[] = [];
  for (const entry of entries) {
    if (seen.has(entry.value)) continue;
    seen.add(entry.value);
    options.push({ value: entry.value, label: entry.label ?? entry.value });
  }
  if (current && !seen.has(current)) {
    options.push({ value: current, label: current });
  }
  return options;
}

function pickMode(
  provider: ProviderOption,
  current: string | undefined,
  explicitOmit: boolean,
): string | undefined {
  if (explicitOmit) return undefined;
  const modes = provider.modes ?? [];
  if (modes.length === 0) return undefined;
  if (current && modes.some((mode) => mode.id === current)) return current;
  if (provider.defaultModeId && modes.some((mode) => mode.id === provider.defaultModeId)) {
    return provider.defaultModeId;
  }
  return modes[0]?.id;
}

function pickThinking(
  model: ModelOption | undefined,
  current: string | undefined,
  explicitOmit: boolean,
): string | undefined {
  if (explicitOmit) return undefined;
  if (!model) return current;
  const options = model.thinkingOptions ?? [];
  if (options.length === 0) return undefined;
  if (current && options.some((option) => option.id === current)) return current;
  if (model.defaultThinkingOptionId && options.some((option) => option.id === model.defaultThinkingOptionId)) {
    return model.defaultThinkingOptionId;
  }
  return options.find((option) => option.isDefault)?.id ?? options[0]?.id;
}

export function resolveRoleCascade(
  profile: RoleProfile,
  patch: Partial<RoleProfile>,
  providers: readonly ProviderOption[],
): RoleProfile {
  const providerKey = patch.provider ?? profile.provider;
  const providerChanged = providerKey !== profile.provider;
  const provider = providers.find((entry) => entry.provider === providerKey);

  let model = patch.model ?? profile.model;
  if (providerChanged && provider) {
    const models = provider.models ?? [];
    if (models.length > 0 && !models.some((entry) => entry.id === model)) {
      model = models.find((entry) => entry.isDefault)?.id ?? models[0]?.id ?? model;
    }
  }

  const modeId = provider
    ? providerChanged || patch.modeId !== undefined
      ? pickMode(provider, patch.modeId ?? profile.modeId, patch.modeId === "")
      : profile.modeId
    : patch.modeId ?? profile.modeId;

  const modelChanged = providerChanged || patch.model !== undefined;
  const modelDefinition = provider?.models?.find((entry) => entry.id === model);
  const thinkingOptionId = provider && modelChanged
    ? pickThinking(
        modelDefinition,
        patch.thinkingOptionId ?? profile.thinkingOptionId,
        patch.thinkingOptionId === "",
      )
    : patch.thinkingOptionId ?? profile.thinkingOptionId;

  const next: RoleProfile = { provider: providerKey, model };
  if (modeId) next.modeId = modeId;
  if (thinkingOptionId) next.thinkingOptionId = thinkingOptionId;
  if (patch.features ?? profile.features) next.features = patch.features ?? profile.features;
  return next;
}
function firstAvailableProfile(providers: readonly ProviderOption[]): RoleProfile | undefined {
  for (const provider of providers) {
    const model = provider.models?.[0];
    if (model === undefined) continue;
    const profile: RoleProfile = { provider: provider.provider, model: model.id };
    const modeId = provider.defaultModeId ?? provider.modes?.[0]?.id;
    if (modeId) profile.modeId = modeId;
    const thinkingOptionId =
      model.defaultThinkingOptionId ?? model.thinkingOptions?.[0]?.id;
    if (thinkingOptionId) profile.thinkingOptionId = thinkingOptionId;
    return profile;
  }
  return undefined;
}

export function addFallbackItem(
  items: readonly RoleProfile[],
  primary: RoleProfile,
  providers: readonly ProviderOption[],
): RoleProfile[] {
  const base =
    primary.provider.length > 0 && primary.model.length > 0
      ? { ...primary }
      : firstAvailableProfile(providers);
  if (base === undefined) return [...items];
  return [...items, base];
}

export function removeFallbackItem(
  items: readonly RoleProfile[],
  index: number,
): RoleProfile[] {
  return items.filter((_item, itemIndex) => itemIndex !== index);
}

export function moveFallbackItem(
  items: readonly RoleProfile[],
  index: number,
  delta: -1 | 1,
): RoleProfile[] {
  const targetIndex = index + delta;
  if (index < 0 || index >= items.length) return [...items];
  if (targetIndex < 0 || targetIndex >= items.length) return [...items];
  const next = [...items];
  const moved = next[index];
  const displaced = next[targetIndex];
  if (moved === undefined || displaced === undefined) return [...items];
  next[index] = displaced;
  next[targetIndex] = moved;
  return next;
}
