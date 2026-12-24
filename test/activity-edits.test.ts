import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  activityEditMissingHint,
  buildActivityEditDetail,
  formatActivityEditCopy,
  formatEditChangeSummary,
  summarizeActivityEdit,
} from "../client/activity/edit-detail.ts";
import { resolveActivityTypography } from "../client/activity/typography.ts";
import { createActivityTracker, type TimelineRefetchResult } from "../client/activity/tracker.ts";

function themeWithFonts(content: number, code: number, base = 14, sm = 12, lg = 16) {
  return { colors: {} as never, fontSize: { sm, base, lg, xl: 18, "2xl": 20, "3xl": 22, "4xl": 26, content, code } };
}

function editItem(detail: ToolCallTimelineItem["detail"]): ToolCallTimelineItem {
  return {
    type: "tool_call",
    callId: "call-edit",
    name: "edit_file",
    status: "completed",
    error: null,
    detail,
  };
}

describe("activity typography follows host font tokens", () => {
  it("keeps panel title > item title > content >= sm/code even when host content size is larger than base", () => {
    const theme = themeWithFonts(17, 13, 14, 12, 16);
    const desktop = resolveActivityTypography(theme, "web");
    const mobile = resolveActivityTypography(theme, "ios");
    assert.deepEqual(
      { title: desktop.title, base: desktop.base, content: desktop.content, sm: desktop.sm, code: desktop.code },
      { title: 16, base: 14, content: 13, sm: 12, code: 13 },
    );
    assert.equal(mobile.title, desktop.title);
    assert.equal(mobile.content, desktop.content);
    assert.equal(mobile.code, desktop.code);
    assert.equal(desktop.titleLineHeight, Math.round(1.35 * 16));
    assert.equal(desktop.contentLineHeight, Math.round(1.4 * 13));
    assert.equal(desktop.codeLineHeight, Math.round(1.5 * 13));
  });

  it("scales proportionally with interface tokens and preserves smaller code font without mobile scaling", () => {
    const large = resolveActivityTypography(themeWithFonts(17, 14, 16, 14, 18), "web");
    assert.deepEqual(
      { title: large.title, base: large.base, content: large.content, sm: large.sm, code: large.code },
      { title: 18, base: 16, content: 15, sm: 14, code: 14 },
    );

    const small = resolveActivityTypography(themeWithFonts(13, 10, 14, 12, 16), "android");
    assert.equal(small.content, 13);
    assert.equal(small.code, 10);
    assert.equal(small.contentLineHeight, Math.round(1.4 * 13));
  });

  it("falls back to monotonic defaults when fontSize is missing", () => {
    const typography = resolveActivityTypography({ colors: {} as never, fontSize: undefined }, "web");
    assert.equal(typography.title, 16);
    assert.equal(typography.base, 14);
    assert.equal(typography.content, 13);
    assert.equal(typography.sm, 12);
    assert.equal(typography.code, 12);
  });
});

