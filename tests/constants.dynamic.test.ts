import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  MIN_SOL_FOR_TX,
  MIN_SOL_BALANCE_FOR_GAMES_LAMPORTS,
  JIT_SWAP_FEE_BUFFER_LAMPORTS,
  applyDynamicFeeBudgets,
  LAMPORTS_PER_SOL,
  GAME_EXPIRATION_BUFFER_TIME,
  applyOracleBufferTime,
  parsePositiveDuration,
  parsePositiveInteger,
  parseNonNegativeFloat,
  getStartVideoId,
  getCoinflipVideoId,
  getGiveawayVideoId,
  parseEnableFeeSweeperFlag,
  JUPITER_PRICE_URL,
  TOKENS_LIST,
  DEFAULT_TOKEN_MINT,
  DEFAULT_TOKEN_TICKER,
} from "../src/utils/constants";
import { FeeBudgetManager } from "../src/utils/fee-budget";
import { refreshDynamicFeeBudgets } from "../src/utils/fee-budget-refresh";

const originalMinSolForTx = MIN_SOL_FOR_TX;
const originalGameBuffer = MIN_SOL_BALANCE_FOR_GAMES_LAMPORTS;
const originalJitBuffer = JIT_SWAP_FEE_BUFFER_LAMPORTS;
const originalOracleBuffer = GAME_EXPIRATION_BUFFER_TIME;

afterEach(() => {
  applyDynamicFeeBudgets({
    singleTransactionLamports: Math.round(originalMinSolForTx * LAMPORTS_PER_SOL),
    gameSafetyBufferLamports: originalGameBuffer,
    jitSwapBufferLamports: originalJitBuffer,
  });
  applyOracleBufferTime(originalOracleBuffer);
});

describe("constants at start", () => {
  test("the minimum SOL for a transaction is the default fee of one transaction", () => {
    expect(originalMinSolForTx).toBe(
      FeeBudgetManager.getDefaultSingleTransactionLamports() / 1_000_000_000,
    );
    expect(originalMinSolForTx).toBeLessThan(1);
  });

  test("prices come from the Jupiter price API", () => {
    expect(JUPITER_PRICE_URL).toBe("https://api.jup.ag/price/v3");
  });

  test("the token list has the default token once", () => {
    const defaults = TOKENS_LIST.filter((token) => token.mint === DEFAULT_TOKEN_MINT);

    expect(defaults).toEqual([{ mint: DEFAULT_TOKEN_MINT, ticker: DEFAULT_TOKEN_TICKER }]);
  });
});

