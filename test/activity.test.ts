import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PaseoAgentStream, PaseoAgentTimelineEvent } from "@getpaseo/client";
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
  createActivityTracker,
  type ActivityTimelineSource,
  type ActivityTrackerAgent,
  type SessionActivityView,
  type TimelineRefetchResult,
  type TimelineSubscriptionHandle,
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

function streamEvent(input: {
  agentId: string;
  event: PaseoAgentTimelineEvent | PaseoAgentStream["event"];
  seq?: number;
  timestamp?: string;
}): PaseoAgentTimelineEvent {
  return {
    agentId: input.agentId,
    subscriptionId: "sub-1",
    event: input.event,
    timestamp: input.timestamp ?? NOW,
    ...(input.seq !== undefined ? { seq: input.seq } : {}),
  } as unknown as PaseoAgentTimelineEvent;
}

interface FakeTimeline extends ActivityTimelineSource {
  emit(event: PaseoAgentTimelineEvent): void;
  releaseCount: number;
  subscribeCount: number;
  setRefetch(result: TimelineRefetchResult): void;
  failReady(): void;
}

function createFakeTimeline(): FakeTimeline {
  let handler: ((event: PaseoAgentTimelineEvent) => void) | undefined;
  let resolveReady: (() => void) | undefined;
  let rejectReady: ((error: Error) => void) | undefined;
  let refetchResult: TimelineRefetchResult = {
    epoch: "epoch-1",
    gap: false,
    reset: false,
    staleCursor: false,
    entries: [],
  };
  let shouldFailReady = false;
  const fake: FakeTimeline = {
    releaseCount: 0,
    subscribeCount: 0,
    subscribe(nextHandler) {
      fake.subscribeCount += 1;
      handler = nextHandler;
      const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      if (shouldFailReady) {
        rejectReady?.(new Error("ready failed"));
      } else {
        queueMicrotask(() => resolveReady?.());
      }
      const handle: TimelineSubscriptionHandle = {
        ready,
        release: async () => {
          fake.releaseCount += 1;
          handler = undefined;
        },
      };
      return handle;
    },
    refetch() {
      return Promise.resolve(refetchResult);
    },
    emit(event) {
      handler?.(event);
    },
    setRefetch(result) {
      refetchResult = result;
    },
    failReady() {
      shouldFailReady = true;
    },
  };
  void resolveReady;
  return fake;
}

function agentInput(overrides: Partial<ActivityTrackerAgent> = {}) {
  return {
    agentId: "agent-1",
    ticketId: "ticket-alpha-123456789",
    role: "impl" as const,
    modelLabel: "model-a",
    startedAt: "2026-12-21T11:00:00.000Z",
    agentStatus: "running",
    pendingPermissions: 0,
    attentionReason: null,
    lastActivityAt: NOW,
    ...overrides,
  };
}

