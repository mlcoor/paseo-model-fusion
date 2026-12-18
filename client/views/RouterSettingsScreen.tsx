import { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { getPaseoClient, useSettings } from "@getpaseo/plugin/client";
import {
  Loading,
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
  routerSettings,
  routerSettingsSchema,
  type RoleProfile,
  type RouterRole,
  type RouterSettings,
} from "../../shared/settings";
import {
  addFallbackItem,
  buildSelectOptions,
  moveFallbackItem,
  removeFallbackItem,
  resolveRoleCascade,
  type ProviderOption,
  type SelectOption,
} from "../../shared/role-options";

const ROLE_LABELS: Record<RouterRole, string> = {
  research: "调研",
  plan: "规划",
  impl: "实现",
  review: "审查",
};

const ROLE_HINTS: Record<RouterRole, string> = {
  research: "只读调查类子会话",
  plan: "方案设计类子会话",
  impl: "写入/修复类子会话",
  review: "代码审查类子会话",
};

interface NumberFieldDef {
  key: string;
  label: string;
  hint: string;
  integer: boolean;
  allowZero?: boolean;
  max?: number;
}

const NUMBER_FIELD_DEFS = [
  { key: "limits.maxConcurrentWriteReview", label: "写入/审查并发上限", hint: "同时活跃的实现与审查子会话数量", integer: true },
  { key: "limits.maxConcurrentResearch", label: "调研并发上限", hint: "同时活跃的只读调研子会话数量", integer: true },
  { key: "limits.maxReviewRounds", label: "复审轮数上限", hint: "超过后挂起并转推其他工单", integer: true },
  { key: "limits.minRemainingQuotaPct", label: "配额回退阈值 (%)", hint: "剩余配额百分比小于等于该阈值时视为耗尽并回退备用模型；0 表示仅在 0% 耗尽时回退", integer: false, allowZero: true, max: 100 },
  { key: "watchdog.pollIntervalMinutes", label: "轮询间隔（分钟）", hint: "看门狗巡检活跃运行的周期", integer: false },
  { key: "watchdog.silenceTimeoutMinutes", label: "静默超时（分钟）", hint: "超过后触发静默告警", integer: false },
  { key: "watchdog.maxTurnMinutes", label: "单轮最长（分钟）", hint: "单轮运行超过后触发轮次超时告警", integer: false },
  { key: "watchdog.maxConsecutiveFailures", label: "连续失败阈值", hint: "连续失败达到该次数后升级告警", integer: true },
  { key: "watchdog.alertCooldownMinutes", label: "告警冷却（分钟）", hint: "同一告警在该时间窗内只发送一次", integer: false },
  { key: "contextHandoff.cooldownMinutes", label: "Handoff 冷却（分钟）", hint: "同一会话在该时间窗内最多收到一次上下文提醒", integer: false },
  { key: "contextHandoff.thresholds.orchestrator", label: "主控阈值 (%)", hint: "主控上下文占比达到该值时提醒交接；0 表示禁用", integer: true, allowZero: true, max: 100 },
  { key: "contextHandoff.thresholds.research", label: "调研阈值 (%)", hint: "research 子会话上下文占比达到该值时附带续办提醒；0 表示禁用", integer: true, allowZero: true, max: 100 },
  { key: "contextHandoff.thresholds.plan", label: "规划阈值 (%)", hint: "plan 子会话上下文占比达到该值时附带续办提醒；0 表示禁用", integer: true, allowZero: true, max: 100 },
  { key: "contextHandoff.thresholds.impl", label: "实现阈值 (%)", hint: "impl 子会话上下文占比达到该值时附带续办提醒；0 表示禁用", integer: true, allowZero: true, max: 100 },
  { key: "contextHandoff.thresholds.review", label: "审查阈值 (%)", hint: "review 子会话上下文占比达到该值时附带续办提醒；0 表示禁用", integer: true, allowZero: true, max: 100 },
] as const satisfies readonly NumberFieldDef[];

type NumberKey = (typeof NUMBER_FIELD_DEFS)[number]["key"];
type NumberText = Record<NumberKey, string>;

const NUMBER_KEYS = NUMBER_FIELD_DEFS.map((def) => def.key) as NumberKey[];

const DEFAULT_SETTINGS: RouterSettings = routerSettingsSchema.parse({});

function readNumberField(values: RouterSettings, key: NumberKey): number {
  switch (key) {
    case "limits.maxConcurrentWriteReview": return values.limits.maxConcurrentWriteReview;
    case "limits.maxConcurrentResearch": return values.limits.maxConcurrentResearch;
    case "limits.maxReviewRounds": return values.limits.maxReviewRounds;
    case "limits.minRemainingQuotaPct": return values.limits.minRemainingQuotaPct;
    case "watchdog.pollIntervalMinutes": return values.watchdog.pollIntervalMinutes;
    case "watchdog.silenceTimeoutMinutes": return values.watchdog.silenceTimeoutMinutes;
    case "watchdog.maxTurnMinutes": return values.watchdog.maxTurnMinutes;
    case "watchdog.maxConsecutiveFailures": return values.watchdog.maxConsecutiveFailures;
    case "watchdog.alertCooldownMinutes": return values.watchdog.alertCooldownMinutes;
    case "contextHandoff.cooldownMinutes": return values.contextHandoff.cooldownMinutes;
    case "contextHandoff.thresholds.orchestrator": return values.contextHandoff.thresholds.orchestrator;
    case "contextHandoff.thresholds.research": return values.contextHandoff.thresholds.research;
    case "contextHandoff.thresholds.plan": return values.contextHandoff.thresholds.plan;
    case "contextHandoff.thresholds.impl": return values.contextHandoff.thresholds.impl;
    case "contextHandoff.thresholds.review": return values.contextHandoff.thresholds.review;
  }
}

function writeNumberField(values: RouterSettings, key: NumberKey, parsed: number): RouterSettings {
  switch (key) {
    case "limits.maxConcurrentWriteReview":
      return { ...values, limits: { ...values.limits, maxConcurrentWriteReview: parsed } };
    case "limits.maxConcurrentResearch":
      return { ...values, limits: { ...values.limits, maxConcurrentResearch: parsed } };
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
    case "contextHandoff.cooldownMinutes":
      return {
        ...values,
        contextHandoff: { ...values.contextHandoff, cooldownMinutes: parsed },
      };
    case "contextHandoff.thresholds.orchestrator":
      return {
        ...values,
        contextHandoff: {
          ...values.contextHandoff,
          thresholds: { ...values.contextHandoff.thresholds, orchestrator: parsed },
        },
      };
    case "contextHandoff.thresholds.research":
      return {
        ...values,
        contextHandoff: {
          ...values.contextHandoff,
          thresholds: { ...values.contextHandoff.thresholds, research: parsed },
        },
      };
    case "contextHandoff.thresholds.plan":
      return {
        ...values,
        contextHandoff: {
          ...values.contextHandoff,
          thresholds: { ...values.contextHandoff.thresholds, plan: parsed },
        },
      };
    case "contextHandoff.thresholds.impl":
      return {
        ...values,
        contextHandoff: {
          ...values.contextHandoff,
          thresholds: { ...values.contextHandoff.thresholds, impl: parsed },
        },
      };
    case "contextHandoff.thresholds.review":
      return {
        ...values,
        contextHandoff: {
          ...values.contextHandoff,
          thresholds: { ...values.contextHandoff.thresholds, review: parsed },
        },
      };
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

export function RouterSettingsScreen(props: PluginSurfaceProps) {
  const colors = props.theme.colors;
  const settings = useSettings(routerSettings);
  const toast = useToast();

  const revision = settings.status === "ready" ? settings.revision : null;
  const loadedValues = settings.status === "ready" ? settings.values : null;

  const [draft, setDraft] = useState<RouterSettings>(DEFAULT_SETTINGS);
  const [numberText, setNumberText] = useState<NumberText>(() => serializeNumberText(DEFAULT_SETTINGS));
  const [formEpoch, setFormEpoch] = useState(0);
  const [commitEpoch, setCommitEpoch] = useState(0);
  const [localError, setLocalError] = useState<string | null>(null);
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

  const applyRolePatch = useCallback((role: RouterRole, patch: Partial<RoleProfile>) => {
    setDraft((current) => ({
      ...current,
      roles: {
        ...current.roles,
        [role]: resolveRoleCascade(current.roles[role], patch, providers),
      },
    }));
    setCommitEpoch((epoch) => epoch + 1);
  }, [providers]);

  const typeRoleModel = useCallback((role: RouterRole, model: string) => {
    setDraft((current) => ({
      ...current,
      roles: { ...current.roles, [role]: { ...current.roles[role], model } },
    }));
  }, []);

  const addFallback = useCallback((role: RouterRole) => {
    setDraft((current) => ({
      ...current,
      roleFallbacks: {
        ...current.roleFallbacks,
        [role]: addFallbackItem(
          current.roleFallbacks[role],
          current.roles[role],
          providers,
        ),
      },
    }));
    setCommitEpoch((epoch) => epoch + 1);
  }, [providers]);

  const removeFallback = useCallback((role: RouterRole, index: number) => {
    setDraft((current) => ({
      ...current,
      roleFallbacks: {
        ...current.roleFallbacks,
        [role]: removeFallbackItem(current.roleFallbacks[role], index),
      },
    }));
    setCommitEpoch((epoch) => epoch + 1);
  }, []);

  const moveFallback = useCallback((role: RouterRole, index: number, delta: -1 | 1) => {
    setDraft((current) => ({
      ...current,
      roleFallbacks: {
        ...current.roleFallbacks,
        [role]: moveFallbackItem(current.roleFallbacks[role], index, delta),
      },
    }));
    setCommitEpoch((epoch) => epoch + 1);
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
      setCommitEpoch((epoch) => epoch + 1);
    },
    [providers],
  );

  const typeFallbackModel = useCallback((role: RouterRole, index: number, model: string) => {
    setDraft((current) => {
      const items = current.roleFallbacks[role];
      const item = items[index];
      if (item === undefined) return current;
      const nextItems = items.map((entry, entryIndex) =>
        entryIndex === index ? { ...entry, model } : entry,
      );
      return {
        ...current,
        roleFallbacks: { ...current.roleFallbacks, [role]: nextItems },
      };
    });
  }, []);

  const setWatchdogFlag = useCallback((key: "enabled" | "forwardCompletion", value: boolean) => {
    setDraft((current) => ({ ...current, watchdog: { ...current.watchdog, [key]: value } }));
  }, []);

  const setContextHandoffEnabled = useCallback((value: boolean) => {
    setDraft((current) => ({
      ...current,
      contextHandoff: { ...current.contextHandoff, enabled: value },
    }));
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
      [{ value: "", label: "省略（使用默认）" }, ...modes.map((mode) => ({ value: mode.id, label: mode.label ?? mode.id }))],
      profile.modeId,
    );
  };

  const thinkingSelectOptions = (profile: RoleProfile): SelectOption[] => {
    const provider = providers.find((entry) => entry.provider === profile.provider);
    const model = provider?.models?.find((entry) => entry.id === profile.model);
    const options = model?.thinkingOptions ?? [];
    return buildSelectOptions(
      [{ value: "", label: "省略（使用默认）" }, ...options.map((option) => ({ value: option.id, label: option.label ?? option.id }))],
      profile.thinkingOptionId,
    );
  };

  return (
    <ScrollView style={[styles.page, { backgroundColor: colors.surface0 }]} contentContainerStyle={styles.content}>
      <View style={styles.head}>
        <Text style={[styles.title, { color: colors.foreground }]}>模型路由配置</Text>
        <Text style={[styles.subtitle, { color: colors.foregroundMuted }]}>
          按角色指定委派子会话的 provider 与模型，并调整并发、复审与看门狗参数。配置保存在当前 Paseo 主机。
        </Text>
      </View>
      {localError ? <Text style={[styles.error, { color: colors.statusDanger }]}>{localError}</Text> : null}
      {settings.saveError ? <Text style={[styles.error, { color: colors.statusDanger }]}>保存或恢复失败：{settings.saveError}</Text> : null}

      <SettingsSection title="角色模型">
        <SettingsCard>
          <SettingsRow
            label="Provider 列表"
            hint={
              providersStatus === "loading"
                ? "正在从 Paseo 读取可用 provider 与模型目录…"
                : providersStatus === "error"
                  ? `目录加载失败：${providersError ?? "未知错误"}，仍可手动填写自定义模型`
                  : `已加载 ${providers.length} 个可用 provider`
            }
          />
          <SettingsAction
            label="模型目录"
            hint="重新读取当前主机可用的 provider、模型与模式列表"
            actionLabel={providersStatus === "loading" ? "刷新中…" : "刷新"}
            onPress={() => setProvidersNonce((nonce) => nonce + 1)}
            disabled={providersStatus === "loading"}
          />
        </SettingsCard>
        {ROUTER_ROLES.map((role) => {
          const profile = draft.roles[role];
          return (
            <SettingsCard key={role}>
              <SettingsRow label={`${ROLE_LABELS[role]}（${role}）`} hint={ROLE_HINTS[role]} />
              <SettingsSelect
                label="Provider"
                hint="委派该角色时使用的 provider"
                value={profile.provider}
                options={providerSelectOptions(profile)}
                onValueChange={(value) => applyRolePatch(role, { provider: value })}
                disabled={!catalogReady}
              />
              <SettingsSelect
                label="模型"
                hint="切换 provider 时若当前模型不可用，将回退到该 provider 的默认模型"
                value={profile.model}
                options={modelSelectOptions(profile)}
                onValueChange={(value) => applyRolePatch(role, { model: value })}
                disabled={!catalogReady}
              />
              <SettingsInput
                key={`${formEpoch}:${role}:model:${commitEpoch}`}
                label="自定义模型"
                hint="下拉未覆盖时可直接填写模型 ID"
                placeholder="例如 magpie/group/deepseep-flash"
                initialValue={profile.model}
                onChangeText={(text) => typeRoleModel(role, text)}
                disabled={!catalogReady}
              />
              <SettingsSelect
                label="模式（modeId）"
                hint="provider 无模式时可省略"
                value={profile.modeId ?? ""}
                options={modeSelectOptions(profile)}
                onValueChange={(value) => applyRolePatch(role, { modeId: value })}
                disabled={!catalogReady}
              />
              <SettingsSelect
                label="思考档位（thinkingOptionId）"
                hint="模型无思考档位时可省略"
                value={profile.thinkingOptionId ?? ""}
                options={thinkingSelectOptions(profile)}
                onValueChange={(value) => applyRolePatch(role, { thinkingOptionId: value })}
                disabled={!catalogReady}
              />
              <SettingsRow
                label="备用模型（Fallback）"
                hint="主模型不可用或触发配额回退时按顺序尝试备用候选"
              />
              {draft.roleFallbacks[role].map((fallback, index) => (
                <View key={`${role}:fallback:${index}`} style={styles.fallbackItem}>
                  <SettingsRow
                    label={`备用模型 ${index + 1}`}
                    hint={`${ROLE_LABELS[role]} 的第 ${index + 1} 个备用候选`}
                  />
                  <SettingsSelect
                    label="Provider"
                    hint="备用候选使用的 provider"
                    value={fallback.provider}
                    options={providerSelectOptions(fallback)}
                    onValueChange={(value) => applyFallbackPatch(role, index, { provider: value })}
                    disabled={!catalogReady}
                  />
                  <SettingsSelect
                    label="模型"
                    hint="备用候选的模型 ID"
                    value={fallback.model}
                    options={modelSelectOptions(fallback)}
                    onValueChange={(value) => applyFallbackPatch(role, index, { model: value })}
                    disabled={!catalogReady}
                  />
                  <SettingsInput
                    key={`${formEpoch}:${role}:fallback:${index}:model:${commitEpoch}`}
                    label="自定义模型"
                    hint="下拉未覆盖时可直接填写模型 ID"
                    placeholder="例如 magpie/group/deepseep-flash"
                    initialValue={fallback.model}
                    onChangeText={(text) => typeFallbackModel(role, index, text)}
                    disabled={!catalogReady}
                  />
                  <SettingsSelect
                    label="模式（modeId）"
                    hint="provider 无模式时可省略"
                    value={fallback.modeId ?? ""}
                    options={modeSelectOptions(fallback)}
                    onValueChange={(value) => applyFallbackPatch(role, index, { modeId: value })}
                    disabled={!catalogReady}
                  />
                  <SettingsSelect
                    label="思考档位（thinkingOptionId）"
                    hint="模型无思考档位时可省略"
                    value={fallback.thinkingOptionId ?? ""}
                    options={thinkingSelectOptions(fallback)}
                    onValueChange={(value) =>
                      applyFallbackPatch(role, index, { thinkingOptionId: value })
                    }
                    disabled={!catalogReady}
                  />
                  <SettingsAction
                    label="上移备用模型"
                    hint={`将备用模型 ${index + 1} 前移一位`}
                    actionLabel="上移"
                    onPress={() => moveFallback(role, index, -1)}
                    disabled={index === 0 || !catalogReady}
                  />
                  <SettingsAction
                    label="下移备用模型"
                    hint={`将备用模型 ${index + 1} 后移一位`}
                    actionLabel="下移"
                    onPress={() => moveFallback(role, index, 1)}
                    disabled={index === draft.roleFallbacks[role].length - 1 || !catalogReady}
                  />
                  <SettingsAction
                    label="删除备用模型"
                    hint={`移除备用模型 ${index + 1}`}
                    actionLabel="删除"
                    onPress={() => removeFallback(role, index)}
                    disabled={!catalogReady}
                  />
                </View>
              ))}
              <SettingsAction
                label="添加备用模型"
                hint="追加一条备用候选，默认填入当前角色主模型或首个可用 provider/model"
                actionLabel="添加"
                onPress={() => addFallback(role)}
                disabled={!catalogReady}
              />
            </SettingsCard>
          );
        })}
      </SettingsSection>

      <SettingsSection title="并发与复审限制">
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
          {NUMBER_FIELD_DEFS.filter((def) => def.key.startsWith("watchdog.")).map((def) => (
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

      <SettingsSection title="上下文 Handoff">
        <SettingsCard>
          <SettingsSwitch
            label="启用上下文 Handoff"
            hint="按角色阈值提醒主控交接或子会话续办；0 表示该角色禁用"
            value={draft.contextHandoff.enabled}
            onValueChange={setContextHandoffEnabled}
          />
          {NUMBER_FIELD_DEFS.filter((def) => def.key.startsWith("contextHandoff.")).map((def) => (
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

      <SettingsSection title="操作">
        <SettingsCard>
          <SettingsAction
            label="保存配置"
            hint="写入当前 Paseo 主机，对所有工作区的委派生效"
            actionLabel={settings.saving ? "保存中…" : "保存"}
            onPress={() => void save()}
            disabled={settings.saving || !catalogReady}
          />
          <SettingsAction
            label="恢复默认"
            hint="清除自定义配置并回到默认值"
            actionLabel="恢复默认"
            onPress={() => void reset()}
            disabled={settings.saving || !catalogReady}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  content: { maxWidth: 860, width: "100%", alignSelf: "center", padding: 16, gap: 16 },
  head: { gap: 4 },
  title: { fontSize: 18, fontWeight: "700" },
  subtitle: { fontSize: 12, lineHeight: 17 },
  error: { fontSize: 12, lineHeight: 17 },
  body: { fontSize: 12, lineHeight: 17 },
  fallbackItem: { gap: 4, paddingTop: 8 },
});
