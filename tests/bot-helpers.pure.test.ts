import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { TimbaProgram } from "../src/utils/timba-program";
import { fake } from "./helpers/fakes";
import { botModule, restoreStubs, stub, useBotHarness, wallet } from "./helpers/bot-harness";
import * as feeBudgetRefresh from "../src/utils/fee-budget-refresh";

useBotHarness();

let warnSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  restoreStubs();
  warnSpy.mockRestore();
});

describe("getCachedTokenMetadata", () => {
  test("requires a mint", async () => {
    await expect(botModule.__test_getCachedTokenMetadata("  ")).rejects.toThrow(
      "token mint is required",
    );
  });

  test("rejects metadata without decimals", async () => {
    stub(wallet, "getTokenMetadata", async () => ({ symbol: "ODD" }));

    await expect(
      botModule.__test_getCachedTokenMetadata("NoDecimalsMint1111111111111111111111111111"),
    ).rejects.toThrow("Token metadata missing decimals");
  });
});

describe("refreshSolFeeBuffer", () => {
  test("adopts the refreshed single-transaction budget", async () => {
    const saved = botModule.__test_getSolFeeBufferLamports();
    const refresh = spyOn(feeBudgetRefresh, "refreshDynamicFeeBudgets").mockResolvedValue(
      fake<feeBudgetRefresh.DynamicFeeBudgetSnapshot>({ singleTransactionLamports: 123_456 }),
    );
    try {
      await botModule.__test_refreshSolFeeBuffer();
      expect(botModule.__test_getSolFeeBufferLamports()).toBe(123_456);
    } finally {
      refresh.mockRestore();
      botModule.__test_setSolFeeBufferLamports(saved);
    }
  });

  test("keeps the cached budget when the refresh fails", async () => {
    const saved = botModule.__test_getSolFeeBufferLamports();
    const refresh = spyOn(feeBudgetRefresh, "refreshDynamicFeeBudgets").mockRejectedValue(
      new Error("rpc down"),
    );
    try {
      await botModule.__test_refreshSolFeeBuffer();

      expect(botModule.__test_getSolFeeBufferLamports()).toBe(saved);
      expect(warnSpy).toHaveBeenCalledWith(
        "Failed to refresh dynamic fee budgets during startup:",
        expect.any(Error),
      );
    } finally {
      refresh.mockRestore();
    }
  });
});

describe("clampSolFeeBufferLamports", () => {
  test("no buffer is kept for zero, negative or non-finite requests", () => {
    expect(botModule.__test_clampSolFeeBufferLamports(1_000_000, 0)).toBe(0);
    expect(botModule.__test_clampSolFeeBufferLamports(1_000_000, -5)).toBe(0);
    expect(botModule.__test_clampSolFeeBufferLamports(1_000_000, Number.NaN)).toBe(0);
  });
});

