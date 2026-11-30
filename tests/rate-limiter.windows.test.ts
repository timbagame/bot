import { describe, expect, spyOn, test } from "bun:test";
import { RateLimitExceededError, SlidingWindowRateLimiter } from "../src/utils/rate-limiter";

describe("SlidingWindowRateLimiter edge cases", () => {
  test("rejects a window that is not a positive finite duration", () => {
    for (const windowMs of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new SlidingWindowRateLimiter(windowMs)).toThrow(
        "SlidingWindowRateLimiter requires a positive window duration",
      );
    }
  });

  test("an expired bucket that was not pruned yet starts a fresh window", () => {
    let now = 0;
    const limiter = new SlidingWindowRateLimiter(1_000, () => now);

    // Seeds the map without pruning (the map was empty).
    limiter.consume("seed", 5);
    now = 500;
    expect(limiter.consume("user", 2)).toMatchObject({ allowed: true, remaining: 1 });
    expect(limiter.consume("user", 2)).toMatchObject({ allowed: true, remaining: 0 });
    expect(limiter.consume("user", 2).allowed).toBe(false);

    // This prune pass removes "seed" only. "user" is still inside its window.
    now = 1_000;
    limiter.consume("other", 5);
    expect(limiter.getActiveEntries()).toBe(2);

    // "user" expired at 1500 but the prune pass is throttled, so consume itself resets it.
    now = 1_500;
    expect(limiter.consume("user", 2)).toEqual({ allowed: true, remaining: 1, resetInMs: 1_000 });
  });

  test("the default clock is the wall clock", () => {
    let now = 40_000;
    const wallClock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const limiter = new SlidingWindowRateLimiter();
      expect(limiter.consume("wall", 1)).toEqual({
        allowed: true,
        remaining: 0,
        resetInMs: 30_000,
      });
      now += 29_999;
      expect(limiter.consume("wall", 1)).toEqual({ allowed: false, remaining: 0, resetInMs: 1 });
      now += 1;
      expect(limiter.consume("wall", 1)).toEqual({
        allowed: true,
        remaining: 0,
        resetInMs: 30_000,
      });
    } finally {
      wallClock.mockRestore();
    }
  });

  test("reports the exact remaining time without sliding the window on a second consume", () => {
    let now = 12_500;
    const limiter = new SlidingWindowRateLimiter(1_000, () => now);
    expect(limiter.consume("user", 2)).toEqual({ allowed: true, remaining: 1, resetInMs: 1_000 });
    now = 12_875;
    expect(limiter.consume("user", 2)).toEqual({ allowed: true, remaining: 0, resetInMs: 625 });
    now = 13_499;
    expect(limiter.consume("user", 2)).toEqual({ allowed: false, remaining: 0, resetInMs: 1 });
    now = 13_500;
    expect(limiter.consume("user", 2)).toEqual({ allowed: true, remaining: 1, resetInMs: 1_000 });
  });

  test("joins exact bigint and decimal-string keys without merging adjacent accounts", () => {
    const limiter = new SlidingWindowRateLimiter(1_000, () => 0);
    const first = 9_007_199_254_740_992n;
    const second = 9_007_199_254_740_993n;
    expect(limiter.consume(first, 1).allowed).toBe(true);
    expect(limiter.consume(second, 1).allowed).toBe(true);
    expect(limiter.consume("9007199254740992", 1).allowed).toBe(false);
    expect(limiter.consume("9007199254740993", 1).allowed).toBe(false);
    limiter.reset("9007199254740992");
    expect(limiter.consume(first, 1).allowed).toBe(true);
    expect(limiter.consume(second, 1).allowed).toBe(false);
  });

  test("counts active windows even when two keys expire less than one window apart", () => {
    let now = 0;
    const limiter = new SlidingWindowRateLimiter(1_000, () => now);
    limiter.consume("earlier", 1);
    now = 500;
    limiter.consume("later", 1);
    now = 1_000;
    expect(limiter.getActiveEntries()).toBe(1);
    now = 1_499;
    expect(limiter.getActiveEntries()).toBe(1);
    now = 1_500;
    expect(limiter.getActiveEntries()).toBe(0);
  });

  test("consume prunes expired buckets at most once per window", () => {
    let now = 10_000;
    const limiter = new SlidingWindowRateLimiter(1_000, () => now);
    // The throttled prune only bounds memory. getActiveEntries forces a prune, so no public
    // call shows the map size before that. Typed bracket access reads the private map.
    const stored = () => [...limiter["buckets"].keys()].sort();

    limiter.consume("a", 5);
    now = 10_600;
    limiter.consume("b", 5);
    expect(stored()).toEqual(["a", "b"]);

    // The prune pass at 10_600 started the throttle, so "a" stays after it expires at 11_000.
    now = 11_000;
    limiter.consume("c", 5);
    expect(stored()).toEqual(["a", "b", "c"]);

    // One full window after the last prune, the next consume drops "a" and "b".
    now = 11_600;
    limiter.consume("d", 5);
    expect(stored()).toEqual(["c", "d"]);
  });
});

test.each([
  [-1, 0],
  [0, 0],
  [1.49, 1],
  [1.5, 2],
])("a rate-limit error identifies the failure and rounds a %p ms delay", (delay, expected) => {
  const error = new RateLimitExceededError("Wallet refresh limit reached", delay);
  expect(error).toBeInstanceOf(Error);
  expect(error.name).toBe("RateLimitExceededError");
  expect(error.message).toBe("Wallet refresh limit reached");
  expect(error.retryAfterMs).toBe(expected);
});
