import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createExpiringCache } from "../src/utils/expiring-cache";

test.each([0, -1, NaN, Infinity])("rejects invalid default TTL %p", (ttl) => {
  expect(() => createExpiringCache<string>(ttl)).toThrow("positive default TTL");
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
