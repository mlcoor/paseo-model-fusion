import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  createFileFusionStateStore,
  FUSION_STATE_FILE_NAME,
  FUSION_STATE_VERSION,
  hasUncertainFusionRecords,
  type FusionTicketRecord,
} from "../server/fusion-state.ts";

function makeRecord(ticketId: string, overrides: Partial<FusionTicketRecord> = {}): FusionTicketRecord {
  const now = "2026-12-21T00:00:00.000Z";
  return {
    ticketId,
    mode: "fusion",
    ticketCreationId: `creation-${ticketId}`,
    createdAt: now,
    updatedAt: now,
    sessionGeneration: 0,
    wakeups: 0,
    implReuses: 0,
    ...overrides,
  };
}

describe("createFileFusionStateStore", () => {
  it("persists strict v1 state in its own file and keeps the lock clean", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-fusion-state-"));
    try {
      const filePath = join(dir, "nested", FUSION_STATE_FILE_NAME);
      const store = createFileFusionStateStore(filePath);
      await store.upsertTicket(makeRecord("T-1"));

      const raw = JSON.parse(await readFile(filePath, "utf8")) as {
        version: number;
        tickets: Record<string, FusionTicketRecord>;
      };
      assert.equal(raw.version, FUSION_STATE_VERSION);
      assert.equal(raw.tickets["T-1"]?.mode, "fusion");
      assert.deepEqual(await readdir(join(dir, "nested")), [FUSION_STATE_FILE_NAME]);

      const reloaded = createFileFusionStateStore(filePath);
      assert.equal((await reloaded.getTicket("T-1"))?.ticketCreationId, "creation-T-1");
      assert.equal((await reloaded.listTickets()).length, 1);
      await reloaded.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serializes concurrent writers across store instances without losing tickets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-fusion-state-"));
    try {
      const filePath = join(dir, FUSION_STATE_FILE_NAME);
      const first = createFileFusionStateStore(filePath);
      const second = createFileFusionStateStore(filePath);
      await Promise.all([
        ...Array.from({ length: 6 }, (_, index) =>
          first.upsertTicket(makeRecord(`A-${index}`)),
        ),
        ...Array.from({ length: 6 }, (_, index) =>
          second.upsertTicket(makeRecord(`B-${index}`)),
        ),
      ]);

      const tickets = await createFileFusionStateStore(filePath).listTickets();
      assert.equal(tickets.length, 12);
      assert.deepEqual(await readdir(dir), [FUSION_STATE_FILE_NAME]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects corrupt or unknown-version files without overwriting them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-fusion-state-"));
    try {
      const filePath = join(dir, FUSION_STATE_FILE_NAME);
      const original = JSON.stringify({
        version: 2,
        updatedAt: "2026-12-21T00:00:00.000Z",
        tickets: {},
      });
      await writeFile(filePath, original, "utf8");
      const store = createFileFusionStateStore(filePath);
      await assert.rejects(() => store.load(), /协作状态文件校验失败/);
      await assert.rejects(() => store.upsertTicket(makeRecord("T-1")));
      assert.equal(await readFile(filePath, "utf8"), original);
      assert.deepEqual(await readdir(dir), [FUSION_STATE_FILE_NAME]);

      await writeFile(filePath, "{broken", "utf8");
      await assert.rejects(() => store.load(), /JSON 解析失败/);
      assert.equal(await readFile(filePath, "utf8"), "{broken");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("leaves a dead owner lock intact for manual recovery", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-fusion-state-"));
    try {
      const filePath = join(dir, FUSION_STATE_FILE_NAME);
      await writeFile(
        `${filePath}.lock`,
        JSON.stringify({
          pid: 999_999_999,
          nonce: "stale",
          acquiredAt: "2026-12-21T00:00:00.000Z",
        }),
        "utf8",
      );
      const store = createFileFusionStateStore(filePath, { lockTimeoutMs: 60 });
      await assert.rejects(store.upsertTicket(makeRecord("T-stale")), /人工清理/);
      assert.equal(JSON.parse(await readFile(`${filePath}.lock`, "utf8")).nonce, "stale");
      assert.deepEqual(await readdir(dir), [`${FUSION_STATE_FILE_NAME}.lock`]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serializes concurrent increments from independent Node processes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fusion-process-"));
    try {
      const file = join(dir, FUSION_STATE_FILE_NAME);
      const store = createFileFusionStateStore(file);
      await store.upsertTicket(makeRecord("shared"));
      const moduleUrl = new URL("../server/fusion-state.ts", import.meta.url).href;
      const program = `
        import { createFileFusionStateStore } from ${JSON.stringify(moduleUrl)};
        const store = createFileFusionStateStore(process.argv[1]);
        for (let i = 0; i < 6; i++) {
          await store.update(async state => {
            const value = state.tickets.shared.sessionGeneration;
            await new Promise(resolve => setTimeout(resolve, 5));
            state.tickets.shared.sessionGeneration = value + 1;
          });
        }
        await store.close();`;
      const run = promisify(execFile);
      await Promise.all([1, 2, 3].map(() =>
        run(process.execPath, ["--input-type=module", "--eval", program, file]),
      ));
      assert.equal((await store.getTicket("shared"))?.sessionGeneration, 18);
      await store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not steal a live writer's lock or delete a lock replaced by another writer", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-fusion-state-"));
    try {
      const filePath = join(dir, FUSION_STATE_FILE_NAME);
      const lockPath = `${filePath}.lock`;
      await writeFile(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          nonce: "live-writer",
          acquiredAt: "2020-01-01T00:00:00.000Z",
        }),
        "utf8",
      );
      const contender = createFileFusionStateStore(filePath, { lockTimeoutMs: 60 });
      await assert.rejects(
        () => contender.upsertTicket(makeRecord("T-blocked")),
        /协作状态文件被其他写者占用/,
      );
      assert.equal(
        (JSON.parse(await readFile(lockPath, "utf8")) as { nonce: string }).nonce,
        "live-writer",
      );
      await assert.rejects(() => contender.getTicket("T-blocked"), /协作状态文件被其他写者占用/);
      await rm(lockPath);

      const store = createFileFusionStateStore(filePath);
      const replacement = {
        pid: process.pid,
        nonce: "replacement",
        acquiredAt: "2026-12-21T00:00:00.000Z",
      };
      await store.update(async (state) => {
        const held = JSON.parse(await readFile(lockPath, "utf8")) as { nonce: string };
        assert.notEqual(held.nonce, replacement.nonce);
        await writeFile(lockPath, JSON.stringify(replacement), "utf8");
        state.tickets["T-held"] = makeRecord("T-held");
      });
      assert.deepEqual(JSON.parse(await readFile(lockPath, "utf8")), replacement);
      await rm(lockPath);
      assert.equal((await store.getTicket("T-held"))?.ticketId, "T-held");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("deletes ticket bindings on cleanup and preserves records when deletion fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-fusion-state-"));
    try {
      const filePath = join(dir, FUSION_STATE_FILE_NAME);
      const store = createFileFusionStateStore(filePath);
      await store.upsertTicket(makeRecord("T-1"));
      await store.upsertTicket(makeRecord("T-2"));
      await store.deleteTicket("T-1");
      assert.equal(await store.getTicket("T-1"), undefined);
      assert.equal((await store.getTicket("T-2"))?.ticketId, "T-2");

      await writeFile(filePath, "{corrupt", "utf8");
      await assert.rejects(() => store.deleteTicket("T-2"));
      assert.equal(await readFile(filePath, "utf8"), "{corrupt");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("hasUncertainFusionRecords", () => {
  it("freezes frozen, sending, unknown and orphan reservation records", () => {
    assert.equal(hasUncertainFusionRecords(makeRecord("T-clean")), false);
    assert.equal(
      hasUncertainFusionRecords(
        makeRecord("T-frozen", {
          frozen: { reason: "manual review", at: "2026-12-21T00:00:00.000Z" },
        }),
      ),
      true,
    );
    assert.equal(
      hasUncertainFusionRecords(
        makeRecord("T-sending", {
          deliveries: {
            e1: {
              eventKey: "e1",
              state: "sending",
              createdAt: "2026-12-21T00:00:00.000Z",
              updatedAt: "2026-12-21T00:00:00.000Z",
            },
          },
        }),
      ),
      true,
    );
    assert.equal(
      hasUncertainFusionRecords(
        makeRecord("T-reserved", {
          sessionGeneration: 1,
          reservations: {
            r1: {
              reservationId: "r1",
              role: "impl",
              sessionGeneration: 1,
              scopeId: "ws-1",
              createdAt: "2026-12-21T00:00:00.000Z",
              state: "reserved",
            },
          },
        }),
      ),
      true,
    );
    assert.equal(
      hasUncertainFusionRecords(
        makeRecord("T-bound", {
          sessionGeneration: 1,
          reservations: {
            r1: {
              reservationId: "r1",
              role: "impl",
              sessionGeneration: 1,
              scopeId: "ws-1",
              createdAt: "2026-12-21T00:00:00.000Z",
              state: "bound",
            },
          },
          sessions: {
            a1: {
              agentId: "a1",
              role: "impl",
              sessionGeneration: 1,
              scopeId: "ws-1",
              modelProvider: "pi",
              model: "m",
              boundAt: "2026-12-21T00:00:00.000Z",
              reuseCount: 0,
            },
          },
        }),
      ),
      false,
    );
  });
});
