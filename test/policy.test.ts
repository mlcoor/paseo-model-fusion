import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertCanDelegate,
  assertCanResume,
  assertDelegateGate,
  assertReviewReason,
  assertTicketNotTerminal,
  assertWithinConcurrencyLimit,
  countActiveByRole,
  filterStatusView,
  findLatestRoleSession,
  findSessionByAgentId,
  isWorktreeReviewExhausted,
  resolveUpgradeProfile,
  shouldEnforceWorktreeReviewCap,
  transitionTicketStatus,
} from "../server/policy.ts";
import type {
  ActiveRun,
  RoleProfile,
  RouterRole,
  RouterState,
  TicketRecord,
  TicketSession,
} from "../server/types.ts";

const limits = {
  maxConcurrentByRole: {
    research: 2,
    plan: 1,
    impl: 2,
    review: 2,
  },
  maxReviewRounds: 2,
  minRemainingQuotaPct: 0,
};

const baseProfile: RoleProfile = {
  provider: "pi",
  model: "magpie/group/deepseep-flash",
  thinkingOptionId: "high",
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

function makeSession(
  agentId: string,
  role: RouterRole,
  overrides: Partial<TicketSession> = {},
): TicketSession {
  return {
    agentId,
    role,
    profile: baseProfile,
    createdAt: "2026-12-21T00:00:00.000Z",
    consecutiveFailures: 0,
    ...overrides,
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

describe("countActiveByRole", () => {
  it("counts active runs independently for each of the four roles", () => {
    const runs = [
      makeRun("a", "research"),
      makeRun("b", "research"),
      makeRun("c", "plan"),
      makeRun("d", "impl"),
      makeRun("e", "review"),
    ];
    assert.deepEqual(countActiveByRole(runs), {
      research: 2,
      plan: 1,
      impl: 1,
      review: 1,
    });
  });
});

describe("session lookup helpers", () => {
  it("finds the latest session for a given role by createdAt", () => {
    const first = makeSession("agent-i1", "impl", { createdAt: "2026-12-21T00:00:01.000Z" });
    const second = makeSession("agent-i2", "impl", { createdAt: "2026-12-21T00:00:05.000Z" });
    const review = makeSession("agent-r1", "review", { createdAt: "2026-12-21T00:00:10.000Z" });
    const ticket = makeTicket({
      sessions: {
        [first.agentId]: first,
        [second.agentId]: second,
        [review.agentId]: review,
      },
    });
    assert.equal(findLatestRoleSession(ticket, "impl")?.agentId, "agent-i2");
    assert.equal(findLatestRoleSession(ticket, "review")?.agentId, "agent-r1");
    assert.equal(findLatestRoleSession(ticket, "plan"), undefined);
  });

  it("locates a session and owning ticket across state by agentId", () => {
    const session = makeSession("agent-r1", "research");
    const ticket = makeTicket({ ticketId: "T-9", sessions: { "agent-r1": session } });
    const state: RouterState = {
      version: 1,
      tickets: { "T-9": ticket },
      activeRuns: {},
      updatedAt: new Date().toISOString(),
    };
    const found = findSessionByAgentId(state, "agent-r1");
    assert.equal(found?.ticket.ticketId, "T-9");
    assert.equal(found?.session.role, "research");
    assert.equal(findSessionByAgentId(state, "missing"), undefined);
  });
});

describe("worktree review cap helpers", () => {
  it("enforces review cap only on tickets with a dedicated impl worktree", () => {
    assert.equal(shouldEnforceWorktreeReviewCap(undefined), false);
    assert.equal(shouldEnforceWorktreeReviewCap(makeTicket({ workspaceId: undefined })), false);
    assert.equal(shouldEnforceWorktreeReviewCap(makeTicket({ workspaceId: "ws-1" })), true);

    assert.equal(
      isWorktreeReviewExhausted(makeTicket({ workspaceId: undefined, reviewRounds: 99 }), limits),
      false,
    );
    assert.equal(
      isWorktreeReviewExhausted(makeTicket({ workspaceId: "ws-1", reviewRounds: 1 }), limits),
      false,
    );
    assert.equal(
      isWorktreeReviewExhausted(makeTicket({ workspaceId: "ws-1", reviewRounds: 2 }), limits),
      true,
    );
  });
});

describe("assertCanDelegate and assertDelegateGate", () => {
  it("allows delegating all four roles including fresh sessions after ended historical sessions", () => {
    const ticket = makeTicket({
      sessions: {
        "agent-impl-1": makeSession("agent-impl-1", "impl", { workspaceId: "ws-1" }),
        "agent-plan-1": makeSession("agent-plan-1", "plan"),
        "agent-review-1": makeSession("agent-review-1", "review", { workspaceId: "ws-1" }),
      },
    });
    for (const role of ["research", "plan", "impl", "review"] as const) {
      assert.doesNotThrow(() =>
        assertCanDelegate([], role, limits, "parent", {
          ticketId: "T-1",
          existingTicket: ticket,
          targetWorkspaceId: "ws-1",
        }),
      );
    }
  });

  it("enforces per-role concurrency limits independently per orchestrator", () => {
    const runs = [
      makeRun("agent-p1", "plan", undefined, "orch-a"),
      makeRun("agent-r1", "research", undefined, "orch-a"),
      makeRun("agent-i1", "impl", "ws-a", "orch-a"),
      makeRun("agent-v1", "review", "ws-b", "orch-a"),
    ];
    assert.throws(
      () => assertCanDelegate(runs, "plan", limits, "orch-a"),
      /当前主控 plan 并发已达上限：活跃 1\/1.*agent-p1/,
    );
    assert.doesNotThrow(() => assertCanDelegate(runs, "research", limits, "orch-a"));
    assert.doesNotThrow(() => assertCanDelegate(runs, "impl", limits, "orch-a"));
    assert.doesNotThrow(() => assertCanDelegate(runs, "review", limits, "orch-a"));
    assert.doesNotThrow(() => assertCanDelegate(runs, "plan", limits, "orch-b"));
  });

  it("blocks impl delegation while an impl or review is active on the same ticket or workspace", () => {
    const activeImpl = makeRun("agent-i1", "impl", "ws-1", "orch-a");
    assert.throws(
      () =>
        assertCanDelegate([activeImpl], "impl", limits, "orch-b", {
          ticketId: "T-agent-i1",
          targetWorkspaceId: "ws-1",
        }),
      /不能同时委派 impl/,
    );
    const activeReview = {
      ...makeRun("agent-v1", "review", "ws-1", "orch-a"),
      ticketId: "T-shared",
    };
    assert.throws(
      () =>
        assertCanDelegate([activeReview], "impl", limits, "orch-b", {
          ticketId: "T-shared",
          targetWorkspaceId: "ws-1",
        }),
      /已有运行中的 review/,
    );
    assert.throws(
      () =>
        assertDelegateGate([activeReview], "impl", {
          ticketId: "T-other",
          targetWorkspaceId: "ws-1",
        }),
      /已有运行中的 review/,
    );
  });

  it("requires a reason for subsequent worktree reviews and leaves ordinary fixes alone", () => {
    const context = { ticketId: "T-1", existingTicket: makeTicket({ reviewRounds: 1 }) };
    assertReviewReason(makeTicket(), undefined);
    assert.throws(() => assertReviewReason(context.existingTicket, undefined), /reReviewReason/);
    assertDelegateGate([], "impl", context);
    assertReviewReason(context.existingTicket, "blocking_risk");
    assertReviewReason(context.existingTicket, "user_requested");
  });

  it("serializes reviews per implementation worktree and preserves shared workspace concurrency", () => {
    const activeReview = {
      ...makeRun("agent-v1", "review", "ws-1"),
      ticketId: "T-1",
    };
    assert.throws(() => assertCanDelegate([activeReview], "review", limits, "parent", {
      ticketId: "T-1", existingTicket: makeTicket(),
    }), /正在审查/);
    assertCanDelegate([activeReview], "review", limits, "parent", {
      ticketId: "T-2", existingTicket: makeTicket({ ticketId: "T-2", workspaceId: "ws-2" }),
    });
    assert.doesNotThrow(() =>
      assertCanDelegate([activeReview], "review", limits, "parent", {
        ticketId: "T-1",
        existingTicket: makeTicket({ workspaceId: undefined }),
        targetWorkspaceId: "ws-1",
      }),
    );

    const activeImpl = {
      ...makeRun("agent-i1", "impl", "ws-1"),
      ticketId: "T-1",
    };
    assert.throws(
      () =>
        assertCanDelegate([activeImpl], "review", limits, "parent", {
          ticketId: "T-1",
          existingTicket: makeTicket(),
          targetWorkspaceId: "ws-1",
        }),
      /仍有运行中的 impl 写者/,
    );

    const otherWorkspaceImpl = makeRun("agent-i2", "impl", "ws-2");
    assert.doesNotThrow(() =>
      assertCanDelegate([otherWorkspaceImpl], "review", limits, "parent", {
        ticketId: "T-1",
        existingTicket: makeTicket({ workspaceId: "ws-1" }),
        targetWorkspaceId: "ws-1",
      }),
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
        assertCanDelegate([], "review", limits, "parent", {
          ticketId: "T-1",
          existingTicket: makeTicket({ status: "suspended" }),
        }),
      /已挂起/,
    );
  });
});

describe("assertTicketNotTerminal and assertWithinConcurrencyLimit", () => {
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

  it("counts only runs of the same parentAgentId and same role", () => {
    const runs = [
      makeRun("agent-r1", "research", undefined, "orch-a"),
      makeRun("agent-r2", "research", undefined, "orch-a"),
      makeRun("agent-r3", "research", undefined, "orch-b"),
    ];
    assert.throws(
      () => assertWithinConcurrencyLimit(runs, "research", limits, "orch-a"),
      /research 并发已达上限：活跃 2\/2/,
    );
    assert.doesNotThrow(() => assertWithinConcurrencyLimit(runs, "research", limits, "orch-b"));
    assert.doesNotThrow(() => assertWithinConcurrencyLimit(runs, "plan", limits, "orch-a"));
  });
});

describe("assertCanResume", () => {
  it("forbids resuming review sessions and directs callers to fusion_delegate", () => {
    assert.throws(
      () =>
        assertCanResume(
          makeTicket(),
          makeSession("agent-review", "review", { workspaceId: "ws-1" }),
          [],
          limits,
          "parent",
        ),
      /审查会话禁止续聊.*fusion_delegate/,
    );
  });

  it("forbids resuming sessions whose last turn failed with output truncation", () => {
    const truncated = makeSession("agent-impl-trunc", "impl", {
      workspaceId: "ws-1",
      consecutiveFailures: 1,
      lastFailureKind: "output_truncated",
      lastFailureMessage: "Incomplete response returned, reason: max_output_tokens",
    });
    assert.throws(
      () => assertCanResume(makeTicket({ ticketId: "899" }), truncated, [], limits, "parent"),
      /输出截断.*max_output_tokens.*fusion_delegate\(\{ ticketId: "899", role: "impl"/,
    );
    const recovered = makeSession("agent-impl-ok", "impl", { workspaceId: "ws-1" });
    assert.doesNotThrow(() => assertCanResume(makeTicket(), recovered, [], limits, "parent"));
  });

  it("rejects completed and suspended tickets", () => {
    const implSession = makeSession("agent-impl", "impl", { workspaceId: "ws-1" });
    assert.throws(
      () => assertCanResume(makeTicket({ status: "completed" }), implSession, [], limits, "parent"),
      /已清理完成/,
    );
    assert.throws(
      () => assertCanResume(makeTicket({ status: "suspended" }), implSession, [], limits, "parent"),
      /已挂起/,
    );
  });

  it("blocks impl resume while a review or another impl runs on the same ticket or workspace", () => {
    const implSession = makeSession("agent-impl", "impl", { workspaceId: "ws-1" });
    assert.throws(
      () =>
        assertCanResume(
          makeTicket(),
          implSession,
          [makeRun("agent-review", "review", "ws-1")],
          limits,
          "parent",
        ),
      /仍有 review 运行中/,
    );
    assert.throws(
      () =>
        assertCanResume(
          makeTicket(),
          implSession,
          [{ ...makeRun("agent-other", "impl", "ws-1"), ticketId: "T-1" }],
          limits,
          "parent",
        ),
      /另一运行中的 impl/,
    );
  });

  it("exempts concurrency limit only when reusing the caller's own active session", () => {
    const runs = [
      makeRun("agent-r1", "research", undefined, "parent"),
      makeRun("agent-r2", "research", undefined, "parent"),
    ];
    assert.doesNotThrow(() =>
      assertCanResume(
        makeTicket(),
        makeSession("agent-r1", "research"),
        runs,
        limits,
        "parent",
      ),
    );
    assert.throws(
      () =>
        assertCanResume(
          makeTicket(),
          makeSession("agent-idle", "research"),
          runs,
          limits,
          "parent",
        ),
      /research 并发已达上限：活跃 2\/2/,
    );
    const otherOwnerRuns = [
      makeRun("agent-r0", "research", undefined, "orch-other"),
      ...runs,
    ];
    assert.throws(
      () =>
        assertCanResume(
          makeTicket(),
          makeSession("agent-r0", "research"),
          otherOwnerRuns,
          limits,
          "parent",
        ),
      /research 并发已达上限：活跃 2\/2/,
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

describe("resolveUpgradeProfile", () => {
  it("returns undefined when no upgrade is requested", () => {
    assert.equal(resolveUpgradeProfile(baseProfile, {}), undefined);
  });

  it("rejects model or provider changes without explicit approval and approvedUpgrade without target", () => {
    assert.throws(
      () => resolveUpgradeProfile(baseProfile, { targetModel: "other/model" }),
      /approvedUpgrade: true/,
    );
    assert.throws(
      () => resolveUpgradeProfile(baseProfile, { targetProvider: "codex", approvedUpgrade: false }),
      /approvedUpgrade: true/,
    );
    assert.throws(
      () => resolveUpgradeProfile(baseProfile, { approvedUpgrade: true }),
      /targetModel 或 targetProvider/,
    );
  });

  it("applies approved model and provider upgrades", () => {
    const upgraded = resolveUpgradeProfile(baseProfile, {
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
