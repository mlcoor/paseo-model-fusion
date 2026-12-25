import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const ROUTER_ROLES = ["research", "plan", "impl", "review"] as const;

export type RouterRole = (typeof ROUTER_ROLES)[number];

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
  limits: z
    .object({
      maxConcurrentByRole: maxConcurrentByRoleSchema.prefault({}),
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
      implSpinMinutes: z.number().positive().default(20),
      implSpinReadThreshold: z.number().int().positive().default(24),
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

export const routerSettings = defineSettings({
  id: "paseo-model-fusion",
  scope: "host",
  version: 1,
  schema: routerSettingsSchema,
});
