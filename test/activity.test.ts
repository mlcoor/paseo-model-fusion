import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PaseoAgentTimelineEvent } from "@getpaseo/client";
import type { AgentTimelineItem, ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  activityDisplayLabel,
  classifyToolCall,
  countActivities,
  describeToolCall,
  describeToolCallError,
  describeToolCallLabel,
  emptyActivityCounts,
  extractToolError,
  formatAgentTitle,
  formatCompactActivitySummary,
  formatCompactDuration,
  formatCompactRelativeTime,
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
  groupRowsByTicket,
  isDelegatedSidekick,
  latestFailedActivity,
  mapToolStatus,
  partitionTicketGroups,
  resolveRunState,
  selectDelegatedSidekicks,
  shouldShowGroupWorkspace,
  sortRows,
  summarizeMessageText,
  summarizeOtherLeads,
  summarizeRows,
  type ActivityRow,
  type DelegatedAgentLike,
} from "../client/activity/model.ts";
import { ROUTER_LABELS } from "../shared/instructions.ts";
import {
  ACTIVITY_MAX_PER_SESSION,
  ACTIVITY_RECENT_LIMIT,
  ACTIVITY_WINDOW_MS,
  applyRewindToActivities,
  applyTimelineRefetch,
  createActivityTracker,
  mergeTrackedActivity,
  nextRetryDelay,
  sessionKey,
  type ActivityWindowState,
  type TimelineRefetchResult,
  type TrackedActivity,
} from "../client/activity/tracker.ts";

const NOW = "2026-12-21T12:00:00.000Z";

function makeAgent(overrides: Partial<DelegatedAgentLike> = {}): DelegatedAgentLike {
  return {
    id: "agent-1",
    parentAgentId: "lead-1",
    workspaceId: "ws-1",
    title: "实现侧边栏工单分组",
    createdAt: "2026-12-21T11:00:00.000Z",
    status: "running",
    model: "provider/model-a",
    thinkingOptionId: "High",
    labels: {
      [ROUTER_LABELS.delegated]: "true",
      [ROUTER_LABELS.ticket]: "ticket-alpha-123456789",
      [ROUTER_LABELS.role]: "impl",
    },
    metadata: {
      [ROUTER_LABELS.delegated]: "true",
      [ROUTER_LABELS.ticket]: "ticket-alpha-123456789",
      [ROUTER_LABELS.role]: "impl",
    },
    lastActivityAt: NOW,
    ...overrides,
  };
}

function makeRow(overrides: Partial<ActivityRow> = {}): ActivityRow {
  return {
    hostId: "host-1",
    ticketRef: "ticket-alpha-123456789",
    sessionRef: "agent-1",
    sessionGeneration: "2026-12-21T11:00:00.000Z",
    title: "实现侧边栏工单分组",
    role: "impl",
    modelLabel: "model-a",
    thinkingOptionId: "High",
    workspaceId: "ws-1",
    workspace: null,
    startedAt: "2026-12-21T11:59:00.000Z",
    lastActivityAt: NOW,
    runState: "running",
    observation: "live",
    granularity: "timeline",
    pendingPermissions: 0,
    pendingDecisions: 0,
    counts: emptyActivityCounts(),
    recent: [],
    ...overrides,
  };
}

function toolCallItem(input: {
  callId: string;
  name: string;
  status: "running" | "completed" | "failed" | "canceled";
  detailType: "shell" | "read" | "search" | "edit" | "write" | "plain_text";
  error?: unknown;
}): ToolCallTimelineItem {
  const detail = (() => {
    switch (input.detailType) {
      case "shell":
        return { type: "shell" as const, command: "go test ./pkg/sip/..." };
      case "read":
        return { type: "read" as const, filePath: "pkg/sip/sipsession.go", offset: 120, limit: 40 };
      case "search":
        return { type: "search" as const, query: "switchRadioPeer" };
      case "edit":
        return { type: "edit" as const, filePath: "pkg/sip/sipCall.go", oldString: "a", newString: "b" };
      case "write":
        return { type: "write" as const, filePath: "pkg/sip/new_test.go", content: "package sip" };
      case "plain_text":
        return { type: "plain_text" as const, text: "check checklist" };
    }
  })();
  if (input.status === "failed") {
    return {
      type: "tool_call",
      callId: input.callId,
      name: input.name,
      status: "failed",
      error: input.error ?? { message: "exit status 1" },
      detail,
    };
  }
  return {
    type: "tool_call",
    callId: input.callId,
    name: input.name,
    status: input.status,
    error: null,
    detail,
  };
}

function assistantItem(text: string): AgentTimelineItem {
  return {
    type: "assistant_message",
    text,
  };
}

function emptyWindow(): ActivityWindowState {
  return {
    activities: [],
    epoch: undefined,
    historyIncomplete: false,
    retirements: [],
  };
}

function trackedCall(input: {
  callId: string;
  category: TrackedActivity["category"];
  outcome: TrackedActivity["outcome"];
  seq: number;
  at?: string;
}): TrackedActivity {
  return {
    key: `call:turn-1:${input.callId}`,
    category: input.category,
    outcome: input.outcome,
    toolName: "tool",
    summary: `summary-${input.callId}`,
    at: input.at ?? NOW,
    seqStart: input.seq,
    seqEnd: input.seq,
    turnId: "turn-1",
  };
}

