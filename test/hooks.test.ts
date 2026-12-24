import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildFailureRecoveryHint,
  classifyTurnFailure,
  formatOutcomeError,
  registerRouterHooks,
  sanitizeAssistantReply,
} from "../server/hooks.ts";
import { createFusionService } from "../server/fusion.ts";
import { createFileFusionStateStore, FUSION_STATE_FILE_NAME } from "../server/fusion-state.ts";
import { createFileStateStore } from "../server/state-store.ts";
import { DEFAULT_ROUTER_SETTINGS } from "../shared/settings.ts";
import { routerSettingsSchema, type RoleProfile } from "../shared/settings.ts";
import { ROUTER_LABELS } from "../shared/instructions.ts";
import type { TicketSession } from "../server/types.ts";

const primaryImpl: RoleProfile = {
  provider: "codex",
  model: "group/deepseep-flash",
  modeId: "full-access",
  thinkingOptionId: "high",
};

const fallbackImpl: RoleProfile = {
  provider: "codex",
  model: "company/gpt-6.2-sol",
  modeId: "full-access",
  thinkingOptionId: "medium",
};

const sessionWithoutFallback: TicketSession = {
  agentId: "agent-impl-1",
  role: "impl",
  profile: primaryImpl,
  workspaceId: "ws-1",
  createdAt: "2026-12-21T00:00:00.000Z",
  consecutiveFailures: 1,
};

describe("formatOutcomeError and classifyTurnFailure", () => {
  it("formats error message with optional code without duplicating code", () => {
    assert.equal(
      formatOutcomeError({
        message: "Incomplete response returned, reason: max_output_tokens",
        code: "other",
      }),
      "Incomplete response returned, reason: max_output_tokens (code: other)",
    );
    assert.equal(
      formatOutcomeError({ message: "failed with code: other", code: "other" }),
      "failed with code: other",
    );
    assert.equal(formatOutcomeError({ message: "", code: "other" }), "code: other");
  });

  it("classifies output truncation from either outcome error or timeline summary", () => {
    const fromOutcome = classifyTurnFailure(
      "Incomplete response returned, reason: max_output_tokens (code: other)",
      "",
    );
    assert.equal(fromOutcome.kind, "output_truncated");
    assert.match(fromOutcome.message ?? "", /max_output_tokens/);

    const fromSummary = classifyTurnFailure(
      "turn failed",
      "[System Error] Incomplete response returned, reason: max_output_tokens\n\ncode: other",
    );
    assert.equal(fromSummary.kind, "output_truncated");
    assert.equal(fromSummary.message, "turn failed");

    const fromOverflow = classifyTurnFailure(
      'company: {"code":11115,"msg":"prompt is too long: 1112628 tokens > 1048576 maximum"}',
      "",
    );
    assert.equal(fromOverflow.kind, "context_overflow");
    assert.match(fromOverflow.message ?? "", /prompt is too long/);
  });

  it("keeps ordinary failures unclassified and compacts long messages", () => {
    const longMessage = `write EPIPE ${"x".repeat(300)}`;
    const result = classifyTurnFailure(longMessage, "");
    assert.equal(result.kind, undefined);
    assert.ok(result.message !== undefined);
    assert.ok(result.message.length <= 241);
    assert.ok(result.message.endsWith("…"));
  });
});

