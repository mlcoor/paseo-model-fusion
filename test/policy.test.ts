import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertCanDelegate,
  assertCanResume,
  assertReviewDispatchGate,
  assertTicketNotTerminal,
  assertWithinConcurrencyLimit,
  countActiveByBucket,
  filterStatusView,
  resolveResumeProfile,
  transitionTicketStatus,
} from "../server/policy.ts";
import type {
  ActiveRun,
  RoleProfile,
  RouterState,
  TicketRecord,
} from "../server/types.ts";

const limits = {
  maxConcurrentWriteReview: 2,
  maxConcurrentResearch: 2,
  maxReviewRounds: 2,
  minRemainingQuotaPct: 0,
};

function makeRun(
  agentId: string,
  role: ActiveRun["role"],
  workspaceId?: string,
  parentAgentId = "parent",
): ActiveRun {
  const now = new Date().toISOString();
  return {
    ticketId: `T-${agentId}`,
    role,
    agentId,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    parentAgentId,
    startedAt: now,
    lastActivityAt: now,
    consecutiveFailures: 0,
  };
}

function makeTicket(overrides: Partial<TicketRecord> = {}): TicketRecord {
  const now = new Date().toISOString();
  return {
    ticketId: "T-1",
    title: "Ticket 1",
    status: "running",
    sessions: {},
    workspaceId: "ws-1",
    reviewRounds: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

const baseProfile: RoleProfile = {
  provider: "pi",
  model: "magpie/group/deepseep-flash",
  thinkingOptionId: "high",
};

describe("countActiveByBucket", () => {
  it("counts research and plan as research, impl and review as writeReview", () => {
    const runs = [
      makeRun("a", "research"),
      makeRun("b", "plan"),
      makeRun("c", "impl"),
      makeRun("d", "review"),
    ];
    assert.deepEqual(countActiveByBucket(runs), { research: 2, writeReview: 2 });
  });
});

describe("assertCanDelegate", () => {
  it("rejects the review role and points to route_review", () => {
    assert.throws(
      () => assertCanDelegate([], "review", limits, "parent"),
      /审查请改用 route_review 工具/,
    );
  });

  it("allows delegation below the limit", () => {
    assert.doesNotThrow(() =>
      assertCanDelegate([makeRun("a", "research")], "research", limits, "parent"),
    );
  });

  it("scopes concurrency limits per orchestrator parentAgentId", () => {
    const runs = [
      makeRun("agent-i1", "impl", undefined, "orch-a"),
      makeRun("agent-v1", "review", undefined, "orch-a"),
      makeRun("agent-r1", "research", undefined, "orch-a"),
      makeRun("agent-p1", "plan", undefined, "orch-a"),
    ];
    assert.throws(
      () => assertCanDelegate(runs, "impl", limits, "orch-a"),
      /当前主控并发已达上限.*2\/2/,
    );
    assert.doesNotThrow(() => assertCanDelegate(runs, "impl", limits, "orch-b"));
    assert.doesNotThrow(() => assertCanDelegate(runs, "research", limits, "orch-b"));
  });

  it("throws with active count and agent ids when research is full", () => {
    const runs = [makeRun("agent-r1", "research"), makeRun("agent-p1", "plan")];
    assert.throws(
      () => assertCanDelegate(runs, "research", limits, "parent"),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /2\/2/);
        assert.match(error.message, /agent-r1/);
        assert.match(error.message, /agent-p1/);
        return true;
      },
    );
  });

  it("throws when writeReview bucket is full", () => {
    const runs = [makeRun("agent-i1", "impl"), makeRun("agent-v1", "review")];
    assert.throws(
      () => assertCanDelegate(runs, "impl", limits, "parent"),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /2\/2/);
        assert.match(error.message, /agent-i1/);
        return true;
      },
    );
  });

  it("rejects duplicate impl delegation for the same ticket even from another orchestrator", () => {
    const runs = [makeRun("agent-i1", "impl", undefined, "orch-a")];
    assert.throws(
      () =>
        assertCanDelegate(runs, "impl", limits, "orch-b", {
          ticketId: "T-agent-i1",
        }),
      /不能重复委派 impl/,
    );
    const reviewRun = { ...makeRun("agent-v1", "review", undefined, "orch-a"), ticketId: "T-shared" };
    assert.throws(
      () =>
        assertCanDelegate([reviewRun], "impl", limits, "orch-b", {
          ticketId: "T-shared",
        }),
      /已有运行中的 review/,
    );
  });

  it("rejects delegating to completed or suspended tickets", () => {
    assert.throws(
      () =>
        assertCanDelegate([], "research", limits, "parent", {
          ticketId: "T-1",
          existingTicket: makeTicket({ status: "completed" }),
        }),
      /已清理完成/,
    );
    assert.throws(
      () =>
        assertCanDelegate([], "research", limits, "parent", {
          ticketId: "T-1",
          existingTicket: makeTicket({ status: "suspended" }),
        }),
      /已挂起/,
    );
  });

  it("rejects re-delegating a role that already has a session", () => {
    const ticket = makeTicket({
      sessions: {
        impl: {
          agentId: "agent-impl",
          profile: baseProfile,
          workspaceId: "ws-1",
          consecutiveFailures: 0,
        },
      },
    });
    assert.throws(
      () =>
        assertCanDelegate([], "impl", limits, "parent", {
          ticketId: "T-1",
          existingTicket: ticket,
        }),
      /改用 route_resume 续办/,
    );
    assert.doesNotThrow(() =>
      assertCanDelegate([], "research", limits, "parent", {
        ticketId: "T-1",
        existingTicket: ticket,
      }),
    );
  });
});

