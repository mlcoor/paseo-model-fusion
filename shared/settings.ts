import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const ROUTER_ROLES = ["research", "plan", "impl", "review"] as const;

export type RouterRole = (typeof ROUTER_ROLES)[number];

export const ROUTER_COLLABORATION_MODES = ["fusion", "classic"] as const;

export type RouterCollaborationMode = (typeof ROUTER_COLLABORATION_MODES)[number];

export interface RoleProfile {
  provider: string;
  model: string;
  modeId?: string;
  thinkingOptionId?: string;
  features?: Record<string, unknown>;
}

export const roleProfileSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  modeId: z.string().min(1).optional(),
  thinkingOptionId: z.string().min(1).optional(),
  features: z.record(z.string(), z.unknown()).optional(),
});

const defaultRoles = {
  research: {
    provider: "pi",
    model: "magpie/group/deepseep-flash",
    thinkingOptionId: "high",
  },
  plan: {
    provider: "antigravity",
    model: "gemini-4-neon",
    modeId: "full-access",
    thinkingOptionId: "high",
  },
  impl: {
    provider: "pi",
    model: "magpie/group/deepseep-flash",
    thinkingOptionId: "high",
  },
  review: {
    provider: "codex",
    model: "company/gpt-6.2-sol",
    modeId: "full-access",
    thinkingOptionId: "high",
  },
} satisfies Record<RouterRole, RoleProfile>;

const DEFAULT_MAX_CONCURRENT_BY_ROLE: Record<RouterRole, number> = {
  research: 6,
  plan: 3,
  impl: 5,
  review: 5,
};

const maxConcurrentByRoleSchema = z.object({
  research: z.number().int().positive().default(DEFAULT_MAX_CONCURRENT_BY_ROLE.research),
  plan: z.number().int().positive().default(DEFAULT_MAX_CONCURRENT_BY_ROLE.plan),
  impl: z.number().int().positive().default(DEFAULT_MAX_CONCURRENT_BY_ROLE.impl),
  review: z.number().int().positive().default(DEFAULT_MAX_CONCURRENT_BY_ROLE.review),
});

export const routerSettingsSchema = z.object({
  autoInstructions: z.boolean().default(true),
  collaborationMode: z.enum(ROUTER_COLLABORATION_MODES).default("fusion"),
  limits: z
    .object({
      maxConcurrentByRole: maxConcurrentByRoleSchema.prefault({}),
      maxReviewRounds: z.number().int().positive().default(2),
      minRemainingQuotaPct: z.number().min(0).max(100).default(0),
    })
    .prefault({}),
  watchdog: z
    .object({
      enabled: z.boolean().default(true),
      pollIntervalMinutes: z.number().positive().default(2),
      silenceTimeoutMinutes: z.number().positive().default(20),
      maxTurnMinutes: z.number().positive().default(120),
      maxConsecutiveFailures: z.number().int().positive().default(3),
      alertCooldownMinutes: z.number().positive().default(30),
      forwardCompletion: z.boolean().default(true),
    })
    .prefault({}),
  roles: z
    .object({
      research: roleProfileSchema.default(defaultRoles.research),
      plan: roleProfileSchema.default(defaultRoles.plan),
      impl: roleProfileSchema.default(defaultRoles.impl),
      review: roleProfileSchema.default(defaultRoles.review),
    })
    .prefault({}),
  roleFallbacks: z
    .object({
      research: z.array(roleProfileSchema).default([]),
      plan: z.array(roleProfileSchema).default([]),
      impl: z.array(roleProfileSchema).default([]),
      review: z.array(roleProfileSchema).default([]),
    })
    .prefault({}),
});

export type RouterSettings = z.infer<typeof routerSettingsSchema>;
export type RouterSettingsSchema = typeof routerSettingsSchema;

export const DEFAULT_ROUTER_SETTINGS: RouterSettings = routerSettingsSchema.parse({});

function parseCollaborationMode(value: unknown): RouterCollaborationMode | undefined {
  if (value === "fusion" || value === "classic") return value;
  return undefined;
}

export function resolveCollaborationMode(
  defaultMode: RouterCollaborationMode,
  metadataOverride: unknown,
): RouterCollaborationMode {
  return parseCollaborationMode(metadataOverride) ?? defaultMode;
}

export function toggleCollaborationModeOverride(
  defaultMode: RouterCollaborationMode,
  nextMode: RouterCollaborationMode,
): RouterCollaborationMode | null {
  return nextMode === defaultMode ? null : nextMode;
}

export const routerSettings = defineSettings({
  id: "paseo-model-router",
  scope: "host",
  version: 1,
  schema: routerSettingsSchema,
});
