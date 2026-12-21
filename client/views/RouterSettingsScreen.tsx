import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { getPaseoClient, useSettings } from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  Modal,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  ROUTER_ROLES,
  DEFAULT_ROUTER_SETTINGS,
  routerSettings,
  routerSettingsSchema,
  type RouterCollaborationMode,
  type RoleProfile,
  type RouterRole,
  type RouterSettings,
} from "../../shared/settings";
import { COLLABORATION_MODE_LABELS, ROLE_CATALOG } from "../../shared/instructions";
import {
  addFallbackItem,
  buildSelectOptions,
  moveFallbackItem,
  removeFallbackItem,
  resolveRoleCascade,
  type ProviderOption,
  type SelectOption,
} from "../../shared/role-options";

interface NumberFieldDef {
  key: string;
  label: string;
  hint: string;
  integer: boolean;
  allowZero?: boolean;
  max?: number;
}

const NUMBER_FIELD_DEFS = [
  { key: "limits.maxConcurrentByRole.research", label: "调研并发上限", hint: "单主控同时活跃的 research 子会话数", integer: true },
  { key: "limits.maxConcurrentByRole.plan", label: "规划并发上限", hint: "单主控同时活跃的 plan 子会话数", integer: true },
  { key: "limits.maxConcurrentByRole.impl", label: "实现并发上限", hint: "单主控同时活跃的 impl 子会话数", integer: true },
  { key: "limits.maxConcurrentByRole.review", label: "审查并发上限", hint: "单主控同时活跃的 review 子会话数", integer: true },
  { key: "limits.maxReviewRounds", label: "worktree 审查上限", hint: "单个实现 worktree 达到此次数后挂起工单", integer: true },
  { key: "limits.minRemainingQuotaPct", label: "配额回退阈值（%）", hint: "剩余配额 ≤ 此值时自动切换备用模型（0 表示用尽时切换）", integer: false, allowZero: true, max: 100 },
  { key: "watchdog.pollIntervalMinutes", label: "轮询间隔（分钟）", hint: "看门狗巡检活跃运行的周期", integer: false },
  { key: "watchdog.silenceTimeoutMinutes", label: "静默超时（分钟）", hint: "超过后触发静默告警", integer: false },
  { key: "watchdog.maxTurnMinutes", label: "单轮最长（分钟）", hint: "超过后触发轮次超时告警", integer: false },
  { key: "watchdog.maxConsecutiveFailures", label: "连续失败阈值", hint: "达到此次数后升级告警", integer: true },
  { key: "watchdog.alertCooldownMinutes", label: "告警冷却（分钟）", hint: "同一告警在该时间窗内只发一次", integer: false },
] as const satisfies readonly NumberFieldDef[];

type NumberKey = (typeof NUMBER_FIELD_DEFS)[number]["key"];
type NumberText = Record<NumberKey, string>;

const NUMBER_KEYS = NUMBER_FIELD_DEFS.map((def) => def.key) as NumberKey[];

function readNumberField(values: RouterSettings, key: NumberKey): number {
  switch (key) {
    case "limits.maxConcurrentByRole.research": return values.limits.maxConcurrentByRole.research;
    case "limits.maxConcurrentByRole.plan": return values.limits.maxConcurrentByRole.plan;
    case "limits.maxConcurrentByRole.impl": return values.limits.maxConcurrentByRole.impl;
    case "limits.maxConcurrentByRole.review": return values.limits.maxConcurrentByRole.review;
    case "limits.maxReviewRounds": return values.limits.maxReviewRounds;
    case "limits.minRemainingQuotaPct": return values.limits.minRemainingQuotaPct;
    case "watchdog.pollIntervalMinutes": return values.watchdog.pollIntervalMinutes;
    case "watchdog.silenceTimeoutMinutes": return values.watchdog.silenceTimeoutMinutes;
    case "watchdog.maxTurnMinutes": return values.watchdog.maxTurnMinutes;
    case "watchdog.maxConsecutiveFailures": return values.watchdog.maxConsecutiveFailures;
    case "watchdog.alertCooldownMinutes": return values.watchdog.alertCooldownMinutes;
  }
}

