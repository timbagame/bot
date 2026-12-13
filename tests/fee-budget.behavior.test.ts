import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { address, blockhash, lamports, type MicroLamports } from "@solana/kit";
import { Connection, SystemProgram } from "#solana";
import { FeeBudgetManager, loadFeeBudgetConfigFromEnv } from "../src/utils/fee-budget";

const env = {
  FEE_CACHE_TTL_MS: "12",
  FEE_FALLBACK_SINGLE_TX_LAMPORTS: "11",
  FEE_SINGLE_TX_MULTIPLIER: "2.5",
  FEE_SINGLE_TX_EXTRA_LAMPORTS: "8",
  FEE_WRAP_BUFFER_MULTIPLIER: "1.25",
  FEE_WRAP_BUFFER_EXTRA_LAMPORTS: "9",
  FEE_WRAP_BUFFER_MIN_LAMPORTS: "19",
  FEE_JIT_BUFFER_MULTIPLIER: "1.5",
  FEE_JIT_BUFFER_EXTRA_LAMPORTS: "13",
  FEE_JIT_BUFFER_MIN_LAMPORTS: "23",
  FEE_GAME_BUFFER_MULTIPLIER: "2.5",
  FEE_GAME_BUFFER_EXTRA_LAMPORTS: "17",
  FEE_GAME_BUFFER_MIN_LAMPORTS: "31",
  FEE_COMPUTE_UNIT_LIMIT: "7500",
};

const hash = blockhash("11111111111111111111111111111111");
const connectionFor = (price = 1_250n, samples: bigint[] = []) => {
  const connection = new Connection("http://localhost:8899");
  const getLatest = spyOn(connection, "getLatestBlockhash").mockResolvedValue({
    blockhash: hash,
    lastValidBlockHeight: 90n,
  });
  const getFee = spyOn(connection, "getFeeForMessage").mockResolvedValue({
    context: { slot: 71n },
    value: lamports(price),
  });
  const getSamples = spyOn(connection, "getRecentPrioritizationFees").mockResolvedValue(
    samples.map((prioritizationFee, index) => ({
      slot: BigInt(index + 1),
      prioritizationFee: prioritizationFee as MicroLamports,
    })),
  );
  return { connection, getLatest, getFee, getSamples };
};

let originalEnv: string | undefined;
beforeEach(() => {
  originalEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
});

afterEach(() => {
  if (originalEnv === undefined) Reflect.deleteProperty(process.env, "NODE_ENV");
  else process.env.NODE_ENV = originalEnv;
});

test("reads each fee setting from its own supported environment variable", () => {
  expect(loadFeeBudgetConfigFromEnv(env)).toEqual({
    cacheTtlMs: 12,
    fallbackSingleTxLamports: 11,
    singleTxMultiplier: 2.5,
    singleTxExtraLamports: 8,
    wrapBufferMultiplier: 1.25,
    wrapBufferExtraLamports: 9,
    wrapBufferMinLamports: 19,
    jitBufferMultiplier: 1.5,
    jitBufferExtraLamports: 13,
    jitBufferMinLamports: 23,
    gameBufferMultiplier: 2.5,
    gameBufferExtraLamports: 17,
    gameBufferMinLamports: 31,
    computeUnitLimit: 7500,
  });
});

test("a usable value is taken without a warning", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(loadFeeBudgetConfigFromEnv({ FEE_CACHE_TTL_MS: "1" }).cacheTtlMs).toBe(1);
    expect(
      loadFeeBudgetConfigFromEnv({ FEE_SINGLE_TX_EXTRA_LAMPORTS: "0" }).singleTxExtraLamports,
    ).toBe(0);
    expect(loadFeeBudgetConfigFromEnv({ FEE_SINGLE_TX_MULTIPLIER: " " }).singleTxMultiplier).toBe(
      2,
    );
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("each bad value is replaced and named in a warning", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(
      loadFeeBudgetConfigFromEnv({ FEE_GAME_BUFFER_MULTIPLIER: "oops" }).gameBufferMultiplier,
    ).toBe(3);
    expect(
      loadFeeBudgetConfigFromEnv({ FEE_JIT_BUFFER_EXTRA_LAMPORTS: "-1" }).jitBufferExtraLamports,
    ).toBe(120_000);
    expect(loadFeeBudgetConfigFromEnv({ FEE_CACHE_TTL_MS: "0" }).cacheTtlMs).toBe(1);
    expect(warn.mock.calls).toEqual([
      ["[FeeBudget] FEE_GAME_BUFFER_MULTIPLIER must be numeric. Received 'oops', using 3."],
      ["[FeeBudget] FEE_JIT_BUFFER_EXTRA_LAMPORTS cannot be negative. Received -1, using 120000."],
      ["[FeeBudget] FEE_CACHE_TTL_MS must be >= 1. Received 0, clamping to 1."],
    ]);
  } finally {
    warn.mockRestore();
  }
});

