import { expect, spyOn, test, vi } from "bun:test";
import {
  CallbackAnswerQueue,
  GameOperationQueue,
  TelegramRateLimiter,
  createNextGuard,
  isRateLimitError,
} from "../src/utils/telegram-rate-limiter";
import { stubInstantTimers } from "./helpers/timers";

test("a global rate limit reports its remaining wait for every chat", () => {
  const limiter = new TelegramRateLimiter();
  limiter.recordRateLimit(5);

  const waitForChat = limiter.getWaitTimeMs(123);
  expect(waitForChat).toBeGreaterThan(0);
  expect(waitForChat).toBeLessThanOrEqual(5_000);
  expect(limiter.getWaitTimeMs()).toBeGreaterThan(0);
  expect(limiter.isLimited(999)).toBe(true);

  limiter.clearAll();
  expect(limiter.getWaitTimeMs(123)).toBe(0);
});

test("clearing the queue while a throttled answer is waiting drops it without answering", async () => {
  vi.useFakeTimers();
  const clock = spyOn(Date, "now").mockReturnValue(10_000);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const answered: string[] = [];
  const queue = new CallbackAnswerQueue({
    answerFn: async (id) => {
      answered.push(id);
      return true;
    },
    throttleMs: 150,
  });

  const flush = async () => {
    for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
  };
  try {
    queue.enqueue("first");
    queue.enqueue("second");
    await flush();
    expect(answered).toEqual(["first"]);
    expect(queue.length).toBe(1);

    queue.clear();
    clock.mockReturnValue(10_150);
    vi.advanceTimersByTime(150);
    await flush();
    expect(answered).toEqual(["first"]);
    expect(queue.isProcessing).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    clock.mockRestore();
    vi.useRealTimers();
  }
});

test.each([0, -1, Infinity, NaN, 1.5])("rejects invalid callback queue capacity %p", (maxSize) => {
  expect(() => new CallbackAnswerQueue({ maxSize, answerFn: async () => true })).toThrow(
    "Callback queue capacity must be a positive integer",
  );
});

test("keeps the newest waiting entries and sends them in order", async () => {
  const first = Promise.withResolvers<boolean>();
  const answered: string[] = [];
  const queue = new CallbackAnswerQueue({
    maxSize: 2,
    throttleMs: 0,
    answerFn: async (id) => {
      answered.push(id);
      return id === "running" ? first.promise : true;
    },
  });
  try {
    queue.enqueue("running");
    queue.enqueue("oldest");
    queue.enqueue("recent");
    queue.enqueue("latest");
    expect(queue.length).toBe(2);
    expect(answered).toEqual(["running"]);
    first.resolve(true);
    for (let tick = 0; tick < 12; tick += 1) await Promise.resolve();
    expect(answered).toEqual(["running", "recent", "latest"]);
    expect(queue.length).toBe(0);
    expect(queue.isProcessing).toBe(false);
  } finally {
    first.resolve(true);
  }
});

test("the second answer waits for the rest of the custom gap, and nothing waits after the last one", async () => {
  let now = 1_000;
  const clock = spyOn(Date, "now").mockImplementation(() => (now += 5));
  const timers = stubInstantTimers();
  const answered: string[] = [];
  const done = Promise.withResolvers<void>();
  const queue = new CallbackAnswerQueue({
    answerFn: async (id) => {
      answered.push(id);
      if (id === "second") done.resolve();
      return true;
    },
    throttleMs: 40,
  });
  try {
    queue.enqueue("first");
    queue.enqueue("second");
    await done.promise;
    await Promise.resolve();
    await Promise.resolve();

    expect(answered).toEqual(["first", "second"]);
    // The first answer was recorded at 1,020 and the next loop started at 1,025.
    expect(timers.delays).toEqual([35]);
    expect(queue.isProcessing).toBe(false);
  } finally {
    timers.restore();
    clock.mockRestore();
  }
});

