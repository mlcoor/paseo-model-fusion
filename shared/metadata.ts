export type MetadataPatchValue = string | boolean | null;
export type MetadataPatch = Record<string, MetadataPatchValue>;

export function createSerializedMetadataWriter(
  write: (patch: MetadataPatch) => Promise<void>,
): (patch: MetadataPatch) => Promise<void> {
  let tail: Promise<void> = Promise.resolve();
  return (patch) => {
    const next = tail.then(() => write(patch));
    tail = next.catch(() => undefined);
    return next;
  };
}

export interface MetadataWriter {
  update(
    key: string,
    mapValue: (current: unknown) => MetadataPatchValue,
  ): Promise<void>;
}

export function createMetadataWriter(
  read: (key: string) => unknown,
  write: (patch: MetadataPatch) => Promise<void>,
): MetadataWriter {
  const pendingValues = new Map<string, MetadataPatchValue>();
  const serialized = createSerializedMetadataWriter(write);

  return {
    async update(key, mapValue) {
      const current = pendingValues.has(key) ? pendingValues.get(key) : read(key);
      const next = mapValue(current);
      pendingValues.set(key, next);
      try {
        await serialized({ [key]: next });
      } finally {
        if (pendingValues.get(key) === next) pendingValues.delete(key);
      }
    },
  };
}
