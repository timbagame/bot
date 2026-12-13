import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { address, blockhash } from "@solana/kit";
import { MessageV0 } from "@solana/web3.js";
import { Connection } from "#solana";
import { FeeBudgetManager, loadFeeBudgetConfigFromEnv } from "../src/utils/fee-budget";

const RPC_URL = "https://fee-fixture.invalid/";
const HASH = "11111111111111111111111111111111";
const PAYER = "11111111111111111111111111111112";
const BLOCKHASH_RESULT = {
  context: { slot: 41 },
  value: { blockhash: HASH, lastValidBlockHeight: 99 },
};
const baseConfig = {
  fallbackSingleTxLamports: 37,
  singleTxMultiplier: 1.75,
  singleTxExtraLamports: 7,
  computeUnitLimit: 2_000,
};

type RpcRequest = { id: string | number; method: string; params: unknown[] };
type FixtureReply = { result: unknown } | { error: { code: number; message: string } };

function feeRpc(
  replies: Partial<Record<string, FixtureReply | (() => Promise<FixtureReply>)>> = {},
) {
  const calls: RpcRequest[] = [];
  const send = async (...[input, init]: Parameters<typeof fetch>): Promise<Response> => {
    expect(String(input)).toBe(RPC_URL);
    expect(init?.method).toBe("POST");
    if (typeof init?.body !== "string") throw new Error("Expected a JSON-RPC request body");
    const request: RpcRequest = JSON.parse(init.body);
    calls.push(request);
    const reply =
      replies[request.method] ??
      (request.method === "getLatestBlockhash" ? { result: BLOCKHASH_RESULT } : undefined);
    if (!reply) throw new Error(`Unexpected fee RPC: ${request.method}`);
    const payload = typeof reply === "function" ? await reply() : reply;
    return Response.json({ jsonrpc: "2.0", id: request.id, ...payload });
  };
  const connection = new Connection(RPC_URL, {
    commitment: "confirmed",
    fetch: Object.assign(send, {
      preconnect: () => {
        throw new Error("Fee fixtures must never open a network connection");
      },
    }),
  });
  return { connection, calls };
}

const feeReply = (value: number | null): FixtureReply => ({
  result: { context: { slot: 42 }, value },
});
const sampleReply = (values: number[]): FixtureReply => ({
  result: values.map((prioritizationFee, i) => ({ slot: i + 1, prioritizationFee })),
});

let previousNodeEnv: string | undefined;
beforeEach(() => {
  previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
});

test("requests only fee quotes and decodes the actual v0 placeholder transfer", async () => {
  const { connection, calls } = feeRpc({
    getFeeForMessage: feeReply(1_250),
    getRecentPrioritizationFees: sampleReply([2_000, 0, 40_000, 3_001]),
  });
  const budget = FeeBudgetManager.getInstance(connection, {
    ...baseConfig,
    wrapBufferMultiplier: 1.125,
    wrapBufferExtraLamports: 9,
    wrapBufferMinLamports: 19,
    jitBufferMultiplier: 1.25,
    jitBufferExtraLamports: 13,
    jitBufferMinLamports: 23,
    gameBufferMultiplier: 2.125,
    gameBufferExtraLamports: 17,
    gameBufferMinLamports: 31,
  });
  const [single, wrap, jit, game] = await Promise.all([
    budget.getSingleTransactionLamports(),
    budget.getWrapFeeBufferLamports(),
    budget.getJitSwapFeeBufferLamports(),
    budget.getGameSafetyBufferLamports(),
  ]);
  // Use the second-highest sample (3,001 micro-lamports per unit), rounded up to 7 lamports.
  expect([single, wrap, jit, game]).toEqual([2202, 2487, 2766, 7184]);
  expect(calls.map((call) => call.method)).toEqual([
    "getLatestBlockhash",
    "getFeeForMessage",
    "getRecentPrioritizationFees",
  ]);
  expect(calls[0]?.params).toEqual([{ commitment: "confirmed" }]);
  expect(calls[1]?.params[1]).toEqual({ commitment: "confirmed" });
  expect(calls[2]?.params).toEqual([]);
  const wire = calls[1]?.params[0];
  if (typeof wire !== "string") throw new Error("Fee request did not contain a wire message");
  const message = MessageV0.deserialize(Buffer.from(wire, "base64"));
  expect(message.recentBlockhash).toBe(blockhash(HASH));
  expect(message.staticAccountKeys.map((key) => key.toBase58())).toEqual([
    address(PAYER),
    address(HASH),
  ]);
  expect(message.header.numRequiredSignatures).toBe(1);
  expect(message.compiledInstructions).toHaveLength(1);
  const transfer = message.compiledInstructions[0];
  expect(transfer?.programIdIndex).toBe(1);
  expect(transfer?.accountKeyIndexes).toEqual([0, 0]);
  expect(transfer?.data).toEqual(Uint8Array.of(2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0));
  expect(budget.getCachedSingleTransactionLamports()).toBe(single);
  expect(budget.getCachedWrapFeeBufferLamports()).toBe(wrap);
  expect(budget.getCachedGameSafetyBufferLamports()).toBe(game);
});

