import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  classifyToolCall,
  formatDuration,
  formatObservationText,
  formatRelativeTime,
  formatRowActionText,
  formatRunStateText,
  formatSummaryText,
  isFusionDelegatedAgent,
  isLeadEnabledForFusion,
  mapToolStatus,
  resolveRunState,
  safeModelLabel,
  sanitizeActivity,
  selectFusionSidekicks,
  shortTicketRef,
  sortRows,
  summarizeRows,
  type ActivityRow,
  type FusionAgentLike,
} from "../client/activity/model.ts";
import { ROUTER_LABELS } from "../shared/instructions.ts";
import {
  ACTIVITY_MAX_PER_SESSION,
  ACTIVITY_WINDOW_MS,
  ACTIVITY_RECENT_LIMIT,
  applyTimelineRefetch,
  applyRewindToActivities,
  mergeTrackedActivity,
  nextRetryDelay,
  sessionKey,
  type ActivityWindowState,
  type TrackedActivity,
} from "../client/activity/tracker.ts";

const NOW = "2026-12-21T12:00:00.000Z";

function makeAgent(overrides: Partial<FusionAgentLike> = {}): FusionAgentLike {
  return {
    id: "agent-1",
    parentAgentId: "lead-1",
    createdAt: "2026-12-21T11:00:00.000Z",
    status: "running",
    model: "provider/model-a",
    labels: {
      [ROUTER_LABELS.delegated]: "true",
      [ROUTER_LABELS.ticket]: "ticket-alpha-123456789",
      [ROUTER_LABELS.role]: "impl",
      [ROUTER_LABELS.collaborationMode]: "fusion",
    },
    metadata: {
      [ROUTER_LABELS.delegated]: "true",
      [ROUTER_LABELS.ticket]: "ticket-alpha-123456789",
      [ROUTER_LABELS.role]: "impl",
      [ROUTER_LABELS.collaborationMode]: "fusion",
    },
    lastActivityAt: NOW,
    ...overrides,
  };
}

function makeRow(overrides: Partial<ActivityRow> = {}): ActivityRow {
  return {
    hostId: "host-1",
    ticketRef: "ticket-alpha-123456789",
    ticketShort: "ticket-a…",
    sessionRef: "agent-1",
    sessionGeneration: "2026-12-21T11:00:00.000Z",
    role: "impl",
    modelLabel: "model-a",
    startedAt: "2026-12-21T11:59:00.000Z",
    lastActivityAt: NOW,
    runState: "running",
    observation: "live",
    granularity: "timeline",
    pendingPermissions: 0,
    pendingDecisions: 0,
    recent: [],
    ...overrides,
  };
}

function toolCallItem(input: {
  callId: string;
  name: string;
  status: "running" | "completed" | "failed" | "canceled";
  detailType: "shell" | "read" | "search" | "edit" | "write" | "plain_text";
}): AgentTimelineItem {
  const detail = (() => {
    switch (input.detailType) {
      case "shell":
        return { type: "shell" as const, command: "secret command body" };
      case "read":
        return { type: "read" as const, filePath: "/secret/path", content: "secret content" };
      case "search":
        return { type: "search" as const, query: "secret query" };
      case "edit":
        return { type: "edit" as const, filePath: "/secret/path", oldString: "a", newString: "b" };
      case "write":
        return { type: "write" as const, filePath: "/secret/path", content: "secret content" };
      case "plain_text":
        return { type: "plain_text" as const, text: "secret text" };
    }
  })();
  return {
    type: "tool_call",
    id: `item-${input.callId}`,
    callId: input.callId,
    name: input.name,
    label: input.name,
    behavior: "allow",
    status: input.status,
    error: null,
    detail,
  };
}

function emptyWindow(): ActivityWindowState {
  return {
    activities: [],
    epoch: undefined,
    historyIncomplete: false,
    retiredBeforeSeq: 0,
  };
}

function trackedCall(input: {
  callId: string;
  category: TrackedActivity["category"];
  outcome: TrackedActivity["outcome"];
  seq: number;
  at?: string;
}): Omit<TrackedActivity, "key" | "seqStart" | "seqEnd"> & {
  key: string;
  seqStart: number;
  seqEnd: number;
} {
  return {
    key: `call:turn-1:${input.callId}`,
    category: input.category,
    outcome: input.outcome,
    at: input.at ?? NOW,
    seqStart: input.seq,
    seqEnd: input.seq,
    turnId: "turn-1",
  };
}

