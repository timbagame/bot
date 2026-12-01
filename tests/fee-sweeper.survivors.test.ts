import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Keypair, PublicKey, type Connection } from "#solana";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddress } from "#token";
import { TokenPolicySchema } from "@timbagame/protocol/oracle";
import {
  __test_processTokenFee,
  __test_resolveFeeSweepTokens,
  __test_runReferralSweep,
  __test_shouldSwapTokenBalance,
  __test_shouldWithdrawToken,
  __test_sweepTokensToSol,
  __test_unwrapWsolBalance,
  __test_validateSolPriceData,
  sweepFees,
  type FeeSweepOptions,
} from "../src/services/fee-sweeper";
import { WSOL_MINT } from "../src/utils/constants";
import { contractCapabilities } from "../src/utils/contract-idl";
import { PDAManager } from "../src/utils/pda";
import { __test_clearPriceServiceCache } from "../src/utils/price-service";
import { resolvePrimaryRpcEndpoint } from "../src/utils/rpc-endpoints";
import type { SwapQuote } from "../src/utils/swap/types";
import { getSupportedTokens } from "../src/utils/token-registry";
import { TransactionHistory, type FinanceEventRecord } from "../src/utils/transaction-history";
import type { WalletManager } from "../src/utils/wallet";
import { fake } from "./helpers/fakes";

type PriceResolver = NonNullable<FeeSweepOptions["priceResolver"]>;
type PriceRequest = Parameters<PriceResolver>[0];

/** A price resolver that answers `value` now and records each request. */
const priceOf = (value: number, requests: PriceRequest[] = []): PriceResolver =>
  (async (request: PriceRequest) => {
    requests.push(request);
    return { price: value, identifier: "x", resolvedAt: Date.now() };
  }) as PriceResolver;

let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  __test_clearPriceServiceCache();
});
afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
  __test_clearPriceServiceCache();
});

/** Runs `body` with one contract capability set, then restores it. */
async function withCapability<T>(
  name: "gameTokenAccount" | "oracleTokenPolicy",
  value: boolean,
  body: () => Promise<T>,
): Promise<T> {
  const original = contractCapabilities[name];
  contractCapabilities[name] = value;
  try {
    return await body();
  } finally {
    contractCapabilities[name] = original;
  }
}

describe("fee token resolution", () => {
  test("a contract without token policies uses the static list and never loads policies", async () => {
    const loader = mock(async () => [
      TokenPolicySchema.parse({
        mint: (await Keypair.generate()).publicKey.toBase58(),
        enabled: true,
        revision: 1,
        minimumAmountRaw: "1",
        acceptedMinimumAmountRaw: "1",
        effectiveAt: "2026-09-03T00:00:00.000Z",
      }),
    ]);
    const tokens = await withCapability("oracleTokenPolicy", false, () =>
      __test_resolveFeeSweepTokens(fake<WalletManager>(), undefined, loader),
    );
    expect(tokens).toEqual(getSupportedTokens());
    expect(loader).not.toHaveBeenCalled();
  });

  test("logs and leaves out a policy token whose metadata cannot be read", async () => {
    const mint = (await Keypair.generate()).publicKey.toBase58();
    const failure = new Error("metadata down");
    const tokens = await withCapability("oracleTokenPolicy", true, () =>
      __test_resolveFeeSweepTokens(
        fake<WalletManager>({
          getTokenMetadata: async () => {
            throw failure;
          },
        }),
        undefined,
        async () => [
          TokenPolicySchema.parse({
            mint,
            enabled: true,
            revision: 1,
            minimumAmountRaw: "1",
            acceptedMinimumAmountRaw: "1",
            effectiveAt: "2026-09-03T00:00:00.000Z",
          }),
        ],
      ),
    );
    expect(tokens).toEqual(getSupportedTokens());
    expect(errorSpy.mock.calls).toEqual([[`❌ Failed to resolve fee token ${mint}:`, failure]]);
  });
});

