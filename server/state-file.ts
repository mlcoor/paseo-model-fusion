import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { z } from "zod";

interface StateFileOptions<T> {
  filePath: string;
  label: string;
  schema: z.ZodType<T>;
  emptyState: () => T;
  acquireLock: (() => Promise<() => Promise<void>>) | null;
}

export function createStateFile<T extends { updatedAt: string }>(options: StateFileOptions<T>) {
  const { filePath, schema, label, emptyState, acquireLock } = options;
  let queue = Promise.resolve();

  const run = <R>(operation: () => Promise<R>): Promise<R> => {
    const next = queue.then(async () => {
      const release = await acquireLock?.();
      try {
        return await operation();
      } finally {
        await release?.();
      }
    });
    queue = next.then(() => undefined, () => undefined);
    return next;
  };

  const validate = (value: unknown): T => {
    const result = schema.safeParse(value);
    if (result.success) return result.data;
    const issues = result.error.issues.map(({ path, message }) => `${path.map(String).join(".") || "(root)"}：${message}`);
    throw new Error(`${label}校验失败：${filePath}：${issues.join("；")}`);
  };

  const read = async (): Promise<T> => {
    const raw = await readFile(filePath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (raw === undefined) return emptyState();
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new Error(`${label} JSON 解析失败：${filePath}：${String(error)}`);
    }
    return validate(value);
  };

  const write = async (state: T) => {
    const data = `${JSON.stringify(validate(state), null, 2)}\n`;
    await mkdir(dirname(filePath), { recursive: true });
    const temp = `${filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, data, { mode: 0o600, flag: "wx" });
      await rename(temp, filePath);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  };

  const update = <R>(mutator: (state: T) => R | Promise<R>) => run(async () => {
    const state = await read();
    const result = await mutator(state);
    state.updatedAt = new Date().toISOString();
    await write(state);
    return result;
  });

  return {
    load: () => run(read),
    save: (state: T) => run(() => write(state)),
    update,
    close: () => queue,
  };
}
