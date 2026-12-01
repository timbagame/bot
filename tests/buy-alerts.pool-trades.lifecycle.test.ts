import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  GeckoRateLimitError,
  createPoolTradePoller,
  parseGeckoPoolTrade,
  parseRetryAfterMs,
  type PoolTradePoller,
  type PoolTradePollerOptions,
} from "../src/services/buy-alerts/pool-trades";
import type { BuyEvent, PairStats } from "../src/services/buy-alerts/types";
import { WSOL_MINT } from "../src/utils/constants";

const mint = "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump";
const otherMint = "So1anaOtherMint1111111111111111111111111111";

const pool = (pairAddress: string): PairStats => ({
  priceUsd: 1,
  marketCapUsd: 1,
  priceChangeH24: 1,
  url: null,
  dexId: "raydium",
  quoteSymbol: "SOL",
  pairAddress,
  tokenName: "TOKEN",
});

const trade = (hash: string, timestampMs?: number, overrides: Record<string, unknown> = {}) => ({
  attributes: {
    tx_hash: hash,
    tx_from_address: "Trader11111111111111111111111111111111111",
    from_token_amount: "1.5",
    to_token_amount: "1000",
    kind: "buy",
    from_token_address: WSOL_MINT,
    to_token_address: mint,
    ...(timestampMs == null ? {} : { block_timestamp: new Date(timestampMs).toISOString() }),
    ...overrides,
  },
});

/** Lets every queued promise step run. */
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

describe("GeckoTerminal trade parsing", () => {
  test("a rate limit error keeps its name, status text, and server delay", () => {
    const error = new GeckoRateLimitError(1_500);

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("GeckoRateLimitError");
    expect(error.message).toBe("GeckoTerminal trades request failed with status 429");
    expect(error.retryAfterMs).toBe(1_500);
  });

  test.each([null, "", "   "])("a missing Retry-After value %p gives no delay", (value) => {
    expect(parseRetryAfterMs(value, 0)).toBeNull();
  });

  test.each([
    ["no attributes", {}],
    ["attributes without a hash", { attributes: { to_token_address: mint } }],
    ["a numeric hash", { attributes: { tx_hash: 5, to_token_address: mint } }],
  ])("a payload with %s is not a trade", (_label, payload) => {
    expect(parseGeckoPoolTrade(mint, payload)).toBeNull();
  });

  test("a trade without an output mint is not a buy of the watched mint", () => {
    const { to_token_address: _, ...attributes } = trade("no-output").attributes;
    expect(parseGeckoPoolTrade(mint, { attributes })).toBeNull();
  });

  test("padded SOL and output addresses still count as a SOL buy", () => {
    const event = parseGeckoPoolTrade(
      mint,
      trade("padded", undefined, {
        from_token_address: `  ${WSOL_MINT} `,
        to_token_address: ` ${mint}  `,
      }),
    );

    expect(event).toMatchObject({ solAmount: 1.5, inputAmount: 1.5, inputSymbol: "SOL" });
  });

  test("a zero SOL input is known but not a SOL spend", () => {
    const event = parseGeckoPoolTrade(mint, trade("zero-sol", undefined, { from_token_amount: 0 }));

    expect(event).toMatchObject({ solAmount: null, inputAmount: 0, inputSymbol: "SOL" });
  });

  test("a missing SOL input amount is unknown", () => {
    const { from_token_amount: _, ...attributes } = trade("no-input").attributes;

    expect(parseGeckoPoolTrade(mint, { attributes })).toMatchObject({
      solAmount: null,
      inputAmount: null,
      inputSymbol: "SOL",
    });
  });

  test("a trade without an input mint is a buy paid in an unknown token", () => {
    const { from_token_address: _, ...attributes } = trade("no-input-mint").attributes;

    expect(parseGeckoPoolTrade(mint, { attributes })).toMatchObject({
      solAmount: null,
      inputAmount: 1.5,
      inputSymbol: null,
    });
  });

  test("a token input is not counted as SOL", () => {
    const event = parseGeckoPoolTrade(
      mint,
      trade("token-in", undefined, { from_token_address: otherMint, from_token_amount: "7" }),
    );

    expect(event).toMatchObject({ solAmount: null, inputAmount: 7, inputSymbol: null });
  });
});