test.each([
  ["missing base fee keeps valid priority fee", null, [2_001], 77],
  ["base fee without priority samples", 1_250, [], 2_195],
  ["the priority fee ceiling applies to a single outlier", 1_250, [999_999_999], 502_195],
  ["two samples use the higher one", 1_250, [1_000, 3_001], 2_202],
] as const)("%s", async (_scenario, fee, samples, total) => {
  const { connection, calls } = feeRpc({
    getFeeForMessage: feeReply(fee),
    getRecentPrioritizationFees: sampleReply([...samples]),
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const manager = new FeeBudgetManager(connection, baseConfig);
    expect(await manager.getSingleTransactionLamports()).toBe(total);
    expect(calls.map((call) => call.method)).toEqual([
      "getLatestBlockhash",
      "getFeeForMessage",
      "getRecentPrioritizationFees",
    ]);
    if (fee === null)
      expect(warn).toHaveBeenCalledWith("Failed to estimate transaction fee:", expect.any(Error));
    else expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("keeps the chain fee when the priority fee RPC fails", async () => {
  const { connection } = feeRpc({
    getFeeForMessage: feeReply(1_250),
    getRecentPrioritizationFees: { error: { code: -32000, message: "fixture outage" } },
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const manager = new FeeBudgetManager(connection, baseConfig);
    expect(await manager.getSingleTransactionLamports()).toBe(2_195);
    expect(warn).toHaveBeenCalledWith("Failed to estimate priority fee:", expect.any(Error));
  } finally {
    warn.mockRestore();
  }
});

test("waits for an expired fee quote once, then reuses the last safe budget on overflow", async () => {
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  let quoteCount = 0;
  const refresh = Promise.withResolvers<FixtureReply>();
  const refreshStarted = Promise.withResolvers<void>();
  const { connection, calls } = feeRpc({
    getFeeForMessage: async () => {
      quoteCount++;
      if (quoteCount === 1) return feeReply(100);
      refreshStarted.resolve();
      return refresh.promise;
    },
    getRecentPrioritizationFees: sampleReply([]),
  });
  const cacheTtlMs = 60_000;
  const manager = new FeeBudgetManager(connection, { ...baseConfig, cacheTtlMs });
  try {
    expect(await manager.getSingleTransactionLamports()).toBe(182);
    now += cacheTtlMs - 1;
    expect(await manager.getSingleTransactionLamports()).toBe(182);
    expect(calls).toHaveLength(3);

    now++;
    const first = manager.getSingleTransactionLamports();
    const second = manager.getSingleTransactionLamports();
    // Resolve the first fee quote even if a mutant bypasses that route.
    const firstStep = await Promise.race([refreshStarted.promise.then(() => "refresh"), first]);
    expect(firstStep).toBe("refresh");
    expect(manager.getCachedSingleTransactionLamports()).toBe(182);
    refresh.resolve(feeReply(Number.MAX_SAFE_INTEGER));

    expect(await Promise.all([first, second])).toEqual([182, 182]);
    expect(await manager.getSingleTransactionLamports()).toBe(182);
    expect(calls.map((call) => call.method)).toEqual([
      "getLatestBlockhash",
      "getFeeForMessage",
      "getRecentPrioritizationFees",
      "getLatestBlockhash",
      "getFeeForMessage",
      "getRecentPrioritizationFees",
    ]);
  } finally {
    refresh.resolve(feeReply(100));
    clock.mockRestore();
  }
});

test("reads a JIT multiplier that differs from the built-in value", () => {
  expect(
    loadFeeBudgetConfigFromEnv({ FEE_JIT_BUFFER_MULTIPLIER: "2.75" }).jitBufferMultiplier,
  ).toBe(2.75);
});

test("an invalid constructor TTL uses the default and identifies the setting", async () => {
  const { connection, calls } = feeRpc({
    getFeeForMessage: feeReply(100),
    getRecentPrioritizationFees: sampleReply([]),
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const manager = new FeeBudgetManager(connection, { ...baseConfig, cacheTtlMs: Number.NaN });
    expect(warn.mock.calls).toEqual([
      ["[FeeBudget] FeeBudgetManager.cacheTtlMs must be > 0. Received NaN, using 30000."],
    ]);
    expect(await manager.getSingleTransactionLamports()).toBe(182);
    now += 29_999;
    expect(await manager.getSingleTransactionLamports()).toBe(182);
    expect(calls).toHaveLength(3);
    now++;
    expect(await manager.getSingleTransactionLamports()).toBe(182);
    expect(calls).toHaveLength(6);
  } finally {
    clock.mockRestore();
    warn.mockRestore();
  }
});

test("test mode uses the built-in fee budget without requesting a quote", async () => {
  const { connection, calls } = feeRpc({
    getFeeForMessage: feeReply(600),
    getRecentPrioritizationFees: sampleReply([10_000]),
  });
  process.env.NODE_ENV = "test";
  const manager = new FeeBudgetManager(connection, baseConfig);
  expect(await manager.getSingleTransactionLamports()).toBe(40_000);
  expect(calls).toEqual([]);
});

test("uses the configured fallbacks when wrap, JIT and game budgets overflow", async () => {
  const { connection } = feeRpc({
    getFeeForMessage: feeReply(2_000_000_000_000_000),
    getRecentPrioritizationFees: sampleReply([]),
  });
  const manager = new FeeBudgetManager(connection, {
    ...baseConfig,
    wrapBufferMultiplier: 3,
    wrapBufferExtraLamports: 13,
    wrapBufferMinLamports: 19,
    jitBufferMultiplier: 3.5,
    jitBufferExtraLamports: 17,
    jitBufferMinLamports: 23,
    gameBufferMultiplier: 4,
    gameBufferExtraLamports: 23,
    gameBufferMinLamports: 29,
  });
  expect(await manager.getWrapFeeBufferLamports()).toBe(50);
  expect(await manager.getJitSwapFeeBufferLamports()).toBe(54);
  expect(await manager.getGameSafetyBufferLamports()).toBe(171);
});

test.each([
  ["overflow", 1e308],
  ["below zero", -2_000],
] as const)("drops computed priority fees that are %s", async (_label, computeUnitLimit) => {
  const { connection } = feeRpc({
    getFeeForMessage: feeReply(1_250),
    getRecentPrioritizationFees: sampleReply([10_000_000]),
  });
  const manager = new FeeBudgetManager(connection, { ...baseConfig, computeUnitLimit });
  expect(await manager.getSingleTransactionLamports()).toBe(2_195);
});

test("accepts the legacy direct-number fee response", async () => {
  const { connection } = feeRpc({ getRecentPrioritizationFees: sampleReply([]) });
  // The current SDK uses a context envelope. Older adapters returned a bare number.
  Object.defineProperty(connection, "getFeeForMessage", { value: async () => 100 });
  const manager = new FeeBudgetManager(connection, baseConfig);
  expect(await manager.getSingleTransactionLamports()).toBe(182);
});

test("a missing fee from an older adapter uses the base fallback without a warning", async () => {
  const { connection } = feeRpc({ getRecentPrioritizationFees: sampleReply([]) });
  Object.defineProperty(connection, "getFeeForMessage", { value: async () => undefined });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const manager = new FeeBudgetManager(connection, baseConfig);
    expect(await manager.getSingleTransactionLamports()).toBe(72);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("missing priority samples from an older adapter mean no priority fee and no warning", async () => {
  const { connection } = feeRpc({ getFeeForMessage: feeReply(1_250) });
  Object.defineProperty(connection, "getRecentPrioritizationFees", { value: async () => null });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const manager = new FeeBudgetManager(connection, baseConfig);
    expect(await manager.getSingleTransactionLamports()).toBe(2_195);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});