describe("buildFailureRecoveryHint", () => {
  it("reports output truncation factually without fallback options when none are configured", () => {
    const settings = routerSettingsSchema.parse({
      roles: { impl: primaryImpl },
      roleFallbacks: { impl: [] },
    });
    const hint = buildFailureRecoveryHint({
      settings,
      session: sessionWithoutFallback,
      role: "impl",
      ticketId: "899",
      failureKind: "output_truncated",
      errorText: "Incomplete response returned, reason: max_output_tokens",
    });
    assert.match(hint, /单步输出截断/);
    assert.doesNotMatch(hint, /可按上下文|fusion_steer|useFallback: true/);

    const enHint = buildFailureRecoveryHint(
      {
        settings,
        session: sessionWithoutFallback,
        role: "impl",
        ticketId: "899",
        failureKind: "output_truncated",
        errorText: "Incomplete response returned, reason: max_output_tokens",
      },
      "en",
    );
    assert.match(enHint, /Single-step output truncation detected/);
    assert.doesNotMatch(enHint, /useFallback: true/);
  });

  it("includes useFallback parameter on output truncation when an untried fallback exists", () => {
    const settings = routerSettingsSchema.parse({
      roles: { impl: primaryImpl },
      roleFallbacks: { impl: [fallbackImpl] },
    });
    const hint = buildFailureRecoveryHint({
      settings,
      session: sessionWithoutFallback,
      role: "impl",
      ticketId: "899",
      failureKind: "output_truncated",
      errorText: "Incomplete response returned, reason: max_output_tokens",
    });
    assert.match(hint, /单步输出截断/);
    assert.match(hint, /useFallback: true/);

    const enHint = buildFailureRecoveryHint(
      {
        settings,
        session: sessionWithoutFallback,
        role: "impl",
        ticketId: "899",
        failureKind: "output_truncated",
        errorText: "Incomplete response returned, reason: max_output_tokens",
      },
      "en",
    );
    assert.match(enHint, /useFallback: true/);

    const exhaustedHint = buildFailureRecoveryHint({
      settings,
      session: { ...sessionWithoutFallback, triedProfiles: [fallbackImpl] },
      role: "impl",
      ticketId: "899",
      failureKind: "output_truncated",
      errorText: "Incomplete response returned, reason: max_output_tokens",
    });
    assert.doesNotMatch(exhaustedHint, /useFallback: true/);
  });

  it("preserves quota fallback hint for quota errors in both locales and returns empty for unrelated errors", () => {
    const settings = routerSettingsSchema.parse({
      roles: { impl: primaryImpl },
      roleFallbacks: { impl: [fallbackImpl] },
    });
    const quotaHint = buildFailureRecoveryHint({
      settings,
      session: sessionWithoutFallback,
      role: "impl",
      ticketId: "899",
      failureKind: undefined,
      errorText: "HTTP 429 rate limit exceeded",
    });
    assert.match(quotaHint, /额度\/可用性错误/);
    assert.match(quotaHint, /useFallback: true/);

    const quotaHintEn = buildFailureRecoveryHint(
      {
        settings,
        session: sessionWithoutFallback,
        role: "impl",
        ticketId: "899",
        failureKind: undefined,
        errorText: "HTTP 429 rate limit exceeded",
      },
      "en",
    );
    assert.match(quotaHintEn, /Quota or availability error detected/);
    assert.match(quotaHintEn, /useFallback: true/);

    const ordinaryHint = buildFailureRecoveryHint({
      settings,
      session: sessionWithoutFallback,
      role: "impl",
      ticketId: "899",
      failureKind: undefined,
      errorText: "write EPIPE",
    });
    assert.equal(ordinaryHint, "");

    const overflowHint = buildFailureRecoveryHint({
      settings,
      session: sessionWithoutFallback,
      role: "impl",
      ticketId: "899",
      failureKind: "context_overflow",
      errorText: "prompt is too long: 1112628 tokens > 1048576 maximum",
    });
    assert.match(overflowHint, /输入上下文溢出/);
    assert.match(overflowHint, /handoff/);
    assert.doesNotMatch(overflowHint, /useFallback: true/);

    const overflowHintEn = buildFailureRecoveryHint(
      {
        settings,
        session: sessionWithoutFallback,
        role: "impl",
        ticketId: "899",
        failureKind: "context_overflow",
        errorText: "prompt is too long: 1112628 tokens > 1048576 maximum",
      },
      "en",
    );
    assert.match(overflowHintEn, /Input context overflow detected/);
    assert.match(overflowHintEn, /handoff/);
    assert.doesNotMatch(overflowHintEn, /useFallback: true/);
  });
});