describe("SOL price validation", () => {
  const now = 1_800_000_000_000;

  test("a missing price answer is not valid", () => {
    expect(__test_validateSolPriceData(null, {})).toEqual({
      isValid: false,
      reason: "missing or non-positive price",
    });
  });

  test("a drift ratio of 0 turns the drift check off", () => {
    const clock = spyOn(Date, "now").mockReturnValue(now);
    try {
      const priceData = { price: 300, resolvedAt: now };
      expect(
        __test_validateSolPriceData(priceData, { previousPrice: 100, maxDriftRatio: 0 }),
      ).toEqual({ isValid: true });
      expect(
        __test_validateSolPriceData(priceData, { previousPrice: 100, maxDriftRatio: 0.2 }),
      ).toEqual({ isValid: false, reason: "price drift 200.00% exceeds 20.00%" });
    } finally {
      clock.mockRestore();
    }
  });
});

describe("token-to-SOL sweeps", () => {
  test("logs the SOL balance that is already above the limit", async () => {
    const admin = await Keypair.generate();
    await __test_sweepTokensToSol(
      fake<WalletManager>({ getOperatorKeypair: async () => admin, formatSolBalance: String }),
      fake<Connection>({ getBalance: async () => 200_000_000 }),
      [{ mint: (await Keypair.generate()).publicKey.toBase58(), ticker: "AAA" }],
      () => ({ getQuote: async () => fake<SwapQuote>(), executeJupiterSwap: async () => "sig" }),
      15,
      priceOf(100),
      async () => 1_000_000n,
    );
    expect(logSpy.mock.calls).toEqual([
      ["ℹ️  SOL balance 200000000 ≈ $20.00 (>= $15); skipping token-to-SOL sweeps."],
    ]);
  });

  test("logs each submitted swap", async () => {
    const admin = await Keypair.generate();
    await __test_sweepTokensToSol(
      fake<WalletManager>({
        getOperatorKeypair: async () => admin,
        formatSolBalance: String,
        getTokenMetadata: async () => ({ decimals: 6 }),
      }),
      fake<Connection>({ getBalance: async () => 0 }),
      [{ mint: (await Keypair.generate()).publicKey.toBase58(), ticker: "AAA" }],
      () => ({
        getQuote: async () => fake<SwapQuote>(),
        executeJupiterSwap: async () => "swap-sig",
      }),
      15,
      priceOf(10),
      async () => 1_000_000n,
    );
    expect(logSpy.mock.calls).toContainEqual(["   ✅ Swap submitted: swap-sig"]);
  });

  test("logs a balance below $5 that it does not swap", async () => {
    expect(
      await __test_shouldSwapTokenBalance({ mint: "M", ticker: "TKN" }, 1_000_000n, 6, priceOf(1)),
    ).toMatchObject({ shouldSwap: false });
    expect(logSpy.mock.calls).toEqual([["ℹ️  TKN balance 1.000000 ≈ $1.00; skipping (<$5)."]]);
  });
});

describe("withdrawal threshold", () => {
  test("prices the fee mint and logs a fee below $5", async () => {
    const requests: PriceRequest[] = [];
    const result = await __test_shouldWithdrawToken(
      fake<WalletManager>({ formatTokenBalance: (amount: number) => String(amount) }),
      { mint: "fee-mint", ticker: "TKN" },
      4_000_000n,
      6,
      priceOf(1, requests),
    );
    expect(result.shouldWithdraw).toBe(false);
    expect(requests).toEqual([{ tokenMint: "fee-mint" }]);
    expect(logSpy.mock.calls).toEqual([["ℹ️  Skipping TKN withdrawal: 4000000 ≈ $4.00 (< $5)."]]);
  });
});

