import { describe, test, expect, beforeEach, spyOn } from "bun:test";
import {
  wallet,
  __test_getCachedTokenMetadata,
  __test_clearTokenMetadataCache,
  __test_setTokenMetadataCacheTtlMs,
  __test_resetTokenMetadataCacheTtlMs,
  __test_setTokenMetadataCacheMaxEntries,
  __test_resetTokenMetadataCacheMaxEntries,
} from "../src/bot";

describe("token metadata cache", () => {
  beforeEach(() => {
    __test_clearTokenMetadataCache();
    __test_resetTokenMetadataCacheTtlMs();
    __test_resetTokenMetadataCacheMaxEntries();
  });

  test("refreshes after TTL expires", async () => {
    const mint = "TestMint11111111111111111111111111111111";
    const originalGetTokenMetadata = wallet.getTokenMetadata;
    let callCount = 0;

    wallet.getTokenMetadata = async () => {
      callCount++;
      return {
        decimals: callCount === 1 ? 6 : 9,
        symbol: "TOK",
      } as any;
    };

    __test_setTokenMetadataCacheTtlMs(10);

    const first = await __test_getCachedTokenMetadata(mint);
    expect(first.decimals).toBe(6);

    await new Promise((resolve) => setTimeout(resolve, 20));

    const second = await __test_getCachedTokenMetadata(mint);
    expect(second.decimals).toBe(9);
    expect(callCount).toBe(2);

    wallet.getTokenMetadata = originalGetTokenMetadata;
  });

  test("uses the production five-minute expiry for the normalized mint", async () => {
    let now = 1_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const fetch = spyOn(wallet, "getTokenMetadata").mockResolvedValue({ decimals: 2 });
    const mint = "TestMint11111111111111111111111111111111";
    try {
      fetch.mockResolvedValueOnce({ decimals: 0 });
      expect((await __test_getCachedTokenMetadata(`  ${mint} `)).decimals).toBe(0);
      now += 299_999;
      expect((await __test_getCachedTokenMetadata(mint)).decimals).toBe(0);
      now += 1;
      expect((await __test_getCachedTokenMetadata(mint)).decimals).toBe(2);
      expect(fetch.mock.calls).toEqual([[mint], [mint]]);
    } finally {
      fetch.mockRestore();
      clock.mockRestore();
    }
  });

  test.each([
    ["negative", -1],
    ["non-finite", Infinity],
    ["fractional", 8.5],
    ["outside the mint byte range", 256],
  ] as const)("does not cache %s token decimals", async (_label, decimals) => {
    const mint = "TestMint11111111111111111111111111111111";
    const fetch = spyOn(wallet, "getTokenMetadata")
      .mockResolvedValueOnce({ decimals })
      .mockResolvedValue({ decimals: 255 });
    try {
      await expect(__test_getCachedTokenMetadata(mint)).rejects.toThrow(
        "Token metadata unavailable",
      );
      expect((await __test_getCachedTokenMetadata(mint)).decimals).toBe(255);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      fetch.mockRestore();
    }
  });

  test("coalesces concurrent fetches for the same mint", async () => {
    const mint = "ConcurrentMint111111111111111111111111111111";
    const originalGetTokenMetadata = wallet.getTokenMetadata;
    let callCount = 0;

    wallet.getTokenMetadata = async () => {
      callCount += 1;
      return { decimals: 8 } as any;
    };

    __test_setTokenMetadataCacheTtlMs(50);

    const [first, second, third] = await Promise.all([
      __test_getCachedTokenMetadata(mint),
      __test_getCachedTokenMetadata(mint),
      __test_getCachedTokenMetadata(mint),
    ]);

    expect(first.decimals).toBe(8);
    expect(second.decimals).toBe(8);
    expect(third.decimals).toBe(8);
    expect(callCount).toBe(1);

    wallet.getTokenMetadata = originalGetTokenMetadata;
  });

  test("evicts least-recently-used entries when cache exceeds size", async () => {
    const originalGetTokenMetadata = wallet.getTokenMetadata;
    let callCount = 0;

    wallet.getTokenMetadata = async () => {
      callCount += 1;
      return { decimals: 9 } as any;
    };

    __test_setTokenMetadataCacheMaxEntries(2);
    __test_setTokenMetadataCacheTtlMs(1_000);

    const mintA = "MintA1111111111111111111111111111111111";
    const mintB = "MintB2222222222222222222222222222222222";
    const mintC = "MintC3333333333333333333333333333333333";

    await __test_getCachedTokenMetadata(mintA);
    await __test_getCachedTokenMetadata(mintB);
    expect(callCount).toBe(2);

    // Access mintA again to make mintB the oldest entry
    await __test_getCachedTokenMetadata(mintA);

    await __test_getCachedTokenMetadata(mintC);
    expect(callCount).toBe(3);

    // mintB should have been evicted; fetching again should trigger another call
    await __test_getCachedTokenMetadata(mintB);
    expect(callCount).toBe(4);

    wallet.getTokenMetadata = originalGetTokenMetadata;
  });

  test("keeps exactly 200 recent mints at the production capacity", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(1_000_000);
    const fetch = spyOn(wallet, "getTokenMetadata").mockResolvedValue({ decimals: 6 });
    try {
      for (let index = 0; index < 200; index++) {
        expect((await __test_getCachedTokenMetadata(`Mint-${index}`)).decimals).toBe(6);
      }
      await __test_getCachedTokenMetadata("Mint-0");
      expect(fetch).toHaveBeenCalledTimes(200);

      await __test_getCachedTokenMetadata("Mint-200");
      await __test_getCachedTokenMetadata("Mint-0");
      await __test_getCachedTokenMetadata("Mint-2");
      expect(fetch).toHaveBeenCalledTimes(201);

      await __test_getCachedTokenMetadata("Mint-1");
      expect(fetch).toHaveBeenCalledTimes(202);
      expect(fetch).toHaveBeenLastCalledWith("Mint-1");
    } finally {
      fetch.mockRestore();
      clock.mockRestore();
    }
  });

  test("an entry is used until its expiry time, and not at that time", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(1_000_000);
    const fetch = spyOn(wallet, "getTokenMetadata").mockResolvedValue({ decimals: 6 });
    try {
      __test_setTokenMetadataCacheTtlMs(500);
      await __test_getCachedTokenMetadata("Edge-Mint");

      clock.mockReturnValue(1_000_499);
      await __test_getCachedTokenMetadata("Edge-Mint");
      expect(fetch).toHaveBeenCalledTimes(1);

      clock.mockReturnValue(1_000_500);
      await __test_getCachedTokenMetadata("Edge-Mint");
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      fetch.mockRestore();
      clock.mockRestore();
    }
  });

  test("an expired entry that is fetched again counts as the most recent one", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(1_000_000);
    const fetch = spyOn(wallet, "getTokenMetadata").mockResolvedValue({ decimals: 6 });
    try {
      __test_setTokenMetadataCacheMaxEntries(2);
      __test_setTokenMetadataCacheTtlMs(500);
      await __test_getCachedTokenMetadata("Old-A");
      clock.mockReturnValue(1_000_400);
      await __test_getCachedTokenMetadata("Old-B");

      // Old-A is expired and Old-B is not. The new fetch makes Old-A the newest entry.
      clock.mockReturnValue(1_000_600);
      await __test_getCachedTokenMetadata("Old-A");
      await __test_getCachedTokenMetadata("Old-C");
      expect(fetch).toHaveBeenCalledTimes(4);

      await __test_getCachedTokenMetadata("Old-A");
      expect(fetch).toHaveBeenCalledTimes(4);
      await __test_getCachedTokenMetadata("Old-B");
      expect(fetch).toHaveBeenCalledTimes(5);
    } finally {
      fetch.mockRestore();
      clock.mockRestore();
    }
  });

  test("clearing the cache also drops a fetch that never ends", async () => {
    const fetch = spyOn(wallet, "getTokenMetadata").mockReturnValue(new Promise(() => {}));
    try {
      void __test_getCachedTokenMetadata("Stuck-Mint");
      __test_clearTokenMetadataCache();
      fetch.mockResolvedValue({ decimals: 4 });

      expect((await __test_getCachedTokenMetadata("Stuck-Mint")).decimals).toBe(4);
    } finally {
      fetch.mockRestore();
    }
  });

  test("keeps the first error as the cause", async () => {
    const down = new Error("network down");
    const fetch = spyOn(wallet, "getTokenMetadata").mockRejectedValue(down);
    try {
      const failure: unknown = await __test_getCachedTokenMetadata("Cause-Mint").catch(
        (error: unknown) => error,
      );

      expect(failure).toHaveProperty("cause", down);
    } finally {
      fetch.mockRestore();
    }
  });

  test("wraps metadata errors with context", async () => {
    const mint = "ErrorMint99999999999999999999999999999999";
    const originalGetTokenMetadata = wallet.getTokenMetadata;

    wallet.getTokenMetadata = async () => {
      throw new Error("network down");
    };

    await expect(__test_getCachedTokenMetadata(mint)).rejects.toThrow(
      `Token metadata unavailable for ${mint}: Error: network down`,
    );

    wallet.getTokenMetadata = originalGetTokenMetadata;
  });
});
