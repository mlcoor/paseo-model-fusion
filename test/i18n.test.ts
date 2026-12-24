import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  activityEditMissingHint,
  buildActivityEditDetail,
  formatActivityEditCopy,
  formatEditChangeSummary,
  formatFileChangeSummary,
} from "../client/activity/edit-detail.ts";
import {
  activityDisplayLabel,
  categoryLabel,
  emptyActivityCounts,
  formatAgentTitle,
  formatCountsText,
  formatDuration,
  formatModelLabel,
  formatObservationText,
  formatPillLabel,
  formatRelativeTime,
  formatRowActionText,
  formatRunStateBadge,
  formatRunStateText,
  formatSummaryText,
  formatTicketRef,
  roleLabel,
  summarizeOtherLeads,
  type ActivityRow,
} from "../client/activity/model.ts";
import { fusionMessages } from "../client/i18n/messages.ts";
import {
  CLEANUP_SKIP_REASONS,
  cleanupSkipLabel,
  isForceableCleanupSkipReason,
} from "../shared/cleanup.ts";
import { resolveAppLocale, resolveRuntimeLocale } from "../shared/locale.ts";

function flattenKeys(
  node: Readonly<Record<string, unknown>>,
  prefix = "",
): Map<string, string> {
  const result = new Map<string, string>();
  for (const [key, value] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      result.set(path, value);
    } else if (value !== null && typeof value === "object") {
      for (const entry of flattenKeys(value as Readonly<Record<string, unknown>>, path)) {
        result.set(...entry);
      }
    }
  }
  return result;
}

describe("locale resolution and translation catalog", () => {
  it("normalizes Chinese and English locales", () => {
    assert.equal(resolveAppLocale("zh-CN"), "zh-CN");
    assert.equal(resolveAppLocale("zh"), "zh-CN");
    assert.equal(resolveAppLocale("zh-Hans-SG"), "zh-CN");
    assert.equal(resolveAppLocale("en"), "en");
    assert.equal(resolveAppLocale("en-US"), "en");
    assert.equal(resolveAppLocale("fr-FR"), "en");
    assert.equal(resolveAppLocale(undefined), "en");
    assert.equal(resolveAppLocale(undefined, "zh-CN"), "zh-CN");
    assert.equal(resolveRuntimeLocale({ LC_ALL: "en_US.UTF-8" }), "en");
    assert.equal(resolveRuntimeLocale({ LANG: "zh_CN.UTF-8" }), "zh-CN");
    assert.equal(resolveRuntimeLocale({ LANG: "C" }, "zh-CN"), "zh-CN");
    assert.equal(resolveRuntimeLocale({ LANG: "POSIX" }, "en"), "en");
    assert.equal(resolveRuntimeLocale({}, "zh-CN"), "zh-CN");
  });

  it("keeps complete key parity between en and zh-CN catalogs", () => {
    const enKeys = flattenKeys(fusionMessages.resources.en);
    const zhKeys = flattenKeys(fusionMessages.resources["zh-CN"]);
    assert.ok(enKeys.size > 0);
    assert.deepEqual([...zhKeys.keys()].sort(), [...enKeys.keys()].sort());
    for (const [key, value] of enKeys) {
      assert.ok(value.trim().length > 0, `Empty en message: ${key}`);
      assert.ok((zhKeys.get(key) ?? "").trim().length > 0, `Empty zh-CN message: ${key}`);
    }
    assert.ok(fusionMessages.message("contribution.panelTitle"));
    assert.ok(fusionMessages.message("cleanup.confirmCount", { count: 2 }));
  });

  it("exposes localized cleanup skip labels and forceable checks", () => {
    for (const reason of CLEANUP_SKIP_REASONS) {
      assert.ok(cleanupSkipLabel(reason, "en").length > 0);
      assert.ok(cleanupSkipLabel(reason, "zh-CN").length > 0);
      assert.notEqual(cleanupSkipLabel(reason, "en"), cleanupSkipLabel(reason, "zh-CN"));
    }
    assert.equal(isForceableCleanupSkipReason("dirty_worktree"), true);
    assert.equal(isForceableCleanupSkipReason("unmerged"), false);
    assert.equal(isForceableCleanupSkipReason("running"), false);
    assert.equal(isForceableCleanupSkipReason("waiting_permission"), false);
    assert.equal(isForceableCleanupSkipReason("resource_busy"), false);
    assert.equal(isForceableCleanupSkipReason("unknown_target"), false);
    assert.equal(isForceableCleanupSkipReason(null), false);
  });
});

