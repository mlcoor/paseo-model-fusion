export const SUPPORTED_LOCALES = ["en", "zh-CN"] as const;

export type AppLocale = (typeof SUPPORTED_LOCALES)[number];

export function resolveAppLocale(
  locale: string | null | undefined,
  fallback: AppLocale = "en",
): AppLocale {
  const normalized = typeof locale === "string" ? locale.trim().toLowerCase() : "";
  if (normalized.length === 0) return fallback;
  if (normalized.startsWith("zh")) return "zh-CN";
  return "en";
}

export function isZhLocale(locale: AppLocale): boolean {
  return locale === "zh-CN";
}
