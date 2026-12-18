import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertCanDelegate,
  assertCanReview,
  countActiveByBucket,
  isRoutingOrchestrator,
  redirectTicketOrchestrators,
  resolveResumeProfile,
  restoreTicketOrchestrators,
  selectUnfinishedTickets,
  shouldKeepHandoffCooldown,
  transitionTicketStatus,
} from "../server/policy.ts";
import type { ActiveRun, RoleProfile, RouterState, TicketRecord } from "../server/types.ts";

const limits = {
  maxConcurrentWriteReview: 2,
  maxConcurrentResearch: 2,
  maxReviewRounds: 2,
  minRemainingQuotaPct: 0,
};

function makeRun(agentId: string, role: ActiveRun["role"], workspaceId?: string): ActiveRun {
  const now = new Date().toISOString();
  return {
    ticketId: `T-${agentId}`,
    role,
    agentId,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    parentAgentId: "parent",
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

function makeState(overrides: Partial<RouterState> = {}): RouterState {
  return {
    version: 1,
    tickets: {},
    activeRuns: {},
    updatedAt: new Date().toISOString(),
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

describe("isRoutingOrchestrator", () => {
  it("returns false for a plain non-routing conversation", () => {
    assert.equal(isRoutingOrchestrator(makeState(), "plain"), false);
  });

  it("matches an active run whose resolved parent is the agent", () => {
    const run = { ...makeRun("a", "research"), parentAgentId: "orch" };
    assert.equal(
      isRoutingOrchestrator(makeState({ activeRuns: { a: run } }), "orch"),
      true,
    );
    assert.equal(
      isRoutingOrchestrator(
        makeState({
          activeRuns: { a: run },
          orchestratorForwardMap: { orch: "successor" },
        }),
        "orch",
      ),
      false,
    );
    assert.equal(
      isRoutingOrchestrator(
        makeState({
          activeRuns: { a: run },
          orchestratorForwardMap: { orch: "successor" },
        }),
        "successor",
      ),
      true,
    );
  });

  it("ignores runs without a parent and matches non-completed ticket ownership", () => {
    const rootRun = { ...makeRun("a", "research"), parentAgentId: null };
    assert.equal(
      isRoutingOrchestrator(makeState({ activeRuns: { a: rootRun } }), "orch"),
      false,
    );
    const openTicket = makeTicket({ status: "running", orchestratorAgentId: "orch" });
    assert.equal(
      isRoutingOrchestrator(makeState({ tickets: { "T-1": openTicket } }), "orch"),
      true,
    );
    assert.equal(
      isRoutingOrchestrator(
        makeState({
          tickets: { "T-1": openTicket },
          orchestratorForwardMap: { orch: "successor" },
        }),
        "orch",
      ),
      false,
    );
    assert.equal(
      isRoutingOrchestrator(
        makeState({
          tickets: { "T-1": openTicket },
          orchestratorForwardMap: { orch: "successor" },
        }),
        "successor",
      ),
      true,
    );
  });

  it("ignores completed tickets and tickets without ownership", () => {
    const completed = makeTicket({ status: "completed", orchestratorAgentId: "orch" });
    const unowned = makeTicket({ status: "running" });
    assert.equal(
      isRoutingOrchestrator(makeState({ tickets: { "T-1": completed, "T-2": unowned } }), "orch"),
      false,
    );
  });

  it("matches successors referenced by orchestratorForwardMap values", () => {
    const state = makeState({ orchestratorForwardMap: { old: "new" } });
    assert.equal(isRoutingOrchestrator(state, "new"), true);
    assert.equal(isRoutingOrchestrator(state, "old"), false);
    assert.equal(isRoutingOrchestrator(state, "other"), false);
  });

  it("excludes transferred orchestrators in a multi-hop chain", () => {
    const run = { ...makeRun("a", "research"), parentAgentId: "A" };
    const ticket = makeTicket({ status: "running", orchestratorAgentId: "A" });
    const state = makeState({
      activeRuns: { a: run },
      tickets: { "T-1": ticket },
      orchestratorForwardMap: { A: "B", B: "C" },
    });
    assert.equal(isRoutingOrchestrator(state, "A"), false);
    assert.equal(isRoutingOrchestrator(state, "B"), false);
    assert.equal(isRoutingOrchestrator(state, "C"), true);
  });
});

describe("shouldKeepHandoffCooldown", () => {
  it("keeps cooldown only for sent and deduplicated notifications", () => {
    assert.equal(shouldKeepHandoffCooldown("sent"), true);
    assert.equal(shouldKeepHandoffCooldown("deduplicated"), true);
    assert.equal(shouldKeepHandoffCooldown("suppressed"), false);
    assert.equal(shouldKeepHandoffCooldown("rate_limited"), false);
  });
});

describe("selectUnfinishedTickets", () => {
  it("keeps every status except completed", () => {
    const tickets = {
      "T-open": makeTicket({ ticketId: "T-open", status: "open" }),
      "T-running": makeTicket({ ticketId: "T-running", status: "running" }),
      "T-review": makeTicket({ ticketId: "T-review", status: "review" }),
      "T-suspended": makeTicket({ ticketId: "T-suspended", status: "suspended" }),
      "T-failed": makeTicket({ ticketId: "T-failed", status: "failed" }),
      "T-completed": makeTicket({ ticketId: "T-completed", status: "completed" }),
    };
    assert.deepEqual(
      selectUnfinishedTickets(tickets).map((ticket) => ticket.ticketId),
      ["T-open", "T-running", "T-review", "T-suspended", "T-failed"],
    );
  });
});

describe("redirectTicketOrchestrators", () => {
  it("redirects unfinished tickets owned by the old orchestrator chain only", () => {
    const tickets = {
      "T-running": makeTicket({
        ticketId: "T-running",
        status: "running",
        orchestratorAgentId: "A",
      }),
      "T-open": makeTicket({
        ticketId: "T-open",
        status: "open",
        orchestratorAgentId: "B",
      }),
      "T-completed": makeTicket({
        ticketId: "T-completed",
        status: "completed",
        orchestratorAgentId: "A",
      }),
      "T-other": makeTicket({
        ticketId: "T-other",
        status: "running",
        orchestratorAgentId: "X",
      }),
      "T-unowned": makeTicket({ ticketId: "T-unowned", status: "running" }),
    };
    const result = redirectTicketOrchestrators(tickets, { A: "B" }, "B", "C");
    assert.equal(result.tickets["T-running"]?.orchestratorAgentId, "C");
    assert.equal(result.tickets["T-open"]?.orchestratorAgentId, "C");
    assert.equal(result.tickets["T-completed"]?.orchestratorAgentId, "A");
    assert.equal(result.tickets["T-other"]?.orchestratorAgentId, "X");
    assert.equal(result.tickets["T-unowned"]?.orchestratorAgentId, undefined);
    assert.deepEqual(result.previousOrchestratorAgents, {
      "T-running": "A",
      "T-open": "B",
    });
  });
});

describe("restoreTicketOrchestrators", () => {
  it("restores previous owners and removes keys that were previously absent", () => {
    const redirected = makeTicket({
      ticketId: "T-1",
      status: "running",
      orchestratorAgentId: "C",
    });
    const previouslyAbsent = makeTicket({
      ticketId: "T-2",
      status: "running",
      orchestratorAgentId: "C",
    });
    const restored = restoreTicketOrchestrators(
      { "T-1": redirected, "T-2": previouslyAbsent },
      { "T-1": "A", "T-2": undefined },
    );
    assert.equal(restored["T-1"]?.orchestratorAgentId, "A");
    assert.equal("orchestratorAgentId" in (restored["T-2"] ?? {}), false);
  });
});

describe("assertCanDelegate", () => {
  it("allows delegation below the limit", () => {
    assert.doesNotThrow(() => assertCanDelegate([makeRun("a", "research")], "research", limits));
  });

  it("throws with active count and agent ids when research is full", () => {
    const runs = [makeRun("agent-r1", "research"), makeRun("agent-p1", "plan")];
    assert.throws(
      () => assertCanDelegate(runs, "research", limits),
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
      () => assertCanDelegate(runs, "impl", limits),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /2\/2/);
        assert.match(error.message, /agent-i1/);
        return true;
      },
    );
  });

  it("rejects duplicate impl delegation for the same ticket", () => {
    const runs = [makeRun("agent-i1", "impl")];
    assert.throws(
      () =>
        assertCanDelegate(runs, "impl", limits, {
          ticketId: "T-agent-i1",
        }),
      /不能重复委派 impl/,
    );
    const reviewRun = { ...makeRun("agent-v1", "review"), ticketId: "T-shared" };
    assert.throws(
      () =>
        assertCanDelegate([reviewRun], "impl", limits, {
          ticketId: "T-shared",
        }),
      /已有运行中的 review/,
    );
  });

  it("rejects delegating to completed or suspended tickets", () => {
    assert.throws(
      () =>
        assertCanDelegate([], "research", limits, {
          ticketId: "T-1",
          existingTicket: makeTicket({ status: "completed" }),
        }),
      /已清理完成/,
    );
    assert.throws(
      () =>
        assertCanDelegate([], "research", limits, {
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
        assertCanDelegate([], "impl", limits, {
          ticketId: "T-1",
          existingTicket: ticket,
        }),
      /改用 route_resume 续办/,
    );
    assert.doesNotThrow(() =>
      assertCanDelegate([], "research", limits, {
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
