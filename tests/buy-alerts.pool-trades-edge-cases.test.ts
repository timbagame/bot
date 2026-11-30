import { afterEach, describe, expect, mock, spyOn, test, vi } from "bun:test";
import {
  GeckoRateLimitError,
  createPoolTradePoller,
  parseGeckoPoolTrade,
  rememberSignature,
  type PoolTradePoller,
} from "../src/services/buy-alerts/pool-trades";
import { WSOL_MINT } from "../src/utils/constants";
import { MAX_TIMER_DELAY_MS } from "../src/utils/retry-delay";
import type { BuyEvent, PairStats } from "../src/services/buy-alerts/types";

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

const pollers: PoolTradePoller[] = [];
const track = (poller: PoolTradePoller) => {
  pollers.push(poller);
  return poller;
};
afterEach(() => {
  for (const poller of pollers.splice(0)) poller.stop();
});

describe("rememberSignature", () => {
  test("a degenerate negative limit evicts everything without looping forever", () => {
    const known = new Set<string>();
    expect(rememberSignature(known, "sig-a", -1)).toBe(true);
    expect(known.size).toBe(0);
  });

  test("evicts the oldest signature once the limit is exceeded", () => {
    const known = new Set<string>();
    for (const sig of ["a", "b", "c"]) rememberSignature(known, sig, 2);
    expect([...known]).toEqual(["b", "c"]);
    expect(rememberSignature(known, "c", 2)).toBe(false);
  });

  test("an unspecified numeric limit does not evict known signatures", () => {
    const known = new Set(["first"]);
    expect(rememberSignature(known, "second", NaN)).toBe(true);
    expect([...known]).toEqual(["first", "second"]);
  });
});

describe("parseGeckoPoolTrade rejects unusable payloads", () => {
  test("payloads that do not match the trade schema", () => {
    expect(parseGeckoPoolTrade(mint, { attributes: { tx_hash: "" } })).toBeNull();
    expect(parseGeckoPoolTrade(mint, "garbage")).toBeNull();
  });

  test("trades without a trader address", () => {
    expect(
      parseGeckoPoolTrade(mint, trade("sig", undefined, { tx_from_address: "  " })),
    ).toBeNull();
  });

  test("negative or non-numeric token amounts", () => {
    expect(
      parseGeckoPoolTrade(mint, trade("sig", undefined, { to_token_amount: "-5" })),
    ).toBeNull();
    expect(
      parseGeckoPoolTrade(mint, trade("sig", undefined, { to_token_amount: "lots" })),
    ).toBeNull();
    expect(parseGeckoPoolTrade(mint, trade("sig", undefined, { to_token_amount: 0 }))).toBeNull();
    // An unusable input amount only drops the SOL amount, not the whole buy.
    const event = parseGeckoPoolTrade(mint, trade("sig", undefined, { from_token_amount: "-1" }));
    expect(event).toMatchObject({ signature: "sig", solAmount: null, inputAmount: null });
  });

  test("keeps explicit zero amounts but treats a blank provider amount as unavailable", () => {
    const blank = parseGeckoPoolTrade(mint, trade("blank", undefined, { from_token_amount: "  " }));
    const zero = parseGeckoPoolTrade(mint, trade("zero", undefined, { from_token_amount: "0" }));
    expect(blank).toMatchObject({ signature: "blank", inputAmount: null, solAmount: null });
    expect(zero).toMatchObject({ signature: "zero", inputAmount: 0, solAmount: null });
  });

  test("requires a real signature and normalizes the wallet, mint, ticker, and venue", () => {
    expect(parseGeckoPoolTrade(mint, trade("   "))).toBeNull();
    expect(
      parseGeckoPoolTrade(
        mint,
        trade(" sig ", undefined, {
          tx_from_address: " fake-trader ",
          from_token_address: ` ${WSOL_MINT} `,
          to_token_address: ` ${mint} `,
          from_token_amount: 2,
          to_token_amount: "3",
        }),
        " Raydium CLMM ",
        " SOL ",
      ),
    ).toEqual({
      signature: "sig",
      mint,
      trader: "fake-trader",
      solAmount: 2,
      tokenAmount: 3,
      inputAmount: 2,
      inputSymbol: "SOL",
      quoteSymbol: "SOL",
      dex: "raydium",
      dexId: "Raydium CLMM",
    });
  });
});