describe("WSOL unwrap", () => {
  const unwrap = async (balance: bigint, options: { price?: number; remaining?: number } = {}) => {
    const payer = await Keypair.generate();
    const getTokenMetadata = mock(async () => ({ decimals: 9 }));
    const unwrapSolWithKeypair = mock(async () => ({
      signature: "unwrap-sig",
      remainingLamports: options.remaining ?? 0,
    }));
    const requests: PriceRequest[] = [];
    await __test_unwrapWsolBalance(
      fake<WalletManager>({ getTokenMetadata, unwrapSolWithKeypair }),
      fake<Connection>(),
      payer.publicKey,
      payer,
      priceOf(options.price ?? 100, requests),
      async () => balance,
    );
    return { getTokenMetadata, unwrapSolWithKeypair, requests };
  };

  test("an empty WSOL balance is logged and read no further", async () => {
    const { getTokenMetadata, requests } = await unwrap(0n);
    expect(getTokenMetadata).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
    expect(logSpy.mock.calls).toEqual([["ℹ️  No WSOL balance to unwrap; skipping."]]);
  });

  test("a WSOL balance below $5 is logged and kept", async () => {
    const { unwrapSolWithKeypair, requests } = await unwrap(10_000_000n);
    expect(unwrapSolWithKeypair).not.toHaveBeenCalled();
    expect(requests).toEqual([{ tokenMint: WSOL_MINT }]);
    expect(logSpy.mock.calls).toEqual([
      ["ℹ️  WSOL balance 0.010000 ≈ $1.00; skipping unwrap (<$5)."],
    ]);
  });

  test("a WSOL balance above the safe integer range is not unwrapped", async () => {
    const { unwrapSolWithKeypair } = await unwrap(2n ** 60n, { price: 1 });
    expect(unwrapSolWithKeypair).not.toHaveBeenCalled();
    expect(warnSpy.mock.calls).toEqual([
      ["⚠️  WSOL balance exceeds safe integer range; skipping unwrap."],
    ]);
  });

  test("logs the unwrap and the WSOL that remains", async () => {
    await unwrap(50_000_000n, { remaining: 1_000_000 });
    expect(logSpy.mock.calls).toEqual([
      ["➡️  Unwrapping 0.050000 WSOL (~$5.00) to SOL"],
      ["   ✅ Unwrapped WSOL. Remaining WSOL: 0.001000. Signature: unwrap-sig"],
    ]);
  });
});

