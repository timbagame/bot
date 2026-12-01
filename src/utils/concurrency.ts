/**
 * Maps items with at most `limit` mapper calls in flight, preserving input order.
 */
export const mapWithConcurrency = async <TItem, TResult>(
  items: TItem[],
  limit: number,
  mapper: (item: TItem, index: number) => Promise<TResult>,
): Promise<TResult[]> => {
  const safeLimit = Number.isFinite(limit) ? Math.trunc(limit) : 0;
  const workerCount = Math.min(items.length, Math.max(1, safeLimit));
  const results = Array<TResult>(items.length);
  const entries = items.entries();

  const workers = Array.from({ length: workerCount }, async () => {
    for (const [index, item] of entries) {
      results[index] = await mapper(item, index);
    }
  });

  await Promise.all(workers);
  return results;
};

/** Yields consecutive batches of `size` items. The last batch can be smaller. */
export function* inBatches<T>(items: readonly T[], size: number): Generator<T[]> {
  for (const offset of items.keys()) {
    if (offset % size === 0) yield items.slice(offset, offset + size);
  }
}
