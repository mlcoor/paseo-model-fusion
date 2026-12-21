import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createMetadataWriter,
  createSerializedMetadataWriter,
  type MetadataPatch,
  type MetadataPatchValue,
} from "../shared/metadata.ts";

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((resolveFn) => {
    resolve = resolveFn;
  });
  return { promise, resolve };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function gateAt(gates: readonly Deferred[], index: number): Deferred {
  const gate = gates[index];
  if (gate === undefined) throw new Error(`missing gate ${index}`);
  return gate;
}

describe("createSerializedMetadataWriter", () => {
  it("serializes writes so a slow earlier write cannot overtake a later one", async () => {
    const events: string[] = [];
    const gates = [deferred(), deferred(), deferred()];
    let writeIndex = 0;
    const write = createSerializedMetadataWriter(async (patch: MetadataPatch) => {
      const gate = gateAt(gates, writeIndex);
      writeIndex += 1;
      events.push(`start:${String(patch.value)}`);
      await gate.promise;
      events.push(`end:${String(patch.value)}`);
    });

    const first = write({ value: "1" });
    const second = write({ value: "2" });
    const third = write({ value: "3" });

    await sleep(5);
    assert.deepEqual(events, ["start:1"]);
    gateAt(gates, 0).resolve();
    await first;
    await sleep(5);
    assert.deepEqual(events, ["start:1", "end:1", "start:2"]);
    gateAt(gates, 1).resolve();
    await second;
    await sleep(5);
    assert.deepEqual(events, ["start:1", "end:1", "start:2", "end:2", "start:3"]);
    gateAt(gates, 2).resolve();
    await third;
  });

  it("continues after a failed write", async () => {
    const written: MetadataPatch[] = [];
    const firstGate = deferred();
    const write = createSerializedMetadataWriter(async (patch: MetadataPatch) => {
      written.push(patch);
      if (patch.fail === true) {
        await firstGate.promise;
        throw new Error("metadata write failed");
      }
    });

    const failing = write({ fail: true });
    const recovering = write({ fail: false, value: "2" });
    await sleep(5);
    firstGate.resolve();
    await assert.rejects(failing, /metadata write failed/);
    await recovering;
    assert.deepEqual(written, [{ fail: true }, { fail: false, value: "2" }]);
  });
});

describe("createMetadataWriter", () => {
  it("keeps rapid toggles on one key in order and preserves the final value", async () => {
    let stored: MetadataPatchValue | undefined;
    const gates = [deferred(), deferred(), deferred()];
    let writeIndex = 0;
    const writer = createMetadataWriter(
      (key) => (key === "mode" ? stored : undefined),
      async (patch) => {
        const gate = gateAt(gates, writeIndex);
        writeIndex += 1;
        await gate.promise;
        stored = patch.mode;
      },
    );

    const first = writer.update("mode", () => "classic");
    const second = writer.update("mode", () => "fusion");
    const third = writer.update("mode", () => "classic");
    await sleep(5);
    gateAt(gates, 0).resolve();
    await first;
    gateAt(gates, 1).resolve();
    await second;
    gateAt(gates, 2).resolve();
    await third;
    assert.equal(stored, "classic");
  });

  it("keeps independent keys isolated during rapid switching", async () => {
    const stored: MetadataPatch = {};
    const gates = [deferred(), deferred(), deferred()];
    let writeIndex = 0;
    const writer = createMetadataWriter(
      (key) => stored[key],
      async (patch) => {
        const gate = gateAt(gates, writeIndex);
        writeIndex += 1;
        await gate.promise;
        Object.assign(stored, patch);
      },
    );

    const instructions = writer.update("instructions", () => false);
    const mode = writer.update("mode", () => "classic");
    const instructionsAgain = writer.update("instructions", () => null);
    await sleep(5);
    gateAt(gates, 0).resolve();
    await instructions;
    gateAt(gates, 1).resolve();
    await mode;
    gateAt(gates, 2).resolve();
    await instructionsAgain;

    assert.deepEqual(stored, { instructions: null, mode: "classic" });
  });

  it("uses the pending value when the same key updates before the prior write settles", async () => {
    const stored: MetadataPatch = {};
    const seen: unknown[] = [];
    const gate = deferred();
    const writer = createMetadataWriter(
      (key) => stored[key],
      async (patch) => {
        await gate.promise;
        Object.assign(stored, patch);
      },
    );

    const first = writer.update("mode", () => "classic");
    const second = writer.update("mode", (current) => {
      seen.push(current);
      return current === "classic" ? "fusion" : "classic";
    });
    gate.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(seen, ["classic"]);
    assert.equal(stored.mode, "fusion");
  });
});