describe("game fee withdrawal", () => {
  const PROGRAM_ID = new PublicKey("11111111111111111111111111111112");

  const withdraw = async (options: {
    feeAmount?: bigint;
    hasConfig?: boolean;
    confirmed?: unknown;
  }) => {
    const admin = await Keypair.generate();
    const mint = (await Keypair.generate()).publicKey;
    const operatorAta = (await Keypair.generate()).publicKey;
    const accounts: unknown[] = [];
    const lookups: unknown[][] = [];
    const events: FinanceEventRecord[] = [];
    const getTokenMetadata = mock(async () => ({ decimals: 6 }));
    const wallet = fake<WalletManager>({
      formatTokenBalance: String,
      getTokenMetadata,
      ensureAssociatedTokenAccount: async () => ({
        address: operatorAta,
        instructions: [],
        programId: TOKEN_PROGRAM_ID,
      }),
      sendAndConfirmWithResubmits: async () => "withdraw-sig",
    });
    const program = {
      programId: PROGRAM_ID,
      account: {
        gameToken: { fetch: async () => ({ feeAmount: options.feeAmount ?? 10_000_000n }) },
      },
      methods: {
        withdrawTokenFee: () => ({
          accounts: (value: unknown) => {
            accounts.push(value);
            return { instruction: async () => ({ ix: "withdraw" }) };
          },
        }),
      },
    };
    const connection = {
      getAccountInfo: async () => (options.hasConfig === false ? null : { data: [] }),
      getTransaction: async (...args: unknown[]) => {
        lookups.push(args);
        return options.confirmed ?? null;
      },
    };
    const record = spyOn(TransactionHistory.getInstance(), "recordFinanceEvent").mockImplementation(
      (event: FinanceEventRecord) => {
        events.push(event);
      },
    );
    try {
      const withdrawn = await __test_processTokenFee(
        program as unknown as Parameters<typeof __test_processTokenFee>[0],
        connection as unknown as Connection,
        wallet,
        admin,
        admin,
        { mint: mint.toBase58(), ticker: "TKN" },
        priceOf(1),
      );
      return { withdrawn, admin, mint, operatorAta, accounts, lookups, events, getTokenMetadata };
    } finally {
      record.mockRestore();
    }
  };

  test("a token without a game configuration is logged and skipped", async () => {
    const { withdrawn } = await withdraw({ hasConfig: false });
    expect(withdrawn).toBe(false);
    expect(warnSpy.mock.calls).toEqual([
      ["⚠️  No game token configuration found for TKN; skipping."],
    ]);
  });

  test("a token without pending fees is skipped before its metadata is read", async () => {
    const { withdrawn, getTokenMetadata } = await withdraw({ feeAmount: 0n });
    expect(withdrawn).toBe(false);
    expect(getTokenMetadata).not.toHaveBeenCalled();
    expect(logSpy.mock.calls).toEqual([]);
  });

  test("sends the withdrawal with every account and records the confirmed claim", async () => {
    const result = await withdraw({ confirmed: { slot: 4, blockTime: 50, meta: { fee: 5000 } } });
    const { admin, mint, operatorAta } = result;
    const [oracle, gameToken, gameVault] = await Promise.all([
      PDAManager.getOraclePDA(PROGRAM_ID),
      PDAManager.getGameTokenPDA(mint, PROGRAM_ID),
      PDAManager.getGameVaultPDA(mint, PROGRAM_ID),
    ]);
    const gameTokenAccount = await getAssociatedTokenAddress(
      mint,
      gameVault,
      true,
      TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID,
    );

    expect(result.withdrawn).toBe(true);
    expect(logSpy.mock.calls).toEqual([
      [`➡️  Withdrawing 10000000 TKN to ${admin.publicKey.toBase58()}`],
    ]);
    expect(result.accounts).toEqual([
      {
        oracle,
        oracleOperator: admin.publicKey,
        oracleOperatorTokenAccount: operatorAta,
        gameTokenCtx: {
          tokenMint: mint,
          gameToken,
          gameVault,
          gameTokenAccount,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        },
      },
    ]);
    expect(result.lookups).toEqual([
      ["withdraw-sig", { commitment: "confirmed", maxSupportedTransactionVersion: 0 }],
    ]);
    expect(result.events).toEqual([
      {
        eventId: `program:withdraw-sig:claim:${mint.toBase58()}`,
        source: "sweeper",
        category: "game_fee",
        kind: "claimed",
        signature: "withdraw-sig",
        mint: mint.toBase58(),
        amountRaw: "10000000",
        networkFeeLamports: "5000",
        timestamp: 50_000,
        slot: 4,
      },
    ]);
  });

  test("an unconfirmed withdrawal records nothing and warns about nothing", async () => {
    const { withdrawn, events } = await withdraw({});
    expect(withdrawn).toBe(true);
    expect(events).toEqual([]);
    expect(warnSpy.mock.calls).toEqual([]);
  });

  test("a claim without metadata or block time records no fee at the current time", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(1_700_000_123_456);
    try {
      const { events } = await withdraw({ confirmed: { slot: 4, blockTime: null, meta: null } });
      expect(events).toEqual([
        expect.objectContaining({ networkFeeLamports: "0", timestamp: 1_700_000_123_000 }),
      ]);
      expect(warnSpy.mock.calls).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("referral claims", () => {
  const referral = "GPBNTRmo26MRoaLSvRXwhWaQZhYjwVWgEkgwRZVU6x9U";

  test("logs that no referral account is configured", async () => {
    expect(
      await __test_runReferralSweep(fake<Connection>(), await Keypair.generate(), "", priceOf(1)),
    ).toBe(0);
    expect(logSpy.mock.calls).toEqual([
      ["ℹ️  No referral account configured; skipping referral claims."],
    ]);
  });

  test("prices only non-empty accounts, claims for the payer and logs each step", async () => {
    const payer = await Keypair.generate();
    const emptyMint = (await Keypair.generate()).publicKey;
    const mint = (await Keypair.generate()).publicKey;
    const claims: unknown[] = [];
    const requests: PriceRequest[] = [];
    const tx = () => ({
      message: { recentBlockhash: "" },
      sign: async () => {},
      serialize: () => new Uint8Array([1]),
    });
    const provider = {
      getReferralTokenAccountsV2: async () => ({
        tokenAccounts: [
          { pubkey: emptyMint, account: { mint: emptyMint, amount: 0n } },
          { pubkey: mint, account: { mint, amount: 10_000_000_000n } },
        ],
        token2022Accounts: [],
      }),
      claimAllV2: async (args: unknown) => {
        claims.push(args);
        return [tx(), tx()];
      },
    };
    let sent = 0;
    const connection = {
      getParsedAccountInfo: async () => ({ value: null }),
      getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111" }),
      sendRawTransaction: async () => `claim-${++sent}`,
      confirmTransaction: async () => ({ value: { err: null } }),
      getTransaction: async () => null,
    };

    expect(
      await __test_runReferralSweep(
        connection as unknown as Connection,
        payer,
        referral,
        priceOf(1, requests),
        () =>
          provider as unknown as ReturnType<
            NonNullable<Parameters<typeof __test_runReferralSweep>[4]>
          >,
      ),
    ).toBe(2);
    expect(requests).toEqual([{ tokenMint: mint.toBase58() }]);
    expect(claims).toEqual([
      { payerPubKey: payer.publicKey, referralAccountPubKey: new PublicKey(referral) },
    ]);
    expect(logSpy.mock.calls).toEqual([
      ["💸 Checking Jupiter referral fees..."],
      ["💸 Collecting Jupiter referral fees (~$10.00)..."],
      ["🧾 Found 2 referral transaction(s). Processing..."],
      ["   ✅ Referral claim 1/2: claim-1"],
      ["   ✅ Referral claim 2/2: claim-2"],
    ]);
  });
});

describe("sweepFees", () => {
  const programId = new PublicKey("11111111111111111111111111111112");
  const run = async (options: Partial<FeeSweepOptions> = {}) => {
    const admin = await Keypair.generate();
    const contexts: unknown[] = [];
    const result = await sweepFees({
      walletManager: fake<WalletManager>({
        getOperatorKeypair: async () => admin,
        formatSolBalance: String,
      }),
      tokenConfigs: [
        { mint: "one", ticker: "ONE" },
        { mint: "bad", ticker: "BAD" },
        { mint: "two", ticker: "TWO" },
      ],
      referralAccount: "referral",
      enableSwapToSol: false,
      contextFactory: ((args: unknown) => {
        contexts.push(args);
        return {
          provider: { connection: { getBalance: async () => 0 } },
          program: { programId },
        };
      }) as unknown as FeeSweepOptions["contextFactory"],
      referralSweeper: async () => 0,
      ...options,
    });
    return { admin, contexts, result };
  };

  test("builds the program context for the configured RPC URL and logs the run", async () => {
    const { admin, contexts } = await run({ rpcUrl: "https://rpc.example.invalid" });
    expect(contexts).toEqual([
      { rpcUrl: resolvePrimaryRpcEndpoint("https://rpc.example.invalid") },
    ]);
    expect(logSpy.mock.calls).toContainEqual([
      "💸 Collecting referral fees and sweeping operator balances...\n",
    ]);
    expect(logSpy.mock.calls.slice(-3)).toEqual([
      [`Operator payer: ${admin.publicKey.toBase58()}`],
      ["ℹ️  Token-to-SOL sweep disabled; skipping swaps."],
      ["\n🏁 Fee sweep run completed."],
    ]);
  });

  test("a contract with game token accounts withdraws through the given processor", async () => {
    const failure = new Error("withdraw failed");
    const visited: string[] = [];
    const { result } = await withCapability("gameTokenAccount", true, () =>
      run({
        tokenFeeProcessor: async (_program, _connection, _wallet, _payer, _operator, token) => {
          visited.push(token.ticker);
          if (token.ticker === "BAD") throw failure;
          return true;
        },
      }),
    );
    expect(visited).toEqual(["ONE", "BAD", "TWO"]);
    expect(result.tokenWithdrawals).toBe(2);
    expect(errorSpy.mock.calls).toEqual([["❌ Failed withdrawing BAD:", failure]]);
  });

  test("a contract without game token accounts withdraws nothing", async () => {
    const processor = mock(async () => true);
    const { result } = await withCapability("gameTokenAccount", false, () =>
      run({ tokenFeeProcessor: processor }),
    );
    expect(processor).not.toHaveBeenCalled();
    expect(result.tokenWithdrawals).toBe(0);
  });
});
