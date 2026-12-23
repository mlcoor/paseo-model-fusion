import type { PluginHostProps } from "@getpaseo/plugin/client";

export interface ActivityTypography {
  title: number;
  base: number;
  baseLineHeight: number;
  sm: number;
  smLineHeight: number;
  content: number;
  contentLineHeight: number;
  code: number;
  codeLineHeight: number;
  monoFontFamily: string;
}

function resolveMonoFontFamily(platform: PluginHostProps["layout"]["platform"]): string {
  if (platform === "ios") return "Menlo";
  if (platform === "android") return "monospace";
  return "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
}

export function resolveActivityTypography(
  theme: PluginHostProps["theme"],
  platform: PluginHostProps["layout"]["platform"],
): ActivityTypography {
  // 宿主按 Appearance 设置更新 theme.fontSize，插件跟随同一 token，不再按移动端另设下限或倍率。
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const content = theme.fontSize?.content ?? theme.fontSize?.base ?? 15;
  const code = theme.fontSize?.code ?? 12;
  return {
    title: base,
    base,
    baseLineHeight: Math.round(1.4 * base),
    sm,
    smLineHeight: Math.round(1.4 * sm),
    content,
    contentLineHeight: Math.round(1.4 * content),
    code,
    codeLineHeight: Math.round(1.5 * code),
    monoFontFamily: resolveMonoFontFamily(platform),
  };
}