describe("assertTicketNotTerminal and assertReviewDispatchGate", () => {
  it("rejects completed and suspended tickets", () => {
    assert.throws(
      () => assertTicketNotTerminal(makeTicket({ status: "completed" })),
      /已清理完成/,
    );
    assert.throws(
      () => assertTicketNotTerminal(makeTicket({ status: "suspended" })),
      /已挂起/,
    );
  });

  it("blocks a second review while any review runs in the same workspace", () => {
    const runs = [makeRun("agent-review-a", "review", "ws-1")];
    assert.throws(
      () => assertReviewDispatchGate(makeTicket(), runs, undefined, false),
      /需等待当前审查结束后再发起复审/,
    );
    assert.throws(
      () => assertReviewDispatchGate(makeTicket(), runs, "agent-review-a", false),
      /需等待当前审查结束后再发起复审/,
    );
  });

  it("rejects recreate while the old review session is still running", () => {
    const runs = [makeRun("agent-review-a", "review", "ws-1")];
    assert.throws(
      () => assertReviewDispatchGate(makeTicket(), runs, "agent-review-a", true),
      /请先停止旧审查会话后再传 recreate: true 重建/,
    );
  });

  it("requires a ticket workspace", () => {
    assert.throws(
      () => assertReviewDispatchGate(makeTicket({ workspaceId: undefined }), [], undefined, false),
      /缺少 impl 托管工作区/,
    );
  });

  it("blocks review while an impl writer runs in the same workspace", () => {
    const runs = [makeRun("agent-impl", "impl", "ws-1")];
    assert.throws(
      () => assertReviewDispatchGate(makeTicket(), runs, undefined, false),
      /agent-impl/,
    );
  });

  it("allows impl runs in another workspace", () => {
    const runs = [makeRun("agent-impl", "impl", "ws-2")];
    assert.doesNotThrow(() => assertReviewDispatchGate(makeTicket(), runs, undefined, false));
  });
});

describe("assertWithinConcurrencyLimit", () => {
  it("counts only runs of the same parentAgentId", () => {
    const runs = [
      makeRun("agent-r1", "research", undefined, "orch-a"),
      makeRun("agent-p1", "plan", undefined, "orch-a"),
      makeRun("agent-r2", "research", undefined, "orch-b"),
    ];
    assert.throws(
      () => assertWithinConcurrencyLimit(runs, "research", limits, "orch-a"),
      /只读.*2\/2/,
    );
    assert.doesNotThrow(() => assertWithinConcurrencyLimit(runs, "research", limits, "orch-b"));
    assert.doesNotThrow(() => assertWithinConcurrencyLimit(runs, "impl", limits, "orch-a"));
  });
});

