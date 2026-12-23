import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { isZhLocale, type AppLocale } from "./locale.ts";

export const CLEANUP_SKIP_REASONS = [
  "running",
  "waiting_permission",
  "resource_busy",
  "dirty_worktree",
  "unmerged",
  "unknown_target",
  "single_only",
] as const;

export type CleanupSkipReason = (typeof CLEANUP_SKIP_REASONS)[number];

export const FORCEABLE_CLEANUP_SKIP_REASONS = [
  "dirty_worktree",
  "unmerged",
] as const satisfies readonly CleanupSkipReason[];

export type ForceableCleanupSkipReason = (typeof FORCEABLE_CLEANUP_SKIP_REASONS)[number];

export function isForceableCleanupSkipReason(
  reason: CleanupSkipReason | null | undefined,
): reason is ForceableCleanupSkipReason {
  return reason === "dirty_worktree" || reason === "unmerged";
}

export const CLEANUP_SKIP_LABELS: Readonly<Record<CleanupSkipReason, string>> = {
  running: "存在运行中会话",
  waiting_permission: "存在等待授权的会话",
  resource_busy: "资源占用中",
  dirty_worktree: "工作区不干净",
  unmerged: "分支尚未合入基线",
  unknown_target: "无法确定清理目标",
  single_only: "失败或挂起工单仅支持单票清理",
};

const CLEANUP_SKIP_LABELS_EN: Readonly<Record<CleanupSkipReason, string>> = {
  running: "Active session running",
  waiting_permission: "Session awaiting permission",
  resource_busy: "Resource busy",
  dirty_worktree: "Dirty worktree",
  unmerged: "Branch not merged into base",
  unknown_target: "Cannot determine cleanup target",
  single_only: "Failed or suspended tickets require single-ticket cleanup",
};

export function cleanupSkipLabel(reason: CleanupSkipReason, locale: AppLocale): string {
  return isZhLocale(locale) ? CLEANUP_SKIP_LABELS[reason] : CLEANUP_SKIP_LABELS_EN[reason];
}

export const cleanupTicketPreviewSchema = z.strictObject({
  ticketId: z.string().min(1),
  title: z.string(),
  mode: z.enum(["worktree", "shared", "metadata"]),
  branch: z.string().nullable(),
  baseBranch: z.string().nullable(),
  workspaceId: z.string().nullable(),
  directory: z.string().nullable(),
  sessionCount: z.number().int().min(0),
  removable: z.boolean(),
  skipReason: z.enum(CLEANUP_SKIP_REASONS).nullable(),
  skipDetail: z.string().nullable(),
  batchSkipReason: z.enum(CLEANUP_SKIP_REASONS).nullable(),
  batchSkipDetail: z.string().nullable(),
});

export type CleanupTicketPreview = z.infer<typeof cleanupTicketPreviewSchema>;

export const cleanupPlanSchema = z.strictObject({
  generatedAt: z.string().min(1),
  tickets: z.array(cleanupTicketPreviewSchema),
});

export type CleanupPlan = z.infer<typeof cleanupPlanSchema>;

export const cleanupResultSchema = z.strictObject({
  ticketId: z.string().min(1),
  removed: z.boolean(),
  skipReason: z.enum(CLEANUP_SKIP_REASONS).nullable(),
  skipDetail: z.string().nullable(),
  remaining: z.array(z.string()),
  warnings: z.array(z.string()),
});

export type CleanupResult = z.infer<typeof cleanupResultSchema>;

export const cleanupBatchResultSchema = z.strictObject({
  results: z.array(cleanupResultSchema),
});

export type CleanupBatchResult = z.infer<typeof cleanupBatchResultSchema>;

const leadInput = z.object({
  leadAgentId: z.string().min(1),
  locale: z.string().min(1).optional(),
});
const ticketInput = leadInput.extend({
  ticketId: z.string().min(1),
  force: z.boolean().optional(),
});
const batchInput = leadInput.extend({ ticketIds: z.array(z.string().min(1)).min(1) });

export const cleanupRpc = {
  pending: defineRpc({
    name: "fusion.cleanup.pending",
    input: leadInput,
    output: cleanupBatchResultSchema,
  }),
  plan: defineRpc({
    name: "fusion.cleanup.plan",
    input: batchInput,
    output: cleanupPlanSchema,
  }),
  runTicket: defineRpc({
    name: "fusion.cleanup.ticket",
    input: ticketInput,
    output: cleanupResultSchema,
  }),
  runBatch: defineRpc({
    name: "fusion.cleanup.batch",
    input: batchInput,
    output: cleanupBatchResultSchema,
  }),
} as const;
