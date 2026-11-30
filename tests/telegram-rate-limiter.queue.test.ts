import { expect, spyOn, test, vi } from "bun:test";
import { CallbackAnswerQueue, TelegramRateLimiter } from "../src/utils/telegram-rate-limiter";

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
  } finally {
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