describe("activity edit detail parsing", () => {
  it("splits a multi-file unified diff into per-file additions and deletions", () => {
    const unifiedDiff = [
      "diff --git a/server/a.ts b/server/a.ts",
      "--- a/server/a.ts",
      "+++ b/server/a.ts",
      "@@ -1,2 +1,3 @@",
      " export const a = 1;",
      "-export const b = 2;",
      "+export const b = 3;",
      "+export const c = 4;",
      "diff --git a/server/b.ts b/server/b.ts",
      "--- a/server/b.ts",
      "+++ b/server/b.ts",
      "@@ -5,1 +5,1 @@",
      "-old line",
      "+new line",
    ].join("\n");
    const detail = buildActivityEditDetail(
      editItem({ type: "edit", filePath: "server/a.ts", unifiedDiff }),
    );
    assert.ok(detail !== undefined);
    assert.equal(detail.files.length, 2);
    assert.equal(detail.files[0]?.filePath, "server/a.ts");
    assert.equal(detail.files[0]?.additions, 2);
    assert.equal(detail.files[0]?.deletions, 1);
    assert.equal(detail.files[1]?.filePath, "server/b.ts");
    assert.equal(detail.files[1]?.additions, 1);
    assert.equal(detail.files[1]?.deletions, 1);
    assert.equal(summarizeActivityEdit(detail).fileCount, 2);
    assert.equal(formatEditChangeSummary(detail), "2 个文件 · +3 · -2");
  });

  it("parses the host line-numbered diff without treating line numbers as paths", () => {
    const unifiedDiff = [
      "     ...",
      "  94 VM 通过 libvirt NAT 拿 `192.168.122.x`：",
      "- 98 old command",
      "+ 98 new command",
    ].join("\n");
    const detail = buildActivityEditDetail(
      editItem({ type: "edit", filePath: "/repo/README.md", unifiedDiff }),
    );
    assert.ok(detail !== undefined);
    assert.equal(detail.files.length, 1);
    assert.equal(detail.files[0]?.filePath, "/repo/README.md");
    assert.equal(detail.files[0]?.additions, 1);
    assert.equal(detail.files[0]?.deletions, 1);
    assert.equal(formatActivityEditCopy(detail), [
      "文件：/repo/README.md",
      "     ...",
      "  94 VM 通过 libvirt NAT 拿 `192.168.122.x`：",
      "- 98 old command",
      "+ 98 new command",
    ].join("\n"));
  });

  it("derives added and removed rows from oldString and newString when no diff exists", () => {
    const detail = buildActivityEditDetail(
      editItem({
        type: "edit",
        filePath: "client/activity/ActivityView.tsx",
        oldString: "const a = 1;\nconst b = 2;\n",
        newString: "const a = 1;\nconst b = 3;\nconst c = 4;\n",
      }),
    );
    assert.ok(detail !== undefined);
    assert.equal(detail.source, "replacement");
    const file = detail.files[0];
    assert.ok(file !== undefined);
    assert.equal(file.additions, 2);
    assert.equal(file.deletions, 1);
    assert.deepEqual(
      file.lines.map((line) => `${line.prefix}${line.text}`),
      [" const a = 1;", "-const b = 2;", "+const b = 3;", "+const c = 4;"],
    );
  });

  it("keeps write content as incoming added lines", () => {
    const detail = buildActivityEditDetail(
      editItem({ type: "write", filePath: "server/manual-cleanup.ts", content: "line one\nline two" }),
    );
    assert.ok(detail !== undefined);
    assert.equal(detail.source, "write");
    assert.equal(detail.files[0]?.additions, 2);
    assert.equal(detail.files[0]?.deletions, 0);
    assert.equal(formatActivityEditCopy(detail), "文件：server/manual-cleanup.ts\n+line one\n+line two");
  });

  it("flags truncated content and reports missing edit content explicitly", () => {
    const truncated = buildActivityEditDetail(
      editItem({
        type: "edit",
        filePath: "big.go",
        oldString: "a…[truncated 9.5 KB]",
        newString: "b…[truncated 9.6 KB]",
      }),
    );
    assert.ok(truncated !== undefined);
    assert.equal(truncated.truncated, true);

    const missing = buildActivityEditDetail(editItem({ type: "edit", filePath: "empty.ts" }));
    assert.ok(missing !== undefined);
    assert.equal(missing.missingContent, true);
    assert.match(activityEditMissingHint(missing), /未包含增删内容/);

    const truncatedWholeFile = buildActivityEditDetail(
      editItem({
        type: "edit",
        filePath: "big.go",
        oldString: `${"line\n".repeat(100)}…[truncated 9.5 KB]`,
        newString: `${"line\n".repeat(100)}…[truncated 9.6 KB]`,
      }),
    );
    assert.ok(truncatedWholeFile !== undefined);
    assert.equal(truncatedWholeFile.source, "none");
    assert.equal(truncatedWholeFile.missingContent, true);
    assert.match(activityEditMissingHint(truncatedWholeFile), /无法还原本次精确增删行/);
  });

  it("returns undefined for non-edit tool calls", () => {
    assert.equal(
      buildActivityEditDetail(editItem({ type: "shell", command: "git status" })),
      undefined,
    );
  });
});

describe("tracker carries real edit content to the panel", () => {
  it("projects edit detail from a timeline event and keeps it in recent activities", async () => {
    const refetchResult: TimelineRefetchResult = {
      epoch: "e1",
      gap: false,
      reset: false,
      staleCursor: false,
      entries: [
        {
          item: editItem({
            type: "edit",
            filePath: "client/activity/ActivityView.tsx",
            oldString: "const size = 13;\n",
            newString: "const size = 15;\n",
          }),
          turnId: "t1",
          timestamp: "2026-12-23T04:00:00.000Z",
          seqStart: 1,
          seqEnd: 1,
        },
      ],
    };
    const tracker = createActivityTracker({
      now: () => Date.parse("2026-12-23T04:00:10.000Z"),
      windowMs: 5,
      retryBaseMs: 10,
      retryMaxMs: 50,
      sourceFor: () => ({
        subscribe() {
          return { ready: Promise.resolve(), release: async () => undefined };
        },
        refetch: async () => refetchResult,
      }),
    });
    tracker.update({
      connected: true,
      agents: [
        {
          hostId: "host-1",
          agentId: "agent-1",
          ticketId: "activity-mobile-edits",
          title: "移动端字号与编辑步骤差异展示",
          role: "impl",
          modelLabel: "deepseep-flash",
          thinkingOptionId: "high",
          workspaceId: "ws-1",
          startedAt: "2026-12-23T03:59:00.000Z",
          agentStatus: "running",
          pendingPermissions: 0,
          attentionReason: null,
          lastActivityAt: "2026-12-23T03:59:00.000Z",
        },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const session = tracker.getSessions()[0];
    const edit = session?.recent[0]?.edit;
    assert.equal(session?.recent[0]?.category, "edit");
    assert.ok(edit !== undefined);
    assert.equal(edit.source, "replacement");
    assert.equal(formatActivityEditCopy(edit), [
      "文件：client/activity/ActivityView.tsx",
      "-const size = 13;",
      "+const size = 15;",
    ].join("\n"));
    tracker.dispose();
  });
});
