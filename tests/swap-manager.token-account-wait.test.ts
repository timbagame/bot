import { describe, expect, test, vi } from "bun:test";
import { Keypair, PublicKey } from "#solana";
import { SwapManager } from "../src/utils/swap-manager";
import { mockDateNowWithReadLimit } from "./helpers/timers";
import type { SwapQuote, SwapRequest } from "../src/utils/swap/types";
import { fake } from "./helpers/fakes";

const WSOL = "So11111111111111111111111111111111111111112";

const createSwapManager = (
  connection: any,
  walletOverrides: Record<string, any> = {},
  advanceClock?: (milliseconds: number) => void,
) => {
  const wallet = { getConnection: () => connection, ...walletOverrides } as any;
  const sm = new SwapManager(connection, wallet, {} as any);
  const sleeps: number[] = [];
  Reflect.set(sm, "sleep", async (ms: number) => {
    sleeps.push(ms);
    advanceClock?.(ms);
  });
  return { sm, sleeps, wallet };
};

const mockPollingClock = () => {
  let now = 1_000_000;
  const clock = mockDateNowWithReadLimit(() => now);
  return {
    advance: (ms: number) => {
      now += ms;
    },
    restore: () => clock.mockRestore(),
  };
};

describe("SwapManager token-account setup wait", () => {
  const account = { data: new Uint8Array() };
  const firstKey = new PublicKey("11111111111111111111111111111111");
  const keys = [firstKey, new PublicKey(WSOL)];

  test.each([
    ["empty", []],
    ["short", [account]],
    ["sparse", Array<null>(2)],
    ["missing entry", [account, undefined]],
    ["null entry", [account, null]],
    ["extra entry", [account, account, account]],
  ] as const)("keeps polling after the %s account response", async (_case, incomplete) => {
    const getMultipleAccountsInfo = vi.fn(
      async (
        _keys: PublicKey[],
        _commitment: string,
      ): Promise<readonly (typeof account | null | undefined)[]> => [account, account],
    );
    getMultipleAccountsInfo.mockResolvedValueOnce(incomplete);
    const clock = mockPollingClock();
    const { sm, sleeps } = createSwapManager({ getMultipleAccountsInfo }, {}, clock.advance);
    try {
      await sm["waitForTokenAccounts"](keys);

      expect(getMultipleAccountsInfo.mock.calls).toEqual([
        [keys, "confirmed"],
        [keys, "confirmed"],
      ]);
      expect(sleeps).toEqual([250]);
    } finally {
      clock.restore();
    }
  });

  test("stops a hung lookup at the 2-second visibility deadline", async () => {
    vi.useFakeTimers();
    const clock = mockPollingClock();
    const pending = Promise.withResolvers<(typeof account)[]>();
    const getMultipleAccountsInfo = vi.fn(() => pending.promise);
    const { sm, sleeps } = createSwapManager({ getMultipleAccountsInfo }, {}, clock.advance);
    const outcomes: unknown[] = [];
    const flush = async () => {
      for (let tick = 0; tick < 12; tick += 1) await Promise.resolve();
    };
    try {
      void sm["waitForTokenAccounts"](keys).then(
        () => outcomes.push("done"),
        (error: unknown) => outcomes.push(error),
      );
      clock.advance(1_999);
      vi.advanceTimersByTime(1_999);
      await flush();
      expect(outcomes).toEqual([]);
      clock.advance(1);
      vi.advanceTimersByTime(1);
      await flush();
      expect(outcomes).toEqual(["done"]);
      expect(getMultipleAccountsInfo).toHaveBeenCalledTimes(1);
      expect(sleeps).toEqual([]);
    } finally {
      pending.resolve([account, account]);
      await flush();
      clock.restore();
      vi.useRealTimers();
    }
  });

  test("stops polling as soon as the created accounts are visible", async () => {
    const created = (await Keypair.generate()).publicKey;
    let polls = 0;
    const connection = {
      getMultipleAccountsInfo: vi.fn(async (keys: PublicKey[]) => {
        polls += 1;
        return keys.map(() => (polls >= 2 ? { data: new Uint8Array() } : null));
      }),
    };
    const sendAndConfirmWithResubmits = vi.fn(async () => "SETUP_SIG");
    const clock = mockPollingClock();
    const { sm, sleeps } = createSwapManager(
      connection,
      { sendAndConfirmWithResubmits },
      clock.advance,
    );
    Reflect.set(
      sm,
      "createTokenAccountsIfNeeded",
      async (_user: unknown, _in: string, _out: string, collector: PublicKey[]) => {
        collector.push(created);
        return [{ programId: created, keys: [], data: Buffer.alloc(0) }];
      },
    );

    try {
      const user = await Keypair.generate();
      await expect(
        sm.executeJupiterSwap(
          fake<SwapRequest>({
            inputMint: WSOL,
            outputMint: created.toBase58(),
            amount: "1",
            userKeypair: user,
          }),
          fake<SwapQuote>({
            inputMint: WSOL,
            outputMint: created.toBase58(),
            inputAmountRaw: "1",
            providerQuote: {},
            providerQuoteTimestamp: 0,
          }),
        ),
      ).rejects.toThrow("quote expired");

      expect(sendAndConfirmWithResubmits).toHaveBeenCalledTimes(1);
      expect(connection.getMultipleAccountsInfo).toHaveBeenCalledTimes(2);
      expect(connection.getMultipleAccountsInfo.mock.calls[0] as unknown[]).toEqual([
        [created],
        "confirmed",
      ]);
      expect(sleeps).toEqual([250]);
    } finally {
      clock.restore();
    }
  });

  test("gives up at the deadline and keeps polling through RPC errors", async () => {
    const clock = mockPollingClock();
    try {
      let calls = 0;
      const connection = {
        getMultipleAccountsInfo: vi.fn(async () => {
          calls += 1;
          clock.advance(calls === 1 ? 900 : 750);
          if (calls === 1) throw new Error("rpc hiccup");
          return [null];
        }),
      };
      const { sm, sleeps } = createSwapManager(connection, {}, clock.advance);
      await sm["waitForTokenAccounts"]([firstKey]);

      expect(calls).toBe(2);
      expect(sleeps).toEqual([250, 100]);
    } finally {
      clock.restore();
    }
  });

  test("falls back to the fixed pause when no account addresses are known", async () => {
    const { sm, sleeps } = createSwapManager({ getMultipleAccountsInfo: vi.fn() });
    await (sm as any).waitForTokenAccounts([]);
    expect(sleeps).toEqual([2_000]);
  });

  test("collects the addresses of accounts it creates", async () => {
    const inputAta = (await Keypair.generate()).publicKey;
    const outputAta = (await Keypair.generate()).publicKey;
    const ensureAssociatedTokenAccount = vi.fn(async (_owner: PublicKey, mint: PublicKey) => ({
      address: mint.toBase58().startsWith("E") ? outputAta : inputAta,
      instructions: [{}],
      created: true,
      isToken2022: false,
    }));
    const { sm } = createSwapManager({}, { ensureAssociatedTokenAccount });
    const collector: PublicKey[] = [];
    const user = await Keypair.generate();

    const instructions = await (sm as any).createTokenAccountsIfNeeded(
      user,
      "4Nd1mFatW4Kfo7oyi7T5C5x64K8jKe3SWP7WRHnS8svB",
      "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      collector,
    );

    expect(instructions).toHaveLength(2);
    expect(collector).toEqual([inputAta, outputAta]);
  });
});
