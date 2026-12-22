import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createFusionService } from "../server/fusion.ts";
import {
  createFileFusionStateStore,
  FUSION_STATE_FILE_NAME,
} from "../server/fusion-state.ts";
import { createFileStateStore } from "../server/state-store.ts";
import type { RoleProfile } from "../shared/settings.ts";

const implProfile: RoleProfile = {
  provider: "pi",
  model: "magpie/group/deepseep-flash",
  thinkingOptionId: "high",
};

describe("Fusion ticket binding", () => {
  it("stores ticket collaboration bindings in fusion-state without mutating state.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-fusion-"));
    try {
      const statePath = join(dir, "state.json");
      const fusionPath = join(dir, FUSION_STATE_FILE_NAME);
      const stateStore = createFileStateStore(statePath);
      const fusionStore = createFileFusionStateStore(fusionPath);
      const fusion = createFusionService({ store: fusionStore });
      await stateStore.upsertTicket({
        ticketId: "T-1",
        title: "Ticket 1",
        status: "open",
        sessions: {},
        reviewRounds: 0,
        createdAt: "2026-12-21T00:00:00.000Z",
        updatedAt: "2026-12-21T00:00:00.000Z",
      });

      const bound = await fusion.bindSession({
        ticketId: "T-1",
        role: "impl",
        agentId: "agent-1",
        workspaceId: "ws-1",
        profile: implProfile,
        parentAgentId: "lead-1",
        now: "2026-12-21T00:00:01.000Z",
        creationId: "agent-1",
      });
      assert.equal(bound.binding?.agentId, "agent-1");

      const rawState = JSON.parse(await readFile(statePath, "utf8")) as {
        version: number;
        tickets: Record<string, Record<string, unknown>>;
      };
      assert.equal(rawState.version, 1);
      assert.equal("mode" in rawState.tickets["T-1"], false);

      const rawFusion = JSON.parse(await readFile(fusionPath, "utf8")) as {
        version: number;
        tickets: Record<string, Record<string, unknown>>;
      };
      assert.equal(rawFusion.version, 1);
      assert.equal("mode" in (rawFusion.tickets["T-1"] ?? {}), false);
      assert.deepEqual((await readdir(dir)).sort(), ["fusion-state.json", "state.json"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("binds sessions only after a matching ticket exists and rejects unknown sessions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-fusion-"));
    try {
      const store = createFileFusionStateStore(join(dir, FUSION_STATE_FILE_NAME));
      const fusion = createFusionService({ store });
      await assert.rejects(
        () => fusion.assertCollaborationAllowed({ ticketId: "T-1", agentId: "a1" }),
        /缺少协作记录/,
      );

      await fusion.bindSession({
        ticketId: "T-1",
        role: "research",
        agentId: "a1",
        workspaceId: "ws-1",
        profile: { provider: "pi", model: "m" },
        parentAgentId: "lead-1",
        now: "2026-12-21T00:00:01.000Z",
        creationId: "a1",
      });
      await assert.rejects(
        () => fusion.assertCollaborationAllowed({ ticketId: "T-1", agentId: "a2" }),
        /未绑定/,
      );
      const allowed = await fusion.assertCollaborationAllowed({
        ticketId: "T-1",
        agentId: "a1",
      });
      assert.equal(allowed.binding.role, "research");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("forbids collaboration when binding records are uncertain or frozen", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-fusion-"));
    try {
      const store = createFileFusionStateStore(join(dir, FUSION_STATE_FILE_NAME));
      const fusion = createFusionService({ store });
      await fusion.bindSession({
        ticketId: "T-1",
        role: "impl",
        agentId: "a1",
        workspaceId: "ws-1",
        profile: implProfile,
        parentAgentId: "lead-1",
        now: "2026-12-21T00:00:01.000Z",
        creationId: "a1",
      });
      await fusion.freeze("T-1", "manual review", "2026-12-21T00:00:02.000Z");
      await assert.rejects(
        () => fusion.assertCollaborationAllowed({ ticketId: "T-1", agentId: "a1" }),
        /不确定，禁止协作操作/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("deletes the collaboration binding on cleanup and keeps it on cleanup failure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-fusion-"));
    try {
      const fusionPath = join(dir, FUSION_STATE_FILE_NAME);
      const store = createFileFusionStateStore(fusionPath);
      const fusion = createFusionService({ store });
      await fusion.bindSession({
        ticketId: "T-1",
        role: "impl",
        agentId: "a1",
        workspaceId: "ws-1",
        profile: implProfile,
        parentAgentId: "lead-1",
        now: "2026-12-21T00:00:01.000Z",
        creationId: "a1",
      });
      await fusion.deleteTicket("T-1");
      assert.equal(await store.getTicket("T-1"), undefined);

      await fusion.bindSession({
        ticketId: "T-2",
        role: "impl",
        agentId: "a2",
        workspaceId: "ws-1",
        profile: implProfile,
        parentAgentId: "lead-1",
        now: "2026-12-21T00:00:01.000Z",
        creationId: "a2",
      });
      await writeFile(fusionPath, "{broken", "utf8");
      await assert.rejects(() => fusion.deleteTicket("T-2"));
      assert.equal(await readFile(fusionPath, "utf8"), "{broken");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps a committed dispatch when binding fails after reservation and freezes the ticket", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-fusion-"));
    try {
      const fusionPath = join(dir, FUSION_STATE_FILE_NAME);
      const store = createFileFusionStateStore(fusionPath);
      const fusion = createFusionService({ store });
      const reserved = await fusion.reserveSession({
        ticketId: "T-1",
        role: "research",
        reservationId: "r-1",
        workspaceId: "ws-1",
        parentAgentId: "lead-1",
        now: "2026-12-21T00:00:01.000Z",
      });
      assert.equal(reserved.reservation.state, "reserved");

      const original = await readFile(fusionPath, "utf8");
      await writeFile(fusionPath, "{broken", "utf8");
      await assert.rejects(
        () =>
          fusion.bindSession({
            ticketId: "T-1",
            role: "research",
            agentId: "a1",
            workspaceId: "ws-1",
            profile: implProfile,
            parentAgentId: "lead-1",
            now: "2026-12-21T00:00:02.000Z",
            creationId: "r-1",
          }),
        /JSON 解析失败/,
      );
      assert.equal(await readFile(fusionPath, "utf8"), "{broken");

      await writeFile(fusionPath, original, "utf8");
      await fusion.freezeTicket({
        ticketId: "T-1",
        reason: "协作绑定失败：JSON 解析失败",
        now: "2026-12-21T00:00:03.000Z",
      });
      const lateBind = await fusion.bindSession({
        ticketId: "T-1",
        role: "research",
        agentId: "a1",
        workspaceId: "ws-1",
        profile: implProfile,
        parentAgentId: "lead-1",
        now: "2026-12-21T00:00:04.000Z",
        creationId: "r-1",
      });
      assert.equal(lateBind.binding, undefined);
      assert.ok(lateBind.record.frozen);
      const frozen = await fusion.getTicket("T-1");
      assert.equal(frozen?.frozen?.reason, "协作绑定失败：JSON 解析失败");
      assert.equal(frozen?.sessions, undefined);
      await assert.rejects(
        () =>
          fusion.reserveSession({
            ticketId: "T-1",
            role: "research",
            reservationId: "r-2",
            workspaceId: "ws-1",
            parentAgentId: "lead-1",
            now: "2026-12-21T00:00:04.000Z",
          }),
        /不确定，禁止新派会话/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