describe("pool trade poller lifecycle", () => {
  type Handle = { id: number; unref?: () => void };
  let ticks: Array<{ handle: Handle; delay: number | undefined; tick: () => void }>;
  let cleared: unknown[];
  let handleUnref = true;
  const pollers: PoolTradePoller[] = [];
  const restore: Array<{ mockRestore: () => void }> = [];

  beforeEach(() => {
    ticks = [];
    cleared = [];
    handleUnref = true;
    restore.push(
      spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, delay?: number) => {
        const handle: Handle = { id: ticks.length + 1 };
        if (handleUnref) handle.unref = () => {};
        ticks.push({ handle, delay, tick: fn });
        return handle;
      }) as unknown as typeof setInterval),
      spyOn(globalThis, "clearInterval").mockImplementation(((handle: unknown) => {
        cleared.push(handle);
      }) as typeof clearInterval),
    );
  });

  afterEach(() => {
    for (const poller of pollers.splice(0)) poller.stop();
    for (const spy of restore.splice(0)) spy.mockRestore();
  });

  const poller = (options: PoolTradePollerOptions) => {
    const created = createPoolTradePoller({ wait: async () => {}, ...options });
    pollers.push(created);
    return created;
  };

  test("the timer uses the configured interval, or 10 seconds by default", () => {
    poller({ fetchPoolStats: async () => [] }).setMints([mint]);
    poller({ intervalMs: 60_000, fetchPoolStats: async () => [] }).setMints([mint]);

    expect(ticks.map(({ delay }) => delay)).toEqual([10_000, 60_000]);
  });

  test("a cycle polls as many pools as the interval allows requests", async () => {
    const fetched: string[] = [];
    const created = poller({
      intervalMs: 20_000,
      minRequestIntervalMs: 10_000,
      fetchPoolStats: async () => [pool("a"), pool("b"), pool("c")],
      fetchTrades: async (pairAddress) => {
        fetched.push(pairAddress);
        return { data: [] };
      },
    });

    created.setMints([mint]);
    await created.pollNow();

    // The start-up poll and this one each take two pools, in queue order.
    expect(fetched).toEqual(["a", "b", "c", "a"]);
  });

  test("without a request spacing, a cycle polls every pool even with no interval", async () => {
    const fetched: string[] = [];
    const created = poller({
      intervalMs: 0,
      minRequestIntervalMs: 0,
      fetchPoolStats: async () => [pool("a"), pool("b"), pool("c")],
      fetchTrades: async (pairAddress) => {
        fetched.push(pairAddress);
        return { data: [] };
      },
    });

    created.setMints([mint]);
    await created.pollNow();

    expect(fetched).toEqual(["a", "b", "c", "a", "b", "c"]);
  });

  test("setMints trims mints and skips blank ones", async () => {
    const discovered: string[] = [];
    const created = poller({
      minRequestIntervalMs: 0,
      fetchPoolStats: async (watched) => {
        discovered.push(watched);
        return [];
      },
    });

    created.setMints([` ${mint} `, "", "   "]);
    await settle();

    expect(discovered).toEqual([mint]);
  });

  test("a second setMints keeps the one timer, and an empty list stops it", async () => {
    const created = poller({ minRequestIntervalMs: 0, fetchPoolStats: async () => [] });

    created.setMints([mint]);
    created.setMints([mint, otherMint]);
    expect(ticks).toHaveLength(1);
    expect(cleared).toEqual([]);

    created.setMints([]);
    expect(cleared).toEqual([ticks[0]?.handle]);
    await settle();
  });

  test("stop clears the timer once and polls nothing after", async () => {
    let discoveries = 0;
    const created = poller({
      minRequestIntervalMs: 0,
      fetchPoolStats: async () => {
        discoveries += 1;
        return [];
      },
    });

    created.setMints([mint]);
    await settle();
    created.stop();
    created.stop();
    await created.pollNow();

    expect(cleared).toEqual([ticks[0]?.handle, undefined]);
    expect(discoveries).toBe(1);
  });

  test("a timer handle without unref still starts the poller", async () => {
    handleUnref = false;
    let discoveries = 0;
    const created = poller({
      minRequestIntervalMs: 0,
      fetchPoolStats: async () => {
        discoveries += 1;
        return [];
      },
    });

    expect(() => created.setMints([mint])).not.toThrow();
    await settle();
    expect(discoveries).toBe(1);
  });

  test("a tick while a poll runs neither starts nor queues another poll", async () => {
    const releases: Array<() => void> = [];
    let discoveries = 0;
    const created = poller({
      minRequestIntervalMs: 0,
      fetchPoolStats: async () => {
        discoveries += 1;
        await new Promise<void>((resolve) => releases.push(resolve));
        return [];
      },
    });

    created.setMints([mint]);
    await settle();
    ticks[0]?.tick();
    releases.shift()?.();
    await settle();
    expect(discoveries).toBe(1);

    ticks[0]?.tick();
    await settle();
    expect(discoveries).toBe(2);
    releases.shift()?.();
    await settle();
  });

  test("a pool that disappears leaves the queue", async () => {
    let pools = [pool("a"), pool("b")];
    const fetched: string[] = [];
    const created = poller({
      intervalMs: 10_000,
      minRequestIntervalMs: 10_000,
      fetchPoolStats: async () => pools,
      fetchTrades: async (pairAddress) => {
        fetched.push(pairAddress);
        return { data: [] };
      },
    });

    created.setMints([mint]);
    await settle();
    pools = [pool("a")];
    await created.pollNow();
    await created.pollNow();

    expect(fetched).toEqual(["a", "a", "a"]);
  });

  test("a restart after stop forgets primed pools and their trades", async () => {
    let now = 1_000;
    const snapshot = [trade("old", 500)];
    const received: BuyEvent[] = [];
    const created = poller({
      minRequestIntervalMs: 0,
      now: () => now,
      fetchPoolStats: async () => [pool("a")],
      fetchTrades: async () => ({ data: snapshot }),
    });
    created.onTrade((event) => received.push(event));

    created.setMints([mint]);
    await settle();
    created.stop();
    now = 2_000;
    snapshot.unshift(trade("before-restart", 1_500));
    created.setMints([mint]);
    await settle();
    expect(received).toEqual([]);

    snapshot.unshift(trade("after-restart", 2_500));
    await created.pollNow();
    expect(received.map(({ signature }) => signature)).toEqual(["after-restart"]);
  });

  test("a mint added again starts a new watch with no history", async () => {
    let now = 1_000;
    const snapshot = [trade("early", 1_200)];
    const received: string[] = [];
    const created = poller({
      minRequestIntervalMs: 0,
      now: () => now,
      fetchPoolStats: async () => [pool("a")],
      fetchTrades: async () => ({ data: snapshot }),
    });
    created.onTrade((event) => received.push(event.signature));

    created.setMints([mint]);
    await settle();
    expect(received).toEqual(["early"]);

    created.setMints([otherMint]);
    now = 1_100;
    created.setMints([mint, otherMint]);
    // The timer already runs, so setMints starts no poll of its own.
    await created.pollNow();

    // The new watch starts at 1,100, so the trade at 1,200 is new to it.
    expect(received).toEqual(["early", "early"]);
  });

  test("a kept mint keeps its watch and history", async () => {
    let now = 1_000;
    const snapshot = [trade("early", 1_200)];
    const received: string[] = [];
    const created = poller({
      minRequestIntervalMs: 0,
      now: () => now,
      fetchPoolStats: async (watched) => (watched === mint ? [pool("a")] : []),
      fetchTrades: async () => ({ data: snapshot }),
    });
    created.onTrade((event) => received.push(event.signature));

    created.setMints([mint]);
    await settle();
    now = 5_000;
    created.setMints([otherMint, mint]);
    snapshot.unshift(trade("later", 1_300));
    await created.pollNow();

    expect(received).toEqual(["early", "later"]);
  });
});