describe("activity model helpers", () => {
  it("selects all direct delegated sidekicks while enforcing parentAgentId", () => {
    const firstChild = makeAgent();
    const secondChild = makeAgent({
      id: "agent-second",
      createdAt: "2026-12-21T11:01:00.000Z",
      labels: {
        [ROUTER_LABELS.delegated]: "true",
        [ROUTER_LABELS.ticket]: "ticket-beta",
        [ROUTER_LABELS.role]: "research",
      },
      metadata: {},
    });
    const grandChild = makeAgent({
      id: "agent-grandchild",
      parentAgentId: "agent-1",
      labels: { ...makeAgent().labels },
    });
    const unrelated = makeAgent({
      id: "agent-other-parent",
      parentAgentId: "lead-2",
    });
    const archived = makeAgent({
      id: "agent-archived",
      archivedAt: "2026-12-21T11:30:00.000Z",
    });
    const forgedParent = makeAgent({
      id: "agent-forged-parent",
      parentAgentId: null,
      labels: { ...makeAgent().labels, "paseo.parent-agent-id": "lead-1" },
      metadata: { ...makeAgent().metadata, "paseo.parent-agent-id": "lead-1" },
    });
    const lead = makeAgent({
      id: "lead-1",
      parentAgentId: null,
      labels: {},
      metadata: {},
    });

    assert.equal(isDelegatedSidekick(firstChild), true);
    assert.equal(isDelegatedSidekick(secondChild), true);
    assert.equal(isDelegatedSidekick(forgedParent), false);

    const selected = selectDelegatedSidekicks("lead-1", [
      firstChild,
      secondChild,
      grandChild,
      unrelated,
      archived,
      forgedParent,
      lead,
    ]);
    assert.deepEqual(
      selected.map((entry) => entry.agent.id),
      ["agent-1", "agent-second"],
    );
    assert.equal(selected[0]?.ticketId, "ticket-alpha-123456789");
    assert.equal(selected[0]?.role, "impl");
  });

  it("preserves full ticket IDs, titles, model names, tool call details, and message excerpts", () => {
    assert.equal(classifyToolCall("run_tests", "shell"), "verify");
    assert.equal(classifyToolCall("read_file", "read"), "read");
    assert.equal(classifyToolCall("grep", "search"), "search");
    assert.equal(classifyToolCall("edit_file", "edit"), "edit");
    assert.equal(classifyToolCall("write_file", "write"), "edit");
    assert.equal(classifyToolCall("bash", "shell"), "execute");
    assert.equal(classifyToolCall("todo", "plain_text"), "other");
    assert.equal(mapToolStatus("running"), "started");
    assert.equal(mapToolStatus("completed"), "succeeded");
    assert.equal(mapToolStatus("failed"), "failed");
    assert.equal(mapToolStatus("canceled"), "unknown");

    assert.equal(formatTicketRef("sip-hold-media-check"), "sip-hold-media-check");
    assert.equal(formatTicketRef(""), "未标注工单");
    assert.equal(formatAgentTitle({ title: "复核媒体竞态", role: "research" }), "复核媒体竞态");
    assert.equal(formatAgentTitle({ title: null, role: "review" }), "审查子会话");
    assert.equal(formatModelLabel("openai/gpt-5.4"), "gpt-5.4");
    assert.equal(formatModelLabel("deepseep-flash"), "deepseep-flash");
    assert.equal(formatModelLabel(null), "未标注模型");

    assert.equal(
      describeToolCall(toolCallItem({ callId: "1", name: "read_file", status: "completed", detailType: "read" })),
      "pkg/sip/sipsession.go:120-160",
    );
    assert.equal(
      describeToolCall(toolCallItem({ callId: "2", name: "bash", status: "completed", detailType: "shell" })),
      "go test ./pkg/sip/...",
    );
    assert.equal(
      describeToolCall(toolCallItem({ callId: "3", name: "grep", status: "completed", detailType: "search" })),
      "switchRadioPeer",
    );
    assert.equal(
      describeToolCall(toolCallItem({ callId: "4", name: "edit_file", status: "completed", detailType: "edit" })),
      "pkg/sip/sipCall.go",
    );
    assert.equal(extractToolError({ message: "exit status 1" }), "exit status 1");
    assert.equal(extractToolError({ message: "timeout", code: "ETIMEDOUT" }), "timeout (code: ETIMEDOUT)");
    assert.equal(extractToolError("permission denied"), "permission denied");
    assert.equal(
      describeToolCallError({
        type: "tool_call",
        callId: "sh-1",
        name: "bash",
        status: "failed",
        error: null,
        detail: {
          type: "shell",
          command: "git show badref",
          exitCode: 128,
          output: "line 1\nfatal: bad object badref\n",
        },
      }),
      "退出码 128：line 1 | fatal: bad object badref",
    );
    assert.equal(
      describeToolCallError({
        type: "tool_call",
        callId: "sh-2",
        name: "bash",
        status: "failed",
        error: null,
        detail: {
          type: "shell",
          command: "rg nonexistent",
          exitCode: 1,
          output: "",
        },
      }),
      "退出码 1",
    );
    assert.equal(
      describeToolCallError({
        type: "tool_call",
        callId: "f-1",
        name: "fetch",
        status: "failed",
        error: null,
        detail: {
          type: "fetch",
          url: "https://example.com",
          code: 404,
          codeText: "Not Found",
        },
      }),
      "HTTP 404 · Not Found",
    );
    assert.equal(
      latestFailedActivity([
        {
          key: "a",
          category: "execute",
          at: "2026-12-21T11:59:00.000Z",
          outcome: "failed",
          toolName: "bash",
          summary: "cmd1",
          error: "退出码 1",
        },
        {
          key: "b",
          category: "read",
          at: "2026-12-21T11:59:10.000Z",
          outcome: "succeeded",
          toolName: "read_file",
          summary: "a.go",
        },
      ])?.error,
      "退出码 1",
    );
    assert.equal(
      summarizeMessageText("<thinking>internal draft</thinking>\n复核完成，发现 1 处竞态问题。"),
      "复核完成，发现 1 处竞态问题。",
    );
    assert.equal(
      summarizeMessageText("<thinkingKey insight:\nCurrentPhoneCallSessionList is only cleaned in Endcall"),
      undefined,
    );
    assert.equal(
      summarizeMessageText("已完成初审。\n<thinking>正在补充细节"),
      "已完成初审。",
    );
    assert.equal(
      formatCompactActivitySummary({
        category: "read",
        toolName: "read_file",
        summary: "/home/zenghp/git.357689.xyz/bfdx/bf8000-server/server/bfkcp/kcpmanage.go:100-220",
      }),
      "…/server/bfkcp/kcpmanage.go:100-220",
    );
    assert.equal(
      formatCompactActivitySummary({
        category: "read",
        toolName: "read_file",
        summary: "pkg/sip/sipsession.go:120-160",
      }),
      "pkg/sip/sipsession.go:120-160",
    );
    assert.equal(
      formatCompactActivitySummary({
        category: "execute",
        toolName: "bash",
        summary: "cd /home/zenghp/git.357689.xyz/bfdx/bf8000-server && sed -n '3419,3480p' server/sip.go",
      }),
      "sed -n '3419,3480p' server/sip.go",
    );
    assert.equal(
      formatCompactActivitySummary({
        category: "execute",
        toolName: "bash",
        summary: "cd server/bfkcp; grep -rn \"TalkCreatorPriority\" .",
      }),
      "grep -rn \"TalkCreatorPriority\" .",
    );
    assert.equal(
      formatCompactActivitySummary({
        category: "execute",
        toolName: "bash",
        summary: "P=/home/zenghp/git.357689.xyz/bfdx/pjsip/bf8100; rg -n \"WaitAck\" \"$P\"",
      }),
      "rg -n \"WaitAck\" \"$P\"",
    );
    assert.equal(shouldShowGroupWorkspace(null, "ws-main"), false);
    assert.equal(
      shouldShowGroupWorkspace(
        { id: "ws-main", name: "main", kind: "checkout", branch: "fix/sip", diffStat: { additions: 10, deletions: 2 } },
        "ws-main",
      ),
      false,
    );
    assert.equal(
      shouldShowGroupWorkspace(
        { id: "ws-wt-1", name: "wt", kind: "worktree", branch: "feat/x", diffStat: { additions: 10, deletions: 2 } },
        "ws-main",
      ),
      true,
    );

    const longBody = `工单：router-pwf-impl ${"说明内容".repeat(120)}`;
    const messageCall: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "msg-1",
      name: "agent_message",
      status: "completed",
      error: null,
      agentMessage: {
        event: "message",
        sender: { id: "lead-1", title: "主控会话" },
        text: longBody,
      },
      detail: { type: "plain_text", text: longBody },
    };
    assert.equal(classifyToolCall(messageCall.name, "plain_text", true), "message");
    assert.equal(describeToolCallLabel(messageCall, "message"), "消息（主控会话）");
    assert.equal(describeToolCall(messageCall), longBody);

    const mcpCall: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "mcp-1",
      name: "mcp__paseo__fusion_status",
      mcp: { server: "paseo", tool: "fusion_status" },
      status: "completed",
      error: null,
      detail: { type: "unknown", input: {}, output: {} },
    };
    assert.equal(describeToolCallLabel(mcpCall, "other"), "查询状态");
    assert.equal(
      activityDisplayLabel({ category: "other", toolName: "custom_tool" }),
      "custom_tool",
    );
  });

  it("labels and summarizes fusion tools and generic unknown MCP calls", () => {
    const unknownCall = (
      name: string,
      input: unknown,
      output: unknown = {},
      mcp?: { server: string; tool: string },
    ): ToolCallTimelineItem => ({
      type: "tool_call",
      callId: `call-${name}`,
      name,
      ...(mcp !== undefined ? { mcp } : {}),
      status: "completed",
      error: null,
      detail: { type: "unknown", input, output },
    });
    const report = unknownCall(
      "paseo:fusion_report",
      { eventId: "e1", kind: "result", summary: "完成修复", evidence: "npm test 通过" },
      { content: [{ type: "text", text: "{\"key\":\"k\"}" }] },
      { server: "paseo", tool: "fusion_report" },
    );
    assert.equal(describeToolCallLabel(report, "other"), "成果回报");
    assert.equal(describeToolCall(report), "成果：完成修复\n证据：npm test 通过");
    assert.equal(
      formatCompactActivitySummary({
        category: "other",
        toolName: report.name,
        summary: describeToolCall(report),
      }),
      "成果：完成修复 证据：npm test 通过",
    );

    const objection = unknownCall("fusion_report", {
      eventId: "e2",
      kind: "objection",
      summary: "范围超出工单",
    });
    assert.equal(describeToolCallLabel(objection, "other"), "提交异议");
    assert.equal(describeToolCall(objection), "异议：范围超出工单");

    const ask = unknownCall("mcp__paseo__fusion_ask_lead", {
      question: "是否回滚？",
      options: ["回滚", "保留"],
      recommendation: "保留",
    });
    assert.equal(describeToolCallLabel(ask, "other"), "请示主控");
    assert.equal(describeToolCall(ask), "是否回滚？\n选项：回滚 / 保留\n建议：保留");

    const steer = unknownCall("paseo__fusion_steer", {
      ticketId: "T-1",
      agentId: "a1",
      text: "请补充测试",
    });
    assert.equal(describeToolCallLabel(steer, "other"), "指导搭档");
    assert.equal(describeToolCall(steer), "工单 T-1 · 搭档 a1\n请补充测试");
    assert.equal(
      describeToolCall(unknownCall("fusion_steer", { ticketId: "T-1", agentId: "a1", confirmConsumed: "abc" })),
      "工单 T-1 · 搭档 a1\n确认消费 abc",
    );

    const delegate = unknownCall("mcp__paseo__fusion_delegate", {
      ticketId: "T-1",
      role: "impl",
      title: "修复展示",
      prompt: "按工单实现",
    });
    assert.equal(describeToolCallLabel(delegate, "other"), "派发任务");
    assert.equal(describeToolCall(delegate), "工单 T-1 · 角色 impl · 修复展示\n按工单实现");

    const resume = unknownCall("fusion_resume", { agentId: "a1", prompt: "继续" });
    assert.equal(describeToolCallLabel(resume, "other"), "续聊搭档");
    assert.equal(describeToolCall(resume), "搭档 a1\n继续");

    const cleanup = unknownCall("fusion_cleanup", {
      ticketId: "T-1",
      targetBranch: "refs/heads/main",
      dryRun: true,
    });
    assert.equal(describeToolCallLabel(cleanup, "other"), "回收工单");
    assert.equal(describeToolCall(cleanup), "工单 T-1 → refs/heads/main（预检）");

    const statusMode = unknownCall("fusion_status", { modeOnly: true, includeInstructions: true });
    assert.equal(describeToolCallLabel(statusMode, "other"), "查询状态");
    assert.equal(describeToolCall(statusMode), "查询指引模式（含完整指引）");
    assert.equal(describeToolCall(unknownCall("fusion_status", { modeOnly: true })), "查询指引模式");
    assert.equal(describeToolCall(unknownCall("fusion_status", { ticketId: "T-1" })), "工单 T-1");
    assert.equal(
      describeToolCall(unknownCall("fusion_status", { scope: "all", includeCompleted: true })),
      "工单列表（全部）（含已完成）",
    );

    const genericInput = unknownCall("mcp__custom__search_docs", {
      query: "侧边栏\n展示",
      limit: 5,
    });
    assert.equal(describeToolCallLabel(genericInput, "other"), "mcp__custom__search_docs");
    assert.equal(describeToolCall(genericInput), "侧边栏\n展示");
    assert.equal(
      formatCompactActivitySummary({
        category: "other",
        toolName: genericInput.name,
        summary: describeToolCall(genericInput),
      }),
      "侧边栏 展示",
    );

    const genericKeyValue = unknownCall("custom_tool", { alpha: 1, beta: true });
    assert.equal(describeToolCall(genericKeyValue), "alpha: 1 · beta: true");
    assert.equal(
      describeToolCall(unknownCall("custom_tool", {}, { content: [{ type: "text", text: "输出文本" }] })),
      "输出文本",
    );
    assert.equal(
      describeToolCall(unknownCall("custom_tool", {}, { structuredContent: { status: "ok" } })),
      "status: ok",
    );
    assert.equal(describeToolCall(unknownCall("custom_tool", {}, {})), "custom_tool");
  });

  it("extracts MCP and plugin error payloads in common shapes", () => {
    const validationOutput = {
      isError: true,
      content: [
        {
          type: "text",
          text: 'Validation failed for tool "fusion_report":\n  - summary: expected at most 3000 characters',
        },
      ],
    };
    assert.equal(
      extractToolError(validationOutput),
      'Validation failed for tool "fusion_report": - summary: expected at most 3000 characters',
    );
    assert.equal(
      extractToolError([{ type: "text", text: "block error" }]),
      "block error",
    );
    assert.equal(extractToolError({ text: "plain text error" }), "plain text error");
    assert.equal(extractToolError({ content: "content error" }), "content error");
    assert.equal(extractToolError({ structuredContent: { message: "structured error" } }), "structured error");
    assert.equal(extractToolError({ error: { message: "nested error" } }), "nested error");
    assert.equal(extractToolError('{"error":"json error"}'), "json error");
    assert.equal(extractToolError('{"message":"json message"}'), "json message");
    assert.equal(
      extractToolError({ error: { message: "nested failure", code: "E_NESTED" } }),
      "nested failure (code: E_NESTED)",
    );
    assert.equal(extractToolError({ reason: "timeout", code: 42 }), "timeout (code: 42)");
    assert.equal(extractToolError({ stderr: "stack trace" }), "stack trace");
    assert.equal(extractToolError({ code: "E_ONLY" }), "code: E_ONLY");
    assert.equal(extractToolError({}), undefined);
    assert.equal(extractToolError(null), undefined);

    const failedReport: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "report-failed",
      name: "paseo:fusion_report",
      status: "failed",
      error: null,
      detail: { type: "unknown", input: {}, output: validationOutput },
    };
    assert.equal(
      describeToolCallError(failedReport),
      'Validation failed for tool "fusion_report": - summary: expected at most 3000 characters',
    );
    assert.equal(
      describeToolCallError({
        type: "tool_call",
        callId: "cleanup-failed",
        name: "fusion_cleanup",
        status: "failed",
        error: null,
        detail: {
          type: "unknown",
          input: {},
          output: { content: [{ type: "text", text: '{"error":"分支未合并"}' }] },
        },
      }),
      "分支未合并",
    );
  });

  it("groups rows by full ticketRef, prefers worktree workspace, and summarizes counts", () => {
    const worktree = {
      id: "ws-wt-1",
      name: "sip-hold",
      kind: "worktree",
      branch: "feat/sip-hold",
      diffStat: { additions: 87, deletions: 12 },
    };
    const checkout = {
      id: "ws-main",
      name: "main",
      kind: "checkout",
      branch: "main",
      diffStat: null,
    };
    const groups = groupRowsByTicket([
      makeRow({
        ticketRef: "sip-hold-update",
        sessionRef: "a-ended",
        runState: "ended",
        workspace: checkout,
        lastActivityAt: "2026-12-21T11:59:00.000Z",
      }),
      makeRow({
        ticketRef: "sip-hold-media-check",
        sessionRef: "a-running",
        runState: "running",
        workspace: worktree,
        lastActivityAt: "2026-12-21T11:58:00.000Z",
      }),
      makeRow({
        ticketRef: "sip-hold-media-check",
        sessionRef: "a-review",
        role: "review",
        runState: "ended",
        workspace: checkout,
        lastActivityAt: "2026-12-21T11:57:00.000Z",
      }),
    ]);

    assert.deepEqual(
      groups.map((group) => group.ticketRef),
      ["sip-hold-media-check", "sip-hold-update"],
    );
    assert.equal(groups[0]?.workspace?.branch, "feat/sip-hold");
    assert.deepEqual(groups[0]?.workspace?.diffStat, { additions: 87, deletions: 12 });
    assert.equal(groups[0]?.rows.length, 2);

    const counts = countActivities([
      { category: "read", outcome: "succeeded" },
      { category: "read", outcome: "succeeded" },
      { category: "edit", outcome: "succeeded" },
      { category: "execute", outcome: "failed" },
      { category: "message", outcome: "succeeded" },
      { category: "other", outcome: "succeeded" },
    ]);
    assert.equal(formatCountsText(counts), "读取 2 · 编辑 1 · 执行 1 · 消息 1 · 工具 1 · 失败 1");

    const partitioned = partitionTicketGroups(groups);
    assert.deepEqual(
      partitioned.active.map((group) => group.ticketRef),
      ["sip-hold-media-check"],
    );
    assert.deepEqual(
      partitioned.historical.map((group) => group.ticketRef),
      ["sip-hold-update"],
    );

    const otherLeads = summarizeOtherLeads({
      workspaceLeads: [
        { id: "lead-1", title: "当前主控", lastActivityAt: "2026-12-21T12:00:00.000Z" },
        { id: "lead-2", title: "旧主控", lastActivityAt: "2026-12-21T11:00:00.000Z" },
        { id: "lead-3", title: "无委派主控", lastActivityAt: "2026-12-21T11:30:00.000Z" },
      ],
      sidekicks: [
        makeAgent({ id: "s1", parentAgentId: "lead-1" }),
        makeAgent({
          id: "s2",
          parentAgentId: "lead-2",
          status: "running",
          labels: { ...makeAgent().labels, [ROUTER_LABELS.ticket]: "t-other-1" },
          metadata: {},
        }),
        makeAgent({
          id: "s3",
          parentAgentId: "lead-2",
          status: "idle",
          attentionReason: "finished",
          labels: { ...makeAgent().labels, [ROUTER_LABELS.ticket]: "t-other-2" },
          metadata: {},
        }),
        makeAgent({
          id: "s4-archived",
          parentAgentId: "lead-2",
          archivedAt: "2026-12-21T11:50:00.000Z",
        }),
      ],
      excludeLeadAgentId: "lead-1",
    });
    assert.equal(otherLeads.length, 1);
    assert.equal(otherLeads[0]?.leadAgentId, "lead-2");
    assert.equal(otherLeads[0]?.title, "旧主控");
    assert.equal(otherLeads[0]?.ticketCount, 2);
    assert.equal(otherLeads[0]?.sessionCount, 2);
    assert.equal(otherLeads[0]?.running, 1);
  });

  it("resolves run state with terminal timeline precedence and permission attention", () => {
    assert.equal(
      resolveRunState({
        agentStatus: "running",
        attentionReason: null,
        pendingPermissions: 0,
        timelineRunState: "ended",
        hasTerminalTimelineState: true,
      }),
      "ended",
    );
    assert.equal(
      resolveRunState({
        agentStatus: "idle",
        attentionReason: "permission",
        pendingPermissions: 2,
        timelineRunState: "running",
        hasTerminalTimelineState: false,
      }),
      "waiting_permission",
    );
    assert.equal(
      resolveRunState({
        agentStatus: "error",
        attentionReason: "error",
        pendingPermissions: 0,
        timelineRunState: undefined,
        hasTerminalTimelineState: false,
      }),
      "failed",
    );
    assert.equal(
      resolveRunState({
        agentStatus: "running",
        attentionReason: null,
        pendingPermissions: 0,
        timelineRunState: "running",
        hasTerminalTimelineState: false,
      }),
      "running",
    );
  });

  it("formats row states, badges, observations, actions, durations, pills, and summaries", () => {
    const nowMs = Date.parse("2026-12-21T12:00:00.000Z");
    const running = makeRow({ startedAt: "2026-12-21T11:58:30.000Z" });
    assert.equal(formatRunStateBadge(running), "运行中");
    assert.equal(formatRunStateText(running, nowMs), "运行中，暂无可见步骤");
    const executing = makeRow({
      recent: [
        {
          key: "call:1",
          category: "search",
          at: "2026-12-21T11:59:52.000Z",
          outcome: "started",
          toolName: "grep",
          summary: "switchRadioPeer",
        },
      ],
    });
    assert.equal(formatRunStateText(executing, nowMs), "正在搜索 · switchRadioPeer");
    const recent = makeRow({
      recent: [
        {
          key: "call:2",
          category: "edit",
          at: "2026-12-21T11:59:52.000Z",
          outcome: "succeeded",
          toolName: "edit_file",
          summary: "pkg/sip/sipCall.go",
        },
      ],
    });
    assert.equal(formatRunStateText(recent, nowMs), "最近：编辑 · pkg/sip/sipCall.go · 8 秒前");
    const longCommand = `rg -n "Priority" ${"server/sipserver/file.go ".repeat(10).trim()}`;
    const longLive = makeRow({
      recent: [
        {
          key: "call:long",
          category: "execute",
          at: "2026-12-21T11:59:55.000Z",
          outcome: "succeeded",
          toolName: "bash",
          summary: longCommand,
        },
      ],
    });
    assert.equal(formatRunStateText(longLive, nowMs), `最近：执行 · ${longCommand} · 5 秒前`);
    const waiting = makeRow({ runState: "waiting_permission", pendingPermissions: 2 });
    assert.equal(formatRunStateBadge(waiting), "待授权 2");
    assert.equal(formatRunStateText(waiting, nowMs), "等待授权 · 2 项");
    assert.equal(formatRowActionText(waiting), "前往处理");
    assert.equal(formatRowActionText(running), "打开");
    assert.equal(
      formatObservationText(makeRow({ observation: "stale", granularity: "snapshot" })),
      "观测中断 · 快照粒度",
    );
    assert.equal(formatObservationText(makeRow({ observation: "live" })), "实时");
    assert.equal(formatDuration("2026-12-21T11:58:30.000Z", nowMs), "1 分 30 秒");
    assert.equal(formatCompactDuration("2026-12-21T11:59:12.000Z", nowMs), "48s");
    assert.equal(formatCompactDuration("2026-12-21T11:58:30.000Z", nowMs), "1m30s");
    assert.equal(formatCompactDuration("2026-12-21T11:55:00.000Z", nowMs), "5m");
    assert.equal(formatCompactDuration("2026-12-21T09:45:00.000Z", nowMs), "2h15m");
    assert.equal(formatCompactDuration("invalid", nowMs), "");
    assert.equal(formatRelativeTime("invalid", nowMs), "时间未知");
    assert.equal(formatCompactRelativeTime("2026-12-21T11:59:47.000Z", nowMs), "13s");
    assert.equal(formatCompactRelativeTime("2026-12-21T11:56:00.000Z", nowMs), "4m");
    assert.equal(formatCompactRelativeTime("2026-12-21T10:00:00.000Z", nowMs), "2h");
    assert.equal(formatCompactRelativeTime("invalid", nowMs), "");

    const rows = sortRows([
      makeRow({ sessionRef: "ended", runState: "ended", lastActivityAt: "2026-12-21T11:59:00.000Z" }),
      makeRow({ sessionRef: "failed", runState: "failed", lastActivityAt: "2026-12-21T11:58:30.000Z" }),
      makeRow({ sessionRef: "running", runState: "running", lastActivityAt: "2026-12-21T11:58:00.000Z" }),
      makeRow({
        sessionRef: "waiting",
        runState: "waiting_permission",
        pendingPermissions: 1,
        lastActivityAt: "2026-12-21T11:57:00.000Z",
      }),
    ]);
    assert.deepEqual(
      rows.map((row) => row.sessionRef),
      ["waiting", "running", "failed", "ended"],
    );
    const summary = summarizeRows(rows);
    assert.deepEqual(summary, { running: 1, waitingPermission: 1, failed: 1, ended: 1 });
    assert.equal(formatSummaryText(summary), "1 待授权 · 1 运行中 · 1 失败 · 1 已结束");
    assert.equal(formatPillLabel(summary, 2), "1 待授权 · 1 运行中");
    assert.equal(formatPillLabel({ running: 0, waitingPermission: 0, failed: 1, ended: 2 }, 2), "1 失败");
    assert.equal(formatPillLabel({ running: 0, waitingPermission: 0, failed: 0, ended: 4 }, 2), "2 工单");
  });
});

