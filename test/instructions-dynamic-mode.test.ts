import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createFileStateStore } from "../server/state-store.ts";
import { createRouterTools } from "../server/tools.ts";
import type { ActiveRun, TicketRecord } from "../server/types.ts";
import {
  buildGuidanceModeQuery,
  buildOrchestratorInstructions,
  ROUTER_LABELS,
  ROUTER_TOOL_NAMES,
} from "../shared/instructions.ts";
import { DEFAULT_ROUTER_SETTINGS, routerSettingsSchema, type RouterSettings } from "../shared/settings.ts";

function createSettings(values: RouterSettings) {
  return {
    read: async () => ({ status: "ready" as const, revision: "1", values }),
  };
}

const agentRefStub = { archive: async () => undefined, send: async () => undefined };

function createContext(metadata: Record<string, unknown>) {
  return {
    agent: {
      id: "lead-1",
      workspaceId: "ws-1",
      parentAgentId: null,
      provider: "pi",
      cwd: "/tmp",
      title: "Lead",
      background: false,
      metadata,
    },
    paseo: {
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => agentRefStub,
      },
    },
  };
}

function makeTicket(ticketId: string, workspaceId?: string): TicketRecord {
  const now = "2026-12-21T00:00:00.000Z";
  return {
    ticketId,
    title: `Ticket ${ticketId}`,
    status: "open",
    sessions: {
      "agent-1": {
        agentId: "agent-1",
        role: "impl",
        profile: DEFAULT_ROUTER_SETTINGS.roles.impl,
        workspaceId: workspaceId ?? "ws-1",
        createdAt: now,
        consecutiveFailures: 0,
      },
    },
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    reviewRounds: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function makeRun(ticketId: string, agentId: string): ActiveRun {
  const now = "2026-12-21T00:00:00.000Z";
  return {
    ticketId,
    role: "impl",
    agentId,
    parentAgentId: "lead-1",
    startedAt: now,
    lastActivityAt: now,
    consecutiveFailures: 0,
  };
}

describe("guidance mode query and conditional instructions", () => {
  it("returns a lightweight mode-only response without instructions by default", () => {
    const settings = routerSettingsSchema.parse({ collaborationMode: "classic" });
    const result = buildGuidanceModeQuery("classic", settings, false);
    assert.equal(result.mode, "classic");
    assert.match(result.modeQuery, /Classic 路由/);
    assert.match(result.modeQuery, /includeInstructions: true/);
    assert.equal(result.modeInstructions, undefined);
  });

  it("returns full instructions only when requested for an enabled mode", () => {
    const settings = routerSettingsSchema.parse({ collaborationMode: "fusion" });
    const result = buildGuidanceModeQuery("fusion", settings, true);
    assert.equal(result.mode, "fusion");
    assert.equal(result.modeInstructions, buildOrchestratorInstructions(settings));
  });

  it("keeps off lightweight even when includeInstructions is true", () => {
    const result = buildGuidanceModeQuery("off", DEFAULT_ROUTER_SETTINGS, true);
    assert.equal(result.mode, "off");
    assert.match(result.modeQuery, /关闭（off）/);
    assert.match(result.modeQuery, /manual: true/);
    assert.equal(result.modeInstructions, undefined);
  });

  it("mentions modeOnly and includeInstructions in the orchestrator instructions", () => {
    const text = buildOrchestratorInstructions(DEFAULT_ROUTER_SETTINGS);
    assert.ok(text.includes(`${ROUTER_TOOL_NAMES.status}({ modeOnly: true })`));
    assert.ok(
      text.includes(`${ROUTER_TOOL_NAMES.status}({ modeOnly: true, includeInstructions: true })`),
    );
  });
});

describe("route tools guidance gating", () => {
  it("rejects automatic delegate and resume in off mode without reconciling or side effects", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-mode-"));
    try {
      const stateStore = createFileStateStore(join(dir, "state.json"));
      await stateStore.upsertTicket(makeTicket("T-1"));
      await stateStore.setActiveRun(makeRun("T-1", "agent-1"));
      const settings = createSettings(
        routerSettingsSchema.parse({ autoInstructions: false, collaborationMode: "classic" }),
      );
      let reconciled = 0;
      let createdWorkspaces = 0;
      const tools = createRouterTools({
        settings: settings as never,
        stateStore,
        paseoAccessor: { get: () => undefined, set: () => undefined, onFirstSet: () => undefined },
        ensureReconciled: async () => {
          reconciled += 1;
        },
      });
      const delegate = tools.find((tool) => tool.name === ROUTER_TOOL_NAMES.delegate);
      const resume = tools.find((tool) => tool.name === ROUTER_TOOL_NAMES.resume);
      assert.ok(delegate !== undefined && resume !== undefined);

      const context = createContext({});
      const delegateResult = await delegate.execute(
        { ticketId: "T-2", role: "research", title: "x", prompt: "do it" },
        {
          ...context,
          paseo: {
            ...context.paseo,
            workspaces: {
              create: async () => {
                createdWorkspaces += 1;
                return { id: "ws-new" };
              },
            },
          },
        } as never,
      );
      assert.equal(delegateResult.isError, true);
      assert.match(delegateResult.text ?? "", /manual: true/);

      const resumeResult = await resume.execute(
        { agentId: "agent-1", prompt: "continue" },
        context as never,
      );
      assert.equal(resumeResult.isError, true);
      assert.match(resumeResult.text ?? "", /manual: true/);
      assert.equal(reconciled, 0);
      assert.equal(createdWorkspaces, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("allows explicit manual delegation and reconciliation in off mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-mode-"));
    try {
      const stateStore = createFileStateStore(join(dir, "state.json"));
      const settings = createSettings(
        routerSettingsSchema.parse({ autoInstructions: false, collaborationMode: "classic" }),
      );
      let reconciled = 0;
      const tools = createRouterTools({
        settings: settings as never,
        stateStore,
        paseoAccessor: { get: () => undefined, set: () => undefined, onFirstSet: () => undefined },
        ensureReconciled: async () => {
          reconciled += 1;
        },
      });
      const delegate = tools.find((tool) => tool.name === ROUTER_TOOL_NAMES.delegate);
      assert.ok(delegate !== undefined);

      const context = createContext({});
      let createdAgent = 0;
      const result = await delegate.execute(
        {
          ticketId: "T-3",
          role: "impl",
          title: "manual",
          prompt: "do it",
          manual: true,
        },
        {
          ...context,
          paseo: {
            ...context.paseo,
            workspaces: {
              create: async () => ({ id: "ws-new" }),
              ref: () => ({
                agents: {
                  create: async () => {
                    createdAgent += 1;
                    return { id: "agent-new" };
                  },
                },
              }),
            },
            agents: context.paseo.agents,
          },
        } as never,
      );
      assert.notEqual(result.isError, true);
      assert.equal(reconciled, 1);
      assert.equal(createdAgent, 1);
      assert.equal((await stateStore.getTicket("T-3"))?.title, "manual");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns lightweight modeOnly by default and full instructions only on request", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-mode-"));
    try {
      const stateStore = createFileStateStore(join(dir, "state.json"));
      const settings = createSettings(
        routerSettingsSchema.parse({ autoInstructions: true, collaborationMode: "classic" }),
      );
      const tools = createRouterTools({
        settings: settings as never,
        stateStore,
        paseoAccessor: { get: () => undefined, set: () => undefined, onFirstSet: () => undefined },
        ensureReconciled: async () => undefined,
      });
      const status = tools.find((tool) => tool.name === ROUTER_TOOL_NAMES.status);
      assert.ok(status !== undefined);

      const lightweight = await status.execute(
        { modeOnly: true },
        createContext({ [ROUTER_LABELS.instructions]: true }) as never,
      );
      const lightweightBody = JSON.parse(lightweight.text ?? "{}") as Record<string, unknown>;
      assert.equal(lightweightBody.mode, "classic");
      assert.equal(lightweightBody.modeInstructions, undefined);

      const full = await status.execute(
        { modeOnly: true, includeInstructions: true },
        createContext({ [ROUTER_LABELS.instructions]: true }) as never,
      );
      const fullBody = JSON.parse(full.text ?? "{}") as Record<string, unknown>;
      assert.equal(fullBody.mode, "classic");
      assert.equal(
        fullBody.modeInstructions,
        buildOrchestratorInstructions(
          routerSettingsSchema.parse({ autoInstructions: true, collaborationMode: "classic" }),
        ),
      );

      const off = await status.execute(
        { modeOnly: true, includeInstructions: true },
        createContext({ [ROUTER_LABELS.instructions]: false }) as never,
      );
      const offBody = JSON.parse(off.text ?? "{}") as Record<string, unknown>;
      assert.equal(offBody.mode, "off");
      assert.equal(offBody.modeInstructions, undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