describe("assertCanResume", () => {
  it("rejects recreate while the old session is still running", () => {
    const runs = [makeRun("agent-impl", "impl", "ws-1")];
    assert.throws(
      () =>
        assertCanResume(
          makeTicket(),
          "impl",
          runs,
          limits,
          "parent",
          "agent-impl",
          true,
          "ws-1",
        ),
      /仍在运行中，请先等待结束或 cancel_agent 后再传 recreate: true 重建/,
    );
  });

  it("applies caller limits when reusing another orchestrator's active session", () => {
    const full = [
      makeRun("agent-r1", "research", undefined, "orch-other"),
      makeRun("agent-p1", "plan", undefined, "parent"),
      makeRun("agent-p2", "plan", undefined, "parent"),
    ];
    assert.throws(
      () =>
        assertCanResume(
          makeTicket(),
          "research",
          full,
          limits,
          "parent",
          "agent-r1",
          false,
          undefined,
        ),
      /只读活跃 2\/2/,
    );
  });

  it("rejects completed and suspended tickets", () => {
    assert.throws(
      () =>
        assertCanResume(
          makeTicket({ status: "completed" }),
          "impl",
          [],
          limits,
          "parent",
          "agent-impl",
          false,
          "ws-1",
        ),
      /已清理完成/,
    );
    assert.throws(
      () =>
        assertCanResume(
          makeTicket({ status: "suspended" }),
          "impl",
          [],
          limits,
          "parent",
          "agent-impl",
          false,
          "ws-1",
        ),
      /已挂起/,
    );
  });

  it("rejects the review role with routing guidance", () => {
    assert.throws(
      () =>
        assertCanResume(
          makeTicket(),
          "review",
          [],
          limits,
          "parent",
          "agent-review",
          false,
          undefined,
        ),
      /route_review/,
    );
  });

  it("blocks impl resume while a review runs in the same workspace", () => {
    const runs = [makeRun("agent-review", "review", "ws-1")];
    assert.throws(
      () =>
        assertCanResume(
          makeTicket(),
          "impl",
          runs,
          limits,
          "parent",
          "agent-impl",
          false,
          "ws-1",
        ),
      /同工作区仍有 review 运行中/,
    );
  });

  it("checks workspace exclusion against the target workspace", () => {
    const runs = [makeRun("agent-review", "review", "ws-session")];
    assert.throws(
      () =>
        assertCanResume(
          makeTicket({ workspaceId: "ws-ticket" }),
          "impl",
          runs,
          limits,
          "parent",
          "agent-impl",
          false,
          "ws-session",
        ),
      /同工作区仍有 review 运行中/,
    );
    assert.doesNotThrow(() =>
      assertCanResume(
        makeTicket({ workspaceId: "ws-ticket" }),
        "impl",
        runs,
        limits,
        "parent",
        "agent-impl",
        false,
        "ws-other",
      ),
    );
  });

  it("keeps impl exclusion when the ticket has no workspace", () => {
    const runs = [{ ...makeRun("agent-other", "impl"), ticketId: "T-1" }];
    assert.throws(
      () =>
        assertCanResume(
          makeTicket({ workspaceId: undefined }),
          "impl",
          runs,
          limits,
          "parent",
          "agent-impl",
          false,
          undefined,
        ),
      /另一运行中的 impl/,
    );
  });

  it("blocks impl resume when another impl of the same ticket is running", () => {
    const runs = [{ ...makeRun("agent-other", "impl", "ws-1"), ticketId: "T-1" }];
    assert.throws(
      () =>
        assertCanResume(
          makeTicket(),
          "impl",
          runs,
          limits,
          "parent",
          "agent-impl",
          false,
          "ws-1",
        ),
      /另一运行中的 impl/,
    );
  });

  it("skips the concurrency check when reusing the caller's active session", () => {
    const runs = [
      makeRun("agent-r1", "research"),
      makeRun("agent-p1", "plan"),
      makeRun("agent-impl", "impl", "ws-1"),
    ];
    assert.doesNotThrow(() =>
      assertCanResume(
        makeTicket(),
        "research",
        runs,
        limits,
        "parent",
        "agent-r1",
        false,
        undefined,
      ),
    );
  });

  it("applies the concurrency check when the session is not active", () => {
    const runs = [makeRun("agent-r1", "research"), makeRun("agent-p1", "plan")];
    assert.throws(
      () =>
        assertCanResume(
          makeTicket(),
          "research",
          runs,
          limits,
          "parent",
          "agent-gone",
          false,
          undefined,
        ),
      /只读.*2\/2/,
    );
    assert.doesNotThrow(() =>
      assertCanResume(
        makeTicket(),
        "impl",
        [],
        limits,
        "parent",
        "agent-gone",
        false,
        "ws-1",
      ),
    );
  });
});