describe("activity model helpers", () => {
  it("selects only direct fusion-delegated sidekicks and treats legacy tickets as classic", () => {
    const fusionChild = makeAgent();
    const classicChild = makeAgent({
      id: "agent-classic",
      labels: { ...makeAgent().labels, [ROUTER_LABELS.collaborationMode]: "classic" },
      metadata: {},
    });
    const legacyChild = makeAgent({
      id: "agent-legacy",
      labels: {
        [ROUTER_LABELS.delegated]: "true",
        [ROUTER_LABELS.ticket]: "ticket-legacy",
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
    assert.equal(isFusionDelegatedAgent(fusionChild), true);
    assert.equal(isFusionDelegatedAgent(classicChild), false);
    assert.equal(isFusionDelegatedAgent(legacyChild), false);
    assert.equal(isFusionDelegatedAgent(forgedParent), false);
    const selected = selectFusionSidekicks("lead-1", [
      fusionChild,
      classicChild,
      legacyChild,
      grandChild,
      unrelated,
      archived,
      forgedParent,
      lead,
    ]);
    assert.deepEqual(
      selected.map((entry) => entry.agent.id),
      ["agent-1"],
    );
    assert.equal(selected[0]?.ticketId, "ticket-alpha-123456789");
    assert.equal(selected[0]?.role, "impl");
  });

  it("enables a lead by session override, default mode, and blocks delegated leads", () => {
    const lead = makeAgent({ id: "lead-1", parentAgentId: null, labels: {}, metadata: {} });
    assert.equal(isLeadEnabledForFusion("lead-1", [lead], "fusion"), true);
    assert.equal(isLeadEnabledForFusion("lead-1", [lead], "classic"), false);
    const classicLead = makeAgent({
      id: "lead-1",
      parentAgentId: null,
      labels: {},
      metadata: { [ROUTER_LABELS.collaborationMode]: "classic" },
    });
    assert.equal(isLeadEnabledForFusion("lead-1", [classicLead], "fusion"), false);
    const fusionLead = makeAgent({
      id: "lead-1",
      parentAgentId: null,
      labels: {},
      metadata: { [ROUTER_LABELS.collaborationMode]: "fusion" },
    });
    assert.equal(isLeadEnabledForFusion("lead-1", [fusionLead], "classic"), true);
    const delegatedLead = makeAgent({ id: "lead-1" });
    assert.equal(isLeadEnabledForFusion("lead-1", [delegatedLead], "fusion"), false);
  });

  it("projects whitelisted category, outcome, model and short ticket labels", () => {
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
    assert.equal(safeModelLabel("provider/secret model with spaces"), "secretmodelwithspaces");
    assert.equal(safeModelLabel("provider/../etc/passwd"), "passwd");
    assert.equal(safeModelLabel(null), "未标注模型");
    assert.equal(shortTicketRef("team/feature/ticket-123456789"), "ticket-1…");
    assert.equal(shortTicketRef(""), "历史不完整");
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

  it("formats row states, observations, actions, durations and summaries", () => {
    const nowMs = Date.parse("2026-12-21T12:00:00.000Z");
    const running = makeRow({ startedAt: "2026-12-21T11:58:30.000Z" });
    assert.equal(formatRunStateText(running, nowMs), "运行中，暂无可见步骤");
    const executing = makeRow({
      recent: [{ key: "call:1", category: "search", at: "2026-12-21T11:59:52.000Z", outcome: "started" }],
    });
    assert.equal(formatRunStateText(executing, nowMs), "执行中 · 搜索");
    const recent = makeRow({
      recent: [{ key: "call:2", category: "edit", at: "2026-12-21T11:59:52.000Z", outcome: "succeeded" }],
    });
    assert.equal(formatRunStateText(recent, nowMs), "最近：编辑 · 8 秒前");
    const waiting = makeRow({ runState: "waiting_permission", pendingPermissions: 2 });
    assert.equal(formatRunStateText(waiting, nowMs), "等待授权 · 2 项");
    assert.equal(formatRowActionText(waiting), "前往处理");
    assert.equal(formatRowActionText(running), "打开会话");
    assert.equal(
      formatObservationText(makeRow({ observation: "stale", granularity: "snapshot" })),
      "观测中断 · 快照粒度",
    );
    assert.equal(formatObservationText(makeRow({ observation: "live" })), "实时");
    assert.equal(formatDuration("2026-12-21T11:58:30.000Z", nowMs), "1 分 30 秒");
    assert.equal(formatRelativeTime("invalid", nowMs), "时间未知");
    const rows = sortRows([
      makeRow({ sessionRef: "ended", runState: "ended", lastActivityAt: "2026-12-21T11:59:00.000Z" }),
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
      ["waiting", "running", "ended"],
    );
    assert.deepEqual(summarizeRows(rows), { running: 1, waitingPermission: 1, ended: 1 });
    assert.equal(formatSummaryText({ running: 2, waitingPermission: 1, ended: 4 }), "2 运行中 · 1 待授权");
    assert.equal(formatSummaryText({ running: 0, waitingPermission: 0, ended: 3 }), "3 已结束");
    assert.equal(formatSummaryText({ running: 0, waitingPermission: 0, ended: 0 }), "暂无活跃协作");
  });
});

describe("activity tracker pure window helpers", () => {
  it("merges tool call lifecycle by callId and keeps terminal outcomes sticky", () => {
    const started = mergeTrackedActivity([], {
      key: "call:turn-1:call-1",
      category: "execute",
      at: "2026-12-21T11:59:50.000Z",
      outcome: "started",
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
      turnId: "turn-1",
      seqStart: 2,
      seqEnd: 2,
    });
    assert.equal(completed.length, 1);
    assert.equal(completed[0]?.outcome, "succeeded");
    assert.equal(completed[0]?.at, "2026-12-21T11:59:55.000Z");
    assert.equal(completed[0]?.seqStart, 1);
    assert.equal(completed[0]?.seqEnd, 2);
    const lateStarted = mergeTrackedActivity(completed, {
      key: "call:turn-1:call-1",
      category: "execute",
      at: "2026-12-21T11:59:56.000Z",
      outcome: "started",
      turnId: "turn-1",
      seqStart: 3,
      seqEnd: 3,
    });
    assert.equal(lateStarted[0]?.outcome, "succeeded");
    assert.equal(lateStarted[0]?.seqEnd, 3);
    const unchanged = mergeTrackedActivity(lateStarted, {
      key: "call:turn-1:call-1",
      category: "execute",
      at: "2026-12-21T11:59:56.000Z",
      outcome: "started",
      turnId: "turn-1",
      seqStart: 3,
      seqEnd: 3,
    });
    assert.notEqual(unchanged, lateStarted);
    assert.deepEqual(unchanged, lateStarted);
  });

  it("bounds tracked activities to the session window", () => {
    let activities: TrackedActivity[] = [];
    for (let index = 0; index < ACTIVITY_MAX_PER_SESSION + 10; index += 1) {
      activities = mergeTrackedActivity(activities, {
        key: `call:turn-1:bulk-${index}`,
        category: "search",
        at: new Date(Date.parse(NOW) + index * 1000).toISOString(),
        outcome: "succeeded",
        turnId: "turn-1",
        seqStart: 10 + index,
        seqEnd: 10 + index,
      });
    }
    assert.equal(activities.length, ACTIVITY_MAX_PER_SESSION);
    assert.equal(activities[0]?.key, "call:turn-1:bulk-10");
    assert.equal(activities[activities.length - 1]?.key, `call:turn-1:bulk-${ACTIVITY_MAX_PER_SESSION + 9}`);
  });

  it("keeps recent window constant and sanitizes projected activity payloads", () => {
    assert.ok(ACTIVITY_WINDOW_MS >= 500);
    assert.ok(ACTIVITY_RECENT_LIMIT > 0);
    assert.equal(ACTIVITY_RECENT_LIMIT < ACTIVITY_MAX_PER_SESSION, true);
    const raw = {
      key: "call:turn-1:call-1",
      category: "execute",
      at: NOW,
      outcome: "succeeded",
      secret: "secret command body",
    } as TrackedActivity & { secret: string };
    const sanitized = sanitizeActivity(raw);
    assert.deepEqual(Object.keys(sanitized).sort(), ["at", "category", "key", "outcome"]);
    assert.equal(JSON.stringify(sanitized).includes("secret"), false);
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

  it("replaces the window on refetch gap, restores tail, and skips retired entries", () => {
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
      ],
    });
    assert.equal(initial.changed, true);
    assert.equal(initial.state.activities.length, 1);
    assert.equal(initial.state.activities[0]?.key, "call:turn-1:tail-1");
    assert.equal(initial.state.activities[0]?.category, "read");
    assert.equal(initial.state.activities[0]?.outcome, "succeeded");
    assert.equal(initial.state.historyIncomplete, false);

    const restored = applyTimelineRefetch(
      { ...initial.state, epoch: "epoch-1", retiredBeforeSeq: 6 },
      {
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
            seqStart: 5,
            seqEnd: 5,
          },
          {
            item: toolCallItem({
              callId: "tail-2",
              name: "edit_file",
              status: "completed",
              detailType: "edit",
            }),
            turnId: "turn-2",
            timestamp: NOW,
            seqStart: 9,
            seqEnd: 9,
          },
        ],
      },
    );
    assert.equal(restored.changed, true);
    assert.equal(restored.state.epoch, "epoch-2");
    assert.equal(restored.state.historyIncomplete, true);
    assert.equal(restored.state.retiredBeforeSeq, 6);
    assert.deepEqual(
      restored.state.activities.map((activity) => activity.key),
      ["call:turn-2:tail-2"],
    );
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
