import {
  type RouterGuidanceMode,
  ROUTER_LABELS,
  resolveInstructionsEnabled,
  toggleInstructionsOverride,
} from "./instructions.ts";
import type { RouterSettings } from "./settings.ts";

type GuidanceDefaults = Pick<RouterSettings, "autoInstructions">;
export type GuidanceMode = RouterGuidanceMode;

export function allowsRouting(mode: GuidanceMode, manual: boolean | undefined) {
  return mode !== "off" || manual === true;
}

export const GUIDANCE_OPTIONS = [
  { value: "off", label: "关闭", description: "仅保留手动协作工具" },
  { value: "on", label: "开启", description: "自动注入协作指引" },
] as const;

export function resolveGuidance(
  defaults: GuidanceDefaults,
  metadata: Readonly<Record<string, unknown>>,
): GuidanceMode {
  return resolveInstructionsEnabled(defaults.autoInstructions, metadata[ROUTER_LABELS.instructions])
    ? "on"
    : "off";
}

export function guidanceSettings(mode: GuidanceMode): GuidanceDefaults {
  return { autoInstructions: mode === "on" };
}

export function guidancePatch(defaults: GuidanceDefaults, mode: GuidanceMode) {
  return {
    [ROUTER_LABELS.instructions]: toggleInstructionsOverride(
      defaults.autoInstructions,
      mode === "on",
    ),
  };
}