describe("English activity and edit formatters", () => {
  const row: ActivityRow = {
    hostId: "host-1",
    ticketRef: "T1",
    sessionRef: "agent-1",
    sessionGeneration: "g1",
    title: null,
    role: "review",
    modelLabel: "gpt",
    thinkingOptionId: null,
    workspaceId: "ws-1",
    workspace: null,
    startedAt: "2026-12-23T09:00:00.000Z",
    lastActivityAt: "2026-12-23T09:02:05.000Z",
    runState: "waiting_permission",
    observation: "stale",
    granularity: "snapshot",
    pendingPermissions: 2,
    pendingDecisions: 0,
    counts: { ...emptyActivityCounts(), read: 3, edit: 1, failed: 1 },
    recent: [],
  };

  it("renders English activity labels and summaries", () => {
    const nowMs = Date.parse("2026-12-23T09:05:00.000Z");
    assert.equal(roleLabel("impl", "en"), "Impl");
    assert.equal(categoryLabel("execute", "en"), "Run");
    assert.equal(formatTicketRef("", "en"), "Unlabeled ticket");
    assert.equal(formatAgentTitle(row, "en"), "Review subsession");
    assert.equal(formatModelLabel(null, "en"), "Unknown model");
    assert.equal(formatCountsText(row.counts, "en"), "Read 3 · Edit 1 · Failed 1");
    assert.equal(formatRelativeTime("2026-12-23T09:04:30.000Z", nowMs, "en"), "30s ago");
    assert.equal(formatDuration("2026-12-23T09:00:00.000Z", nowMs, "2026-12-23T09:02:05.000Z", "en"), "2m 5s");
    assert.equal(formatRunStateBadge(row, "en"), "Approval 2");
    assert.equal(formatRunStateText(row, nowMs, "en"), "Awaiting approval · 2");
    assert.equal(formatObservationText(row, "en"), "Disconnected · Snapshot");
    assert.equal(formatRowActionText(row, "en"), "Review");
    assert.equal(
      formatSummaryText({ waitingPermission: 1, running: 2, failed: 0, ended: 3 }, "en"),
      "1 awaiting approval · 2 running · 3 ended",
    );
    assert.equal(formatPillLabel({ waitingPermission: 0, running: 0, failed: 0, ended: 2 }, 2, "en"), "2 tickets");
    assert.equal(activityDisplayLabel({ category: "other", label: "成果回报", toolName: "fusion_report" }, "en"), "Report");
    const otherLeads = summarizeOtherLeads({
      workspaceLeads: [{ id: "lead-2", title: null, lastActivityAt: "2026-12-23T09:00:00.000Z" }],
      sidekicks: [
        {
          id: "child-1",
          parentAgentId: "lead-2",
          createdAt: "2026-12-23T09:00:00.000Z",
          status: "idle",
          model: null,
          labels: {
            "paseo-model-fusion.delegated": "true",
            "paseo-model-fusion.ticket": "T2",
            "paseo-model-fusion.role": "research",
          },
          metadata: {},
          lastActivityAt: "2026-12-23T09:00:00.000Z",
        },
      ],
      excludeLeadAgentId: "lead-1",
      locale: "en",
    });
    assert.equal(otherLeads[0]?.title, "Untitled session");
  });

  it("renders English edit detail summaries and hints", () => {
    const detail = buildActivityEditDetail({
      type: "tool_call",
      callId: "c1",
      name: "edit_file",
      status: "completed",
      error: null,
      detail: {
        type: "edit",
        filePath: "a.ts",
        unifiedDiff: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ a/a.ts\n+one\ndiff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ a/b.ts\n-two\n",
      },
    });
    assert.ok(detail);
    assert.equal(formatEditChangeSummary(detail, "en"), "2 files · +1 · -1");
    assert.match(formatActivityEditCopy(detail, "en"), /^File: a\.ts/);
    assert.equal(
      formatFileChangeSummary({ ...detail.files[0], truncated: true }, "en"),
      "+1 · -0 · Truncated",
    );
    const missing = buildActivityEditDetail({
      type: "tool_call",
      callId: "c2",
      name: "edit_file",
      status: "completed",
      error: null,
      detail: { type: "edit", filePath: "empty.ts" },
    });
    assert.ok(missing);
    assert.match(activityEditMissingHint(missing, "en"), /no diff payload/i);
  });
});
