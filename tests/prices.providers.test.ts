import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { PublicKey } from "#solana";
import type { FetchLike } from "../src/types";
import { PRICES_CACHE_TTL_MS, WSOL_MINT } from "../src/utils/constants";
import { __test_clearPriceServiceCache, getUsdPrice } from "../src/utils/price-service";
import { __test_resetPriceCache, getPriceUSD, getPricesUSD } from "../src/utils/prices";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const savedEnv = process.env["PRICES_ENABLED"];
beforeEach(() => {
  process.env["PRICES_ENABLED"] = "true";
});
afterEach(() => {
  if (savedEnv === undefined) delete process.env["PRICES_ENABLED"];
  else process.env["PRICES_ENABLED"] = savedEnv;
  __test_resetPriceCache();
  __test_clearPriceServiceCache();
});

function jupiterFixture(replies: Record<string, () => Response | Promise<Response>>) {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin + url.pathname).toBe("https://api.jup.ag/price/v3");
    expect(init?.method).toBe("GET");
    const ids = url.searchParams.get("ids");
    if (!ids) throw new Error("Missing Jupiter ids");
    calls.push(ids);
    const reply = replies[ids];
    if (!reply) throw new Error(`Unexpected Jupiter lookup: ${ids}`);
    return reply();
  };
  return { fetchImpl, calls };
}

test("uses the priced portion of a batch and retries only the missing mint", async () => {
  const { fetchImpl, calls } = jupiterFixture({
    [`${WSOL_MINT},${USDC},${BONK}`]: () =>
      Response.json({
        data: {
          [WSOL_MINT]: { usdPrice: "1", price: "123.25" },
          [USDC]: { usdPrice: null, usd_price: "0.9997", price: 7 },
        },
        meta: { source: "sealed fixture" },
      }),
    [BONK]: () => Response.json({ [BONK]: { usdPrice: "0.000018" } }),
  });
  const padded = `  ${WSOL_MINT}\t`;
  expect(await getPricesUSD([padded, WSOL_MINT, " ", USDC, BONK], fetchImpl)).toEqual({
    [padded]: 123.25,
    [WSOL_MINT]: 123.25,
    [USDC]: 0.9997,
    [BONK]: 0.000018,
    " ": 0,
  });
  expect(await getPriceUSD(USDC, fetchImpl)).toBe(0.9997);
  expect(calls).toEqual([`${WSOL_MINT},${USDC},${BONK}`, BONK]);
});

test.each([
  ["below the lower bound", 0.4999, 0.4999],
  ["at the lower bound", 0.5, 77.25],
  ["at the upper bound", 2, 77.25],
  ["above the upper bound", 2.0001, 2.0001],
] as const)("uses the right WSOL quote %s", async (_label, usdPrice, expected) => {
  const { fetchImpl, calls } = jupiterFixture({
    [WSOL_MINT]: () => Response.json({ [WSOL_MINT]: { usdPrice, price: "77.25" } }),
  });
  const result = await getUsdPrice({ tokenMint: `  ${WSOL_MINT} `, fetchImpl });
  expect(result?.price).toBe(expected);
  expect(result?.identifier).toBe(WSOL_MINT);
  expect(calls).toEqual([WSOL_MINT]);
});

test.each(["Infinity", "-Infinity", "-0.01", "NaN", "", "0"])(
  "discards the unusable primary USD quote %j and selects the next candidate",
  async (badQuote) => {
    const { fetchImpl, calls } = jupiterFixture({
      [USDC]: () =>
        Response.json({ [USDC]: { usdPrice: badQuote, usd_price: "1.02", price: "4" } }),
    });
    expect(await getPriceUSD(USDC, fetchImpl)).toBe(1.02);
    expect(calls).toEqual([USDC]);
  },
);

test("respects Jupiter's 50-mint batch limit and keeps each mint's price", async () => {
  const mints = Array.from({ length: 51 }, (_, i) => {
    const bytes = new Uint8Array(32);
    bytes[0] = i + 1;
    return new PublicKey(bytes).toBase58();
  });
  const expected = Object.fromEntries(mints.map((mint, i) => [mint, (i + 1) / 8]));
  const firstBatch = mints.slice(0, 50).join(",");
  const lastBatch = mints.slice(50).join(",");
  const payload = (batch: string) =>
    Object.fromEntries(batch.split(",").map((mint) => [mint, { usdPrice: expected[mint] }]));
  const { fetchImpl, calls } = jupiterFixture({
    [firstBatch]: () => Response.json(payload(firstBatch)),
    [lastBatch]: () => Response.json(payload(lastBatch)),
  });
  expect(await getPricesUSD(mints, fetchImpl)).toEqual(expected);
  expect(calls).toEqual([firstBatch, lastBatch]);
});