describe("registerRouterHooks fusion failure handling", () => {
  it("keeps completion and failure routing intact when collaboration storage is corrupt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-hooks-"));
    try {
      const stateStore = createFileStateStore(join(dir, "state.json"));
      const fusionPath = join(dir, FUSION_STATE_FILE_NAME);
      const fusionStore = createFileFusionStateStore(fusionPath);
      const fusion = createFusionService({ store: fusionStore });
      await stateStore.upsertTicket({
        ticketId: "T-1",
        title: "x",
        status: "running",
        sessions: {
          a1: {
            agentId: "a1",
            role: "research",
            profile: primaryImpl,
            workspaceId: "ws-1",
            createdAt: "2026-12-21T00:00:00.000Z",
            consecutiveFailures: 0,
          },
        },
        reviewRounds: 0,
        parentAgentId: "lead-1",
        createdAt: "2026-12-21T00:00:00.000Z",
        updatedAt: "2026-12-21T00:00:00.000Z",
      });
      await stateStore.setActiveRun({
        ticketId: "T-1",
        role: "research",
        agentId: "a1",
        workspaceId: "ws-1",
        parentAgentId: "lead-1",
        startedAt: "2026-12-21T00:00:00.000Z",
        lastActivityAt: "2026-12-21T00:00:00.000Z",
        consecutiveFailures: 0,
      });
      await fusion.bindSession({
        ticketId: "T-1",
        role: "research",
        agentId: "a1",
        workspaceId: "ws-1",
        profile: primaryImpl,
        parentAgentId: "lead-1",
        now: "2026-12-21T00:00:00.000Z",
        creationId: "a1",
      });
      const originalFusion = await readFile(fusionPath, "utf8");
      await writeFile(fusionPath, "{broken", "utf8");

      const handlers = new Map<string, (payload: unknown, context: unknown) => Promise<unknown>>();
      const server = {
        addHook: (name: string, handler: (payload: unknown, context: unknown) => Promise<unknown>) => {
          handlers.set(name, handler);
          return () => undefined;
        },
      };
      registerRouterHooks(server as never, {
        settings: {
          read: async () => ({ status: "ready", revision: "1", values: DEFAULT_ROUTER_SETTINGS }),
        } as never,
        stateStore,
        watchdog: { emitAlert: async () => false } as never,
        tools: [],
        paseoAccessor: { set: () => undefined } as never,
        fusionService: fusion,
      });

      const agent = {
        id: "a1",
        workspaceId: "ws-1",
        parentAgentId: "lead-1",
        provider: "pi",
        cwd: dir,
        title: "x",
        background: true,
        metadata: {
          [ROUTER_LABELS.delegated]: "true",
          [ROUTER_LABELS.ticket]: "T-1",
          [ROUTER_LABELS.role]: "research",
        },
      };
      const context = {
        paseo: {
          agents: {
            ref: () => ({
              timeline: { refetch: async () => ({ entries: [] }) },
              send: async () => undefined,
            }),
          },
        },
      };
      await handlers.get("agent.turn.after")?.(
        { agent, turnId: "turn-1", outcome: { kind: "completed" } },
        context,
      );
      const afterCompleted = await stateStore.load();
      assert.equal(afterCompleted.activeRuns["a1"], undefined);
      assert.equal(afterCompleted.tickets["T-1"]?.status, "open");

      await stateStore.setActiveRun({
        ticketId: "T-1",
        role: "research",
        agentId: "a1",
        parentAgentId: "lead-1",
        startedAt: "2026-12-21T00:00:00.000Z",
        lastActivityAt: "2026-12-21T00:00:00.000Z",
        consecutiveFailures: 0,
      });
      await handlers.get("agent.turn.after")?.(
        {
          agent,
          turnId: "turn-2",
          outcome: { kind: "failed", error: { message: "boom" } },
        },
        context,
      );
      const afterFailed = await stateStore.load();
      assert.equal(afterFailed.activeRuns["a1"], undefined);
      assert.equal(afterFailed.tickets["T-1"]?.status, "failed");
      assert.equal(afterFailed.tickets["T-1"]?.sessions["a1"]?.consecutiveFailures, 1);
      assert.equal(await readFile(fusionPath, "utf8"), "{broken");
      await writeFile(fusionPath, originalFusion, "utf8");
      assert.equal((await fusion.getTicket("T-1"))?.ticketId, "T-1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

async function setupForwardingHooks(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), "paseo-hooks-forward-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateStore = createFileStateStore(join(dir, "state.json"));
  const fusionStore = createFileFusionStateStore(join(dir, FUSION_STATE_FILE_NAME));
  const fusion = createFusionService({ store: fusionStore });
  const now = "2026-12-21T00:00:00.000Z";
  await stateStore.upsertTicket({
    ticketId: "T-1",
    title: "x",
    status: "running",
    sessions: {
      a1: {
        agentId: "a1",
        role: "impl",
        profile: primaryImpl,
        workspaceId: "ws-1",
        createdAt: now,
        consecutiveFailures: 0,
      },
    },
    reviewRounds: 0,
    parentAgentId: "lead-1",
    createdAt: now,
    updatedAt: now,
  });
  await fusion.bindSession({
    ticketId: "T-1",
    role: "impl",
    agentId: "a1",
    workspaceId: "ws-1",
    profile: primaryImpl,
    parentAgentId: "lead-1",
    now,
    creationId: "a1",
  });
  const handlers = new Map<string, (payload: unknown, context: unknown) => Promise<unknown>>();
  const server = {
    addHook: (name: string, handler: (payload: unknown, context: unknown) => Promise<unknown>) => {
      handlers.set(name, handler);
      return () => undefined;
    },
  };
  registerRouterHooks(server as never, {
    settings: {
      read: async () => ({ status: "ready", revision: "1", values: DEFAULT_ROUTER_SETTINGS }),
    } as never,
    stateStore,
    watchdog: { emitAlert: async () => false } as never,
    tools: [],
    paseoAccessor: { set: () => undefined } as never,
    fusionService: fusion,
  });
  const agent = {
    id: "a1",
    workspaceId: "ws-1",
    parentAgentId: "lead-1",
    provider: "pi",
    cwd: dir,
    title: "x",
    background: true,
    metadata: {
      [ROUTER_LABELS.delegated]: "true",
      [ROUTER_LABELS.ticket]: "T-1",
      [ROUTER_LABELS.role]: "impl",
    },
  };
  const forwarded: string[] = [];
  const context = {
    paseo: {
      agents: {
        ref: () => ({
          timeline: { refetch: async () => ({ entries: [] }) },
          send: async (text: string) => {
            forwarded.push(text);
          },
        }),
      },
    },
  };
  const seedActiveRun = async () => {
    await stateStore.setActiveRun({
      ticketId: "T-1",
      role: "impl",
      agentId: "a1",
      workspaceId: "ws-1",
      parentAgentId: "lead-1",
      startedAt: now,
      lastActivityAt: now,
      consecutiveFailures: 0,
    });
  };
  return { handlers, agent, context, fusion, stateStore, forwarded, seedActiveRun };
}

describe("sanitizeAssistantReply", () => {
  it("strips closed, leading, and unclosed thinking blocks without flagging normal replies", () => {
    const clean = sanitizeAssistantReply("<thinking>draft</thinking>\n完成修复<thinking>tail");
    assert.equal(clean.text, "完成修复");
    assert.equal(clean.malformedToolMarkup, false);
  });

  it("detects and strips leaked DSML or XML tool markup", () => {
    const leaked = sanitizeAssistantReply(
      "准备验证</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>",
    );
    assert.equal(leaked.text, "准备验证");
    assert.equal(leaked.malformedToolMarkup, true);

    const onlyMarkup = sanitizeAssistantReply("<thinking>x</thinking></invoke>");
    assert.equal(onlyMarkup.text, "");
    assert.equal(onlyMarkup.malformedToolMarkup, true);
  });
});

describe("registerRouterHooks fusion_report forwarding", () => {
  it("marks completed forwards sourced from fusion_report", async (t) => {
    const { handlers, agent, context, fusion, forwarded, seedActiveRun } = await setupForwardingHooks(t);
    await seedActiveRun();
    fusion.reports.set("a1", "成果：修复完成");
    await handlers.get("agent.turn.after")?.(
      { agent, turnId: "turn-1", outcome: { kind: "completed" } },
      context,
    );
    assert.equal(forwarded.length, 1);
    assert.match(forwarded[0] ?? "", /附 fusion_report 成果回报/);
    assert.match(forwarded[0] ?? "", /\[fusion_report 成果回报\]\n成果：修复完成/);
  });

  it("attaches an already submitted fusion_report to canceled and failed notices", async (t) => {
    const { handlers, agent, context, fusion, forwarded, stateStore, seedActiveRun } =
      await setupForwardingHooks(t);
    await seedActiveRun();
    fusion.reports.set("a1", "成果：已提交");
    await handlers.get("agent.turn.after")?.(
      { agent, turnId: "turn-canceled", outcome: { kind: "canceled" } },
      context,
    );
    assert.match(forwarded[0] ?? "", /已取消/);
    assert.match(forwarded[0] ?? "", /\[已提交的 fusion_report 成果\]\n成果：已提交/);

    await seedActiveRun();
    fusion.reports.set("a1", "成果：失败前提交");
    await handlers.get("agent.turn.after")?.(
      {
        agent,
        turnId: "turn-failed",
        outcome: { kind: "failed", error: { message: "boom" } },
      },
      context,
    );
    assert.match(forwarded[1] ?? "", /执行失败/);
    assert.match(forwarded[1] ?? "", /\[已提交的 fusion_report 成果\]\n成果：失败前提交/);
    const ticket = await stateStore.getTicket("T-1");
    assert.equal(ticket?.sessions.a1?.lastFailureKind, undefined);
    assert.equal(ticket?.sessions.a1?.lastFailureMessage, "boom");
  });
});
