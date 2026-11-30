import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import { createExpiringCache } from "../src/utils/expiring-cache";

test.each([0, -1, NaN, Infinity])("rejects invalid default TTL %p", (ttl) => {
  expect(() => createExpiringCache<string>(ttl)).toThrow("positive default TTL");
});

test("expiry is permanent after the timer fires even if the clock rolls back before the first read", () => {
  vi.useFakeTimers({ now: 1_000 });
  try {
    const cache = createExpiringCache<number>(20);
    cache.setWithTTL("price", 42);
    vi.advanceTimersByTime(20);
    const clock = spyOn(Date, "now").mockReturnValue(1_010);
    try {
      expect(cache.get("price")).toBeUndefined();
      expect(cache.peek("price")).toBe(42);
    } finally {
      clock.mockRestore();
    }
  } finally {
    vi.useRealTimers();
  }
});

test("replacing, deleting, and clearing cache entries cancel pending timers", () => {
  vi.useFakeTimers({ now: 1_000 });
  try {
    const cache = createExpiringCache<number>(20);
    cache.setWithTTL("a", 1);
    cache.setWithTTL("a", 2, 50);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(20);
    expect(cache.get("a")).toBe(2);
    cache.delete("a");
    expect(vi.getTimerCount()).toBe(0);
    cache.setWithTTL("b", 1);
    cache.setWithTTL("c", 2);
    cache.clear();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("cancels a deleted entry's timer once and never sends a missing handle to the clock", () => {
  vi.useFakeTimers({ now: 1_000 });
  const cancel = spyOn(globalThis, "clearTimeout");
  try {
    const cache = createExpiringCache<number>(20);
    expect(cache.delete("missing")).toBe(false);
    expect(cancel).not.toHaveBeenCalled();

    cache.setWithTTL("price", 42);
    expect(vi.getTimerCount()).toBe(1);
    expect(cache.delete("price")).toBe(true);
    expect(cache.delete("price")).toBe(false);
    cache.clear();

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel.mock.calls[0]?.[0]).toBeDefined();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    cancel.mockRestore();
    vi.useRealTimers();
  }
});

test("a real expiry timer does not keep the process alive", () => {
  const schedule = spyOn(globalThis, "setTimeout");
  const cache = createExpiringCache<number>(60_000);
  try {
    cache.setWithTTL("key", 1);
    const timer = schedule.mock.results[0]?.value;
    if (
      !timer ||
      typeof timer !== "object" ||
      !("hasRef" in timer) ||
      typeof timer.hasRef !== "function"
    ) {
      throw new Error("Expected a real Bun timer");
    }
    expect(timer.hasRef()).toBe(false);
  } finally {
    cache.clear();
    schedule.mockRestore();
  }
});

describe("ExpiringCache", () => {
  let now: number;
  let clock: ReturnType<typeof spyOn>;

  beforeEach(() => {
    now = 1000;
    clock = spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => clock.mockRestore());

  test("expires at the exact deadline and never revives an expired value", () => {
    const cache = createExpiringCache<number>(20);
    cache.setWithTTL("key", 0);

    now += 19;
    expect(cache.get("key")).toBe(0);
    expect(cache.has("key")).toBe(true);
    now += 1;
    expect(cache.get("key")).toBeUndefined();
    expect(cache.has("key")).toBe(false);
    expect(cache.peek("key")).toBe(0);
    now -= 5;
    expect(cache.get("key")).toBeUndefined();
  });

  test("replacing a stale value starts a new deadline with the explicit TTL", () => {
    const cache = createExpiringCache<string>(20);
    cache.setWithTTL("key", "old");
    now += 30;
    expect(cache.get("key")).toBeUndefined();
    cache.setWithTTL("key", "new", 50);
    now += 49;
    expect(cache.get("key")).toBe("new");
    now += 1;
    expect(cache.get("key")).toBeUndefined();
    expect(cache.peek("key")).toBe("new");
  });

  test("deletes fresh and stale data and reports whether a key existed", () => {
    const cache = createExpiringCache<string>(20);
    cache.setWithTTL("fresh", "one", 50);
    cache.setWithTTL("stale", "two");
    now += 20;
    expect(cache.get("stale")).toBeUndefined();

    expect(cache.delete("stale")).toBe(true);
    expect(cache.delete("fresh")).toBe(true);
    expect(cache.delete("missing")).toBe(false);
    expect(cache.peek("stale")).toBeUndefined();
    expect(cache.get("fresh")).toBeUndefined();
  });

  test("clears fresh and stale data together", () => {
    const cache = createExpiringCache<string>(20);
    cache.setWithTTL("a", "one", 40);
    cache.setWithTTL("b", "two", 10);
    now += 10;
    expect(cache.get("b")).toBeUndefined();

    cache.clear();
    expect(cache.peek("a")).toBeUndefined();
    expect(cache.peek("b")).toBeUndefined();
  });

  test.each([0, -1, NaN, Infinity])("uses the default TTL for invalid override %p", (ttl) => {
    const cache = createExpiringCache<number>(20);
    cache.setWithTTL("key", 1, ttl);

    now += 19;
    expect(cache.get("key")).toBe(1);
    now += 1;
    expect(cache.get("key")).toBeUndefined();
    expect(cache.peek("key")).toBe(1);
  });
});

test("a fired timer is forgotten, and a cleared one is never cancelled again", () => {
  vi.useFakeTimers({ now: 1_000 });
  const cancel = spyOn(globalThis, "clearTimeout");
  try {
    const cache = createExpiringCache<number>(20);
    cache.setWithTTL("fired", 1);
    vi.advanceTimersByTime(20);
    cache.setWithTTL("fired", 2);
    expect(cancel).not.toHaveBeenCalled();

    cache.setWithTTL("cleared", 3);
    cache.clear();
    expect(cancel).toHaveBeenCalledTimes(2);
    cache.setWithTTL("cleared", 4);
    expect(cache.delete("fired")).toBe(false);
    expect(cancel).toHaveBeenCalledTimes(2);
    cache.clear();
  } finally {
    cancel.mockRestore();
    vi.useRealTimers();
  }
});

test("works with a clock whose timer handle has no unref method", () => {
  const realSetTimeout = globalThis.setTimeout;
  const handles: ReturnType<typeof setTimeout>[] = [];
  const schedule = spyOn(globalThis, "setTimeout").mockImplementation(
    new Proxy(realSetTimeout, {
      apply: (target, receiver, args) => {
        const timer: ReturnType<typeof setTimeout> = Reflect.apply(target, receiver, args);
        // Some runtimes give a timer handle without unref, like a browser's number id.
        Object.defineProperty(timer, "unref", { value: undefined });
        handles.push(timer);
        return timer;
      },
    }),
  );
  try {
    const cache = createExpiringCache<number>(60_000);
    expect(() => cache.setWithTTL("key", 1)).not.toThrow();
    expect(cache.get("key")).toBe(1);
    expect(handles).toHaveLength(1);
  } finally {
    schedule.mockRestore();
    for (const timer of handles) clearTimeout(timer);
  }
});