test("concurrent callers await the same quote when a cached price expires", async () => {
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const refresh = Promise.withResolvers<Response>();
  let requests = 0;
  const { fetchImpl, calls } = jupiterFixture({
    [USDC]: () => {
      requests++;
      return requests === 1 ? Response.json({ [USDC]: { usdPrice: 0.98 } }) : refresh.promise;
    },
  });
  try {
    expect(await getPriceUSD(USDC, fetchImpl)).toBe(0.98);
    now += PRICES_CACHE_TTL_MS + 1;
    const first = getPriceUSD(USDC, fetchImpl);
    const second = getPriceUSD(USDC, fetchImpl);
    expect(calls).toEqual([USDC, USDC]);

    refresh.resolve(Response.json({ [USDC]: { usdPrice: 1.02 } }));
    expect(await Promise.all([first, second])).toEqual([1.02, 1.02]);
    expect(await getPriceUSD(USDC, fetchImpl)).toBe(1.02);
    expect(calls).toEqual([USDC, USDC]);
  } finally {
    refresh.resolve(Response.error());
    clock.mockRestore();
  }
});

test("rejects a provider entry with a non-numeric price field", async () => {
  const { fetchImpl, calls } = jupiterFixture({
    [USDC]: () => Response.json({ data: { [USDC]: { price: false, usdPrice: 1.02 } } }),
  });
  expect(await getPriceUSD(USDC, fetchImpl)).toBe(0);
  expect(calls).toEqual([USDC]);
});

test("does not look up a missing mint", async () => {
  const { fetchImpl, calls } = jupiterFixture({});
  expect(await getUsdPrice({ fetchImpl })).toBeNull();
  expect(calls).toEqual([]);
});

test("a failed single lookup does not extend the TTL of a successful batch quote", async () => {
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const single = Promise.withResolvers<Response>();
  let singleRequests = 0;
  const { fetchImpl, calls } = jupiterFixture({
    [USDC]: () => {
      singleRequests++;
      return singleRequests === 1 ? single.promise : Response.json({ [USDC]: { usdPrice: 1.02 } });
    },
    [`${USDC},${BONK}`]: () =>
      Response.json({ [USDC]: { usdPrice: 0.99 }, [BONK]: { usdPrice: 0.000018 } }),
  });
  try {
    const pending = getPriceUSD(USDC, fetchImpl);
    expect(await getPricesUSD([USDC, BONK], fetchImpl)).toEqual({
      [USDC]: 0.99,
      [BONK]: 0.000018,
    });
    now += 1;
    single.resolve(new Response("offline", { status: 503 }));
    expect(await pending).toBe(0);

    now += PRICES_CACHE_TTL_MS - 1;
    expect(await getPriceUSD(USDC, fetchImpl)).toBe(1.02);
    expect(calls).toEqual([USDC, `${USDC},${BONK}`, USDC]);
  } finally {
    single.resolve(Response.error());
    clock.mockRestore();
  }
});

test("clearing the price cache during a failed request leaves the lookup retryable", async () => {
  const refresh = Promise.withResolvers<Response>();
  let attempts = 0;
  const { fetchImpl, calls } = jupiterFixture({
    [USDC]: () =>
      ++attempts === 1 ? refresh.promise : Response.json({ [USDC]: { usdPrice: 1.02 } }),
  });
  try {
    const pending = getPriceUSD(USDC, fetchImpl);
    __test_resetPriceCache();
    refresh.resolve(Response.error());
    expect(await pending).toBe(0);
    expect(await getPriceUSD(USDC, fetchImpl)).toBe(1.02);
    expect(calls).toEqual([USDC, USDC]);
  } finally {
    refresh.resolve(Response.error());
  }
});

test("a failed first quote clears its placeholder and does not start another cache TTL", async () => {
  const { fetchImpl } = jupiterFixture({ [USDC]: () => Response.error() });
  const timers = spyOn(globalThis, "setTimeout");
  try {
    expect(await getPriceUSD(USDC, fetchImpl)).toBe(0);
    expect(timers.mock.calls.filter(([, delay]) => delay === PRICES_CACHE_TTL_MS)).toHaveLength(1);
  } finally {
    timers.mockRestore();
  }
});

