import { expect, mock, test } from "bun:test";
import { mapWithConcurrency } from "../src/utils/concurrency";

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
