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

export function resolveRuntimeLocale(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fallback: AppLocale = "zh-CN",
): AppLocale {
  const raw = env.LC_ALL ?? env.LC_MESSAGES ?? env.LANGUAGE ?? env.LANG;
  const candidate = typeof raw === "string" ? raw.split(":")[0]?.split(".")[0]?.trim() ?? "" : "";
  const lower = candidate.toLowerCase();
  if (lower.length === 0 || lower === "c" || lower === "posix") return fallback;
  return resolveAppLocale(candidate, fallback);
}
