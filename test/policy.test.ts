import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertCanDelegate,
  assertCanReview,
  countActiveByBucket,
  resolveResumeProfile,
  transitionTicketStatus,
} from "../server/policy.ts";
import type { ActiveRun, RoleProfile, TicketRecord } from "../server/types.ts";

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

describe("assertCanReview", () => {
  it("requires a ticket workspace", () => {
    assert.throws(
      () => assertCanReview(makeTicket({ workspaceId: undefined }), [], 2),
      /缺少 impl 托管工作区/,
    );
  });

  it("blocks review while an impl writer runs in the same workspace", () => {
    const runs = [makeRun("agent-impl", "impl", "ws-1")];
    assert.throws(
      () => assertCanReview(makeTicket(), runs, 2),
      /agent-impl/,
    );
  });

  it("allows impl runs in another workspace", () => {
    const runs = [makeRun("agent-impl", "impl", "ws-2")];
    assert.doesNotThrow(() => assertCanReview(makeTicket(), runs, 2));
  });

  it("blocks review when rounds are exhausted and suggests suspension", () => {
    assert.throws(
      () => assertCanReview(makeTicket({ reviewRounds: 2 }), [], 2),
      /挂起该工单交用户裁决/,
    );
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
