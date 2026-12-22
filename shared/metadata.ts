import {
  COLLABORATION_MODE_LABELS,
  ROUTER_LABELS,
  resolveCollaborationModeFromMetadata,
  resolveInstructionsEnabled,
  toggleInstructionsOverride,
} from "./instructions.ts";
import { toggleCollaborationModeOverride, type RouterSettings } from "./settings.ts";

type GuidanceDefaults = Pick<RouterSettings, "autoInstructions" | "collaborationMode">;
export type GuidanceMode = "off" | GuidanceDefaults["collaborationMode"];

export const GUIDANCE_OPTIONS = [
  { value: "off", label: "关闭", description: "不自动注入指引，保留手动路由工具" },
  { value: "classic", label: COLLABORATION_MODE_LABELS.classic, description: "自动注入路由指引" },
  { value: "fusion", label: COLLABORATION_MODE_LABELS.fusion, description: "自动注入路由指引，并显示新工单的协作活动" },
] as const;

export function resolveGuidance(
  defaults: GuidanceDefaults,
  metadata: Readonly<Record<string, unknown>>,
): GuidanceMode {
  if (!resolveInstructionsEnabled(defaults.autoInstructions, metadata[ROUTER_LABELS.instructions])) {
    return "off";
  }
  return resolveCollaborationModeFromMetadata(defaults.collaborationMode, metadata);
}

export function guidanceSettings(mode: GuidanceMode): GuidanceDefaults {
  return { autoInstructions: mode !== "off", collaborationMode: mode === "fusion" ? "fusion" : "classic" };
}

export function guidancePatch(defaults: GuidanceDefaults, mode: GuidanceMode) {
  const next = guidanceSettings(mode);
  const inherit = toggleInstructionsOverride(defaults.autoInstructions, next.autoInstructions) === null &&
    (mode === "off" || toggleCollaborationModeOverride(defaults.collaborationMode, next.collaborationMode) === null);
  // 两个字段作为一组覆盖，避免全局设置变化把选定的档位拆开。
  return {
    [ROUTER_LABELS.instructions]: inherit ? null : next.autoInstructions,
    [ROUTER_LABELS.collaborationMode]: inherit ? null : next.collaborationMode,
  };
}