describe("parseOracleNumeric", () => {
  const parse = botModule.__test_parseOracleNumeric;

  test("rejects non-finite and unsafe numbers", () => {
    expect(parse(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parse(2 ** 60)).toBeNull();
    expect(parse(-(2 ** 60))).toBeNull();
    expect(parse(42)).toBe(42);
  });

  test("converts BN-like values within the safe range", () => {
    expect(parse({ toNumber: () => 7 })).toBe(7);
    expect(parse({ toNumber: () => Number.NaN })).toBeNull();
    expect(parse({ toNumber: () => 2 ** 60 })).toBeNull();
    expect(parse({ toNumber: () => -(2 ** 60) })).toBeNull();
  });

  test("a BN-like value that cannot convert is logged and ignored", () => {
    const tooBig = {
      toNumber: () => {
        throw new Error("Number can only safely store up to 53 bits");
      },
    };

    expect(parse(tooBig)).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      "Failed to convert oracle numeric value:",
      expect.any(Error),
    );
  });

  test("NaN is not a number the oracle can use", () => {
    expect(parse(Number.NaN)).toBeNull();
  });

  test("the safe integer limits are kept, and one past them is not", () => {
    const max = Number.MAX_SAFE_INTEGER;
    const min = Number.MIN_SAFE_INTEGER;
    expect(parse(max)).toBe(max);
    expect(parse(min)).toBe(min);
    expect(parse(BigInt(max))).toBe(max);
    expect(parse(BigInt(min))).toBe(min);
    expect(parse(BigInt(max) + 1n)).toBeNull();
    expect(parse(BigInt(min) - 1n)).toBeNull();
    expect(parse({ toNumber: () => max })).toBe(max);
    expect(parse({ toNumber: () => min })).toBe(min);
  });

  test("other values are not numbers, and nothing is logged", () => {
    expect(parse("5")).toBeNull();
    expect(parse(null)).toBeNull();
    expect(parse(undefined)).toBeNull();
    expect(parse({ toNumber: 5 })).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe("the oracle player limit", () => {
  const oracleWith = async (maxTickets: unknown) => {
    const { Keypair } = await import("#solana");
    botModule.__test_setProgram(
      fake<TimbaProgram>({
        programId: (await Keypair.generate()).publicKey,
        account: {
          oracle: {
            fetch: async () => ({
              maxTickets,
              oracleBufferTime: 60,
              operator: (await Keypair.generate()).publicKey,
            }),
          },
        },
      }),
    );
    await botModule.__test_checkOracleStatus();
  };

  afterEach(async () => {
    await oracleWith(100);
    botModule.__test_resetProgram();
  });

  test("a positive limit from the oracle is used", async () => {
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      await oracleWith(50);
      expect(botModule.__test_getOracleMaxPlayers()).toBe(50);

      await oracleWith(0);
      expect(botModule.__test_getOracleMaxPlayers()).toBe(50);

      await oracleWith(-3);
      expect(botModule.__test_getOracleMaxPlayers()).toBe(50);
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe("formatUsdThresholdLabel", () => {
  const format = botModule.__test_formatUsdThresholdLabel;

  test("shows cents only for small fractional thresholds", () => {
    expect(format(2.5)).toBe("$2.50");
    expect(format(10)).toBe("$10");
    expect(format(1_234.56)).toBe("$1,235");
  });

  test("non-positive or invalid thresholds show $0", () => {
    expect(format(0)).toBe("$0");
    expect(format(-3)).toBe("$0");
    expect(format(-0.5)).toBe("$0");
    expect(format(Number.NaN)).toBe("$0");
    expect(format(Number.POSITIVE_INFINITY)).toBe("$0");
  });

  test("shows cents below one thousand dollars only", () => {
    expect(format(0.5)).toBe("$0.50");
    expect(format(999.4)).toBe("$999.40");
    expect(format(1_000)).toBe("$1,000");
    expect(format(1_000.4)).toBe("$1,000");
  });
});

describe("resolveFormattedBalance", () => {
  const resolve = botModule.__test_resolveFormattedBalance;
  const tokens = [{ mint: "BonkMint", ticker: "BONK", balance: 1_500_000, decimals: 5 }];

  test("SOL uses the lamport balance", () => {
    expect(resolve("SOL", 2_500_000_000, tokens)).toEqual({
      decimalBalance: 2.5,
      formattedBalance: "2.5",
    });
  });

  test("tokens are found by mint or ticker", () => {
    expect(resolve("BonkMint", 0, tokens).decimalBalance).toBe(15);
    expect(resolve("BONK", 0, tokens)).toEqual({ decimalBalance: 15, formattedBalance: "15" });
  });

  test("unknown tokens have a zero balance", () => {
    expect(resolve("WIF", 0, tokens)).toEqual({ decimalBalance: 0, formattedBalance: "0" });
  });
});

describe("formatSlippagePercent", () => {
  const format = botModule.__test_formatSlippagePercent;

  test("uses more precision for smaller slippage", () => {
    expect(format(1.25)).toBe("1.3%");
    expect(format(0.5)).toBe("0.5%");
    expect(format(0.05)).toBe("0.05%");
    expect(format(0.005)).toBe("0.005%");
  });

  test("zero and invalid values show 0%", () => {
    expect(format(0)).toBe("0%");
    expect(format(Number.NaN)).toBe("0%");
  });
});

describe("active game list labels", () => {
  const label = (text: string, current?: number, max?: number, index?: number) =>
    botModule.__test_extractCondensedGameLabel(text, current, max, index);
  /** The join row that the list shows under the game's title. */
  const joinRow = (messageText: string) =>
    botModule.__test_buildActiveGamesKeyboard([
      {
        messageText,
        gameAddress: "Game1",
        keyboard: [
          [
            { text: "🎮 Join", callback_data: "join_Game1" },
            { text: "🔄 Refresh", callback_data: "refresh_Game1" },
          ],
        ],
      },
    ])[1];

  test("the title comes from the first line with text", () => {
    expect(label("  \n<b>🪙 Coinflip</b> 🔎 • 1 SOL ($150)\nmore", 1, 2, 3)).toBe(
      "3. 🪙 Coinflip (1/2) • SOL",
    );
  });

  test("a message without text is a game with no limit", () => {
    expect(label("")).toBe("Game (0/∞)");
    expect(label(" \n ")).toBe("Game (0/∞)");
  });

  test("only a positive player limit is shown", () => {
    expect(label("Giveaway", 4)).toBe("Giveaway (4/∞)");
    expect(label("Giveaway", 4, 0)).toBe("Giveaway (4/∞)");
    expect(label("Giveaway", -2, 5.7)).toBe("Giveaway (0/5)");
  });

  test("a label of exactly 60 characters is not shortened", () => {
    expect(label("A".repeat(54))).toBe(`${"A".repeat(54)} (0/∞)`);
    expect(label("A".repeat(55))).toBe(`${"A".repeat(55)} (0/`.slice(0, 59) + "…");
  });

  test("the ticker is the last word before a USD value at the end", () => {
    expect(label("Coinflip • (x) 1 SOL ($150)")).toBe("Coinflip (0/∞) • SOL");
    expect(label("Coinflip • 1 SOL ($150)")).toBe("Coinflip (0/∞) • SOL");
    expect(label("Coinflip • ($150)")).toBe("Coinflip (0/∞)");
  });

  test("the join button shows the amount without the ticker", () => {
    expect(joinRow("Coinflip • 1 SOL ($150)")).toEqual([
      { text: "🎮 Join • 1 ($150)", callback_data: "join_Game1" },
    ]);
    expect(joinRow("Coinflip • 5 $WIF")?.[0]?.text).toBe("🎮 Join • 5");
    expect(joinRow("Coinflip • 10   ($1) BONK")?.[0]?.text).toBe("🎮 Join • 10 ($1)");
    expect(joinRow("Coinflip • ($150)")?.[0]?.text).toBe("🎮 Join • ($150)");
    expect(joinRow("Coinflip")?.[0]?.text).toBe("🎮 Join");
    // Only the first ticker goes, and the space it leaves at the start is trimmed.
    expect(joinRow("Coinflip • WIF 5 WIF")?.[0]?.text).toBe("🎮 Join • 5 WIF");
  });

  test("a bracket left after the tags are removed is removed too", () => {
    // The tag pattern needs a closing bracket, so an unclosed tag stays after it.
    expect(label("<b>🎲 Dice</b> <script • 1 SOL ($150)")).toBe("🎲 Dice script (0/∞) • SOL");
    expect(label("<scr<script>ipt> • 1 SOL")).toBe("ipt (0/∞) • SOL");
    expect(joinRow("Dice • 1 <script SOL")?.[0]?.text).toBe("🎮 Join • 1 script");
  });
});