test.each([
  ["an expired query", new Error("Bad Request: query is too old"), []],
  [
    "any other failure",
    new Error("socket closed"),
    [["Callback answer failed:", expect.any(Error)]],
  ],
])(
  "a failed answer for %s is logged only when it is not expected",
  async (_label, error, logged) => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const answered = Promise.withResolvers<void>();
    const queue = new CallbackAnswerQueue({
      answerFn: async () => {
        answered.resolve();
        throw error;
      },
      throttleMs: 0,
    });
    try {
      queue.enqueue("cb");
      await answered.promise;
      await Promise.resolve();
      await Promise.resolve();

      expect(warn.mock.calls).toEqual(logged);
      expect(queue.isProcessing).toBe(false);
    } finally {
      warn.mockRestore();
    }
  },
);

test("a call that is not rate limited starts at once, without a timer", () => {
  const limiter = new TelegramRateLimiter();
  let started = false;

  void limiter.throttle(5, async () => {
    started = true;
  });

  expect(started).toBe(true);
});

test("the longer of the chat limit and the limit for every chat applies", () => {
  const clock = spyOn(Date, "now").mockReturnValue(50_000);
  try {
    const limiter = new TelegramRateLimiter();
    limiter.recordRateLimit(2);
    limiter.recordRateLimit(9, 7);

    expect(limiter.getWaitTimeMs(7)).toBe(9_000);
    expect(limiter.getWaitTimeMs(8)).toBe(2_000);
    expect(limiter.getWaitTimeMs()).toBe(2_000);
    clock.mockReturnValue(52_000);
    expect(limiter.isLimited()).toBe(false);
    expect(limiter.isLimited(8)).toBe(false);
    expect(limiter.isLimited(7)).toBe(true);
    limiter.clearLimit(7);
    expect(limiter.isLimited(7)).toBe(false);
  } finally {
    clock.mockRestore();
  }
});

test("an error with another error code is not a rate limit", () => {
  expect(isRateLimitError(Object.assign(new Error("Bad Request"), { error_code: 400 }))).toBe(
    false,
  );
  expect(isRateLimitError(Object.assign(new Error("Slow down"), { error_code: 429 }))).toBe(true);
});

test("a duplicate next call without a label is logged without one", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const guarded = createNextGuard(async () => {});
    await guarded();
    await guarded();

    expect(warn.mock.calls).toEqual([["next() already called, ignoring duplicate call"]]);
  } finally {
    warn.mockRestore();
  }
});

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

test("a finished operation leaves no deadline behind", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const locks = new GameOperationQueue({ timeoutMs: 5 });
    expect(await locks.withLock("game", "join", async () => "done")).toBe("done");
    await tick();

    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("an operation past its deadline is logged, and its late end does not unlock the next holder", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const slow = Promise.withResolvers<void>();
  const next = Promise.withResolvers<void>();
  try {
    const locks = new GameOperationQueue({ timeoutMs: 5 });
    const first = locks.withLock("game", "join", () => slow.promise);
    await tick();
    expect(warn.mock.calls).toHaveLength(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(
      /^Game operation lock timeout for game \(join\) after \d{1,3}ms$/,
    );
    expect(locks.isLocked("game")).toBe(false);

    const second = locks.withLock("game", "cancel", () => next.promise);
    slow.resolve();
    await first;
    expect(locks.isLocked("game")).toBe(true);

    next.resolve();
    await second;
    expect(locks.isLocked("game")).toBe(false);
  } finally {
    slow.resolve();
    next.resolve();
    warn.mockRestore();
  }
});

test("clearing the locks lets a waiting operation run", async () => {
  const locks = new GameOperationQueue({ timeoutMs: 60_000 });
  const held = Promise.withResolvers<void>();
  let ran = false;
  const first = locks.withLock("game", "join", () => held.promise);
  const second = locks.withLock("game", "cancel", async () => {
    ran = true;
  });
  try {
    locks.clear();
    await Promise.resolve();
    await Promise.resolve();

    expect(ran).toBe(true);
  } finally {
    held.resolve();
    await first;
    await second;
  }
});
