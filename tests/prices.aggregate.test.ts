import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getPricesUSD, getPriceUSD, __test_resetPriceCache } from "../src/utils/prices";
import { WSOL_MINT } from "../src/utils/token-registry";

test("getPricesUSD aggregates ids with custom fetch (no cache hit)", async () => {
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("jup.ag/price")) {
      const id = new URL(url).searchParams.get("ids")!;
      return new Response(
        JSON.stringify({ data: { [id]: { price: id === WSOL_MINT ? 10 : 20 } } }),
        { status: 200 },
      );
    }
    return new Response("not used", { status: 404 });
  }) as any;

  const usdcMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const res = await getPricesUSD([WSOL_MINT, usdcMint], fetchImpl);
  expect(res[WSOL_MINT]).toBe(10);
  expect(res[usdcMint]).toBe(20);
});

test("duplicate mint requests share a single Jupiter request and hydrate cache", async () => {
  const previous = process.env["PRICES_ENABLED"];
  process.env["PRICES_ENABLED"] = "true";
  __test_resetPriceCache();
  const calls: string[] = [];
  const price = 24.5;

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (!url.includes("jup.ag/price")) {
      throw new Error(`unexpected url ${url}`);
    }
    calls.push(url);
    const ids = new URL(url).searchParams.get("ids");
    expect(ids).toBe(WSOL_MINT);
    return new Response(JSON.stringify({ data: { [WSOL_MINT]: { price } } }), { status: 200 });
  }) as any;

  try {
    const ids = [WSOL_MINT, WSOL_MINT];
    const results = await getPricesUSD(ids, fetchImpl);
    expect(results[WSOL_MINT]).toBe(price);

    const wsolPrice = await getPriceUSD(WSOL_MINT, fetchImpl);
    expect(wsolPrice).toBe(price);
    expect(calls).toHaveLength(1);
  } finally {
    __test_resetPriceCache();
    if (previous === undefined) {
      Reflect.deleteProperty(process.env, "PRICES_ENABLED");
    } else {
      process.env["PRICES_ENABLED"] = previous;
    }
  }
});

describe("Jupiter price requests", () => {
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  type FetchCall = { url: string; init: RequestInit | undefined };
  const recordingFetch = (
    calls: FetchCall[],
    respond: (ids: string[]) => Response | Promise<Response>,
  ) =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      return respond((new URL(url).searchParams.get("ids") ?? "").split(","));
    }) as unknown as typeof fetch;
  const priceResponse = (prices: Record<string, number>) =>
    new Response(
      JSON.stringify({
        data: Object.fromEntries(Object.entries(prices).map(([id, price]) => [id, { price }])),
      }),
      { status: 200 },
    );
  const savedEnv = { ...process.env };

  beforeEach(() => {
    process.env["PRICES_ENABLED"] = "true";
    Reflect.deleteProperty(process.env, "JUPITER_API_KEY");
    __test_resetPriceCache();
  });
  afterEach(() => {
    for (const key of ["PRICES_ENABLED", "JUPITER_API_KEY"]) {
      if (savedEnv[key] === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = savedEnv[key];
    }
    __test_resetPriceCache();
  });

  test.each([
    ["with", "test-key", { "x-api-key": "test-key" }],
    ["without", undefined, undefined],
  ])("sends a GET request %s the Jupiter API key header", async (_label, apiKey, headers) => {
    if (apiKey) process.env["JUPITER_API_KEY"] = apiKey;
    const calls: FetchCall[] = [];
    const price = await getPriceUSD(
      USDC,
      recordingFetch(calls, () => priceResponse({ [USDC]: 1 })),
    );
    expect(price).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.method).toBe("GET");
    expect(calls[0]?.init?.headers).toEqual(headers);
  });

  test("clears the request deadline when the request fails", async () => {
    const timeoutSpy = spyOn(globalThis, "setTimeout");
    const clearSpy = spyOn(globalThis, "clearTimeout");
    try {
      const price = await getPriceUSD(USDC, (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch);
      expect(price).toBe(0);
      // The deadline timer starts before the price cache schedules its own expiry.
      const deadline = timeoutSpy.mock.results[0]?.value as
        ReturnType<typeof setTimeout> | undefined;
      expect(deadline).toBeDefined();
      expect(clearSpy.mock.calls.map(([timer]) => timer)).toContain(deadline);
    } finally {
      timeoutSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  test("batches only valid mint addresses", async () => {
    const calls: FetchCall[] = [];
    const prices = await getPricesUSD(
      ["not-a-mint", " ", USDC],
      recordingFetch(calls, () => priceResponse({ [USDC]: 2 })),
    );
    expect(prices).toEqual({ "not-a-mint": 0, " ": 0, [USDC]: 2 });
    expect(calls.map(({ url }) => new URL(url).searchParams.get("ids"))).toEqual([USDC]);
  });

  test("does not cache a batch entry without a usable price", async () => {
    const calls: FetchCall[] = [];
    const prices = await getPricesUSD(
      [USDC],
      recordingFetch(calls, () => priceResponse({ [USDC]: 0 })),
    );
    expect(prices).toEqual({ [USDC]: 0 });
    // The single-mint lookup asks again because the batch cached nothing.
    expect(calls).toHaveLength(2);
  });
});
