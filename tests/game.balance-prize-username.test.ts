import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import type { Context } from "grammy";
import type { Keypair } from "#solana";
import type { CachedPriceLookup } from "../src/utils/price-service";
import { GameManager } from "../src/utils/game";
import { fake, makeTestGameManager } from "./helpers/fakes";

const GAME_ADDRESS = "BPFLoader1111111111111111111111111111111111";

let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  GameManager.resetForTest();
  warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  warnSpy.mockRestore();
  errorSpy.mockRestore();
  GameManager.resetForTest();
});

const formatters = {
  formatSolBalance: (value: number | bigint | string) => `${value}`,
};

describe("ensureWrappedSolBalance operator log", () => {
  const REQUIRED = 1_000;

  const setup = (wallet: Record<string, unknown>) => {
    const gm = makeTestGameManager({ wallet: { ...formatters, ...wallet } });
    gm["feeBudget"] = fake<GameManager["feeBudget"]>({
      getWrapFeeBufferLamports: async () => 10,
      getGameSafetyBufferLamports: async () => 100,
    });
    return gm;
  };

  test("a failed wrap logs the reason, the deficit and the SOL before", async () => {
    const gm = setup({
      wrapSol: async () => {
        throw new Error("rpc down");
      },
    });

    const result = await gm["ensureWrappedSolBalance"](1n, REQUIRED, 400, 5_000, "join");

    expect(result.success).toBe(false);
    const friendly = result.success ? "" : result.error;
    expect(errorSpy).toHaveBeenCalledWith(
      `❌ Wrap failed for join: ${friendly}. deficit=600, solBefore=5000`,
    );
  });

  test("a wrap that never reaches the stake logs both balances", async () => {
    const gm = setup({
      wrapSol: async () => "sig",
      getTokenBalance: async () => 10,
      getBalance: async () => 5_000,
    });

    await gm["ensureWrappedSolBalance"](1n, REQUIRED, 0, 5_000, "create");

    expect(errorSpy).toHaveBeenCalledWith(
      "⚠️ Wrap completed but WSOL balance 10 still below required 1000",
    );
  });

  test("a create wrap that leaves too little SOL uses the create wording", async () => {
    const gm = setup({
      wrapSol: async () => "sig",
      getTokenBalance: async () => REQUIRED,
      getBalance: async () => 40,
    });

    const result = await gm["ensureWrappedSolBalance"](1n, REQUIRED, 0, 5_000, "create");

    expect(result.success).toBe(false);
    expect(result.success ? "" : result.error).toContain("to create this game");
  });
});

describe("ensureWrappedSolBalance debug trace", () => {
  test("prints the wrap check and the wrap amount when debug logging is on", async () => {
    const previousDebug = process.env["TIMBA_DEBUG"];
    const debug = spyOn(console, "debug").mockImplementation(() => undefined);
    try {
      process.env["TIMBA_DEBUG"] = "true";
      const module: typeof import("../src/utils/game") = await import(
        `../src/utils/game?${"test-wrap-debug-trace"}`
      );
      try {
        type Args = Parameters<typeof module.GameManager.getInstance>;
        const gm = module.GameManager.getInstance(
          fake<Args[0]>(),
          fake<Args[1]>({
            ...formatters,
            wrapSol: async () => "sig",
            getTokenBalance: async () => 1_000,
            getBalance: async () => 4_000,
          }),
          fake<Args[2]>(),
        );
        gm["feeBudget"] = fake<GameManager["feeBudget"]>({
          getWrapFeeBufferLamports: async () => 10,
          getGameSafetyBufferLamports: async () => 100,
        });

        await gm["ensureWrappedSolBalance"](1n, 1_000, 400, 5_000, "create");

        const lines = debug.mock.calls.map(([message]) => String(message));
        expect(lines).toContain(
          "🔍 WSOL wrap check (create): required=1000 WSOL, currentWSOL=400, currentSOL=5000, wrapBuffer=10, minSolBuffer=100",
        );
        expect(lines).toContain("🔄 Wrapping 600 SOL into WSOL for game create...");
      } finally {
        module.GameManager.resetForTest();
      }
    } finally {
      if (previousDebug === undefined) delete process.env["TIMBA_DEBUG"];
      else process.env["TIMBA_DEBUG"] = previousDebug;
      debug.mockRestore();
    }
  });
});