for (const olderBatch of [false, true]) {
  for (const olderFinishesFirst of [false, true]) {
    test(`overlapping price requests keep the newer quote (older batch: ${olderBatch}, finishes first: ${olderFinishesFirst})`, async () => {
      const older = Promise.withResolvers<Response>();
      const newer = Promise.withResolvers<Response>();
      const batchKey = `${USDC},${BONK}`;
      const { fetchImpl, calls } = jupiterFixture({
        [USDC]: () => (olderBatch ? newer.promise : older.promise),
        [batchKey]: () => (olderBatch ? older.promise : newer.promise),
      });
      const single = () => getPriceUSD(USDC, fetchImpl);
      const batch = async () => (await getPricesUSD([USDC, BONK], fetchImpl))[USDC];
      const first = olderBatch ? batch() : single();
      const second = olderBatch ? single() : batch();
      const quote = (usdPrice: number) =>
        Response.json({ [USDC]: { usdPrice }, [BONK]: { usdPrice: 0.000018 } });
      if (olderFinishesFirst) {
        older.resolve(quote(0.98));
        expect(await first).toBe(0.98);
        newer.resolve(quote(1.02));
      } else {
        newer.resolve(quote(1.02));
        expect(await second).toBe(1.02);
        older.resolve(quote(0.98));
        expect(await first).toBe(1.02);
      }
      expect(await second).toBe(1.02);
      expect(await single()).toBe(1.02);
      expect(calls).toEqual(olderBatch ? [batchKey, USDC] : [USDC, batchKey]);
    });
  }
}

test("an answered wallet batch keeps its price when a newer cached quote has expired", async () => {
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const response = Promise.withResolvers<Response>();
  let singleRequests = 0;
  const { fetchImpl, calls } = jupiterFixture({
    [USDC]: () =>
      ++singleRequests === 1 ? Response.json({ [USDC]: { usdPrice: 1.02 } }) : Response.error(),
    [`${USDC},${BONK}`]: () => response.promise,
  });
  try {
    const wallet = getPricesUSD([USDC, BONK], fetchImpl);
    expect(await getPriceUSD(USDC, fetchImpl)).toBe(1.02);
    now += PRICES_CACHE_TTL_MS + 1;
    response.resolve(Response.json({ [USDC]: { usdPrice: 1.05 }, [BONK]: { usdPrice: 0.000018 } }));
    expect(await wallet).toEqual({ [USDC]: 1.05, [BONK]: 0.000018 });
    expect(calls).toEqual([`${USDC},${BONK}`, USDC]);
    expect(await getPriceUSD(USDC, fetchImpl)).toBe(0);
    expect(calls).toEqual([`${USDC},${BONK}`, USDC, USDC]);
  } finally {
    response.resolve(Response.error());
    clock.mockRestore();
  }
});

for (const olderRequest of ["wallet batch", "single lookup"]) {
  for (const refreshSucceeds of [true, false]) {
    test(`${olderRequest} can use its own price while a newer refresh is pending (success: ${refreshSucceeds})`, async () => {
      let now = Date.now();
      const clock = spyOn(Date, "now").mockImplementation(() => now);
      const older = Promise.withResolvers<Response>();
      const refresh = Promise.withResolvers<Response>();
      const pair = `${USDC},${BONK}`;
      const batchFirst = olderRequest === "wallet batch";
      const quote = (usdPrice: number) =>
        Response.json({ [USDC]: { usdPrice }, [BONK]: { usdPrice: 0.000018 } });
      let singles = 0;
      const { fetchImpl, calls } = jupiterFixture({
        [USDC]: () =>
          ++singles === 1 ? (batchFirst ? quote(1.02) : older.promise) : refresh.promise,
        [pair]: () => (batchFirst ? older.promise : quote(1.02)),
      });
      const batch = async () => (await getPricesUSD([USDC, BONK], fetchImpl))[USDC];
      const single = () => getPriceUSD(USDC, fetchImpl);
      try {
        const first = batchFirst ? batch() : single();
        expect(await (batchFirst ? single() : batch())).toBe(1.02);
        now += PRICES_CACHE_TTL_MS + 1;
        const pending = single();
        older.resolve(quote(1.05));
        expect(await first).toBe(1.05);
        const joined = single();
        refresh.resolve(refreshSucceeds ? quote(1.23) : Response.error());
        const expected = refreshSucceeds ? 1.23 : 0;
        expect(await Promise.all([pending, joined])).toEqual([expected, expected]);
        expect(calls).toEqual(batchFirst ? [pair, USDC, USDC] : [USDC, pair, USDC]);
      } finally {
        refresh.resolve(Response.error());
        older.resolve(Response.error());
        clock.mockRestore();
      }
    });
  }
}