function flushPromises(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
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

describe("activity tracker with real timers and fake timeline transport", () => {
  it("merges tool call lifecycle by callId, bounds window, and sanitizes payload", async () => {
    const timeline = createFakeTimeline();
    const emitted: (readonly SessionActivityView[])[] = [];
    const tracker = createActivityTracker({
      windowMs: 10,
      onChange: (sessions) => {
        emitted.push(sessions);
      },
      sourceFor: () => timeline,
    });
    tracker.update({ agents: [agentInput()], connected: true });
    await flushPromises();
    assert.equal(timeline.subscribeCount, 1);
    const ready = timeline.subscribeCount === 1;
    assert.equal(ready, true);
    timeline.emit(
      streamEvent({
        agentId: "agent-1",
        seq: 1,
        event: { type: "timeline", provider: "pi", item: toolCallItem({ callId: "call-1", name: "bash", status: "running", detailType: "shell" }) },
      }),
    );
    timeline.emit(
      streamEvent({
        agentId: "agent-1",
        seq: 2,
        event: { type: "timeline", provider: "pi", item: toolCallItem({ callId: "call-1", name: "bash", status: "completed", detailType: "shell" }) },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    const sessions = tracker.getSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.recent.length, 1);
    assert.equal(sessions[0]?.recent[0]?.category, "execute");
    assert.equal(sessions[0]?.recent[0]?.outcome, "succeeded");
    assert.equal(JSON.stringify(sessions).includes("secret"), false);
    assert.ok(emitted.length > 0);
    for (let index = 0; index < ACTIVITY_MAX_PER_SESSION + 10; index += 1) {
      timeline.emit(
        streamEvent({
          agentId: "agent-1",
          seq: 10 + index,
          event: {
            type: "timeline",
            provider: "pi",
            item: toolCallItem({
              callId: `bulk-${index}`,
              name: "grep",
              status: "completed",
              detailType: "search",
            }),
          },
        }),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(tracker.getSessions()[0]?.recent.length, 8);
    tracker.dispose();
    assert.equal(timeline.releaseCount, 1);
  });

  it("bounds ordinary snapshot notifications to the 500ms window and flushes terminal immediately", async () => {
    const timeline = createFakeTimeline();
    let notifications = 0;
    const tracker = createActivityTracker({
      windowMs: 40,
      onChange: () => {
        notifications += 1;
      },
      sourceFor: () => timeline,
    });
    tracker.update({ agents: [agentInput()], connected: true });
    await flushPromises();
    timeline.emit(
      streamEvent({
        agentId: "agent-1",
        seq: 1,
        event: { type: "timeline", provider: "pi", item: toolCallItem({ callId: "c1", name: "read_file", status: "running", detailType: "read" }) },
      }),
    );
    timeline.emit(
      streamEvent({
        agentId: "agent-1",
        seq: 2,
        event: { type: "timeline", provider: "pi", item: toolCallItem({ callId: "c2", name: "read_file", status: "running", detailType: "read" }) },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    const afterWindow = notifications;
    timeline.emit(
      streamEvent({
        agentId: "agent-1",
        seq: 3,
        event: { type: "turn_completed", provider: "pi", turnId: "turn-1" },
      }),
    );
    assert.equal(notifications, afterWindow + 1);
    assert.equal(tracker.getSessions()[0]?.runState, "ended");
    assert.ok(ACTIVITY_WINDOW_MS >= 500);
    tracker.dispose();
  });

  it("marks permission waits, terminal turns, and observation interruption", async () => {
    const timeline = createFakeTimeline();
    const tracker = createActivityTracker({ windowMs: 10, sourceFor: () => timeline });
    tracker.update({ agents: [agentInput()], connected: true });
    await flushPromises();
    timeline.emit(
      streamEvent({
        agentId: "agent-1",
        seq: 1,
        event: { type: "permission_requested", provider: "pi", request: { id: "p1", provider: "pi", name: "bash", kind: "tool" } },
      }),
    );
    assert.equal(tracker.getSessions()[0]?.runState, "waiting_permission");
    assert.equal(tracker.getSessions()[0]?.pendingPermissions, 1);
    tracker.update({ agents: [agentInput()], connected: false });
    assert.equal(tracker.getSessions()[0]?.observation, "stale");
    assert.equal(timeline.releaseCount, 1);
    tracker.update({ agents: [agentInput()], connected: true });
    await flushPromises();
    assert.equal(timeline.subscribeCount, 2);
    timeline.emit(
      streamEvent({
        agentId: "agent-1",
        seq: 2,
        event: { type: "turn_failed", provider: "pi", turnId: "turn-2", error: "secret error" },
      }),
    );
    assert.equal(tracker.getSessions()[0]?.runState, "failed");
    assert.equal(JSON.stringify(tracker.getSessions()).includes("secret error"), false);
    tracker.dispose();
  });

  it("replaces window on refetch gap, restores tail, and drops rewound activities", async () => {
    const timeline = createFakeTimeline();
    timeline.setRefetch({
      epoch: "epoch-1",
      gap: false,
      reset: false,
      staleCursor: false,
      entries: [
        {
          item: toolCallItem({ callId: "tail-1", name: "read_file", status: "completed", detailType: "read" }),
          turnId: "turn-1",
          timestamp: NOW,
          seqStart: 5,
          seqEnd: 5,
        },
      ],
    });
    const tracker = createActivityTracker({ windowMs: 10, sourceFor: () => timeline });
    tracker.update({ agents: [agentInput()], connected: true });
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(tracker.getSessions()[0]?.recent.length, 1);
    assert.equal(tracker.getSessions()[0]?.observation, "live");
    timeline.emit(
      {
        agentId: "agent-1",
        event: {
          type: "rewind",
          epoch: "epoch-1",
          seq: 7,
          retireFromSeq: 4,
        },
      } as PaseoAgentTimelineEvent,
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(tracker.getSessions()[0]?.recent.length, 0);
    timeline.setRefetch({
      epoch: "epoch-2",
      gap: true,
      reset: true,
      staleCursor: false,
      entries: [
        {
          item: toolCallItem({ callId: "tail-2", name: "edit_file", status: "completed", detailType: "edit" }),
          turnId: "turn-2",
          timestamp: NOW,
          seqStart: 9,
          seqEnd: 9,
        },
      ],
    });
    timeline.emit(
      {
        agentId: "agent-1",
        subscriptionId: "sub-1",
        event: { type: "subscription_restored" },
      } as PaseoAgentTimelineEvent,
    );
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 15));
    const session = tracker.getSessions()[0];
    assert.equal(session?.historyIncomplete, true);
    assert.equal(session?.observation, "partial");
    assert.equal(session?.recent[0]?.key, "call:turn-2:tail-2");
    tracker.dispose();
  });

  it("releases subscriptions and timers on disposal and retries failed ready on reconnect", async () => {
    const timeline = createFakeTimeline();
    timeline.failReady();
    const tracker = createActivityTracker({ windowMs: 10, sourceFor: () => timeline });
    tracker.update({ agents: [agentInput()], connected: true });
    await flushPromises();
    assert.equal(tracker.getSessions()[0]?.observation, "stale");
    tracker.update({ agents: [agentInput()], connected: false });
    tracker.update({ agents: [agentInput()], connected: true });
    await flushPromises();
    assert.equal(timeline.subscribeCount, 2);
    tracker.dispose();
    assert.equal(timeline.releaseCount, 2);
    assert.equal(tracker.getSessions().length, 0);
  });
});