function writeNumberField(values: RouterSettings, key: NumberKey, parsed: number): RouterSettings {
  switch (key) {
    case "limits.maxConcurrentByRole.research":
      return {
        ...values,
        limits: {
          ...values.limits,
          maxConcurrentByRole: { ...values.limits.maxConcurrentByRole, research: parsed },
        },
      };
    case "limits.maxConcurrentByRole.plan":
      return {
        ...values,
        limits: {
          ...values.limits,
          maxConcurrentByRole: { ...values.limits.maxConcurrentByRole, plan: parsed },
        },
      };
    case "limits.maxConcurrentByRole.impl":
      return {
        ...values,
        limits: {
          ...values.limits,
          maxConcurrentByRole: { ...values.limits.maxConcurrentByRole, impl: parsed },
        },
      };
    case "limits.maxConcurrentByRole.review":
      return {
        ...values,
        limits: {
          ...values.limits,
          maxConcurrentByRole: { ...values.limits.maxConcurrentByRole, review: parsed },
        },
      };
    case "limits.maxReviewRounds":
      return { ...values, limits: { ...values.limits, maxReviewRounds: parsed } };
    case "limits.minRemainingQuotaPct":
      return { ...values, limits: { ...values.limits, minRemainingQuotaPct: parsed } };
    case "watchdog.pollIntervalMinutes":
      return { ...values, watchdog: { ...values.watchdog, pollIntervalMinutes: parsed } };
    case "watchdog.silenceTimeoutMinutes":
      return { ...values, watchdog: { ...values.watchdog, silenceTimeoutMinutes: parsed } };
    case "watchdog.maxTurnMinutes":
      return { ...values, watchdog: { ...values.watchdog, maxTurnMinutes: parsed } };
    case "watchdog.maxConsecutiveFailures":
      return { ...values, watchdog: { ...values.watchdog, maxConsecutiveFailures: parsed } };
    case "watchdog.alertCooldownMinutes":
      return { ...values, watchdog: { ...values.watchdog, alertCooldownMinutes: parsed } };
  }
}

function serializeNumberText(values: RouterSettings): NumberText {
  const text = {} as NumberText;
  for (const key of NUMBER_KEYS) text[key] = String(readNumberField(values, key));
  return text;
}

function allowsZero(def: NumberFieldDef): boolean {
  return def.allowZero === true;
}

function maxValue(def: NumberFieldDef): number | undefined {
  return def.max;
}

function parseNumberText(text: string, def: NumberFieldDef): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  if (allowsZero(def) ? parsed < 0 : parsed <= 0) return null;
  const max = maxValue(def);
  if (max !== undefined && parsed > max) return null;
  if (def.integer && !Number.isInteger(parsed)) return null;
  return parsed;
}