describe("activity tracker window and live updates", () => {
  it("merges tool call lifecycle by callId, keeps terminal outcomes sticky, and preserves details", () => {
    const started = mergeTrackedActivity([], {
      key: "call:turn-1:call-1",
      category: "execute",
      at: "2026-12-21T11:59:50.000Z",
      outcome: "started",
      toolName: "bash",
      summary: "go test ./...",
      turnId: "turn-1",
      seqStart: 1,
      seqEnd: 1,
    });
    assert.equal(started.length, 1);
    const completed = mergeTrackedActivity(started, {
      key: "call:turn-1:call-1",
      category: "execute",
      at: "2026-12-21T11:59:55.000Z",
      outcome: "succeeded",
      toolName: "bash",
      summary: "go test ./...",
      turnId: "turn-1",
      seqStart: 2,
      seqEnd: 2,
    });
    assert.equal(completed.length, 1);
    assert.equal(completed[0]?.outcome, "succeeded");
    assert.equal(completed[0]?.summary, "go test ./...");
    assert.equal(completed[0]?.seqStart, 1);
    assert.equal(completed[0]?.seqEnd, 2);

    const lateStarted = mergeTrackedActivity(completed, {
      key: "call:turn-1:call-1",
      category: "execute",
      at: "2026-12-21T11:59:56.000Z",
      outcome: "started",
      toolName: "bash",
      summary: "go test ./...",
      turnId: "turn-1",
      seqStart: 3,
      seqEnd: 3,
    });
    assert.equal(lateStarted[0]?.outcome, "succeeded");
    assert.equal(lateStarted[0]?.seqEnd, 3);
  });

  it("bounds tracked activities to the session window", () => {
    assert.ok(ACTIVITY_WINDOW_MS >= 500);
    assert.ok(ACTIVITY_RECENT_LIMIT > 0);
    assert.equal(ACTIVITY_RECENT_LIMIT, ACTIVITY_MAX_PER_SESSION);
    let activities: TrackedActivity[] = [];
    for (let index = 0; index < ACTIVITY_MAX_PER_SESSION + 10; index += 1) {
      activities = mergeTrackedActivity(activities, {
        key: `call:turn-1:bulk-${index}`,
        category: "search",
        at: new Date(Date.parse(NOW) + index * 1000).toISOString(),
        outcome: "succeeded",
        toolName: "grep",
        summary: `query-${index}`,
        turnId: "turn-1",
        seqStart: 10 + index,
        seqEnd: 10 + index,
      });
    }
    assert.equal(activities.length, ACTIVITY_MAX_PER_SESSION);
    assert.equal(activities[0]?.key, "call:turn-1:bulk-10");
    assert.equal(
      activities[activities.length - 1]?.key,
      `call:turn-1:bulk-${ACTIVITY_MAX_PER_SESSION + 9}`,
    );
  });

  it("drops rewound activities inside the retired sequence range", () => {
    const activities: TrackedActivity[] = [
      trackedCall({ callId: "before", category: "read", outcome: "succeeded", seq: 3 }),
      trackedCall({ callId: "inside", category: "edit", outcome: "succeeded", seq: 5 }),
      trackedCall({ callId: "after", category: "search", outcome: "succeeded", seq: 7 }),
    ];
    const rewound = applyRewindToActivities(activities, 4, 7);
    assert.deepEqual(
      rewound.map((activity) => activity.key),
      ["call:turn-1:before", "call:turn-1:after"],
    );
  });

  it("replaces window on refetch gap, extracts tool details, errors, and assistant excerpts", () => {
    const initial = applyTimelineRefetch(emptyWindow(), {
      epoch: "epoch-1",
      gap: false,
      reset: false,
      staleCursor: false,
      entries: [
        {
          item: toolCallItem({
            callId: "tail-1",
            name: "read_file",
            status: "completed",
            detailType: "read",
          }),
          turnId: "turn-1",
          timestamp: NOW,
          seqStart: 5,
          seqEnd: 5,
        },
        {
          item: assistantItem("已完成 sipsession.go 竞态复核。"),
          turnId: "turn-1",
          timestamp: NOW,
          seqStart: 6,
          seqEnd: 6,
        },
      ],
    });
    assert.equal(initial.changed, true);
    assert.equal(initial.state.activities.length, 1);
    assert.equal(initial.state.activities[0]?.summary, "pkg/sip/sipsession.go:120-160");
    assert.equal(initial.state.latestMessage, "已完成 sipsession.go 竞态复核。");

    const restored = applyTimelineRefetch(initial.state, {
      epoch: "epoch-2",
      gap: true,
      reset: true,
      staleCursor: false,
      retirements: [{ seq: 9, retireFromSeq: 6 }],
      entries: [
        {
          item: toolCallItem({
            callId: "retired",
            name: "grep",
            status: "completed",
            detailType: "search",
          }),
          turnId: "turn-2",
          timestamp: NOW,
          seqStart: 6,
          seqEnd: 6,
        },
        {
          item: toolCallItem({
            callId: "tail-2",
            name: "bash",
            status: "failed",
            detailType: "shell",
            error: { message: "FAIL TestHold" },
          }),
          turnId: "turn-2",
          timestamp: NOW,
          seqStart: 9,
          seqEnd: 9,
        },
      ],
    });
    assert.equal(restored.changed, true);
    assert.equal(restored.state.epoch, "epoch-2");
    assert.equal(restored.state.historyIncomplete, true);
    assert.deepEqual(
      restored.state.activities.map((activity) => [activity.key, activity.summary, activity.error]),
      [["call:turn-2:tail-2", "go test ./pkg/sip/...", "FAIL TestHold"]],
    );
  });

  it("tracks live timeline tool calls, counts, and assistant replies through createActivityTracker", async () => {
    let handler: ((event: PaseoAgentTimelineEvent) => void) | undefined;
    let released = false;
    const refetchResult: TimelineRefetchResult = {
      epoch: "e1",
      gap: false,
      reset: false,
      staleCursor: false,
      entries: [
        {
          item: toolCallItem({
            callId: "c1",
            name: "read_file",
            status: "completed",
            detailType: "read",
          }),
          turnId: "t1",
          timestamp: "2026-12-21T11:59:10.000Z",
          seqStart: 1,
          seqEnd: 1,
        },
      ],
    };

    const tracker = createActivityTracker({
      now: () => Date.parse(NOW),
      windowMs: 5,
      retryBaseMs: 10,
      retryMaxMs: 50,
      sourceFor: () => ({
        subscribe(cb) {
          handler = cb;
          return {
            ready: Promise.resolve(),
            release: async () => {
              released = true;
            },
          };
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
          ticketId: "sip-hold-media-check",
          title: "复核媒体竞态",
          role: "research",
          modelLabel: "deepseep-flash",
          thinkingOptionId: "High",
          workspaceId: "ws-1",
          startedAt: "2026-12-21T11:59:00.000Z",
          agentStatus: "running",
          pendingPermissions: 0,
          attentionReason: null,
          lastActivityAt: "2026-12-21T11:59:00.000Z",
        },
      ],
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    handler?.({
      type: "agent_stream",
      agentId: "agent-1",
      seq: 2,
      timestamp: "2026-12-21T11:59:30.000Z",
      event: {
        type: "timeline",
        item: assistantItem("确认 radioMu 锁保护范围缺失。"),
      },
    } as unknown as PaseoAgentTimelineEvent);

    const sessions = tracker.getSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.title, "复核媒体竞态");
    assert.equal(sessions[0]?.counts.read, 1);
    assert.equal(sessions[0]?.recent[0]?.summary, "pkg/sip/sipsession.go:120-160");
    assert.equal(sessions[0]?.latestMessage, "确认 radioMu 锁保护范围缺失。");

    handler?.({
      type: "agent_stream",
      agentId: "agent-1",
      seq: 3,
      timestamp: "2026-12-21T11:59:40.000Z",
      event: {
        type: "turn_failed",
        error: "Incomplete response returned",
        code: "max_output_tokens",
        turnId: "t1",
      },
    } as unknown as PaseoAgentTimelineEvent);
    const failedSessions = tracker.getSessions();
    assert.equal(failedSessions[0]?.runState, "failed");
    assert.equal(
      failedSessions[0]?.lastError,
      "Incomplete response returned (code: max_output_tokens)",
    );

    tracker.dispose();
    assert.equal(released, true);
  });

  it("bounds retry backoff and builds stable session keys", () => {
    assert.equal(nextRetryDelay(0, 1000, 30000), 1000);
    assert.equal(nextRetryDelay(1, 1000, 30000), 2000);
    assert.equal(nextRetryDelay(4, 1000, 30000), 16000);
    assert.equal(nextRetryDelay(5, 1000, 30000), 30000);
    assert.equal(nextRetryDelay(-3, 1000, 30000), 1000);
    assert.notEqual(sessionKey("host-1", "agent-1"), sessionKey("host-2", "agent-1"));
    assert.equal(sessionKey("host-1", "agent-1"), sessionKey("host-1", "agent-1"));
  });
});