test.each(["", " \t\n "])("treats blank fee overrides %j as unset, not zero", (empty) => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const overrides = Object.fromEntries(Object.keys(env).map((key) => [key, empty]));
    expect(loadFeeBudgetConfigFromEnv(overrides)).toEqual(loadFeeBudgetConfigFromEnv({}));
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("keeps explicit zero and surrounding whitespace on valid fee overrides", () => {
  const config = loadFeeBudgetConfigFromEnv({
    FEE_CACHE_TTL_MS: "  100  ",
    FEE_SINGLE_TX_EXTRA_LAMPORTS: " 0 ",
    FEE_GAME_BUFFER_MULTIPLIER: " 1.5 ",
  });
  expect(config.cacheTtlMs).toBe(100);
  expect(config.singleTxExtraLamports).toBe(0);
  expect(config.gameBufferMultiplier).toBe(1.5);
});

test("uses the configured default buffer formulas before any RPC calls", async () => {
  const keys = Object.keys(env) as Array<keyof typeof env>;
  const original = keys.map((key) => [key, process.env[key]] as const);
  const { connection, getLatest, getFee, getSamples } = connectionFor();
  try {
    for (const key of keys) process.env[key] = env[key];
    process.env.NODE_ENV = "test";
    const modulePath = "../src/utils/fee-budget.ts";
    const { FeeBudgetManager: managerType }: typeof import("../src/utils/fee-budget") =
      await import(`${modulePath}?defaults-with-env`);
    const manager = managerType.createForTest(connection);
    expect(manager.getCachedSingleTransactionLamports()).toBe(36);
    expect(manager.getCachedWrapFeeBufferLamports()).toBe(54);
    expect(manager.getCachedGameSafetyBufferLamports()).toBe(161);
    expect(managerType.getDefaultJitSwapFeeBufferLamports()).toBe(67);
    expect(await manager.getSingleTransactionLamports()).toBe(36);
    expect(getLatest).not.toHaveBeenCalled();
    expect(getFee).not.toHaveBeenCalled();
    expect(getSamples).not.toHaveBeenCalled();
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("keeps each computed buffer distinct and combines the wrap buffer into the game budget", async () => {
  const { connection, getLatest, getFee, getSamples } = connectionFor(1_250n, [2_000n]);
  const manager = FeeBudgetManager.createForTest(connection, {
    fallbackSingleTxLamports: 17,
    singleTxMultiplier: 1.75,
    singleTxExtraLamports: 7,
    wrapBufferMultiplier: 1.125,
    wrapBufferExtraLamports: 9,
    wrapBufferMinLamports: 19,
    jitBufferMultiplier: 1.25,
    jitBufferExtraLamports: 13,
    jitBufferMinLamports: 23,
    gameBufferMultiplier: 2.125,
    gameBufferExtraLamports: 17,
    gameBufferMinLamports: 31,
    computeUnitLimit: 2_000,
  });
  expect(await manager.getGameSafetyBufferLamports()).toBe(7_173);
  expect(await manager.getJitSwapFeeBufferLamports()).toBe(2_762);
  expect(await manager.getWrapFeeBufferLamports()).toBe(2_483);
  expect(await manager.getSingleTransactionLamports()).toBe(2_199);
  expect(manager.getCachedSingleTransactionLamports()).toBe(2_199);
  expect(manager.getCachedWrapFeeBufferLamports()).toBe(2_483);
  expect(manager.getCachedGameSafetyBufferLamports()).toBe(7_173);
  expect(getLatest.mock.calls).toEqual([["confirmed"]]);
  expect(getFee).toHaveBeenCalledTimes(1);
  expect(getSamples).toHaveBeenCalledTimes(1);
  const message = getFee.mock.calls[0]?.[0];
  expect(message?.recentBlockhash).toBe(hash);
  expect(message?.staticAccountKeys.map((key) => key.toBase58())).toEqual([
    address("11111111111111111111111111111112"),
    SystemProgram.programId.toBase58(),
  ]);
  expect(message?.compiledInstructions).toHaveLength(1);
});

test("gives each RPC endpoint its own cached manager", () => {
  const first = new Connection("http://localhost:8897");
  const same = new Connection("http://localhost:8897");
  const second = new Connection("http://localhost:8898");
  expect(FeeBudgetManager.getInstance(first)).toBe(FeeBudgetManager.getInstance(same));
  expect(FeeBudgetManager.getInstance(first)).not.toBe(FeeBudgetManager.getInstance(second));
});

test.each([
  [
    "sorts unsorted samples and uses the 90th percentile",
    Array.from({ length: 25 }, (_, i) => BigInt(25 - i) * 1_000n),
    23,
  ],
  ["drops zero fees before choosing between two positive samples", [9_000n, 0n, 1_000n], 9],
  ["uses no priority fee for an empty sample", [], 0],
] as const)("%s", async (_label, samples, priority) => {
  const { connection } = connectionFor(100n, [...samples]);
  const manager = FeeBudgetManager.createForTest(connection, {
    fallbackSingleTxLamports: 37,
    singleTxMultiplier: 1,
    singleTxExtraLamports: 0,
    computeUnitLimit: 1_000,
  });
  expect(await manager.getSingleTransactionLamports()).toBe(100 + priority);
});

test.each([
  [0n, 37],
  [100n, 100],
  [9_007_199_254_740_993n, 37],
] as const)("uses a safe whole lamport fee when the RPC returns %p", async (fee, expected) => {
  const { connection } = connectionFor(fee);
  const manager = FeeBudgetManager.createForTest(connection, {
    fallbackSingleTxLamports: 37,
    singleTxMultiplier: 1,
    singleTxExtraLamports: 0,
  });
  expect(await manager.getSingleTransactionLamports()).toBe(expected);
});

test.each([
  [0n, 79],
  [100n, 205],
  [9_007_199_254_740_993n, 79],
] as const)(
  "scales the fallback base fee, not the RPC fee, when the RPC returns %p",
  async (fee, expected) => {
    // A multiplier and an extra fee make the scaled fallback (37 * 2 + 5) differ from the
    // plain fallback that an unusable budget gets.
    const { connection } = connectionFor(fee);
    const manager = FeeBudgetManager.createForTest(connection, {
      fallbackSingleTxLamports: 37,
      singleTxMultiplier: 2,
      singleTxExtraLamports: 5,
    });
    expect(await manager.getSingleTransactionLamports()).toBe(expected);
  },
);

test("falls back if a valid base fee overflows when the safety multiplier is applied", async () => {
  const { connection } = connectionFor(9_007_199_254_740_991n);
  const manager = FeeBudgetManager.createForTest(connection, {
    fallbackSingleTxLamports: 37,
    singleTxMultiplier: 2,
    singleTxExtraLamports: 0,
  });
  expect(await manager.getSingleTransactionLamports()).toBe(37);
});

test("logs a failed estimate and still applies the multiplier to the fallback base fee", async () => {
  const { connection, getFee } = connectionFor();
  const outage = new Error("fee RPC down");
  getFee.mockRejectedValue(outage);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const manager = FeeBudgetManager.createForTest(connection, {
      fallbackSingleTxLamports: 107,
      singleTxMultiplier: 1.25,
      singleTxExtraLamports: 11,
    });
    expect(await manager.getSingleTransactionLamports()).toBe(145);
    expect(warn.mock.calls).toEqual([["Failed to estimate transaction fee:", outage]]);
  } finally {
    warn.mockRestore();
  }
});
