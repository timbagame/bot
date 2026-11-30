import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  createPoolTradePoller,
  GeckoRateLimitError,
  parseGeckoPoolTrade,
  parseRetryAfterMs,
  rememberSignature,
} from "../src/services/buy-alerts/pool-trades";
import { WSOL_MINT } from "../src/utils/constants";
import type { BuyEvent } from "../src/services/buy-alerts/types";
import { itemAt } from "./helpers/fakes";

const mint = "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump";

const geckoBuy = {
  attributes: {
    tx_hash: "buy-sig-1",
    tx_from_address: "Trader11111111111111111111111111111111111",
    from_token_amount: "1.8998",
    to_token_amount: "1270000",
    kind: "buy",
    from_token_address: WSOL_MINT,
    to_token_address: mint,
  },
};

test("parseGeckoPoolTrade maps a SOL buy on the watched mint", () => {
  expect(parseGeckoPoolTrade(mint, geckoBuy, "raydium")).toEqual({
    signature: "buy-sig-1",
    mint,
    trader: "Trader11111111111111111111111111111111111",
    solAmount: 1.8998,
    inputAmount: 1.8998,
    inputSymbol: "SOL",
    tokenAmount: 1_270_000,
    dex: "raydium",
    dexId: "raydium",
    quoteSymbol: "SOL",
  });
});

test("parseGeckoPoolTrade skips trades whose output is another mint", () => {
  expect(
    parseGeckoPoolTrade(mint, {
      attributes: { ...geckoBuy.attributes, kind: "sell", to_token_address: WSOL_MINT },
    }),
  ).toBeNull();
});

test.each([
  ["a zero token amount", { to_token_amount: "0" }],
  ["a blank transaction hash", { tx_hash: "  " }],
  ["no trader", { tx_from_address: undefined }],
])("parseGeckoPoolTrade skips a trade with %s", (_label, change) => {
  expect(
    parseGeckoPoolTrade(mint, { attributes: { ...geckoBuy.attributes, ...change } }),
  ).toBeNull();
});

test("parseRetryAfterMs accepts seconds and HTTP dates", () => {
  const now = Date.parse("2026-09-03T20:00:00.000Z");
  expect(parseRetryAfterMs("30", now)).toBe(30_000);
  expect(parseRetryAfterMs(" 0.125 ", now)).toBe(125);
  expect(parseRetryAfterMs("0", now)).toBe(0);
  expect(parseRetryAfterMs("-1", now)).toBeNull();
  expect(parseRetryAfterMs("1e308", now)).toBeNull();
  expect(parseRetryAfterMs("Thu, 03 Sep 2026 19:59:59 GMT", now)).toBe(0);
  expect(parseRetryAfterMs("Thu, 03 Sep 2026 20:00:45 GMT", now)).toBe(45_000);
  expect(parseRetryAfterMs("invalid", now)).toBeNull();
});

test("pool trade poller applies a minimum cooldown to short Retry-After values", async () => {
  const errors: unknown[] = [];
  const delays: number[] = [];
  let now = 0;
  const poller = createPoolTradePoller({
    intervalMs: 60_000,
    minRequestIntervalMs: 1_000,
    fetchPairStats: async () => ({
      priceUsd: 1,
      marketCapUsd: 1,
      priceChangeH24: 1,
      url: null,
      dexId: "raydium",
      quoteSymbol: "SOL",
      pairAddress: "pair-rate-limited",
      tokenName: "TOKEN",
    }),
    fetchTrades: async () => {
      throw new GeckoRateLimitError(30_000);
    },
    onError: (error) => errors.push(error),
    now: () => now,
    wait: async (delayMs) => {
      delays.push(delayMs);
      now += delayMs;
    },
  });

  poller.setMints([mint]);
  await poller.pollNow();

  expect(delays).toEqual([60_000]);
  expect(errors).toHaveLength(2);
  expect(errors[0]).toBeInstanceOf(GeckoRateLimitError);
  poller.stop();
});