function errorText(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

function zodIssuesText(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  return issues.map((issue) => `${issue.path.map(String).join(".") || "配置"}: ${issue.message}`).join("；");
}

function summarizeProfile(
  profile: RoleProfile,
  providers: readonly ProviderOption[],
): { headline: string; meta: string } {
  const provider = providers.find((entry) => entry.provider === profile.provider);
  const model = provider?.models?.find((entry) => entry.id === profile.model);
  const mode = provider?.modes?.find((entry) => entry.id === profile.modeId);
  const thinking = model?.thinkingOptions?.find((entry) => entry.id === profile.thinkingOptionId);

  const providerLabel = provider?.label ?? profile.provider;
  const modelLabel = model?.label ?? profile.model;
  const metaParts: string[] = [];
  if (profile.modeId) metaParts.push(mode?.label ?? profile.modeId);
  if (profile.thinkingOptionId) metaParts.push(thinking?.label ?? profile.thinkingOptionId);

  return {
    headline: `${providerLabel} / ${modelLabel}`,
    meta: metaParts.length > 0 ? metaParts.join(" · ") : "默认模式与思考档位",
  };
}

export function RouterSettingsScreen(props: PluginSurfaceProps) {
  const colors = props.theme.colors;
  const settings = useSettings(routerSettings);
  const toast = useToast();

  const revision = settings.status === "ready" ? settings.revision : null;
  const loadedValues = settings.status === "ready" ? settings.values : null;

  const [draft, setDraft] = useState<RouterSettings>(DEFAULT_ROUTER_SETTINGS);
  const [numberText, setNumberText] = useState<NumberText>(() => serializeNumberText(DEFAULT_ROUTER_SETTINGS));
  const [formEpoch, setFormEpoch] = useState(0);
  const [localError, setLocalError] = useState<string | null>(null);
  const [selectedRole, setSelectedRole] = useState<RouterRole>("research");
  const [editingFallbackIndex, setEditingFallbackIndex] = useState<number | null>(null);
  const loadedRevision = useRef<string | null>(null);

  const [providers, setProviders] = useState<ProviderOption[]>([]);
  const [providersHostId, setProvidersHostId] = useState<string | null>(null);
  const [providersStatus, setProvidersStatus] = useState<"loading" | "ready" | "error">("loading");
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [providersNonce, setProvidersNonce] = useState(0);

  useEffect(() => {
    if (revision === null || loadedValues === null) return;
    if (loadedRevision.current === revision) return;
    loadedRevision.current = revision;
    setDraft(loadedValues);
    setNumberText(serializeNumberText(loadedValues));
    setEditingFallbackIndex(null);
    setFormEpoch((epoch) => epoch + 1);
  }, [revision, loadedValues]);

  useEffect(() => {
    let cancelled = false;
    const hostId = props.host.id;
    setProviders([]);
    setProvidersHostId(null);
    setProvidersStatus("loading");
    setProvidersError(null);
    getPaseoClient(hostId)
      .providers.snapshot()
      .then((snapshot) => {
        if (cancelled) return;
        const catalog: ProviderOption[] = snapshot.entries
          .filter((entry) => entry.status === "ready" && entry.enabled !== false)
          .map((entry) => ({
            provider: entry.provider,
            label: entry.label,
            models: entry.models?.map((model) => ({
              id: model.id,
              label: model.label,
              isDefault: model.isDefault,
              thinkingOptions: model.thinkingOptions?.map((option) => ({
                id: option.id,
                label: option.label,
                isDefault: option.isDefault,
              })),
              defaultThinkingOptionId: model.defaultThinkingOptionId,
            })),
            modes: entry.modes?.map((mode) => ({ id: mode.id, label: mode.label })),
            defaultModeId: entry.defaultModeId,
          }));
        setProviders(catalog);
        setProvidersHostId(hostId);
        setProvidersStatus("ready");
      })
      .catch((failure) => {
        if (cancelled) return;
        setProviders([]);
        setProvidersHostId(hostId);
        setProvidersStatus("error");
        setProvidersError(errorText(failure));
      });
    return () => {
      cancelled = true;
    };
  }, [props.host.id, providersNonce]);

  const selectRole = useCallback((role: RouterRole) => {
    setSelectedRole(role);
    setEditingFallbackIndex(null);
  }, []);

  const applyRolePatch = useCallback(
    (role: RouterRole, patch: Partial<RoleProfile>) => {
      setDraft((current) => ({
        ...current,
        roles: {
          ...current.roles,
          [role]: resolveRoleCascade(current.roles[role], patch, providers),
        },
      }));
    },
    [providers],
  );

  const addFallback = useCallback(
    (role: RouterRole) => {
      const before = draft.roleFallbacks[role];
      const next = addFallbackItem(before, draft.roles[role], providers);
      if (next.length === before.length) return;
      setDraft((current) => ({
        ...current,
        roleFallbacks: {
          ...current.roleFallbacks,
          [role]: addFallbackItem(current.roleFallbacks[role], current.roles[role], providers),
        },
      }));
      setEditingFallbackIndex(next.length - 1);
    },
    [draft.roleFallbacks, draft.roles, providers],
  );

  const removeFallback = useCallback((role: RouterRole, index: number) => {
    setEditingFallbackIndex((current) => {
      if (current === null) return null;
      if (current === index) return null;
      return current > index ? current - 1 : current;
    });
    setDraft((current) => ({
      ...current,
      roleFallbacks: {
        ...current.roleFallbacks,
        [role]: removeFallbackItem(current.roleFallbacks[role], index),
      },
    }));
  }, []);

  const moveFallback = useCallback((role: RouterRole, index: number, delta: -1 | 1) => {
    setDraft((current) => ({
      ...current,
      roleFallbacks: {
        ...current.roleFallbacks,
        [role]: moveFallbackItem(current.roleFallbacks[role], index, delta),
      },
    }));
  }, []);

  const applyFallbackPatch = useCallback(
    (role: RouterRole, index: number, patch: Partial<RoleProfile>) => {
      setDraft((current) => {
        const items = current.roleFallbacks[role];
        const item = items[index];
        if (item === undefined) return current;
        const nextItems = items.map((entry, entryIndex) =>
          entryIndex === index ? resolveRoleCascade(item, patch, providers) : entry,
        );
        return {
          ...current,
          roleFallbacks: { ...current.roleFallbacks, [role]: nextItems },
        };
      });
    },
    [providers],
  );

  const setWatchdogFlag = useCallback((key: "enabled" | "forwardCompletion", value: boolean) => {
    setDraft((current) => ({ ...current, watchdog: { ...current.watchdog, [key]: value } }));
  }, []);

  const setAutoInstructions = useCallback((value: boolean) => {
    setDraft((current) => ({ ...current, autoInstructions: value }));
  }, []);

  const setCollaborationMode = useCallback((mode: RouterCollaborationMode) => {
    setDraft((current) => ({ ...current, collaborationMode: mode }));
  }, []);

  const setNumberFieldText = useCallback((key: NumberKey, text: string) => {
    setNumberText((current) => ({ ...current, [key]: text }));
  }, []);

  const save = useCallback(async () => {
    setLocalError(null);
    let candidate: RouterSettings = draft;
    for (const def of NUMBER_FIELD_DEFS) {
      const parsed = parseNumberText(numberText[def.key], def);
      if (parsed === null) {
        const range = allowsZero(def)
          ? `0–${maxValue(def) ?? 100} 的${def.integer ? "整数" : "数值"}`
          : `正${def.integer ? "整数" : "数值"}`;
        setLocalError(`「${def.label}」需要为${range}`);
        return;
      }
      candidate = writeNumberField(candidate, def.key, parsed);
    }
    const result = routerSettingsSchema.safeParse(candidate);
    if (!result.success) {
      setLocalError(zodIssuesText(result.error.issues));
      return;
    }
    if (revision === null) {
      setLocalError("配置尚未加载，无法保存");
      return;
    }
    const saved = await settings.save(result.data, revision);
    if (!saved) return;
    toast.show("路由配置已保存", { variant: "success" });
  }, [draft, numberText, revision, settings, toast]);

  const reset = useCallback(async () => {
    setLocalError(null);
    setEditingFallbackIndex(null);
    const saved = await settings.reset();
    if (!saved) return;
    toast.show("路由配置已恢复默认", { variant: "success" });
  }, [settings, toast]);

  if (settings.status === "loading") return <Loading />;

  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <ScrollView style={[styles.page, { backgroundColor: colors.surface0 }]} contentContainerStyle={styles.content}>
        <Text style={[styles.title, { color: colors.foreground }]}>模型路由配置</Text>
        <Text style={[styles.body, { color: colors.statusDanger }]}>
          {settings.status === "invalid" ? `已保存的配置无法解析：${settings.error}` : `配置加载失败：${settings.error}`}
        </Text>
        <SettingsAction
          label="恢复默认"
          hint="清除无法解析的配置并回到默认值"
          actionLabel="恢复默认"
          onPress={() => void reset()}
        />
      </ScrollView>
    );
  }

  const catalogReady = providersHostId === props.host.id && providersStatus !== "loading";

  const providerSelectOptions = (profile: RoleProfile): SelectOption[] =>
    buildSelectOptions(
      providers.map((entry) => ({ value: entry.provider, label: entry.label ?? entry.provider })),
      profile.provider,
    );

  const modelSelectOptions = (profile: RoleProfile): SelectOption[] => {
    const provider = providers.find((entry) => entry.provider === profile.provider);
    const models = provider?.models ?? [];
    return buildSelectOptions(
      models.map((model) => ({ value: model.id, label: model.label ?? model.id })),
      profile.model,
    );
  };

  const modeSelectOptions = (profile: RoleProfile): SelectOption[] => {
    const provider = providers.find((entry) => entry.provider === profile.provider);
    const modes = provider?.modes ?? [];
    return buildSelectOptions(
      [{ value: "", label: "默认" }, ...modes.map((mode) => ({ value: mode.id, label: mode.label ?? mode.id }))],
      profile.modeId,
    );
  };

  const thinkingSelectOptions = (profile: RoleProfile): SelectOption[] => {
    const provider = providers.find((entry) => entry.provider === profile.provider);
    const model = provider?.models?.find((entry) => entry.id === profile.model);
    const options = model?.thinkingOptions ?? [];
    return buildSelectOptions(
      [{ value: "", label: "默认" }, ...options.map((option) => ({ value: option.id, label: option.label ?? option.id }))],
      profile.thinkingOptionId,
    );
  };

  const activeProfile = draft.roles[selectedRole];
  const activeFallbacks = draft.roleFallbacks[selectedRole];
  const editingFallback =
    editingFallbackIndex !== null ? activeFallbacks[editingFallbackIndex] : undefined;

  return (
    <ScrollView style={[styles.page, { backgroundColor: colors.surface0 }]} contentContainerStyle={styles.content}>
      <View style={styles.headRow}>
        <View style={styles.headText}>
          <Text style={[styles.title, { color: colors.foreground }]}>模型路由配置</Text>
          <Text style={[styles.subtitle, { color: colors.foregroundMuted }]}>
            按角色配置委派模型、并发与看门狗参数（保存在当前主机）。
          </Text>
        </View>
        <View style={styles.headActions}>
          <Pressable
            onPress={() => void reset()}
            disabled={settings.saving || !catalogReady}
            style={({ pressed }) => [
              styles.button,
              {
                backgroundColor: pressed ? colors.surface2 : colors.surface1,
                borderColor: colors.border,
              },
              (settings.saving || !catalogReady) ? styles.disabled : undefined,
            ]}
          >
            <Text style={[styles.buttonText, { color: colors.foreground }]}>恢复默认</Text>
          </Pressable>
          <Pressable
            onPress={() => void save()}
            disabled={settings.saving || !catalogReady}
            style={({ pressed }) => [
              styles.button,
              {
                backgroundColor: colors.accent,
                borderColor: colors.accent,
                opacity: pressed ? 0.85 : 1,
              },
              (settings.saving || !catalogReady) ? styles.disabled : undefined,
            ]}
          >
            <Text style={[styles.buttonText, { color: colors.accentForeground }]}>
              {settings.saving ? "保存中…" : "保存"}
            </Text>
          </Pressable>
        </View>
      </View>

      {localError ? <Text style={[styles.error, { color: colors.statusDanger }]}>{localError}</Text> : null}
      {settings.saveError ? (
        <Text style={[styles.error, { color: colors.statusDanger }]}>
          保存或恢复失败：{settings.saveError}
        </Text>
      ) : null}

      <SettingsSection title="常规">
        <SettingsCard>
          <SettingsSwitch
            label="默认启用路由指引"
            hint="新建交互会话时自动注入编排指引；可在输入框开关按会话覆盖，关闭后仍保留 4 个路由工具"
            value={draft.autoInstructions}
            onValueChange={setAutoInstructions}
          />
          <SettingsSwitch
            label={`默认启用 ${COLLABORATION_MODE_LABELS.fusion}`}
            hint="新建工单默认使用 Fusion 协作；可在此关闭为 Classic。输入框旁的开关按会话覆盖"
            value={draft.collaborationMode === "fusion"}
            onValueChange={(value) => setCollaborationMode(value ? "fusion" : "classic")}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="角色模型"
        trailing={
          <Pressable
            onPress={() => setProvidersNonce((nonce) => nonce + 1)}
            disabled={providersStatus === "loading"}
            style={({ pressed }) => [
              styles.inlineButton,
              {
                backgroundColor: pressed ? colors.surface2 : colors.surface1,
                borderColor: colors.border,
              },
              providersStatus === "loading" ? styles.disabled : undefined,
            ]}
          >
            <Icon name="RefreshCw" size={12} color={colors.foregroundMuted} />
            <Text style={[styles.inlineButtonText, { color: colors.foregroundMuted }]}>
              {providersStatus === "loading" ? "刷新中…" : `刷新目录 (${providers.length})`}
            </Text>
          </Pressable>
        }
      >
        {providersStatus === "error" ? (
          <Text style={[styles.error, { color: colors.statusDanger }]}>
            目录加载失败：{providersError ?? "未知错误"}，请点击右上角刷新重试
          </Text>
        ) : null}

        <View style={[styles.roleTabs, { backgroundColor: colors.surface1, borderColor: colors.border }]}>
          {ROUTER_ROLES.map((role) => {
            const active = role === selectedRole;
            const fallbackCount = draft.roleFallbacks[role].length;
            return (
              <Pressable
                key={role}
                onPress={() => selectRole(role)}
                style={({ pressed }) => [
                  styles.roleTab,
                  active
                    ? { backgroundColor: colors.accent }
                    : pressed
                      ? { backgroundColor: colors.surface2 }
                      : undefined,
                ]}
              >
                <Text
                  style={[
                    styles.roleTabText,
                    { color: active ? colors.accentForeground : colors.foreground },
                  ]}
                >
                  {ROLE_CATALOG[role].label}
                </Text>
                {fallbackCount > 0 ? (
                  <Text
                    style={[
                      styles.roleTabBadge,
                      { color: active ? colors.accentForeground : colors.foregroundMuted },
                    ]}
                  >
                    +{fallbackCount}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </View>

        <SettingsCard>
          <SettingsRow
            label={`${ROLE_CATALOG[selectedRole].label}（${selectedRole}）`}
            hint={ROLE_CATALOG[selectedRole].shortHint}
          />
          <SettingsSelect
            label="Provider"
            value={activeProfile.provider}
            options={providerSelectOptions(activeProfile)}
            onValueChange={(value) => applyRolePatch(selectedRole, { provider: value })}
            disabled={!catalogReady}
          />
          <SettingsSelect
            label="模型"
            value={activeProfile.model}
            options={modelSelectOptions(activeProfile)}
            onValueChange={(value) => applyRolePatch(selectedRole, { model: value })}
            disabled={!catalogReady}
          />
          <SettingsSelect
            label="模式"
            value={activeProfile.modeId ?? ""}
            options={modeSelectOptions(activeProfile)}
            onValueChange={(value) => applyRolePatch(selectedRole, { modeId: value })}
            disabled={!catalogReady}
          />
          <SettingsSelect
            label="思考档位"
            value={activeProfile.thinkingOptionId ?? ""}
            options={thinkingSelectOptions(activeProfile)}
            onValueChange={(value) => applyRolePatch(selectedRole, { thinkingOptionId: value })}
            disabled={!catalogReady}
          />
        </SettingsCard>

        <SettingsCard>
          <SettingsRow
            label="备用模型（Fallback）"
            hint="主模型不可用或触发配额阈值时按顺序切换"
          >
            <Pressable
              onPress={() => addFallback(selectedRole)}
              disabled={!catalogReady}
              style={({ pressed }) => [
                styles.inlineButton,
                {
                  backgroundColor: pressed ? colors.surface2 : colors.surface0,
                  borderColor: colors.border,
                },
                !catalogReady ? styles.disabled : undefined,
              ]}
            >
              <Icon name="Plus" size={13} color={colors.foreground} />
              <Text style={[styles.inlineButtonText, { color: colors.foreground }]}>添加</Text>
            </Pressable>
          </SettingsRow>

          {activeFallbacks.length === 0 ? (
            <View style={styles.emptyFallback}>
              <Text style={[styles.emptyFallbackText, { color: colors.foregroundMuted }]}>
                未配置备用模型
              </Text>
            </View>
          ) : (
            activeFallbacks.map((fallback, index) => {
              const summary = summarizeProfile(fallback, providers);
              return (
                <View
                  key={`${selectedRole}:fallback:${index}`}
                  style={[styles.fallbackRow, { borderTopColor: colors.border }]}
                >
                  <Pressable
                    onPress={() => setEditingFallbackIndex(index)}
                    disabled={!catalogReady}
                    style={styles.fallbackSummary}
                  >
                    <Text
                      numberOfLines={1}
                      style={[styles.fallbackHeadline, { color: colors.foreground }]}
                    >
                      #{index + 1} {summary.headline}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[styles.fallbackMeta, { color: colors.foregroundMuted }]}
                    >
                      {summary.meta}
                    </Text>
                  </Pressable>
                  <View style={styles.fallbackActions}>
                    <Pressable
                      accessibilityLabel={`编辑备用模型 ${index + 1}`}
                      onPress={() => setEditingFallbackIndex(index)}
                      disabled={!catalogReady}
                      style={({ pressed }) => [
                        styles.iconButton,
                        { backgroundColor: pressed ? colors.surface2 : colors.surface0, borderColor: colors.border },
                        !catalogReady ? styles.disabled : undefined,
                      ]}
                    >
                      <Icon name="Pencil" size={13} color={colors.foreground} />
                    </Pressable>
                    <Pressable
                      accessibilityLabel={`上移备用模型 ${index + 1}`}
                      onPress={() => moveFallback(selectedRole, index, -1)}
                      disabled={index === 0 || !catalogReady}
                      style={({ pressed }) => [
                        styles.iconButton,
                        { backgroundColor: pressed ? colors.surface2 : colors.surface0, borderColor: colors.border },
                        (index === 0 || !catalogReady) ? styles.disabled : undefined,
                      ]}
                    >
                      <Icon name="ChevronUp" size={14} color={colors.foreground} />
                    </Pressable>
                    <Pressable
                      accessibilityLabel={`下移备用模型 ${index + 1}`}
                      onPress={() => moveFallback(selectedRole, index, 1)}
                      disabled={index === activeFallbacks.length - 1 || !catalogReady}
                      style={({ pressed }) => [
                        styles.iconButton,
                        { backgroundColor: pressed ? colors.surface2 : colors.surface0, borderColor: colors.border },
                        (index === activeFallbacks.length - 1 || !catalogReady) ? styles.disabled : undefined,
                      ]}
                    >
                      <Icon name="ChevronDown" size={14} color={colors.foreground} />
                    </Pressable>
                    <Pressable
                      accessibilityLabel={`删除备用模型 ${index + 1}`}
                      onPress={() => removeFallback(selectedRole, index)}
                      disabled={!catalogReady}
                      style={({ pressed }) => [
                        styles.iconButton,
                        { backgroundColor: pressed ? colors.surface2 : colors.surface0, borderColor: colors.border },
                        !catalogReady ? styles.disabled : undefined,
                      ]}
                    >
                      <Icon name="Trash2" size={13} color={colors.statusDanger} />
                    </Pressable>
                  </View>
                </View>
              );
            })
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="并发与审查限制">
        <SettingsCard>
          {NUMBER_FIELD_DEFS.filter((def) => def.key.startsWith("limits.")).map((def) => (
            <SettingsInput
              key={`${formEpoch}:${def.key}`}
              label={def.label}
              hint={def.hint}
              placeholder={
                allowsZero(def)
                  ? `0–${maxValue(def) ?? 100}`
                  : def.integer
                    ? "正整数"
                    : "正数值"
              }
              initialValue={numberText[def.key]}
              onChangeText={(text) => setNumberFieldText(def.key, text)}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="看门狗">
        <SettingsCard>
          <SettingsSwitch
            label="启用看门狗"
            hint="定期巡检活跃运行并按阈值告警"
            value={draft.watchdog.enabled}
            onValueChange={(value) => setWatchdogFlag("enabled", value)}
          />
          <SettingsSwitch
            label="转发完成摘要"
            hint="子会话完成后向父主控排队转发末轮摘要"
            value={draft.watchdog.forwardCompletion}
            onValueChange={(value) => setWatchdogFlag("forwardCompletion", value)}
          />
          {draft.watchdog.enabled
            ? NUMBER_FIELD_DEFS.filter((def) => def.key.startsWith("watchdog.")).map((def) => (
                <SettingsInput
                  key={`${formEpoch}:${def.key}`}
                  label={def.label}
                  hint={def.hint}
                  placeholder={def.integer ? "正整数" : "正数值"}
                  initialValue={numberText[def.key]}
                  onChangeText={(text) => setNumberFieldText(def.key, text)}
                />
              ))
            : null}
        </SettingsCard>
      </SettingsSection>

      <Modal
        title={
          editingFallbackIndex !== null
            ? `${ROLE_CATALOG[selectedRole].label} · 备用模型 #${editingFallbackIndex + 1}`
            : "备用模型"
        }
        open={editingFallback !== undefined}
        onOpenChange={(open) => {
          if (!open) setEditingFallbackIndex(null);
        }}
      >
        {editingFallback !== undefined && editingFallbackIndex !== null ? (
          <Modal.Content>
            <SettingsCard>
              <SettingsSelect
                label="Provider"
                value={editingFallback.provider}
                options={providerSelectOptions(editingFallback)}
                onValueChange={(value) =>
                  applyFallbackPatch(selectedRole, editingFallbackIndex, { provider: value })
                }
                disabled={!catalogReady}
              />
              <SettingsSelect
                label="模型"
                value={editingFallback.model}
                options={modelSelectOptions(editingFallback)}
                onValueChange={(value) =>
                  applyFallbackPatch(selectedRole, editingFallbackIndex, { model: value })
                }
                disabled={!catalogReady}
              />
              <SettingsSelect
                label="模式"
                value={editingFallback.modeId ?? ""}
                options={modeSelectOptions(editingFallback)}
                onValueChange={(value) =>
                  applyFallbackPatch(selectedRole, editingFallbackIndex, { modeId: value })
                }
                disabled={!catalogReady}
              />
              <SettingsSelect
                label="思考档位"
                value={editingFallback.thinkingOptionId ?? ""}
                options={thinkingSelectOptions(editingFallback)}
                onValueChange={(value) =>
                  applyFallbackPatch(selectedRole, editingFallbackIndex, {
                    thinkingOptionId: value,
                  })
                }
                disabled={!catalogReady}
              />
            </SettingsCard>
            <View style={styles.modalFooter}>
              <Pressable
                onPress={() => removeFallback(selectedRole, editingFallbackIndex)}
                style={({ pressed }) => [
                  styles.button,
                  {
                    backgroundColor: pressed ? colors.surface2 : colors.surface1,
                    borderColor: colors.border,
                  },
                ]}
              >
                <Text style={[styles.buttonText, { color: colors.statusDanger }]}>删除</Text>
              </Pressable>
              <Pressable
                onPress={() => setEditingFallbackIndex(null)}
                style={({ pressed }) => [
                  styles.button,
                  {
                    backgroundColor: colors.accent,
                    borderColor: colors.accent,
                    opacity: pressed ? 0.85 : 1,
                  },
                ]}
              >
                <Text style={[styles.buttonText, { color: colors.accentForeground }]}>完成</Text>
              </Pressable>
            </View>
          </Modal.Content>
        ) : null}
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  content: { maxWidth: 860, width: "100%", alignSelf: "center", padding: 16, gap: 16 },
  headRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  headText: { flex: 1, minWidth: 220, gap: 4 },
  headActions: { flexDirection: "row", alignItems: "center", gap: 8 },
  title: { fontSize: 18, fontWeight: "700" },
  subtitle: { fontSize: 12, lineHeight: 17 },
  error: { fontSize: 12, lineHeight: 17 },
  body: { fontSize: 12, lineHeight: 17 },
  button: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
  },
  buttonText: { fontSize: 13, fontWeight: "600" },
  inlineButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: 1,
  },
  inlineButtonText: { fontSize: 12, fontWeight: "500" },
  roleTabs: {
    flexDirection: "row",
    flexWrap: "wrap",
    padding: 4,
    borderRadius: 10,
    borderWidth: 1,
    gap: 4,
  },
  roleTab: {
    flex: 1,
    minWidth: 72,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingVertical: 7,
    paddingHorizontal: 10,
    borderRadius: 7,
  },
  roleTabText: { fontSize: 13, fontWeight: "600" },
  roleTabBadge: { fontSize: 11, fontWeight: "600" },
  emptyFallback: { paddingHorizontal: 14, paddingVertical: 10 },
  emptyFallbackText: { fontSize: 12 },
  fallbackRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  fallbackSummary: { flex: 1, gap: 2 },
  fallbackHeadline: { fontSize: 13, fontWeight: "600" },
  fallbackMeta: { fontSize: 12 },
  fallbackActions: { flexDirection: "row", alignItems: "center", gap: 6 },
  iconButton: {
    width: 28,
    height: 28,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  modalFooter: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
  },
  disabled: { opacity: 0.45 },
});