describe("ensureUnjoinFeePayerBalance requests", () => {
  const userKeypair = fake<Keypair>({});
  const base = {
    telegramId: "42",
    tokenMint: "MintX",
    tokenDecimals: 6,
    tokenTicker: "tok",
    userKeypair,
    logContext: "unjoin test",
  };

  const setup = (solBalances: number[], tokenBalance: number, swapped = true) => {
    const getBalance = vi.fn(
      async (_id: bigint, _options?: { forceFresh?: boolean }) => solBalances.shift() ?? 0,
    );
    const getTokenBalance = vi.fn(
      async (_id: bigint, _mint: string, _options?: { createIfMissing?: boolean }) => tokenBalance,
    );
    const clearCachedWalletData = vi.fn((_id: bigint) => undefined);
    const gm = makeTestGameManager({
      wallet: { ...formatters, getBalance, getTokenBalance, clearCachedWalletData },
    });
    gm["feeBudget"] = fake<GameManager["feeBudget"]>({
      getGameSafetyBufferLamports: async () => 1_000,
    });
    const swap = vi.fn(async (_request: Record<string, unknown>) => ({ swapped }));
    gm["swapManager"] = fake<GameManager["swapManager"]>({ performJustInTimeSolSwap: swap });
    return { gm, getBalance, getTokenBalance, clearCachedWalletData, swap };
  };

  test("a swap uses the whole token balance and reads SOL fresh after it", async () => {
    const t = setup([10, 1_000], 500.7);

    expect(await t.gm["ensureUnjoinFeePayerBalance"](base)).toEqual({ success: true });

    expect(t.getTokenBalance).toHaveBeenCalledWith(42n, "MintX", { createIfMissing: false });
    expect(t.swap).toHaveBeenCalledWith({
      userKeypair,
      tokenMint: "MintX",
      tokenDecimals: 6,
      availableTokenAmountRaw: 500,
      desiredLamports: 1_000,
      tokenTicker: "tok",
      logContext: "unjoin test",
    });
    expect(t.clearCachedWalletData).toHaveBeenCalledWith(42n);
    expect(t.getBalance.mock.calls).toEqual([[42n], [42n, { forceFresh: true }]]);
  });

  test("a swap that leaves too little SOL says why", async () => {
    const t = setup([10, 999], 500);

    const result = await t.gm["ensureUnjoinFeePayerBalance"](base);

    expect(result.success).toBe(false);
    const reason = result.success ? "" : result.reason;
    expect(reason).toContain(
      "Just-in-time swap did not leave enough SOL for the rent and fee reserve",
    );
    expect(reason).toContain("Add more SOL to continue.");
  });

  test("a thrown null reads as an unknown error", async () => {
    const t = setup([], 0);
    t.gm["feeBudget"] = fake<GameManager["feeBudget"]>({
      getGameSafetyBufferLamports: async () => {
        throw null;
      },
    });

    expect(await t.gm["ensureUnjoinFeePayerBalance"](base)).toEqual({
      success: false,
      reason: "unknown error",
    });
  });
});

describe("getUsernameFromTelegramId", () => {
  const ctx = (getChatMember: (chatId: number, userId: number) => Promise<unknown>) =>
    fake<Context>({ chat: { id: -100 }, api: { getChatMember } });

  test("an id that is not a number warns with the id it got", async () => {
    const gm = makeTestGameManager({ db: {} });

    expect(
      await gm.getUsernameFromTelegramId(
        ctx(async () => ({})),
        " 12a ",
      ),
    ).toBeNull();

    expect(warnSpy).toHaveBeenCalledWith(
      "Error getting username for Telegram ID  12a :",
      expect.objectContaining({ message: "Invalid Telegram ID:  12a " }),
    );
  });

  test("an offline lookup caches the stored name, so a later lookup does not ask Telegram", async () => {
    const gm = makeTestGameManager({
      db: {
        getPlayerDisplayName: () => "Stored Name",
        saveUsernameMapping: () => undefined,
      },
    });
    const getChatMember = vi.fn(async () => ({ user: { username: "fresh" } }));

    expect(
      await gm.getUsernameFromTelegramId(ctx(getChatMember), "7", { allowNetworkLookup: false }),
    ).toBe("Stored Name");
    expect(await gm.getUsernameFromTelegramId(ctx(getChatMember), "7")).toBe("Stored Name");

    expect(getChatMember).not.toHaveBeenCalled();
  });
});

describe("getPrizeDisplay inputs", () => {
  const setup = (stored: Record<string, unknown> | null) => {
    const gm = makeTestGameManager({ db: { getGame: () => stored } });
    const resolve = vi.fn(async (_pda: unknown, _ticker: string, _mint: string | undefined) => ({
      formatBalance: (value: number | bigint | string) => `${value}`,
      decimals: 6,
      tokenMint: "MintX",
      isSol: false,
    }));
    gm["resolveTokenFormattingInfo"] = resolve;
    const usd = vi.fn(
      async (
        _amount: number,
        _decimals: number,
        _mint: string,
        _isSol: boolean,
        _hint: unknown,
        _key: string,
      ) => null,
    );
    gm["getUsdApproximation"] = usd;
    return { gm, resolve, usd };
  };

  test("a stored SOL game without a ticker shows SOL", async () => {
    const t = setup({ token_ticker: null, token_mint: "SOL" });

    const display = await t.gm.getPrizeDisplay(GAME_ADDRESS, 5);

    expect(display?.tokenTicker).toBe("SOL");
    expect(t.resolve.mock.calls[0]?.[1]).toBe("SOL");
  });

  test("a stored token game without a ticker has no ticker", async () => {
    const t = setup({ token_ticker: null, token_mint: "MintX" });

    const display = await t.gm.getPrizeDisplay(GAME_ADDRESS, 5);

    expect(display?.tokenTicker).toBe("");
    expect(t.resolve.mock.calls[0]?.[1]).toBe("");
  });

  test("a cached price lookup is the price hint", async () => {
    const t = setup(null);
    const lookup: CachedPriceLookup = { price: 2, identifier: "MintX", resolvedAt: 1 };
    t.gm["gamePriceCache"].setWithTTL(GAME_ADDRESS, lookup);

    await t.gm.getPrizeDisplay(GAME_ADDRESS, 5, "TOK", "MintX");

    expect(t.usd.mock.calls[0]?.[4]).toBe(lookup);
  });
});