for (const retryAfterMs of [0, null, 30 * 60_000]) {
  test(`rate-limit backoff grows, respects Retry-After ${retryAfterMs}, and survives a brief success`, async () => {
    let now = 0;
    let requests = 0;
    const delays: number[] = [];
    const poller = createPoolTradePoller({
      intervalMs: 60_000,
      minRequestIntervalMs: 1_000,
      fetchPairStats: async () => ({
        priceUsd: 1,
        marketCapUsd: 1,
        priceChangeH24: 1,
        url: null,
        dexId: "raydium",
        quoteSymbol: "SOL",
        pairAddress: "pair-backoff",
        tokenName: "TOKEN",
      }),
      fetchTrades: async () => {
        requests += 1;
        if (requests === 7) return { data: [] };
        throw new GeckoRateLimitError(retryAfterMs);
      },
      onError: () => {},
      now: () => now,
      wait: async (delayMs) => {
        delays.push(delayMs);
        now += delayMs;
      },
    });
    try {
      poller.setMints([mint]); // Starts the first request.
      for (let index = 0; index < 8; index += 1) await poller.pollNow();
      expect(delays).toEqual([
        ...[60_000, 120_000, 240_000, 480_000, 900_000, 900_000].map((delay) =>
          Math.max(delay, retryAfterMs ?? 0),
        ),
        1_000,
        Math.max(900_000, retryAfterMs ?? 0),
      ]);
    } finally {
      poller.stop();
    }
  });
}

test("parseGeckoPoolTrade accepts the watched mint on the quote side", () => {
  expect(
    parseGeckoPoolTrade(
      mint,
      {
        attributes: {
          ...geckoBuy.attributes,
          kind: "sell",
          from_token_address: "PumpMint",
          to_token_address: mint,
          from_token_amount: "250",
        },
      },
      "pumpswap",
      "PUMP",
    ),
  ).toMatchObject({
    mint,
    solAmount: null,
    inputAmount: 250,
    inputSymbol: "PUMP",
    dex: "pump",
  });
});

test("pool trade poller seeds existing trades then emits only new buys", async () => {
  const received: BuyEvent[] = [];
  let payload = { data: [geckoBuy] };
  const poller = createPoolTradePoller({
    intervalMs: 60_000,
    minRequestIntervalMs: 0,
    fetchPairStats: async () => ({
      priceUsd: 0.000152,
      marketCapUsd: 132_750,
      priceChangeH24: 14.44,
      url: "https://dexscreener.com/solana/pair",
      dexId: "raydium",
      quoteSymbol: "SOL",
      pairAddress: "pair-1",
      tokenName: "MAGAIBA",
    }),
    fetchTrades: async () => payload,
  });

  poller.onTrade((event) => received.push(event));
  poller.setMints([mint]);
  await poller.pollNow();
  expect(received).toEqual([]);

  payload = {
    data: [
      geckoBuy,
      {
        attributes: {
          ...geckoBuy.attributes,
          tx_hash: "buy-sig-2",
        },
      },
    ],
  };
  await poller.pollNow();
  expect(received.map((event) => event.signature)).toEqual(["buy-sig-2"]);

  poller.stop();
});

const singlePool = (pairAddress: string) => async () => ({
  priceUsd: 1,
  marketCapUsd: 1,
  priceChangeH24: 1,
  url: null,
  dexId: "raydium",
  quoteSymbol: "SOL",
  pairAddress,
  tokenName: "TOKEN",
});

test("pool trade poller skips a trade it cannot parse and keeps the rest of the snapshot", async () => {
  const received: string[] = [];
  let payload: { data: unknown[] } = { data: [geckoBuy] };
  const poller = createPoolTradePoller({
    intervalMs: 60_000,
    minRequestIntervalMs: 0,
    fetchPairStats: singlePool("pair-unparsed"),
    fetchTrades: async () => payload,
  });
  poller.onTrade((event) => received.push(event.signature));
  poller.setMints([mint]);
  await poller.pollNow();

  // Newest first: a new buy, then a sell that does not parse as a buy of this mint.
  payload = {
    data: [
      { attributes: { ...geckoBuy.attributes, tx_hash: "buy-after-sell" } },
      { attributes: { ...geckoBuy.attributes, tx_hash: "sell", to_token_address: WSOL_MINT } },
    ],
  };
  await poller.pollNow();

  expect(received).toEqual(["buy-after-sell"]);
  poller.stop();
});

