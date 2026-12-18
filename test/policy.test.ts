import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertCanDelegate,
  assertCanReview,
  countActiveByBucket,
  resolveResumeProfile,
} from "../server/policy.ts";
import type { ActiveRun, RoleProfile, TicketRecord } from "../server/types.ts";

const limits = {
  maxConcurrentWriteReview: 2,
  maxConcurrentResearch: 2,
  maxReviewRounds: 2,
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
