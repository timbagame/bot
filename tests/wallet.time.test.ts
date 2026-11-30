import { describe, expect, mock, spyOn, test } from "bun:test";
import type { Connection } from "#solana";
import { WalletManager } from "../src/utils/wallet";

describe("WalletManager time-related helpers", () => {
  test.each([
    ["absent", null],
    ["zero", 0],
    ["negative", -1n],
    ["NaN", NaN],
    ["infinite", Infinity],
    ["fractional", 1000.5],
    ["out of range", 9_007_199_254_740_992n],
  ] as const)("does not cache a %s block time", async (_label, invalid) => {
    const now = spyOn(Date, "now").mockReturnValue(1_700_000_002_123);
    const logger = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const getBlockTime = mock(async (_slot: bigint): Promise<bigint | null> => 1_700_000_010n);
      // Deliberately violate the RPC type to model a malformed provider response.
      getBlockTime.mockImplementationOnce(async () => invalid as bigint | null);
      const connection = { getSlot: async () => 42n, getBlockTime } as unknown as Connection;
      const wallet = WalletManager.createForTest(
        "test walk nut penalty hip pave soap entry language right filter choice",
        { connection },
      );

      expect(await wallet.getBlockchainTime()).toBe(1_700_000_002);
      expect(await wallet.getBlockchainTime()).toBe(1_700_000_010);
      expect(await wallet.getBlockchainTime()).toBe(1_700_000_010);
      expect(getBlockTime.mock.calls).toEqual([[42n], [42n]]);
      expect(logger.mock.calls).toEqual([
        [
          "Falling back to system time:",
          expect.objectContaining({ message: "Could not get blockchain time" }),
        ],
      ]);
    } finally {
      now.mockRestore();
      logger.mockRestore();
    }
  });

  test("getBlockchainTime falls back to system time on error", async () => {
    const calls: any = { getSlot: 0, getBlockTime: 0 };
    const connection: any = {
      getSlot: async () => {
        calls.getSlot++;
        throw new Error("fail");
      },
      getBlockTime: async () => {
        calls.getBlockTime++;
        throw new Error("fail");
      },
    };

    const wm = WalletManager.createForTest(
      "test walk nut penalty hip pave soap entry language right filter choice",
      {
        connection,
        fetch: globalThis.fetch as any,
        timeNow: () => Date.now(),
      },
    );

    const t0 = Math.floor(Date.now() / 1000) - 2;
    const ts = await wm.getBlockchainTime();
    const t1 = Math.floor(Date.now() / 1000) + 2;
    expect(ts >= t0 && ts <= t1).toBe(true);
  });

  test("getLatestBlockhash caches result within TTL", async () => {
    let count = 0;
    const connection: any = {
      getLatestBlockhash: async () => ({ blockhash: `HASH_${++count}`, lastValidBlockHeight: 123 }),
    };

    const wm = WalletManager.createForTest(
      "test walk nut penalty hip pave soap entry language right filter choice",
      {
        connection,
        fetch: globalThis.fetch as any,
        timeNow: () => Date.now(),
      },
    );

    const a = await wm.getLatestBlockhash();
    const b = await wm.getLatestBlockhash();
    expect(a.blockhash).toBe(b.blockhash);
    expect(count).toBe(1);
  });
});
