import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import type { RoleProfile, RouterRole } from "./types";

const roleProfileSchema = z.object({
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

export const routerSettingsSchema = z.object({
  limits: z
    .object({
      maxConcurrentWriteReview: z.number().int().positive().default(5),
      maxConcurrentResearch: z.number().int().positive().default(6),
      maxReviewRounds: z.number().int().positive().default(2),
    })
    .prefault({}),
  watchdog: z
    .object({
      enabled: z.boolean().default(true),
      pollIntervalMinutes: z.number().positive().default(2),
      silenceTimeoutMinutes: z.number().positive().default(20),
      maxTurnMinutes: z.number().positive().default(60),
      maxConsecutiveFailures: z.number().int().positive().default(3),
      alertCooldownMinutes: z.number().positive().default(30),
    })
    .prefault({}),
  roles: z
    .object({
      research: roleProfileSchema,
      plan: roleProfileSchema,
      impl: roleProfileSchema,
      review: roleProfileSchema,
    })
    .default(defaultRoles),
});

export type RouterSettings = z.infer<typeof routerSettingsSchema>;
export type RouterSettingsSchema = typeof routerSettingsSchema;

export const routerSettings = defineSettings({
  id: "paseo-model-router",
  scope: "host",
  version: 1,
  schema: routerSettingsSchema,
});
