import { expect, mock, test } from "bun:test";
import { inBatches, mapWithConcurrency } from "../src/utils/concurrency";

test("maps empty input without calling the mapper", async () => {
  const mapper = mock(async (value: number) => value * 2);

  expect(await mapWithConcurrency([], 3, mapper)).toEqual([]);
  expect(mapper).not.toHaveBeenCalled();
});

test("starts only two jobs and keeps input order when another job finishes first", async () => {
  const slow = Promise.withResolvers<string>();
  const fast = Promise.withResolvers<string>();
  const mapper = mock((value: string, index: number) => {
    if (index === 0) return slow.promise;
    if (index === 1) return fast.promise;
    return Promise.resolve(value.toUpperCase());
  });

  const pending = mapWithConcurrency(["a", "b", "c"], 2, mapper);
  expect(mapper.mock.calls).toEqual([
    ["a", 0],
    ["b", 1],
  ]);

  fast.resolve("B");
  await Promise.resolve();
  expect(mapper.mock.calls).toEqual([
    ["a", 0],
    ["b", 1],
    ["c", 2],
  ]);

  slow.resolve("A");
  await expect(pending).resolves.toEqual(["A", "B", "C"]);
});

test("keeps one result slot per item given, even when the mapper removes items", async () => {
  const items = ["a", "b", "c"];
  const results = await mapWithConcurrency(items, 1, async (item) => {
    if (item === "a") items.pop();
    return item.toUpperCase();
  });

  expect(results).toHaveLength(3);
  expect(results.slice(0, 2)).toEqual(["A", "B"]);
  expect(2 in results).toBe(false);
});

test("splits items into batches of the given size, in order", () => {
  expect([...inBatches([1, 2, 3, 4, 5], 2)]).toEqual([[1, 2], [3, 4], [5]]);
  expect([...inBatches([1, 2, 3, 4], 4)]).toEqual([[1, 2, 3, 4]]);
  expect([...inBatches([], 3)]).toEqual([]);
});