describe("dynamic constants", () => {
  test("refreshes all three fee limits from the same provider snapshot", async () => {
    const snapshot = await refreshDynamicFeeBudgets({
      getSingleTransactionLamports: async () => 2_000_000,
      getGameSafetyBufferLamports: async () => 600_000,
      getJitSwapFeeBufferLamports: async () => 300_000,
    });

    expect(snapshot).toEqual({
      singleTransactionLamports: 2_000_000,
      gameSafetyBufferLamports: 600_000,
      jitSwapBufferLamports: 300_000,
    });
    expect(MIN_SOL_FOR_TX).toBe(0.002);
    expect(MIN_SOL_BALANCE_FOR_GAMES_LAMPORTS).toBe(600_000);
    expect(JIT_SWAP_FEE_BUFFER_LAMPORTS).toBe(300_000);
  });
  test("applyDynamicFeeBudgets ignores non-positive updates", () => {
    applyDynamicFeeBudgets({
      singleTransactionLamports: -10,
      gameSafetyBufferLamports: 0,
      jitSwapBufferLamports: NaN,
    });

    expect(MIN_SOL_FOR_TX).toBeCloseTo(originalMinSolForTx, 8);
    expect(MIN_SOL_BALANCE_FOR_GAMES_LAMPORTS).toBe(originalGameBuffer);
    expect(JIT_SWAP_FEE_BUFFER_LAMPORTS).toBe(originalJitBuffer);
  });

  test.each([0, -1, NaN, Infinity, undefined])(
    "keeps active fee limits when the provider returns %p",
    (invalid) => {
      applyDynamicFeeBudgets({
        singleTransactionLamports: 1_000_000,
        gameSafetyBufferLamports: 2_000_000,
        jitSwapBufferLamports: 3_000_000,
      });
      applyDynamicFeeBudgets({
        singleTransactionLamports: invalid,
        gameSafetyBufferLamports: invalid,
        jitSwapBufferLamports: invalid,
      });
      expect(MIN_SOL_FOR_TX).toBe(0.001);
      expect(MIN_SOL_BALANCE_FOR_GAMES_LAMPORTS).toBe(2_000_000);
      expect(JIT_SWAP_FEE_BUFFER_LAMPORTS).toBe(3_000_000);
    },
  );

  test("applyDynamicFeeBudgets updates globals when valid", () => {
    applyDynamicFeeBudgets({
      singleTransactionLamports: 2_500_000,
      gameSafetyBufferLamports: 999_000,
      jitSwapBufferLamports: 444_000,
    });

    expect(MIN_SOL_FOR_TX).toBeCloseTo(2_500_000 / LAMPORTS_PER_SOL, 8);
    expect(MIN_SOL_BALANCE_FOR_GAMES_LAMPORTS).toBe(999_000);
    expect(JIT_SWAP_FEE_BUFFER_LAMPORTS).toBe(444_000);
  });

  test("applyOracleBufferTime updates expiration buffer", () => {
    const updated = applyOracleBufferTime(600);
    expect(updated).toBe(600);
    expect(GAME_EXPIRATION_BUFFER_TIME).toBe(600);
  });

  test("applyOracleBufferTime ignores invalid input", () => {
    const before = GAME_EXPIRATION_BUFFER_TIME;
    const result = applyOracleBufferTime(Number.NaN);
    expect(result).toBe(before);
    expect(GAME_EXPIRATION_BUFFER_TIME).toBe(before);

    const negativeResult = applyOracleBufferTime(-120);
    expect(negativeResult).toBe(0);
    expect(GAME_EXPIRATION_BUFFER_TIME).toBe(0);
  });

  test("rounding to the same buffer is silent, and only a negative value is clamped", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(applyOracleBufferTime(0)).toBe(0);
      expect(applyOracleBufferTime(1.5)).toBe(2);
      expect(applyOracleBufferTime(2.2)).toBe(2);
      expect(GAME_EXPIRATION_BUFFER_TIME).toBe(2);
      expect(warn).not.toHaveBeenCalled();
      expect(applyOracleBufferTime(-0.1)).toBe(0);
      expect(warn.mock.calls).toEqual([
        ["[Config] Oracle buffer time must be >= 0. Received -0.1, clamping to 0."],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  test("parsePositiveDuration falls back for invalid env values", () => {
    const key = "TEST_PARSE_POSITIVE_DURATION";
    try {
      delete process.env[key];
      expect(parsePositiveDuration(key, 60_000)).toBe(60_000);

      process.env[key] = "-50";
      expect(parsePositiveDuration(key, 60_000)).toBe(60_000);

      process.env[key] = "not-a-number";
      expect(parsePositiveDuration(key, 60_000)).toBe(60_000);

      process.env[key] = "1500";
      expect(parsePositiveDuration(key, 60_000)).toBe(1500);
    } finally {
      delete process.env[key];
    }
  });
});

describe("environment number parsers", () => {
  const key = "TEST_CONSTANTS_PARSER";
  const withEnv = (value: string | undefined, run: () => void) => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
      run();
    } finally {
      delete process.env[key];
      warn.mockRestore();
    }
  };

  test("parsePositiveInteger uses the fallback when unset or not numeric", () => {
    withEnv(undefined, () => expect(parsePositiveInteger(key, 6)).toBe(6));
    withEnv("abc", () => expect(parsePositiveInteger(key, 6)).toBe(6));
    withEnv("Infinity", () => expect(parsePositiveInteger(key, 6)).toBe(6));
  });

  test("parsePositiveInteger floors valid values", () => {
    withEnv("7.9", () => expect(parsePositiveInteger(key, 6)).toBe(7));
    withEnv("1", () => expect(parsePositiveInteger(key, 6)).toBe(1));
  });

  test("a fraction below one cannot turn a positive integer limit off", () => {
    withEnv("0.7", () => expect(parsePositiveInteger(key, 6)).toBe(6));
  });

  test("parsePositiveInteger clamps non-positive values to a positive integer fallback", () => {
    withEnv("0", () => expect(parsePositiveInteger(key, 6)).toBe(6));
    withEnv("-3", () => expect(parsePositiveInteger(key, 2.7)).toBe(2));
    withEnv("-3", () => expect(parsePositiveInteger(key, 0)).toBe(1));
  });

  test("parseNonNegativeFloat accepts zero and fractions", () => {
    withEnv("0", () => expect(parseNonNegativeFloat(key, 0.2)).toBe(0));
    withEnv("0.35", () => expect(parseNonNegativeFloat(key, 0.2)).toBe(0.35));
  });

  test("parseNonNegativeFloat falls back or clamps invalid values", () => {
    withEnv(undefined, () => expect(parseNonNegativeFloat(key, 0.2)).toBe(0.2));
    withEnv("nope", () => expect(parseNonNegativeFloat(key, 0.2)).toBe(0.2));
    withEnv("-0.1", () => expect(parseNonNegativeFloat(key, 0.2)).toBe(0));
  });

  test("parsers warn about the rejected value", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    process.env[key] = "-1";
    try {
      parseNonNegativeFloat(key, 1);
      expect(warn.mock.calls[0]?.[0]).toBe(
        `[Config] ${key} must be >= 0. Received -1, clamping to 0.`,
      );
      expect(parsePositiveInteger(key, 2.7)).toBe(2);
      expect(warn.mock.calls[1]?.[0]).toBe(
        `[Config] ${key} must be > 0. Received -1, clamping to 2.`,
      );
    } finally {
      delete process.env[key];
      warn.mockRestore();
    }
  });

  test("each parser names the key, the bad value and the value it uses", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      process.env[key] = "abc";
      expect(parsePositiveDuration(key, 6)).toBe(6);
      expect(parsePositiveInteger(key, 7)).toBe(7);
      expect(parseNonNegativeFloat(key, 0.5)).toBe(0.5);
      process.env[key] = "0";
      expect(parsePositiveDuration(key, 6)).toBe(6);
      expect(parsePositiveDuration(key, 0.5)).toBe(1);
      expect(warn.mock.calls).toEqual([
        [`[Config] ${key} must be a positive number. Received 'abc', using fallback 6.`],
        [`[Config] ${key} must be a positive integer. Received 'abc', using fallback 7.`],
        [`[Config] ${key} must be a non-negative number. Received 'abc', using fallback 0.5.`],
        [`[Config] ${key} must be > 0. Received 0, clamping to 6.`],
        [`[Config] ${key} must be > 0. Received 0, clamping to 1.`],
      ]);
    } finally {
      delete process.env[key];
      warn.mockRestore();
    }
  });

  test("zero is a valid non-negative number, without a warning", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      process.env[key] = "0";
      expect(parseNonNegativeFloat(key, 0.5)).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      delete process.env[key];
      warn.mockRestore();
    }
  });

  test("an oracle buffer that is not a number is refused with a warning", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      applyOracleBufferTime(90);
      expect(applyOracleBufferTime(Number.POSITIVE_INFINITY)).toBe(90);
      expect(warn.mock.calls).toEqual([
        [
          "[Config] Oracle buffer time must be a finite number. Received 'Infinity'. Keeping current value 90.",
        ],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  test("does not warn when an environment override was not supplied", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      delete process.env[key];
      expect(parsePositiveDuration(key, 6)).toBe(6);
      expect(parsePositiveInteger(key, 7)).toBe(7);
      expect(parseNonNegativeFloat(key, 0.5)).toBe(0.5);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

test.each<[string | undefined, boolean]>([
  [undefined, true],
  [" TRUE ", true],
  ["1", true],
  ["1 ", true],
  ["FALSE", false],
  ["0", false],
  ["", false],
  ["yes", false],
])("fee sweeper flag %p enables it: %p", (input, expected) => {
  expect(parseEnableFeeSweeperFlag(input)).toBe(expected);
});

test("reads the supported runtime keys and pins the timing and fee defaults", async () => {
  const settings = [
    ["FEE_SWEEP_INTERVAL_MS", 12345, 3_600_000],
    ["FEE_SWEEP_SOL_USD_THRESHOLD", 18, 15],
    ["FEE_SWEEP_SOL_PRICE_MAX_AGE_MS", 19000, 60_000],
    ["FEE_SWEEP_SOL_PRICE_MAX_DRIFT_RATIO", 0.12, 0.2],
    ["TELEGRAM_USERNAME_CACHE_TTL_MS", 11000, 300_000],
    ["TOKEN_DISCOVERY_COOLDOWN_MS", 12000, 120_000],
    ["WALLET_RPC_CACHE_TTL_MS", 13000, 20_000],
    ["TOKEN_MINT_NOT_FOUND_LOG_COOLDOWN_MS", 14000, 300_000],
    ["USER_WALLET_RPC_WINDOW_MS", 15000, 30_000],
    ["USER_WALLET_RPC_MAX_CALLS", 4, 6],
    ["MAX_ACTIVE_GAMES_PER_CREATOR", 5, 20],
    ["GAME_CREATION_RATE_LIMIT_WINDOW_MS", 16000, 60_000],
    ["MAX_GAMES_PER_CREATOR_WINDOW", 8, 10],
    ["GAME_MESSAGE_UPDATE_DEBOUNCE_MS", 17000, 5000],
    ["JUPITER_MIN_SOL_BALANCE_LAMPORTS", 11111, 10_000_000],
    ["JUPITER_GASLESS_MIN_TRADE_USD", 13, 10],
    ["USER_SOL_MAX_BUFFER_LAMPORTS", 12222, 500_000],
    ["PRICES_CACHE_TTL_MS", 18000, 60_000],
    ["PRICES_TIMEOUT_MS", 19000, 3000],
  ] as const;
  const original = settings.map(([name]) => [name, process.env[name]] as const);
  const modulePath = "../src/utils/constants.ts";
  try {
    for (const [name] of settings) Reflect.deleteProperty(process.env, name);
    const defaults: typeof import("../src/utils/constants") = await import(
      `${modulePath}?route-defaults`
    );
    for (const [name, , expected] of settings) expect(defaults[name]).toBe(expected);
    expect(defaults.BLOCKHASH_CACHE_DURATION).toBe(10_000);
    expect(defaults.TOKEN_MANAGER_KNOWN_CACHE_TTL_MS).toBe(60_000);
    expect(defaults.INPUT_TIMEOUT_HINT).toContain("15 minutes");

    for (const [name, override] of settings) process.env[name] = String(override);
    const configured: typeof import("../src/utils/constants") = await import(
      `${modulePath}?route-overrides`
    );
    for (const [name, expected] of settings) expect(configured[name]).toBe(expected);
  } finally {
    for (const [name, value] of original) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  }
});

test("reads the price API address from its environment key", async () => {
  const original = process.env["JUPITER_PRICE_URL"];
  const modulePath = "../src/utils/constants.ts";
  try {
    process.env["JUPITER_PRICE_URL"] = "https://prices.test/v9";
    const configured: typeof import("../src/utils/constants") = await import(
      `${modulePath}?price-url`
    );
    expect(configured.JUPITER_PRICE_URL).toBe("https://prices.test/v9");
  } finally {
    if (original === undefined) Reflect.deleteProperty(process.env, "JUPITER_PRICE_URL");
    else process.env["JUPITER_PRICE_URL"] = original;
  }
});

test("reads the Bot API server from its environment key, with the official server as default", async () => {
  const original = process.env["TELEGRAM_API_ROOT"];
  const modulePath = "../src/utils/constants.ts";
  try {
    Reflect.deleteProperty(process.env, "TELEGRAM_API_ROOT");
    const defaults: typeof import("../src/utils/constants") = await import(
      `${modulePath}?api-root-default`
    );
    expect(defaults.TELEGRAM_API_ROOT).toBe("https://api.telegram.org");
    expect(defaults.OFFICIAL_TELEGRAM_API_ROOT).toBe("https://api.telegram.org");

    process.env["TELEGRAM_API_ROOT"] = "http://localhost:8081";
    const configured: typeof import("../src/utils/constants") = await import(
      `${modulePath}?api-root-local`
    );
    expect(configured.TELEGRAM_API_ROOT).toBe("http://localhost:8081");
  } finally {
    if (original === undefined) Reflect.deleteProperty(process.env, "TELEGRAM_API_ROOT");
    else process.env["TELEGRAM_API_ROOT"] = original;
  }
});

test("media ids are Telegram file ids", () => {
  for (const id of [getStartVideoId(), getCoinflipVideoId(), getGiveawayVideoId()]) {
    expect(id).toMatch(/^[A-Za-z0-9_-]{20,}$/);
  }
});
