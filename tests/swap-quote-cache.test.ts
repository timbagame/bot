import { describe, test, expect, mock, spyOn, vi } from "bun:test";
import { SwapQuoteCache } from "../src/utils/swap/quote-cache";
import { makeJupiterParams, makeJupiterQuote } from "./helpers/jupiter-factories";

describe("SwapQuoteCache", () => {
  test.each([
    ["a different slippage limit", { slippageBps: 100 }, { slippageBps: 200 }],
    [
      "a different fee account",
      { feeAccount: "payer-fixture-a" },
      { feeAccount: "payer-fixture-b" },
    ],
    ["direct versus indirect routes", { onlyDirectRoutes: true }, { onlyDirectRoutes: false }],
    ["exact in versus exact out", { swapMode: "ExactIn" }, { swapMode: "ExactOut" }],
  ] as const)("keeps quotes separate for %s", async (_label, first, second) => {
    const cache = new SwapQuoteCache();
    const a = makeJupiterParams(first);
    const b = makeJupiterParams(second);
    const loadA = mock(async () => makeJupiterQuote(a, { outAmount: "111" }));
    const loadB = mock(async () => makeJupiterQuote(b, { outAmount: "222" }));
    expect((await cache.getJupiterQuote(a, loadA)).outAmount).toBe("111");
    expect((await cache.getJupiterQuote(b, loadB)).outAmount).toBe("222");
    expect(loadB).toHaveBeenCalledTimes(1);
  });

  test("shares quotes when a caller explicitly sends the default route options", async () => {
    const cache = new SwapQuoteCache();
    const unqualified = makeJupiterParams();
    const standard = makeJupiterParams({
      onlyDirectRoutes: false,
      swapMode: "ExactIn",
      maxAccounts: 0,
      platformFeeBps: 0,
    });
    const quote = makeJupiterQuote(unqualified, { outAmount: "222" });
    const load = mock(async () => quote);

    await expect(cache.getJupiterQuote(unqualified, load)).resolves.toBe(quote);
    await expect(cache.getJupiterQuote(standard, load)).resolves.toBe(quote);
    expect(load).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["default", undefined, 5_000],
    ["zero", 0, 5_000],
    ["negative", -7, 5_000],
    ["NaN", NaN, 5_000],
    ["infinity", Infinity, 5_000],
    ["custom", 10, 10],
  ] as const)("honors the expected expiry for %s TTL", async (_label, ttlMs, delay) => {
    vi.useFakeTimers();
    let now = 10_000;
    const time = spyOn(Date, "now").mockImplementation(() => now);
    const cache = new SwapQuoteCache({ ttlMs });
    const params = makeJupiterParams();
    const loader = mock(async () => makeJupiterQuote(params));
    try {
      await cache.getJupiterQuote(params, loader);
      now += delay - 1;
      vi.advanceTimersByTime(delay - 1);
      await cache.getJupiterQuote(params, loader);
      expect(loader).toHaveBeenCalledTimes(1);
      now += 1;
      vi.advanceTimersByTime(1);
      await cache.getJupiterQuote(params, loader);
      expect(loader).toHaveBeenCalledTimes(2);
    } finally {
      time.mockRestore();
      vi.useRealTimers();
    }
  });

  test("coalesces concurrent Jupiter quote requests", async () => {
    const cache = new SwapQuoteCache({ ttlMs: 5_000 });
    const params = makeJupiterParams();

    let loaderCalls = 0;
    const loader = async () => {
      loaderCalls += 1;
      return makeJupiterQuote(params);
    };

    const [first, second] = await Promise.all([
      cache.getJupiterQuote(params, loader),
      cache.getJupiterQuote(params, loader),
    ]);

    expect(loaderCalls).toBe(1);
    expect(first).toEqual(second);
  });

  test("resets pending Jupiter quote after rejection", async () => {
    const cache = new SwapQuoteCache({ ttlMs: 5_000 });
    const params = makeJupiterParams({ amount: "2500" });

    let loaderCalls = 0;

    await expect(
      cache.getJupiterQuote(params, async () => {
        loaderCalls += 1;
        throw new Error("quote unavailable");
      }),
    ).rejects.toThrow("quote unavailable");

    const resolved = await cache.getJupiterQuote(params, async () => {
      loaderCalls += 1;
      return makeJupiterQuote(params, { outAmount: "3000" });
    });

    expect(loaderCalls).toBe(2);
    expect(resolved.outAmount).toBe("3000");
  });

  test("keeps referral and non-referral quotes separate", async () => {
    const cache = new SwapQuoteCache({ ttlMs: 5_000 });
    const baseParams = makeJupiterParams({ amount: "1500" });
    const referralParams = {
      ...baseParams,
      referralAccount: "RefAccount",
      referralFee: 90,
      payer: "PayerKey",
      closeAuthority: "CloseKey",
    };

    let loaderCalls = 0;
    const loader = async () => {
      loaderCalls += 1;
      return makeJupiterQuote(baseParams);
    };

    await cache.getJupiterQuote(baseParams, loader);
    await cache.getJupiterQuote(referralParams, loader);

    expect(loaderCalls).toBe(2);
  });

  test("deduplicates concurrent referral quote requests", async () => {
    const cache = new SwapQuoteCache({ ttlMs: 5_000 });
    const params = makeJupiterParams({
      amount: "2000",
      referralAccount: "AnotherRef",
      referralFee: 70,
      payer: "PayerKey2",
      closeAuthority: "CloseKey2",
    });

    let loaderCalls = 0;
    const loader = async () => {
      loaderCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return makeJupiterQuote(params);
    };

    const [first, second] = await Promise.all([
      cache.getJupiterQuote(params, loader),
      cache.getJupiterQuote(params, loader),
    ]);

    expect(loaderCalls).toBe(1);
    expect(first).toEqual(second);
  });

  test("admin and user payer races do not share same quote", async () => {
    const cache = new SwapQuoteCache({ ttlMs: 5_000 });
    const base = makeJupiterParams({ amount: "3000" });
    const adminParams = {
      ...base,
      payer: "Admin",
    };
    const userParams = {
      ...base,
      payer: "User",
    };

    let loaders = 0;
    const adminLoader = async () => {
      loaders += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return makeJupiterQuote(adminParams, { inAmount: "1" });
    };
    const userLoader = async () => {
      loaders += 1;
      return makeJupiterQuote(userParams, { inAmount: "2" });
    };

    const [adminQuote, userQuote] = await Promise.all([
      cache.getJupiterQuote(adminParams, adminLoader),
      cache.getJupiterQuote(userParams, userLoader),
    ]);

    expect(loaders).toBe(2);
    expect(adminQuote.inAmount).not.toBe(userQuote.inAmount);
  });
});
