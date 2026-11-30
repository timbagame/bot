import { describe, expect, test, vi } from "bun:test";
import { editMediaWithFallback, enqueueMessageMediaEdit } from "../src/utils/media";

function observe<T>(promise: Promise<T>) {
  const outcomes: Array<{ value: T } | { error: unknown }> = [];
  void promise.then(
    (value) => outcomes.push({ value }),
    (error: unknown) => outcomes.push({ error }),
  );
  return outcomes;
}

async function flushEdits(): Promise<void> {
  // An edit that never settles must fail the result check instead of hanging the test.
  for (let turn = 0; turn < 24; turn += 1) await Promise.resolve();
}

describe("editMediaWithFallback", () => {
  test("retries edit when Telegram responds with 429", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const edit = async () => {
      attempts += 1;
      if (attempts < 3) {
        throw Object.assign(new Error("Too Many Requests"), {
          error_code: 429,
          parameters: { retry_after: 2 },
        });
      }
      return { ok: true };
    };

    try {
      const result = observe(editMediaWithFallback({ edit }));
      await flushEdits();
      for (const expectedCount of [1, 2]) {
        vi.advanceTimersByTime(1_999);
        await flushEdits();
        expect(attempts).toBe(expectedCount);
        expect(result).toEqual([]);
        vi.advanceTimersByTime(1);
        await flushEdits();
      }
      expect(attempts).toBe(3);
      expect(result).toEqual([
        { value: { result: { ok: true }, usedFallback: false, skipped: false } },
      ]);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});

describe("enqueueMessageMediaEdit", () => {
  test("serializes edits and drops superseded pending entries", async () => {
    const key = "1:2";
    const steps: string[] = [];
    const firstDeferred = Promise.withResolvers<void>();

    const first = observe(
      enqueueMessageMediaEdit(key, async () => {
        steps.push("first-start");
        await firstDeferred.promise;
        steps.push("first-end");
        return "first";
      }),
    );

    const second = observe(
      enqueueMessageMediaEdit(key, async () => {
        steps.push("second");
        return "second";
      }),
    );

    const third = observe(
      enqueueMessageMediaEdit(key, async () => {
        steps.push("third");
        return "third";
      }),
    );

    try {
      await flushEdits();
      expect(second).toEqual([{ value: { result: null, skipped: true } }]);
      expect(steps).toEqual(["first-start"]);
    } finally {
      firstDeferred.resolve();
      await flushEdits();
    }
    expect(first).toEqual([{ value: { result: "first", skipped: false } }]);
    expect(third).toEqual([{ value: { result: "third", skipped: false } }]);
    expect(steps).toEqual(["first-start", "first-end", "third"]);
  });

  test("runs queued edit when only one pending entry exists", async () => {
    const key = "3:4";
    const firstDeferred = Promise.withResolvers<void>();
    const first = observe(
      enqueueMessageMediaEdit(key, async () => {
        await firstDeferred.promise;
        return "first";
      }),
    );
    const second = observe(enqueueMessageMediaEdit(key, async () => "second"));

    firstDeferred.resolve();
    await flushEdits();

    expect(first).toEqual([{ value: { result: "first", skipped: false } }]);
    expect(second).toEqual([{ value: { result: "second", skipped: false } }]);
  });

  test("a failed edit rejects its own caller and leaves the key usable", async () => {
    const key = "failed-media";
    const firstDeferred = Promise.withResolvers<string>();
    const failure = new Error("Telegram edit failed");
    const first = observe(enqueueMessageMediaEdit(key, () => firstDeferred.promise));
    const second = observe(enqueueMessageMediaEdit(key, async () => "new card"));

    firstDeferred.reject(failure);
    await flushEdits();

    expect(first).toEqual([{ error: failure }]);
    expect(second).toEqual([{ value: { result: "new card", skipped: false } }]);
    const reuse = observe(enqueueMessageMediaEdit(key, async () => "next card"));
    await flushEdits();
    expect(reuse).toEqual([{ value: { result: "next card", skipped: false } }]);
  });
});
