import type { PluginHostProps } from "@getpaseo/plugin/client";

export interface ActivityTypography {
  title: number;
  titleLineHeight: number;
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
  // 侧边栏以宿主 Interface token（sm/base/lg）建立标题到正文的递减层级，防止正文或代码字号反超外层标题。
  const base = theme.fontSize?.base ?? 14;
  const sm = Math.min(theme.fontSize?.sm ?? Math.max(10, base - 2), base);
  const title = Math.max(theme.fontSize?.lg ?? base + 2, base + 1);
  const maxBody = Math.max(sm, base - 1);
  const content = Math.max(sm, Math.min(theme.fontSize?.content ?? maxBody, maxBody));
  const code = Math.min(theme.fontSize?.code ?? sm, content);
  return {
    title,
    titleLineHeight: Math.round(1.35 * title),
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
