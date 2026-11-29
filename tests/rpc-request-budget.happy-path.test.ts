import { describe, expect, spyOn, test, vi } from "bun:test";
import {
  RpcRetryLaterError,
  backgroundRpc,
  boundedRpc,
  foregroundRpc,
  noteRpcRateLimit,
} from "../src/utils/rpc-request-budget";
import { mockDateNowWithReadLimit } from "./helpers/timers";

describe("backgroundRpc", () => {
  test("runs the request and returns its result when idle", async () => {
    let calls = 0;
    const result = await backgroundRpc(
      "https://test-idle.test/key",
      AbortSignal.timeout(2000),
      async () => {
        calls += 1;
        return "payload";
      },
    );
    expect(result).toBe("payload");
    expect(calls).toBe(1);
  });

  test("rejects immediately with a retry-later error while the host is cooling down", async () => {
    const endpoint = "https://test-cooldown.test/key";
    const future = noteRpcRateLimit(endpoint, "3600");
    expect(future).toBeGreaterThan(Date.now());

    let called = false;
    const failure = await backgroundRpc(endpoint, AbortSignal.timeout(2000), async () => {
      called = true;
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(RpcRetryLaterError);
    expect((failure as RpcRetryLaterError).retryAt).toBe(future);
    expect((failure as Error).message).toContain("cooling down");
    expect(called).toBe(false);
  });

  test("a shorter retry reading cannot shorten the cooldown, and the exact end is permitted", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(1_000);
    const endpoint = "https://test-exact-cooldown.test/key-a";
    const anotherKey = "https://test-exact-cooldown.test/key-b";
    const signal = new AbortController().signal;
    try {
      expect(noteRpcRateLimit(endpoint, "7")).toBe(8_000);
      expect(noteRpcRateLimit(anotherKey, "1")).toBe(8_000);
      clock.mockReturnValue(7_999);
      const error = await backgroundRpc(anotherKey, signal, async () => "unexpected").catch(
        (failure: unknown) => failure,
      );
      expect(error).toMatchObject({
        name: "RpcRetryLaterError",
        message: "Recovery RPC is cooling down",
        retryAt: 8_000,
      });
      clock.mockReturnValue(8_000);
      expect(await backgroundRpc(anotherKey, signal, async () => "done")).toBe("done");
    } finally {
      clock.mockRestore();
    }
  });

  test("paces two API keys on the same host at 500ms after a failed request", async () => {
    vi.useFakeTimers();
    let now = 1_000;
    const clock = mockDateNowWithReadLimit(() => now);
    const controller = new AbortController();
    const hits: Array<readonly [string, number]> = [];
    const waitForTick = async () => {
      for (let step = 0; step < 12; step += 1) await Promise.resolve();
    };
    try {
      const scope = "https://test-shared-key-budget.test";
      await expect(
        backgroundRpc(`${scope}/one`, controller.signal, async () => {
          throw new Error("first request failed");
        }),
      ).rejects.toThrow("first request failed");
      void backgroundRpc(`${scope}/two`, controller.signal, async () => {
        hits.push(["same host", now]);
      }).catch((error: unknown) => error);
      await waitForTick();
      await backgroundRpc(
        "https://test-separate-key-budget.test/other",
        controller.signal,
        async () => {
          hits.push(["other host", now]);
        },
      );
      for (let tick = 0; tick < 9; tick += 1) {
        now += 50;
        vi.advanceTimersByTime(50);
        await waitForTick();
      }
      now += 49;
      vi.advanceTimersByTime(49);
      await waitForTick();
      expect(hits).toEqual([["other host", 1_000]]);
      now += 1;
      vi.advanceTimersByTime(1);
      await waitForTick();
      expect(hits).toEqual([
        ["other host", 1_000],
        ["same host", 1_500],
      ]);
    } finally {
      controller.abort();
      await waitForTick();
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  test("does not spin on a lane that will unlock in one millisecond", async () => {
    vi.useFakeTimers();
    let now = 1_000;
    const clock = mockDateNowWithReadLimit(() => now);
    const controller = new AbortController();
    const endpoint = "https://near-budget-boundary.test/rpc";
    const hits: number[] = [];
    const flush = async () => {
      for (let step = 0; step < 8; step += 1) await Promise.resolve();
    };
    try {
      await backgroundRpc(endpoint, controller.signal, async () => undefined);
      now = 1_499;
      void backgroundRpc(endpoint, controller.signal, async () => {
        hits.push(now);
      }).catch((error: unknown) => error);
      await flush();
      now = 1_500;
      vi.advanceTimersByTime(1);
      await flush();
      expect(hits).toEqual([]);
      now = 1_509;
      vi.advanceTimersByTime(9);
      await flush();
      expect(hits).toEqual([1_509]);
    } finally {
      controller.abort();
      await flush();
      clock.mockRestore();
      vi.useRealTimers();
    }
  });
});

test.each([
  ["missing", null, 6_000],
  ["malformed", "later", 6_000],
  ["zero", "0", 2_000],
  ["a past date", "Thu, 01 Jan 1970 00:00:00 GMT", 2_000],
  ["unrepresentable deadline", "9007199254740", 6_000],
  ["overflowing delay", "1e308", 6_000],
] as const)("uses the safe Retry-After delay for %s", (name, input, expected) => {
  expect(
    noteRpcRateLimit(`https://retry-${name.replaceAll(" ", "-")}.test/fixture`, input, 1_000),
  ).toBe(expected);
});

test("an overflowing Retry-After cannot permanently block the RPC host", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(1_000);
  const endpoint = "https://recover-invalid-retry.test/key";
  const signal = new AbortController().signal;
  try {
    expect(noteRpcRateLimit(endpoint, "1e308")).toBe(6_000);
    clock.mockReturnValue(5_999);
    await expect(backgroundRpc(endpoint, signal, async () => "too early")).rejects.toThrow(
      "Recovery RPC is cooling down",
    );
    clock.mockReturnValue(6_000);
    expect(await backgroundRpc(endpoint, signal, async () => "available")).toBe("available");
  } finally {
    clock.mockRestore();
  }
});

test("bounded RPC stops hanging reads and clears a completed read's timer", async () => {
  vi.useFakeTimers();
  const never = Promise.withResolvers<string>();
  try {
    const completed: unknown[] = [];
    void boundedRpc(async () => "done", 9).then(
      (result) => completed.push(result),
      (error: unknown) => completed.push(error),
    );
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    expect(completed).toEqual(["done"]);
    expect(vi.getTimerCount()).toBe(0);
    const outcomes: unknown[] = [];
    void boundedRpc(() => never.promise, 7).catch((error: unknown) => {
      outcomes.push(error);
    });
    vi.advanceTimersByTime(6);
    expect(outcomes).toEqual([]);
    vi.advanceTimersByTime(1);
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    expect(outcomes).toEqual([expect.objectContaining({ message: "RPC request timed out" })]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    never.resolve("cleanup");
    vi.useRealTimers();
  }
});

test("bounded RPC preserves both synchronous and asynchronous provider errors", async () => {
  vi.useFakeTimers();
  const failure = new Error("provider disconnected");
  try {
    const outcomes: unknown[] = [];
    void boundedRpc(() => {
      throw failure;
    }, 2_000).then(
      (value) => outcomes.push(value),
      (error: unknown) => outcomes.push(error),
    );
    void boundedRpc(() => Promise.reject(failure), 2_000).then(
      (value) => outcomes.push(value),
      (error: unknown) => outcomes.push(error),
    );
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    expect(outcomes).toEqual([failure, failure]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("a failed foreground request releases the background lane", async () => {
  const controller = new AbortController();
  vi.useFakeTimers();
  try {
    const error = new Error("request failed");
    await expect(
      foregroundRpc(async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    const calls: string[] = [];
    void backgroundRpc("https://after-foreground-error.test", controller.signal, async () => {
      calls.push("started");
    }).catch((failure: unknown) => failure);
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    expect(calls).toEqual(["started"]);
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});