test("pool trade poller backs off after each malformed trades response", async () => {
  const errors: unknown[] = [];
  const delays: number[] = [];
  let now = 0;
  const poller = createPoolTradePoller({
    intervalMs: 60_000,
    minRequestIntervalMs: 1_000,
    fetchPairStats: singlePool("pair-malformed"),
    fetchTrades: async () => ({ malformed: true }),
    onError: (error) => errors.push(error),
    now: () => now,
    wait: async (delayMs) => {
      delays.push(delayMs);
      now += delayMs;
    },
  });

  // setMints starts one poll, and the test adds three more.
  poller.setMints([mint]);
  await poller.pollNow();
  await poller.pollNow();
  await poller.pollNow();

  // Each failure doubles the wait before the next request.
  expect(delays).toEqual([1_000, 2_000, 4_000]);
  expect(errors.map((error) => (error instanceof Error ? error.message : error))).toEqual(
    Array(4).fill("GeckoTerminal trades response was malformed"),
  );
  poller.stop();
});

test("pool trade poller drops a response that arrives after stop", async () => {
  const received: string[] = [];
  let release: (payload: unknown) => void = () => {};
  let fetches = 0;
  const poller = createPoolTradePoller({
    intervalMs: 60_000,
    minRequestIntervalMs: 0,
    fetchPairStats: singlePool("pair-stopped"),
    fetchTrades: () => {
      fetches += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  poller.onTrade((event) => received.push(event.signature));
  poller.setMints([mint]);
  const poll = poller.pollNow();
  for (let step = 0; step < 50 && fetches === 0; step += 1) await Promise.resolve();
  expect(fetches).toBe(1);

  poller.stop();
  release({
    data: [
      {
        attributes: {
          ...geckoBuy.attributes,
          tx_hash: "after-stop",
          block_timestamp: "2100-01-01T00:00:00Z",
        },
      },
    ],
  });
  await poll;

  expect(received).toEqual([]);
});

test("rememberSignature evicts the oldest hashes once the per-mint cap is hit", () => {
  const known = new Set<string>();
  expect(rememberSignature(known, "a", 2)).toBe(true);
  expect(rememberSignature(known, "b", 2)).toBe(true);
  expect(rememberSignature(known, "c", 2)).toBe(true);
  expect(known.has("a")).toBe(false);
  expect([...known]).toEqual(["b", "c"]);
  expect(rememberSignature(known, "b", 2)).toBe(false);
});

test("rememberSignature keeps the most recent 400 hashes at its default limit", () => {
  const known = new Set<string>();
  for (let index = 0; index < 400; index++) {
    expect(rememberSignature(known, `sig-${index}`)).toBe(true);
  }
  expect(rememberSignature(known, "sig-0")).toBe(false);
  expect(known.size).toBe(400);

  expect(rememberSignature(known, "sig-400")).toBe(true);
  expect(known.size).toBe(400);
  expect(known.has("sig-1")).toBe(true);
  expect(known.has("sig-0")).toBe(false);
});

test("does not start another request when a cooldown exceeds the timer range", async () => {
  const retryAfter = 2_147_483_648;
  let now = 1_000;
  let requests = 0;
  const waits: number[] = [];
  const poller = createPoolTradePoller({
    intervalMs: 60_000,
    minRequestIntervalMs: 1_000,
    fetchPairStats: async () => ({
      priceUsd: 1,
      marketCapUsd: 1,
      priceChangeH24: 1,
      url: null,
      dexId: "raydium",
      quoteSymbol: "SOL",
      pairAddress: "pair-slow",
      tokenName: "TOKEN",
    }),
    fetchTrades: async () => {
      if (++requests === 1) throw new GeckoRateLimitError(retryAfter);
      return { data: [] };
    },
    now: () => now,
    wait: async (delay) => {
      waits.push(delay);
    },
    onError: () => {},
  });

  try {
    poller.setMints([mint]);
    await poller.pollNow();
    expect(requests).toBe(1);
    expect(waits).toEqual([]);

    now += retryAfter;
    await poller.pollNow();
    expect(requests).toBe(2);
    expect(waits).toEqual([]);
  } finally {
    poller.stop();
  }
});

test("pool trade poller watches every discovered pool", async () => {
  const received: string[] = [];
  const payloads = new Map<string, { data: Array<typeof geckoBuy> }>([
    ["pair-a", { data: [geckoBuy] }],
    ["pair-b", { data: [{ attributes: { ...geckoBuy.attributes, tx_hash: "seed-b" } }] }],
  ]);
  const poller = createPoolTradePoller({
    intervalMs: 60_000,
    minRequestIntervalMs: 0,
    fetchPoolStats: async () => [
      {
        priceUsd: 1,
        marketCapUsd: 1,
        priceChangeH24: 1,
        url: null,
        dexId: "raydium",
        quoteSymbol: "SOL",
        pairAddress: "pair-a",
        tokenName: "TOKEN",
      },
      {
        priceUsd: 1,
        marketCapUsd: 1,
        priceChangeH24: 1,
        url: null,
        dexId: "meteora",
        quoteSymbol: "SOL",
        pairAddress: "pair-b",
        tokenName: "TOKEN",
      },
    ],
    fetchTrades: async (pairAddress) => payloads.get(pairAddress) ?? { data: [] },
  });

  poller.onTrade((buy) => received.push(buy.signature));
  poller.setMints([mint]);
  await poller.pollNow();
  expect(received).toEqual([]);

  payloads.set("pair-a", {
    data: [{ attributes: { ...geckoBuy.attributes, tx_hash: "new-a" } }],
  });
  payloads.set("pair-b", {
    data: [{ attributes: { ...geckoBuy.attributes, tx_hash: "new-b" } }],
  });
  await poller.pollNow();
  expect(received.sort()).toEqual(["new-a", "new-b"]);
  poller.stop();
});

test("pool trade poller retains newest signatures when snapshots arrive newest-first", async () => {
  const received: string[] = [];
  const trade = (signature: string) => ({
    attributes: { ...geckoBuy.attributes, tx_hash: signature },
  });
  let payload = {
    data: Array.from({ length: 300 }, (_, index) => trade(`a${index + 1}`)),
  };
  const poller = createPoolTradePoller({
    intervalMs: 60_000,
    minRequestIntervalMs: 0,
    fetchPairStats: async () => ({
      priceUsd: 1,
      marketCapUsd: 1,
      priceChangeH24: 1,
      url: null,
      dexId: "raydium",
      quoteSymbol: "SOL",
      pairAddress: "pair-bounded",
      tokenName: "TOKEN",
    }),
    fetchTrades: async () => payload,
  });

  poller.onTrade((buy) => received.push(buy.signature));
  poller.setMints([mint]);
  await poller.pollNow();

  payload = {
    data: [
      ...Array.from({ length: 100 }, (_, index) => trade(`b${index + 1}`)),
      ...Array.from({ length: 200 }, (_, index) => trade(`a${index + 1}`)),
    ],
  };
  await poller.pollNow();
  expect(received).toHaveLength(100);
  received.length = 0;

  payload = {
    data: [
      trade("c1"),
      ...Array.from({ length: 100 }, (_, index) => trade(`b${index + 1}`)),
      ...Array.from({ length: 199 }, (_, index) => trade(`a${index + 1}`)),
    ],
  };
  await poller.pollNow();
  expect(received).toEqual(["c1"]);
  poller.stop();
});

test("pool trade poller rotates fairly across Pump and non-Pump pools", async () => {
  const requestedPools: string[] = [];
  const poller = createPoolTradePoller({
    intervalMs: 60_000,
    minRequestIntervalMs: 0,
    poolsPerCycle: 1,
    fetchPoolStats: async () => [
      {
        priceUsd: 1,
        marketCapUsd: 1,
        priceChangeH24: 1,
        url: null,
        dexId: "raydium",
        quoteSymbol: "SOL",
        pairAddress: "pair-a",
        tokenName: "TOKEN",
      },
      {
        priceUsd: 1,
        marketCapUsd: 1,
        priceChangeH24: 1,
        url: null,
        dexId: "meteora",
        quoteSymbol: "SOL",
        pairAddress: "pair-b",
        tokenName: "TOKEN",
      },
      {
        priceUsd: 1,
        marketCapUsd: 1,
        priceChangeH24: 1,
        url: null,
        dexId: "pump-fun",
        quoteSymbol: "SOL",
        pairAddress: "pair-pump",
        tokenName: "TOKEN",
      },
    ],
    fetchTrades: async (pairAddress) => {
      requestedPools.push(pairAddress);
      return { data: [] };
    },
  });

  poller.setMints([mint]);
  await poller.pollNow();
  await poller.pollNow();
  expect(requestedPools).toEqual(["pair-a", "pair-b", "pair-pump"]);

  await poller.pollNow();
  expect(requestedPools.at(-1)).toBe("pair-a");
  poller.stop();
});

test("pool trade poller does not prime a pool after failed or malformed responses", async () => {
  const received: string[] = [];
  const errors: unknown[] = [];
  let calls = 0;
  let payload = { data: [geckoBuy] };
  const poller = createPoolTradePoller({
    intervalMs: 60_000,
    minRequestIntervalMs: 0,
    fetchPairStats: async () => ({
      priceUsd: 1,
      marketCapUsd: 1,
      priceChangeH24: 1,
      url: null,
      dexId: "raydium",
      quoteSymbol: "SOL",
      pairAddress: "pair-failure",
      tokenName: "TOKEN",
    }),
    fetchTrades: async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error("429");
      }
      if (calls === 2) {
        return { malformed: true };
      }
      return payload;
    },
    onError: (error) => errors.push(error),
  });

  poller.onTrade((buy) => received.push(buy.signature));
  poller.setMints([mint]);
  await poller.pollNow();
  await poller.pollNow();
  expect(received).toEqual([]);
  expect(errors).toHaveLength(2);

  payload = {
    data: [{ attributes: { ...geckoBuy.attributes, tx_hash: "after-recovery" } }],
  };
  await poller.pollNow();
  expect(received).toEqual(["after-recovery"]);
  poller.stop();
});

test("pool trade poller reports pool discovery failures", async () => {
  const errors: unknown[] = [];
  const discoveryError = new Error("discovery unavailable");
  const poller = createPoolTradePoller({
    intervalMs: 60_000,
    minRequestIntervalMs: 0,
    fetchPoolStats: async () => {
      throw discoveryError;
    },
    fetchTrades: async () => ({ data: [] }),
    onError: (error) => errors.push(error),
  });

  poller.setMints([mint]);
  await poller.pollNow();

  expect(errors).toContain(discoveryError);
  poller.stop();
});

test("pool trade poller emits the first snapshot from a newly discovered pool", async () => {
  const received: string[] = [];
  let includeNewPool = false;
  const watchedAt = Date.parse("2026-08-31T20:00:00.000Z");
  const poller = createPoolTradePoller({
    intervalMs: 60_000,
    minRequestIntervalMs: 0,
    fetchPoolStats: async () => [
      {
        priceUsd: 1,
        marketCapUsd: 1,
        priceChangeH24: 1,
        url: null,
        dexId: "raydium",
        quoteSymbol: "SOL",
        pairAddress: "pair-initial",
        tokenName: "TOKEN",
      },
      ...(includeNewPool
        ? [
            {
              priceUsd: 1,
              marketCapUsd: 1,
              priceChangeH24: 1,
              url: null,
              dexId: "meteora",
              quoteSymbol: "SOL",
              pairAddress: "pair-new",
              tokenName: "TOKEN",
            },
          ]
        : []),
    ],
    fetchTrades: async (pairAddress) => ({
      data: [
        {
          attributes: {
            ...geckoBuy.attributes,
            tx_hash: pairAddress === "pair-new" ? "new-pool-buy" : "initial-buy",
            block_timestamp:
              pairAddress === "pair-new" ? "2026-08-31T20:00:01.000Z" : "2026-08-31T19:59:59.000Z",
          },
        },
      ],
    }),
    now: () => watchedAt,
  });

  poller.onTrade((buy) => received.push(buy.signature));
  poller.setMints([mint]);
  await poller.pollNow();
  expect(received).toEqual([]);

  includeNewPool = true;
  await poller.pollNow();
  expect(received).toEqual(["new-pool-buy"]);
  poller.stop();
});

test("pool trade poller preserves buys after enabling while baseline pools wait", async () => {
  const received: string[] = [];
  const watchedAt = Date.parse("2026-08-31T20:00:00.000Z");
  const trade = (signature: string, blockTimestamp: string) => ({
    attributes: {
      ...geckoBuy.attributes,
      tx_hash: signature,
      block_timestamp: blockTimestamp,
    },
  });
  const poller = createPoolTradePoller({
    intervalMs: 60_000,
    minRequestIntervalMs: 0,
    poolsPerCycle: 1,
    fetchPoolStats: async () => [
      {
        priceUsd: 1,
        marketCapUsd: 1,
        priceChangeH24: 1,
        url: null,
        dexId: "raydium",
        quoteSymbol: "SOL",
        pairAddress: "pair-a",
        tokenName: "TOKEN",
      },
      {
        priceUsd: 1,
        marketCapUsd: 1,
        priceChangeH24: 1,
        url: null,
        dexId: "pump-fun",
        quoteSymbol: "SOL",
        pairAddress: "pair-b",
        tokenName: "TOKEN",
      },
    ],
    fetchTrades: async (pairAddress) => ({
      data:
        pairAddress === "pair-a"
          ? [trade("old-a", "2026-08-31T19:59:59.000Z")]
          : [
              trade("after-enable", "2026-08-31T20:00:01.000Z"),
              trade("old-b", "2026-08-31T19:59:59.000Z"),
            ],
    }),
    now: () => watchedAt,
  });

  poller.onTrade((buy) => received.push(buy.signature));
  poller.setMints([mint]);
  await poller.pollNow();

  expect(received).toEqual(["after-enable"]);
  poller.stop();
});

describe("pool trade poller defaults", () => {
  const pair = {
    priceUsd: 1,
    marketCapUsd: 1,
    priceChangeH24: 1,
    url: null,
    dexId: "raydium",
    quoteSymbol: "SOL",
    pairAddress: "pair/with space",
    tokenName: "TOKEN",
  };
  const originalFetch = globalThis.fetch;
  const spies: Array<{ mockRestore: () => void }> = [];
  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  const stubFetch = (response: () => Response) => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return response();
    }) as unknown as typeof fetch;
    return calls;
  };

  test("fetches GeckoTerminal trades for the encoded pool address", async () => {
    const deadline = new AbortController();
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    spies.push(timeout);
    const calls = stubFetch(() => Response.json({ data: [geckoBuy] }));
    const received: BuyEvent[] = [];
    const poller = createPoolTradePoller({
      minRequestIntervalMs: 0,
      fetchPairStats: async () => pair,
    });
    poller.onTrade((event) => received.push(event));

    poller.setMints([mint]);
    await poller.pollNow();
    poller.stop();

    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]!.url).toBe(
      "https://api.geckoterminal.com/api/v2/networks/solana/pools/pair%2Fwith%20space/trades",
    );
    expect(itemAt(calls, 0).init.headers).toEqual({ accept: "application/json" });
    expect(itemAt(calls, 0).init.signal).toBe(deadline.signal);
    expect(itemAt(calls, 0).init.method).toBe("GET");
    expect(timeout).toHaveBeenCalledWith(5000);
    // The first snapshot only primes the pool.
    expect(received).toEqual([]);
  });

  test("the default error reporter explains a rate limit with the retry delay", async () => {
    stubFetch(() => new Response("slow down", { status: 429, headers: { "retry-after": "5" } }));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    spies.push(warn);
    const poller = createPoolTradePoller({
      intervalMs: 60_000,
      minRequestIntervalMs: 1_000,
      poolsPerCycle: 1,
      fetchPairStats: async () => pair,
      now: () => 0,
      wait: async () => {},
    });

    poller.setMints([mint]);
    await poller.pollNow();
    poller.stop();

    expect(warn).toHaveBeenCalledWith("GeckoTerminal rate limited buy alerts; retrying in 60s");
  });

  test("the default error reporter logs other trade failures", async () => {
    stubFetch(() => new Response("oops", { status: 500 }));
    const error = spyOn(console, "error").mockImplementation(() => {});
    spies.push(error);
    const poller = createPoolTradePoller({
      minRequestIntervalMs: 0,
      fetchPairStats: async () => pair,
    });

    poller.setMints([mint]);
    await poller.pollNow();
    poller.stop();

    expect(error.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect((error.mock.calls[0]?.[0] as Error).message).toBe(
      "GeckoTerminal trades request failed with status 500",
    );
  });

  test("the interval polls only when no poll is already queued", async () => {
    let tick: (() => void) | undefined;
    const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void) => {
      tick = fn;
      return { unref() {} };
    }) as any);
    const clearSpy = spyOn(globalThis, "clearInterval").mockImplementation((() => {}) as any);
    spies.push(intervalSpy, clearSpy);
    let release: () => void = () => {};
    let discoveries = 0;
    const poller = createPoolTradePoller({
      minRequestIntervalMs: 0,
      fetchPoolStats: async () => {
        discoveries += 1;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return [];
      },
      fetchTrades: async () => ({ data: [] }),
    });

    poller.setMints([mint]);
    await Promise.resolve();
    expect(discoveries).toBe(1);

    // The start-up poll is still running, so the tick is skipped.
    tick!();
    await Promise.resolve();
    expect(discoveries).toBe(1);

    release();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    tick!();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(discoveries).toBe(2);

    release();
    poller.stop();
    expect(clearSpy).toHaveBeenCalled();
  });
});