describe("pool trade poller", () => {
  const base = {
    intervalMs: 60_000,
    minRequestIntervalMs: 0,
    now: () => 0,
  };

  test("skips absent pools, folds duplicate addresses, and removes obsolete work from the next cycle", async () => {
    const start = Date.parse("2026-09-03T20:00:00Z");
    let pools: PairStats[] = [{ ...pool(""), pairAddress: null }, pool(" ")];
    const requested: string[] = [];
    const observed: Array<[string, string | null | undefined]> = [];
    const poller = track(
      createPoolTradePoller({
        ...base,
        now: () => start,
        poolsPerCycle: 1,
        fetchPoolStats: async () => pools,
        fetchTrades: async (pair) => {
          requested.push(pair);
          return { data: [trade(`${pair}-after`, start + 1), trade(`${pair}-before`, start - 1)] };
        },
      }),
    );
    poller.onTrade((event) => observed.push([event.signature, event.dexId]));
    poller.setMints([mint]);
    await poller.pollNow();
    expect(requested).toEqual([]);

    pools = [pool(" pair-a "), { ...pool("pair-a"), dexId: "meteora" }, pool("pair-b")];
    await poller.pollNow();

    pools = [pool("pair-b"), pool("pair-c")];
    await poller.pollNow();
    await poller.pollNow();
    expect(requested).toEqual(["pair-a", "pair-b", "pair-c"]);
    expect(observed).toEqual([
      ["pair-a-after", "raydium"],
      ["pair-b-after", "raydium"],
      ["pair-c-after", "raydium"],
    ]);
  });

  test("reports a discovery error without fetching trades and retries on the next poll", async () => {
    const failure = new Error("pool index unavailable");
    let unavailable = true;
    const errors: unknown[] = [];
    const requests: string[] = [];
    const poller = track(
      createPoolTradePoller({
        ...base,
        onError: (error) => errors.push(error),
        fetchPoolStats: async () => {
          if (unavailable) throw failure;
          return [pool("recovered")];
        },
        fetchTrades: async (pair) => {
          requests.push(pair);
          return { data: [] };
        },
      }),
    );
    poller.setMints([mint]);
    await poller.pollNow();
    expect(errors).toEqual([failure, failure]);
    expect(requests).toEqual([]);

    unavailable = false;
    await poller.pollNow();
    expect(errors).toEqual([failure, failure]);
    expect(requests).toEqual(["recovered"]);
  });

  test.each([
    ["removed", false],
    ["re-added", true],
  ] as const)("drops stale trades when the watched mint is %s", async (_label, readd) => {
    const pending = Promise.withResolvers<unknown>();
    const signatures: string[] = [];
    let requests = 0;
    const poller = track(
      createPoolTradePoller({
        ...base,
        fetchPoolStats: async () => [pool("test-pool")],
        fetchTrades: async () => {
          requests += 1;
          return requests === 1 ? pending.promise : { data: [trade("current", 1)] };
        },
      }),
    );
    poller.onTrade((event) => signatures.push(event.signature));
    try {
      poller.setMints([mint]);
      for (let tick = 0; tick < 16; tick += 1) await Promise.resolve();
      expect(requests).toBe(1);
      poller.setMints([]);
      if (readd) poller.setMints([mint]);
      const finished = poller.pollNow();
      pending.resolve({ data: [trade("removed", 1)] });
      await finished;
      expect(signatures).toEqual(readd ? ["current"] : []);
    } finally {
      pending.resolve({ data: [] });
      poller.stop();
    }
  });

  test("does not poll an obsolete pool discovered after restarting a mint watch", async () => {
    const firstDiscovery = Promise.withResolvers<PairStats[]>();
    const requestedPools: string[] = [];
    const waits: number[] = [];
    let discoveries = 0;
    const poller = track(
      createPoolTradePoller({
        ...base,
        // An obsolete pool must not take a request slot either.
        minRequestIntervalMs: 1_000,
        wait: async (delay) => {
          waits.push(delay);
        },
        fetchPoolStats: async () =>
          ++discoveries === 1 ? firstDiscovery.promise : [pool("current")],
        fetchTrades: async (pair) => {
          requestedPools.push(pair);
          return { data: [] };
        },
      }),
    );
    try {
      poller.setMints([mint]);
      for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
      expect(discoveries).toBe(1);
      poller.setMints([]);
      poller.setMints([mint]);
      const finished = poller.pollNow();
      firstDiscovery.resolve([pool("obsolete")]);
      await finished;
      expect(requestedPools).toEqual(["current"]);
      expect(waits).toEqual([]);
    } finally {
      firstDiscovery.resolve([]);
      poller.stop();
    }
  });

  test.each([
    [299_999, 120_000],
    [300_000, 60_000],
  ] as const)(
    "restarts rate-limit backoff only after the required healthy time (%i ms)",
    async (healthyMs, lastDelay) => {
      let now = 0;
      let calls = 0;
      const delays: number[] = [];
      const poller = track(
        createPoolTradePoller({
          ...base,
          minRequestIntervalMs: 1_000,
          now: () => now,
          fetchPoolStats: async () => [pool("test-pool")],
          fetchTrades: async () => {
            calls += 1;
            if (calls === 1 || calls === 4) throw new GeckoRateLimitError(null);
            return { data: [] };
          },
          onError: () => {},
          wait: async (delay) => {
            delays.push(delay);
            now += delay;
          },
        }),
      );
      poller.setMints([mint]);
      await poller.pollNow(); // The next successful response starts the healthy window.
      now += healthyMs;
      await poller.pollNow();
      await poller.pollNow();
      await poller.pollNow();
      expect(calls).toBe(5);
      expect(delays).toEqual([60_000, 1_000, lastDelay]);
    },
  );

  test("includes the exact watch start boundary but skips earlier and undated buys", async () => {
    const start = Date.parse("2026-09-03T20:00:00Z");
    const observed: string[] = [];
    const poller = track(
      createPoolTradePoller({
        ...base,
        now: () => start,
        fetchPoolStats: async () => [pool(" p0 "), pool("p0"), pool(" ")],
        fetchTrades: async () => ({
          data: [trade("boundary", start), trade("undated"), trade("before", start - 1)],
        }),
      }),
    );
    poller.onTrade(({ signature }) => {
      observed.push(signature);
    });
    poller.setMints([` ${mint} `, mint, " "]);
    await poller.pollNow();
    expect(observed).toEqual(["boundary"]);
  });

  test("a throwing error handler is logged and does not break polling", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      let fetches = 0;
      const poller = track(
        createPoolTradePoller({
          ...base,
          fetchPoolStats: async () => [pool("pair-1")],
          fetchTrades: async () => {
            fetches++;
            throw new Error("gecko down");
          },
          onError: () => {
            throw new Error("handler exploded");
          },
        }),
      );
      poller.setMints([mint]);
      await poller.pollNow();

      expect(fetches).toBeGreaterThanOrEqual(1);
      const messages = errorSpy.mock.calls.map((call) => String(call[0]));
      expect(messages).toContain("Buy-alert error handler failed:");
      expect((errorSpy.mock.calls[0]![1] as Error).message).toBe("handler exploded");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test.each([
    [5, 5],
    [undefined, 10_000],
  ] as const)(
    "waits with the default timer using request interval %p",
    async (configured, expectedDelay) => {
      vi.useFakeTimers();
      const timer = spyOn(globalThis, "setTimeout");
      const settle = async () => {
        for (let step = 0; step < 25; step += 1) await Promise.resolve();
      };
      const fetched: string[] = [];
      let clock = 0;
      const poller = track(
        createPoolTradePoller({
          intervalMs: 60_000,
          minRequestIntervalMs: configured,
          poolsPerCycle: 2,
          now: () => clock,
          fetchPoolStats: async () => [pool("pair-a"), pool("pair-b")],
          fetchTrades: async (pairAddress) => {
            fetched.push(pairAddress);
            return { data: [] };
          },
        }),
      );
      try {
        poller.setMints([mint]);
        await settle();
        expect(fetched).toEqual(["pair-a"]);
        expect(timer.mock.calls.map((call) => call[1])).toEqual([expectedDelay]);
        vi.advanceTimersByTime(expectedDelay - 1);
        await settle();
        expect(fetched).toEqual(["pair-a"]);
        clock = expectedDelay;
        vi.advanceTimersByTime(1);
        await settle();
        expect(fetched).toEqual(["pair-a", "pair-b"]);
      } finally {
        poller.stop();
        timer.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  test("preserves queue order when a mint is removed within a poll", async () => {
    const fetched: string[] = [];
    const poller: PoolTradePoller = track(
      createPoolTradePoller({
        ...base,
        poolsPerCycle: Infinity,
        fetchPoolStats: async (requested) =>
          requested === mint ? [pool("first"), pool("second")] : [pool("other")],
        fetchTrades: async (pairAddress) => {
          fetched.push(pairAddress);
          if (pairAddress === "first") poller.setMints([otherMint]);
          // Bound the fixture if a mutant stops making progress through the queue.
          if (fetched.length >= 4) poller.setMints([]);
          return { data: [] };
        },
      }),
    );
    poller.setMints([mint, otherMint]);
    await poller.pollNow();
    expect(fetched).toEqual(["first", "other", "other", "other"]);
  });

  test("a mint removed while waiting for a request slot is not fetched", async () => {
    let fetches = 0;
    let removed = false;
    const poller: PoolTradePoller = track(
      createPoolTradePoller({
        intervalMs: 60_000,
        minRequestIntervalMs: 1_000,
        now: () => 0,
        fetchPoolStats: async () => [pool("pair-1")],
        fetchTrades: async () => {
          fetches++;
          return { data: [] };
        },
        wait: async () => {
          removed = true;
          poller.setMints([]);
        },
      }),
    );
    poller.setMints([mint]);
    // The automatic first poll takes the free slot; this one must wait for the next.
    await poller.pollNow();
    expect(removed).toBe(true);
    expect(fetches).toBe(1);
  });

  test("a trade handler that throws is reported and later polls still run", async () => {
    const seenSignatures: string[] = [];
    const errors: unknown[] = [];
    let batch = [trade("sig-1", 5_000)];
    const poller = track(
      createPoolTradePoller({
        ...base,
        fetchPoolStats: async () => [pool("pair-1")],
        fetchTrades: async () => ({ data: batch }),
        onError: (error) => errors.push(error),
      }),
    );
    let failNext = true;
    poller.onTrade((event: BuyEvent) => {
      seenSignatures.push(event.signature);
      if (failNext) {
        failNext = false;
        throw new Error("handler failed");
      }
    });
    // The poll started by setMints is the one that hits the throwing handler.
    poller.setMints([mint]);
    await poller.pollNow();
    await Bun.sleep(1);
    expect(errors.map((error) => (error as Error).message)).toEqual(["handler failed"]);

    batch = [trade("sig-2", 6_000), ...batch];
    await poller.pollNow();
    // The failed snapshot was never recorded, so its trade is delivered again.
    expect(seenSignatures).toEqual(["sig-1", "sig-1", "sig-2"]);
    expect(errors).toHaveLength(1);
  });

  test("removing a mint forgets its state so a re-added mint starts a fresh watch", async () => {
    let clock = 1_000;
    const emitted: string[] = [];
    let batch = [trade("old", 500)];
    const poller = track(
      createPoolTradePoller({
        intervalMs: 60_000,
        minRequestIntervalMs: 0,
        now: () => clock,
        fetchPoolStats: async (m) => (m === mint ? [pool("pair-1")] : [pool("pair-2")]),
        fetchTrades: async (pairAddress) => ({
          data: pairAddress === "pair-1" ? batch : [],
        }),
        onError: () => {},
      }),
    );
    poller.onTrade((event) => emitted.push(event.signature));
    poller.setMints([mint, otherMint]);
    await poller.pollNow();
    // Existing history from before the watch started is only used as a baseline.
    expect(emitted).toEqual([]);

    poller.setMints([otherMint]);
    clock = 10_000;
    poller.setMints([otherMint, mint]);
    // Happened after the first watch began but before the re-added watch: baseline again.
    batch = [trade("between", 5_000), ...batch];
    await poller.pollNow();
    expect(emitted).toEqual([]);

    batch = [trade("fresh", 11_000), ...batch];
    await poller.pollNow();
    expect(emitted).toEqual(["fresh"]);
  });

  test("a pool found after the first discovery also skips trades from before the watch started", async () => {
    const start = Date.parse("2026-09-03T20:00:00Z");
    let pools = [pool("pair-a")];
    const observed: string[] = [];
    const poller = track(
      createPoolTradePoller({
        ...base,
        now: () => start,
        fetchPoolStats: async () => pools,
        fetchTrades: async (pair) => ({
          data: [trade(`${pair}-after`, start + 1), trade(`${pair}-before`, start - 1)],
        }),
      }),
    );
    poller.onTrade(({ signature }) => observed.push(signature));
    poller.setMints([mint]);
    await poller.pollNow();
    expect(observed).toEqual(["pair-a-after"]);

    pools = [pool("pair-a"), pool("pair-b")];
    await poller.pollNow();
    expect(observed).toEqual(["pair-a-after", "pair-b-after"]);
  });

  test("a pool keeps the watch start filter until one read succeeds, then emits every new trade", async () => {
    const start = Date.parse("2026-09-03T20:00:00Z");
    let reads = 0;
    let batch = [trade("after", start + 1), trade("before", start - 1)];
    const observed: string[] = [];
    const poller = track(
      createPoolTradePoller({
        ...base,
        now: () => start,
        onError: () => {},
        fetchPoolStats: async () => [pool("pair-a")],
        fetchTrades: async () => {
          reads += 1;
          if (reads === 1) throw new Error("trades offline");
          return { data: batch };
        },
      }),
    );
    poller.onTrade(({ signature }) => observed.push(signature));
    poller.setMints([mint]); // The first read fails.
    await poller.pollNow();
    expect(observed).toEqual(["after"]);

    // A late-indexed trade with an old timestamp is new after the first complete snapshot.
    batch = [trade("late-indexed", start - 10), trade("undated"), ...batch];
    await poller.pollNow();
    // Snapshots arrive newest first and are emitted oldest first.
    expect(observed).toEqual(["after", "undated", "late-indexed"]);
  });

  test("stops a snapshot when a trade handler removes the mint", async () => {
    const observed: string[] = [];
    const poller: PoolTradePoller = track(
      createPoolTradePoller({
        ...base,
        fetchPoolStats: async () => [pool("pair-a")],
        fetchTrades: async () => ({ data: [trade("second", 2), trade("first", 1)] }),
      }),
    );
    poller.onTrade(({ signature }) => {
      observed.push(signature);
      poller.setMints([]);
    });
    poller.setMints([mint]);
    await poller.pollNow();
    expect(observed).toEqual(["first"]);
  });

  test("ends the cycle when a trade handler removes every mint", async () => {
    const fetched: string[] = [];
    const errors: unknown[] = [];
    const poller: PoolTradePoller = track(
      createPoolTradePoller({
        ...base,
        poolsPerCycle: 2,
        onError: (error) => errors.push(error),
        fetchPoolStats: async () => [pool("pair-a"), pool("pair-b")],
        fetchTrades: async (pair) => {
          fetched.push(pair);
          return { data: [trade(`${pair}-buy`, 1)] };
        },
      }),
    );
    poller.onTrade(() => poller.setMints([]));
    poller.setMints([mint]); // Starts the cycle that the handler ends.
    await poller.pollNow();
    expect(fetched).toEqual(["pair-a"]);
    expect(errors).toEqual([]);
  });

  test("does not wait for a request slot without a request interval, even if the clock goes back", async () => {
    let now = 10_000;
    let fetches = 0;
    const waits: number[] = [];
    const poller = track(
      createPoolTradePoller({
        ...base,
        now: () => now,
        fetchPoolStats: async () => [pool("pair-a")],
        fetchTrades: async () => {
          fetches += 1;
          return { data: [] };
        },
        wait: async (delay) => {
          waits.push(delay);
        },
      }),
    );
    poller.setMints([mint]);
    await poller.pollNow();
    now = 5_000;
    await poller.pollNow();
    expect(fetches).toBe(3);
    expect(waits).toEqual([]);
  });

  test("waits for a request slot exactly at the longest timer delay", async () => {
    let fetches = 0;
    const waits: number[] = [];
    const poller = track(
      createPoolTradePoller({
        ...base,
        intervalMs: MAX_TIMER_DELAY_MS,
        minRequestIntervalMs: MAX_TIMER_DELAY_MS,
        fetchPoolStats: async () => [pool("pair-a")],
        fetchTrades: async () => {
          fetches += 1;
          return { data: [] };
        },
        wait: async (delay) => {
          waits.push(delay);
        },
      }),
    );
    poller.setMints([mint]);
    await poller.pollNow();
    expect(fetches).toBe(2);
    expect(waits).toEqual([MAX_TIMER_DELAY_MS]);
  });

  test("the interval timer does not keep the process alive", () => {
    const unref = mock(() => {});
    const fakeTimer = { unref };
    const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation(
      (() => fakeTimer) as unknown as typeof setInterval,
    );
    const clearSpy = spyOn(globalThis, "clearInterval").mockImplementation(() => {});
    try {
      const poller = track(
        createPoolTradePoller({
          ...base,
          fetchPoolStats: async () => [],
        }),
      );
      poller.setMints([mint]);
      expect(unref).toHaveBeenCalledTimes(1);
      poller.stop();
      expect(clearSpy).toHaveBeenCalledWith(fakeTimer);
    } finally {
      intervalSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });
});