describe("pool trade poller rate limits", () => {
  const intervalSpies: Array<{ mockRestore: () => void }> = [];
  beforeEach(() => {
    intervalSpies.push(
      spyOn(globalThis, "setInterval").mockImplementation((() => ({
        unref() {},
      })) as unknown as typeof setInterval),
      spyOn(globalThis, "clearInterval").mockImplementation((() => {}) as typeof clearInterval),
    );
  });
  afterEach(() => {
    for (const spy of intervalSpies.splice(0)) spy.mockRestore();
  });

  test("rate limit reports wait for the longer server cooldown", async () => {
    let now = 0;
    const reported: Array<[number, string]> = [];
    let failure: Error = new GeckoRateLimitError(120_000);
    const created = createPoolTradePoller({
      intervalMs: 1_000,
      minRequestIntervalMs: 1_000,
      now: () => now,
      wait: async () => {},
      fetchPoolStats: async () => [pool("a")],
      fetchTrades: async () => {
        throw failure;
      },
      onError: (error) => reported.push([now, (error as Error).name]),
    });

    try {
      created.setMints([mint]);
      await settle();
      now = 90_000;
      await created.pollNow();
      now = 100_000;
      failure = new Error("server error");
      await created.pollNow();
      now = 121_000;
      failure = new GeckoRateLimitError(120_000);
      await created.pollNow();
    } finally {
      created.stop();
    }

    expect(reported).toEqual([
      [0, "GeckoRateLimitError"],
      [100_000, "Error"],
      [121_000, "GeckoRateLimitError"],
    ]);
  });

  test("other failures do not raise the rate limit backoff step", async () => {
    const waits: number[] = [];
    const failures: Error[] = [
      new Error("first"),
      new Error("second"),
      new GeckoRateLimitError(null),
    ];
    const created = createPoolTradePoller({
      intervalMs: 1_000,
      minRequestIntervalMs: 1_000,
      now: () => 0,
      wait: async (delay) => {
        waits.push(delay);
      },
      fetchPoolStats: async () => [pool("a")],
      fetchTrades: async () => {
        const failure = failures.shift();
        if (failure) throw failure;
        return { data: [] };
      },
      onError: () => {},
    });

    try {
      created.setMints([mint]);
      await settle();
      for (let poll = 0; poll < 3; poll += 1) await created.pollNow();
    } finally {
      created.stop();
    }

    // The first 429 waits one minute. Two plain errors before it do not make it four.
    expect(waits).toEqual([1_000, 2_000, 60_000]);
  });

  test("the default report counts the retry delay from now", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const created = createPoolTradePoller({
      intervalMs: 60_000,
      minRequestIntervalMs: 1_000,
      now: () => 5_000,
      wait: async () => {},
      fetchPoolStats: async () => [pool("a")],
      fetchTrades: async () => {
        throw new GeckoRateLimitError(null);
      },
    });

    try {
      created.setMints([mint]);
      await settle();
      expect(warn.mock.calls).toEqual([["GeckoTerminal rate limited buy alerts; retrying in 60s"]]);
    } finally {
      created.stop();
      warn.mockRestore();
    }
  });

  test("without a request spacing, a rate limit sets no retry delay", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const created = createPoolTradePoller({
      minRequestIntervalMs: 0,
      now: () => 5_000,
      fetchPoolStats: async () => [pool("a")],
      fetchTrades: async () => {
        throw new GeckoRateLimitError(30_000);
      },
    });

    try {
      created.setMints([mint]);
      await settle();
      expect(warn.mock.calls).toEqual([["GeckoTerminal rate limited buy alerts; retrying in 0s"]]);
    } finally {
      created.stop();
      warn.mockRestore();
    }
  });
});