describe("filterStatusView", () => {
  function makeState(): RouterState {
    const now = new Date().toISOString();
    const tickets: Record<string, TicketRecord> = {
      "T-mine": makeTicket({ ticketId: "T-mine", parentAgentId: "orch-a", status: "running" }),
      "T-theirs": makeTicket({ ticketId: "T-theirs", parentAgentId: "orch-b", status: "open" }),
      "T-done": makeTicket({ ticketId: "T-done", parentAgentId: "orch-a", status: "completed" }),
      "T-legacy": makeTicket({ ticketId: "T-legacy", status: "open" }),
    };
    const activeRuns: Record<string, ActiveRun> = {
      "agent-a": { ...makeRun("agent-a", "research", undefined, "orch-a"), ticketId: "T-mine" },
      "agent-b": { ...makeRun("agent-b", "impl", "ws-legacy", "orch-b"), ticketId: "T-legacy" },
    };
    return { version: 1, tickets, activeRuns, updatedAt: now };
  }

  it("filters mine to the caller's runs and tickets", () => {
    const view = filterStatusView(makeState(), {
      callerAgentId: "orch-a",
      scope: "mine",
      includeCompleted: false,
    });
    assert.deepEqual(
      view.tickets.map((ticket) => ticket.ticketId).sort(),
      ["T-mine"],
    );
    assert.deepEqual(view.activeRuns.map((run) => run.agentId), ["agent-a"]);
  });

  it("keeps tickets that have an active run owned by the caller", () => {
    const state = makeState();
    state.activeRuns["agent-a"] = {
      ...state.activeRuns["agent-a"],
      ticketId: "T-legacy",
    };
    const view = filterStatusView(state, {
      callerAgentId: "orch-a",
      scope: "mine",
      includeCompleted: true,
    });
    assert.ok(view.tickets.some((ticket) => ticket.ticketId === "T-legacy"));
  });

  it("hides completed tickets unless requested and returns all for scope all", () => {
    const state = makeState();
    const mine = filterStatusView(state, {
      callerAgentId: "orch-a",
      scope: "mine",
      includeCompleted: false,
    });
    assert.ok(!mine.tickets.some((ticket) => ticket.ticketId === "T-done"));

    const all = filterStatusView(state, {
      callerAgentId: "orch-a",
      scope: "all",
      includeCompleted: true,
    });
    assert.equal(all.tickets.length, 4);
    assert.equal(all.activeRuns.length, 2);
  });
});

describe("resolveResumeProfile", () => {
  it("locks the existing profile when no upgrade is requested", () => {
    assert.equal(resolveResumeProfile(baseProfile, {}), baseProfile);
  });

  it("rejects model or provider changes without explicit approval", () => {
    assert.throws(
      () => resolveResumeProfile(baseProfile, { targetModel: "other/model" }),
      /approvedUpgrade: true/,
    );
    assert.throws(
      () => resolveResumeProfile(baseProfile, { targetProvider: "codex", approvedUpgrade: false }),
      /approvedUpgrade: true/,
    );
  });

  it("applies approved model and provider upgrades", () => {
    const upgraded = resolveResumeProfile(baseProfile, {
      targetModel: "other/model",
      targetProvider: "codex",
      approvedUpgrade: true,
    });
    assert.deepEqual(upgraded, {
      provider: "codex",
      model: "other/model",
      thinkingOptionId: "high",
    });
  });
});