describe("pool trade poller with a single pair lookup", () => {
  test("a missing pair means no pools to poll", async () => {
    const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation((() => ({
      unref() {},
    })) as unknown as typeof setInterval);
    let fetches = 0;
    const created = createPoolTradePoller({
      minRequestIntervalMs: 0,
      fetchPairStats: async () => null,
      fetchTrades: async () => {
        fetches += 1;
        return { data: [] };
      },
    });

    try {
      created.setMints([mint]);
      await created.pollNow();
      expect(fetches).toBe(0);
    } finally {
      created.stop();
      intervalSpy.mockRestore();
    }
  });
});

describe("pool trade poller with the GeckoTerminal fetch", () => {
  test("a successful trades response reaches the trade handlers", async () => {
    const realFetch = globalThis.fetch;
    const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation((() => ({
      unref() {},
    })) as unknown as typeof setInterval);
    globalThis.fetch = (async () =>
      Response.json({ data: [trade("fresh", 2_000)] })) as unknown as typeof fetch;
    const received: string[] = [];
    const created = createPoolTradePoller({
      minRequestIntervalMs: 0,
      now: () => 1_000,
      fetchPoolStats: async () => [pool("a")],
    });
    created.onTrade((event) => received.push(event.signature));

    try {
      created.setMints([mint]);
      await created.pollNow();
      expect(received).toEqual(["fresh"]);
    } finally {
      created.stop();
      globalThis.fetch = realFetch;
      intervalSpy.mockRestore();
    }
  });
});