describe("transitionTicketStatus", () => {
  it("marks turn start as running or review by role", () => {
    assert.equal(
      transitionTicketStatus("open", { type: "turn_started", role: "impl" }, false),
      "running",
    );
    assert.equal(
      transitionTicketStatus("failed", { type: "turn_started", role: "research" }, false),
      "running",
    );
    assert.equal(
      transitionTicketStatus("open", { type: "turn_started", role: "review" }, false),
      "review",
    );
    assert.equal(transitionTicketStatus("failed", "turn_started", false), "running");
  });

  it("keeps review during auxiliary turns and resumes running on impl", () => {
    assert.equal(
      transitionTicketStatus("review", { type: "turn_started", role: "research" }, false),
      "review",
    );
    assert.equal(
      transitionTicketStatus("review", { type: "turn_started", role: "plan" }, false),
      "review",
    );
    assert.equal(
      transitionTicketStatus("review", { type: "turn_started", role: "impl" }, false),
      "running",
    );
    assert.equal(
      transitionTicketStatus("review", { type: "turn_started", role: "review" }, false),
      "review",
    );
  });

  it("never overrides suspended or completed on turn start", () => {
    assert.equal(
      transitionTicketStatus("suspended", { type: "turn_started", role: "research" }, false),
      "suspended",
    );
    assert.equal(
      transitionTicketStatus("suspended", { type: "turn_started", role: "review" }, false),
      "suspended",
    );
    assert.equal(
      transitionTicketStatus("completed", { type: "turn_started", role: "impl" }, false),
      "completed",
    );
    assert.equal(
      transitionTicketStatus("completed", { type: "turn_started", role: "review" }, false),
      "completed",
    );
  });

  it("completes a turn without marking the ticket completed", () => {
    assert.equal(transitionTicketStatus("running", "turn_completed", false), "open");
    assert.equal(transitionTicketStatus("review", "turn_completed", false), "review");
    assert.equal(transitionTicketStatus("suspended", "turn_completed", false), "suspended");
    assert.equal(transitionTicketStatus("completed", "turn_completed", false), "completed");
  });

  it("does not downgrade status when other active runs remain", () => {
    assert.equal(transitionTicketStatus("running", "turn_completed", true), "running");
    assert.equal(transitionTicketStatus("review", "turn_completed", true), "review");
    assert.equal(transitionTicketStatus("review", "turn_canceled", true), "review");
    assert.equal(transitionTicketStatus("review", "agent_archived", true), "review");
    assert.equal(transitionTicketStatus("running", "turn_failed", true), "running");
    assert.equal(transitionTicketStatus("running", "turn_canceled", true), "running");
    assert.equal(transitionTicketStatus("running", "agent_archived", true), "running");
  });

  it("marks a failed turn as failed unless suspended or completed", () => {
    assert.equal(transitionTicketStatus("running", "turn_failed", false), "failed");
    assert.equal(transitionTicketStatus("review", "turn_failed", false), "failed");
    assert.equal(transitionTicketStatus("suspended", "turn_failed", false), "suspended");
    assert.equal(transitionTicketStatus("completed", "turn_failed", false), "completed");
  });

  it("returns canceled and archived running tickets to open", () => {
    assert.equal(transitionTicketStatus("running", "turn_canceled", false), "open");
    assert.equal(transitionTicketStatus("review", "turn_canceled", false), "review");
    assert.equal(transitionTicketStatus("running", "agent_archived", false), "open");
    assert.equal(transitionTicketStatus("review", "agent_archived", false), "review");
    assert.equal(transitionTicketStatus("suspended", "agent_archived", false), "suspended");
  });

  it("suspends on exhausted review rounds", () => {
    assert.equal(transitionTicketStatus("review", "review_exhausted", false), "suspended");
    assert.equal(transitionTicketStatus("running", "review_exhausted", true), "suspended");
  });

  it("only cleanup marks completed and preserves suspended", () => {
    assert.equal(transitionTicketStatus("open", "cleaned_up", false), "completed");
    assert.equal(transitionTicketStatus("failed", "cleaned_up", false), "completed");
    assert.equal(transitionTicketStatus("suspended", "cleaned_up", false), "suspended");
  });
});
