import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Keypair, PublicKey, type Connection } from "#solana";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "#token";
import { TokenPolicySchema } from "@timbagame/protocol/oracle";
import {
  __test_processTokenFee,
  __test_resolveFeeSweepTokens,
  __test_runReferralSweep,
  __test_shouldSwapTokenBalance,
  __test_shouldWithdrawToken,
  __test_sweepTokensToSol,
  __test_unwrapWsolBalance,
  sweepFees,
  type FeeSweepOptions,
} from "../src/services/fee-sweeper";
import { WSOL_MINT } from "../src/utils/constants";
import { contractCapabilities } from "../src/utils/contract-idl";
import { OracleClient } from "../src/utils/oracle";
import { getSupportedTokens } from "../src/utils/token-registry";
import { TransactionHistory, type FinanceEventRecord } from "../src/utils/transaction-history";
import { fake } from "./helpers/fakes";
import type { WalletManager } from "../src/utils/wallet";

const price = (value: number, extra: Record<string, unknown> = {}) =>
  (async () => ({ price: value, identifier: "x", resolvedAt: Date.now(), ...extra })) as any;

let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});
const logged = (spy: ReturnType<typeof spyOn>, text: string) =>
  spy.mock.calls.some((call: unknown[]) => String(call[0]).includes(text));

describe("fee token resolution", () => {
  test("configured tokens are deduplicated by mint", async () => {
    const tokens = await __test_resolveFeeSweepTokens(
      {} as any,
      [
        { mint: "A", ticker: "A1" },
        { mint: "A", ticker: "A2" },
        { mint: "B", ticker: "B" },
      ] as any,
    );

    expect(tokens).toEqual([
      { mint: "A", ticker: "A2" },
      { mint: "B", ticker: "B" },
    ] as any);
  });

  test("falls back to the static token list when policies cannot be loaded", async () => {
    const tokens = await __test_resolveFeeSweepTokens({} as any, undefined, async () => {
      throw new Error("oracle down");
    });

    expect(tokens).toEqual(getSupportedTokens());
    if (contractCapabilities.oracleTokenPolicy) {
      expect(logged(errorSpy, "Failed to load dynamic token policies")).toBe(true);
    }
  });

  test("uses the wallet's default Oracle client only on contracts with token policies", async () => {
    const mint = (await Keypair.generate()).publicKey.toBase58();
    const getTokenMetadata = mock(async (_mint: string) => ({ symbol: "  NEW  ", decimals: 6 }));
    const wallet = { getTokenMetadata } as unknown as Parameters<
      typeof __test_resolveFeeSweepTokens
    >[0];
    const getTokenPolicies = mock(async () => [
      TokenPolicySchema.parse({
        mint,
        enabled: true,
        revision: 1,
        minimumAmountRaw: "1",
        acceptedMinimumAmountRaw: "1",
        effectiveAt: "2026-09-03T00:00:00.000Z",
      }),
    ]);
    const oracle = spyOn(OracleClient, "getInstance").mockReturnValue({
      getTokenPolicies,
    } as unknown as OracleClient);
    try {
      const tokens = await __test_resolveFeeSweepTokens(wallet);
      if (contractCapabilities.oracleTokenPolicy) {
        expect(oracle.mock.calls).toEqual([[wallet]]);
        expect(getTokenPolicies.mock.calls).toEqual([[]]);
        expect(getTokenMetadata.mock.calls).toEqual([[mint]]);
        expect(tokens).toEqual([...getSupportedTokens(), { mint, ticker: "NEW" }]);
      } else {
        expect(oracle).not.toHaveBeenCalled();
        expect(getTokenMetadata).not.toHaveBeenCalled();
        expect(tokens).toEqual(getSupportedTokens());
      }
    } finally {
      oracle.mockRestore();
    }
  });
});

describe("withdrawal threshold", () => {
  const wallet = { formatTokenBalance: (amount: number) => String(amount) } as any;

  test("withdraws fees worth at least $5", async () => {
    expect(
      await __test_shouldWithdrawToken(
        wallet,
        { mint: "M", ticker: "TKN" },
        5_000_000n,
        6,
        price(1),
      ),
    ).toEqual({ shouldWithdraw: true, formattedPending: "5000000", tokenUsdValue: 5 });
  });

  test("skips smaller or unpriced fees", async () => {
    const small = await __test_shouldWithdrawToken(
      wallet,
      { mint: "M", ticker: "TKN" },
      4_999_999n,
      6,
      price(1),
    );
    const unpriced = await __test_shouldWithdrawToken(
      wallet,
      { mint: "M", ticker: "TKN" },
      5_000_000n,
      6,
      (async () => null) as any,
    );

    expect(small.shouldWithdraw).toBe(false);
    expect(unpriced).toMatchObject({ shouldWithdraw: false, tokenUsdValue: 0 });
  });

  test.each([NaN, Infinity, -Infinity])(
    "does not withdraw or swap a token when the returned price is %p",
    async (invalidPrice) => {
      const token = { mint: "M", ticker: "TKN" };
      const resolver = price(invalidPrice);
      expect(
        await __test_shouldWithdrawToken(wallet, token, 6_000_000n, 6, resolver),
      ).toMatchObject({ shouldWithdraw: false, tokenUsdValue: 0 });
      expect(await __test_shouldSwapTokenBalance(token, 6_000_000n, 6, resolver)).toMatchObject({
        shouldSwap: false,
        usdValue: 0,
      });
    },
  );
});

describe("SOL price validation before swaps", () => {
  // The price cache is process-wide; other files may leave a SOL price in it,
  // which would trip the drift check depending on the file order.
  beforeEach(async () => {
    const { __test_clearPriceServiceCache } = await import("../src/utils/price-service");
    __test_clearPriceServiceCache();
  });

  const run = async (solPrice: Record<string, unknown> | null, lamports = 0) => {
    const admin = await Keypair.generate();
    const swaps: unknown[] = [];
    await __test_sweepTokensToSol(
      fake<WalletManager>({
        getOperatorKeypair: async () => admin,
        getTokenMetadata: async () => ({ decimals: 6 }),
        formatSolBalance: String,
      }),
      fake<Connection>({ getBalance: async () => lamports }),
      [{ mint: (await Keypair.generate()).publicKey.toBase58(), ticker: "AAA" }],
      () =>
        ({
          getQuote: async () => ({}),
          executeJupiterSwap: async () => {
            swaps.push(1);
            return "sig";
          },
        }) as any,
      15,
      (async (request: { tokenMint: string }) =>
        request.tokenMint === WSOL_MINT ? solPrice : { price: 10, resolvedAt: Date.now() }) as any,
      async () => 1_000_000n,
    );
    return swaps.length;
  };

  test.each([
    [149_999_999, 1],
    [150_000_000, 0],
    [Number.MAX_SAFE_INTEGER, 0],
  ])(
    "a SOL balance of %p lamports at $100 gives %p swaps against the $15 limit",
    async (lamports, swaps) => {
      expect(await run({ price: 100, resolvedAt: Date.now() }, lamports)).toBe(swaps);
    },
  );

  test("a SOL value too large to represent counts as zero and does not block swaps", async () => {
    expect(await run({ price: Number.MAX_VALUE, resolvedAt: Date.now() }, 1e18)).toBe(1);
  });

  test("accepts a price timestamped in seconds", async () => {
    expect(await run({ price: 100, timestamp: Math.floor(Date.now() / 1000) })).toBe(1);
  });

  test("allows the one-minute expiry boundary and refuses prices before or after the valid window", async () => {
    const now = 1_800_000_000_000;
    const clock = spyOn(Date, "now").mockReturnValue(now);
    try {
      expect(await run({ price: 100, resolvedAt: now - 60_000 })).toBe(1);
      expect(await run({ price: 100, resolvedAt: now - 60_001 })).toBe(0);
      expect(logged(warnSpy, "stale timestamp")).toBe(true);
      expect(await run({ price: 100, resolvedAt: now })).toBe(1);
      expect(await run({ price: 100, resolvedAt: now + 1 })).toBe(0);
      expect(logged(warnSpy, "future timestamp")).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  test("reads one trillion as milliseconds, not seconds", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(1_000_000_000_000 + 60_000);
    try {
      expect(await run({ price: 100, timestamp: 1_000_000_000_000 })).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  test.each([NaN, Infinity])("rejects a non-finite SOL price timestamp %p", async (timestamp) => {
    expect(await run({ price: 100, resolvedAt: timestamp, timestamp })).toBe(0);
    expect(logged(warnSpy, "missing timestamp")).toBe(true);
  });

  test.each([
    ["a missing timestamp", { price: 100 }, "missing timestamp"],
    ["a stale price", { price: 100, resolvedAt: Date.now() - 24 * 60 * 60_000 }, "stale timestamp"],
    ["a non-finite price", { price: Number.NaN, resolvedAt: Date.now() }, "non-positive price"],
  ])("skips swaps for %s", async (_label, solPrice, reason) => {
    expect(await run(solPrice)).toBe(0);
    expect(logged(warnSpy, reason)).toBe(true);
  });

  test.each([0, -0, -1, Number.POSITIVE_INFINITY])(
    "rejects a SOL quote of %p even with a current timestamp",
    async (value) => {
      expect(await run({ price: value, resolvedAt: Date.now() })).toBe(0);
      expect(warnSpy.mock.calls).toEqual([
        [
          "⚠️  skipping due to unreliable SOL price (missing or non-positive price); skipping token-to-SOL sweeps.",
        ],
      ]);
      expect(errorSpy.mock.calls).toEqual([]);
    },
  );

  test("does not let a cached zero price block a current positive quote", async () => {
    const { rememberPriceLookup } = await import("../src/utils/price-service");
    rememberPriceLookup({ price: 0, identifier: WSOL_MINT }, { tokenMint: WSOL_MINT });
    expect(await run({ price: 100, resolvedAt: Date.now() })).toBe(1);
    expect(warnSpy.mock.calls).toEqual([]);
  });

  test("uses the provider timestamp only when the resolution time is missing", async () => {
    const now = 1_800_000_000_000;
    const clock = spyOn(Date, "now").mockReturnValue(now);
    try {
      expect(await run({ price: 100, resolvedAt: null, timestamp: now })).toBe(1);
      expect(await run({ price: 100, resolvedAt: now, timestamp: now + 1 })).toBe(1);
      expect(await run({ price: 100, resolvedAt: now + 1, timestamp: now })).toBe(0);
      expect(warnSpy.mock.calls).toEqual([
        [
          "⚠️  skipping due to unreliable SOL price (future timestamp); skipping token-to-SOL sweeps.",
        ],
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  test("allows a price within the drift limit of the cached one", async () => {
    const { rememberPriceLookup, __test_clearPriceServiceCache } =
      await import("../src/utils/price-service");
    rememberPriceLookup({ price: 100, identifier: WSOL_MINT }, { tokenMint: WSOL_MINT });
    try {
      expect(await run({ price: 110, resolvedAt: Date.now() })).toBe(1);
    } finally {
      __test_clearPriceServiceCache();
    }
  });

  test.each([
    [80, 1],
    [120, 1],
    [79, 0],
    [121, 0],
  ] as const)(
    "checks the production twenty-percent drift boundary for price %i",
    async (newPrice, swaps) => {
      const { rememberPriceLookup } = await import("../src/utils/price-service");
      rememberPriceLookup({ price: 100, identifier: WSOL_MINT }, { tokenMint: WSOL_MINT });

      expect(await run({ price: newPrice, resolvedAt: Date.now() })).toBe(swaps);
    },
  );

  test("skips swaps when the price jumped too far from the cached one", async () => {
    const { rememberPriceLookup, __test_clearPriceServiceCache } =
      await import("../src/utils/price-service");
    rememberPriceLookup({ price: 100, identifier: WSOL_MINT }, { tokenMint: WSOL_MINT });
    try {
      expect(await run({ price: 300, resolvedAt: Date.now() })).toBe(0);
      expect(logged(warnSpy, "price drift 200.00% exceeds")).toBe(true);
    } finally {
      __test_clearPriceServiceCache();
    }
  });
});

describe("token-to-SOL sweep details", () => {
  const baseWallet = async () => ({
    getOperatorKeypair: async () => await Keypair.generate(),
    getTokenMetadata: async () => ({ decimals: 6 }),
    formatSolBalance: String,
  });

  test("skips when only SOL is configured", async () => {
    await __test_sweepTokensToSol(
      (await baseWallet()) as any,
      {} as any,
      [
        { mint: WSOL_MINT, ticker: "WSOL" },
        { mint: "other", ticker: "SOL" },
      ] as any,
      () => ({}) as any,
      15,
      price(1),
      async () => 0n,
    );

    expect(logged(logSpy, "No sweepable tokens configured")).toBe(true);
  });

  test("skips empty balances and survives a failing swap", async () => {
    const tokens = [
      { mint: (await Keypair.generate()).publicKey.toBase58(), ticker: "EMPTY" },
      { mint: (await Keypair.generate()).publicKey.toBase58(), ticker: "FAIL" },
    ];
    await __test_sweepTokensToSol(
      (await baseWallet()) as any,
      { getBalance: async () => 0 } as any,
      tokens,
      () =>
        ({
          getQuote: async () => {
            throw new Error("no route");
          },
        }) as any,
      15,
      price(10),
      async (_connection: unknown, _owner: PublicKey, mint: PublicKey) =>
        mint.toBase58() === tokens[0]!.mint ? 0n : 10_000_000n,
    );

    expect(logged(logSpy, "No balance for EMPTY")).toBe(true);
    expect(logged(errorSpy, "Failed to sweep FAIL")).toBe(true);
  });
});

describe("WSOL unwrap with the default balance reader", () => {
  test("does not unwrap using an infinite SOL price", async () => {
    const payer = await Keypair.generate();
    const unwrapSolWithKeypair = mock(async () => ({ signature: "sig", remainingLamports: 0 }));
    await __test_unwrapWsolBalance(
      fake<WalletManager>({
        getTokenMetadata: async () => ({ decimals: 9 }),
        unwrapSolWithKeypair,
      }),
      fake<Connection>(),
      payer.publicKey,
      payer,
      price(Infinity),
      async () => 100_000n,
    );
    expect(unwrapSolWithKeypair).not.toHaveBeenCalled();
  });

  test("adds up every WSOL token account before unwrapping", async () => {
    const owner = (await Keypair.generate()).publicKey;
    const payer = await Keypair.generate();
    const unwrapSolWithKeypair = mock(async () => ({ signature: "sig", remainingLamports: 0 }));
    const connection = {
      getParsedTokenAccountsByOwner: async (
        requestedOwner: PublicKey,
        filter: { mint: PublicKey },
      ) => {
        expect(requestedOwner.toBase58()).toBe(owner.toBase58());
        expect(String(filter.mint.toBase58())).toBe(WSOL_MINT);
        return {
          value: [
            { account: { data: { parsed: { info: { tokenAmount: { amount: "30000000" } } } } } },
            { account: { data: { parsed: { info: { tokenAmount: { amount: "20000000" } } } } } },
          ],
        };
      },
    };

    await __test_unwrapWsolBalance(
      { getTokenMetadata: async () => ({ decimals: 9 }), unwrapSolWithKeypair } as any,
      connection as any,
      owner,
      payer,
      price(100),
    );

    expect(unwrapSolWithKeypair).toHaveBeenCalledWith({ owner, payer, amountLamports: 50_000_000 });
  });
});

describe("referral claims", () => {
  type SweepInputs = Parameters<typeof __test_runReferralSweep>;
  const referral = "GPBNTRmo26MRoaLSvRXwhWaQZhYjwVWgEkgwRZVU6x9U";

  test("the default provider reads referral token accounts from the connection", async () => {
    const payer = await Keypair.generate();
    const programs: string[] = [];
    const connection = {
      getTokenAccountsByOwner: async (_owner: PublicKey, filter: { programId: PublicKey }) => {
        programs.push(filter.programId.toBase58());
        return { value: [] };
      },
    };

    expect(await __test_runReferralSweep(connection as any, payer, referral, price(1))).toBe(0);
    expect(programs.sort()).toEqual(
      [TOKEN_PROGRAM_ID.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58()].sort(),
    );
    expect(logged(logSpy, "No referral token accounts found")).toBe(true);
  });

  const claimSetup = async (options: { transactions: unknown[]; confirmed?: unknown }) => {
    const payer = await Keypair.generate();
    const mint = (await Keypair.generate()).publicKey;
    const accountKey = (await Keypair.generate()).publicKey;
    const sent: Uint8Array[] = [];
    const connection = {
      getParsedAccountInfo: async () => ({ value: { data: { program: "spl-token" } } }),
      getLatestBlockhash: async (_commitment?: string) => ({
        blockhash: "11111111111111111111111111111111",
      }),
      sendRawTransaction: async (raw: Uint8Array) => {
        sent.push(raw);
        return `claim-${sent.length}`;
      },
      confirmTransaction: async () => ({ value: { err: null } }),
      getTransaction: async (_signature?: string, _options?: unknown) => options.confirmed ?? null,
    };
    const provider = {
      getReferralTokenAccountsV2: async () => ({
        tokenAccounts: [{ pubkey: accountKey, account: { mint, amount: 10_000_000_000n } }],
        token2022Accounts: [],
      }),
      claimAllV2: async () => options.transactions,
    };
    return { payer, mint, accountKey, sent, connection, provider };
  };
  const fakeTx = () => ({
    message: { recentBlockhash: "" },
    sign: mock(async () => {}),
    serialize: () => new Uint8Array([1, 2, 3]),
  });

  test("uses 9 decimals when the mint account is not parsed and nothing to claim is fine", async () => {
    const s = await claimSetup({ transactions: [] });

    // 10 tokens at 9 decimals * $1 = $10, above the $5 threshold.
    expect(
      await __test_runReferralSweep(
        s.connection as any,
        s.payer,
        referral,
        price(1),
        () => s.provider as any,
      ),
    ).toBe(0);
    expect(logged(logSpy, "Collecting Jupiter referral fees (~$10.00)")).toBe(true);
    expect(logged(logSpy, "No referral fee transactions to claim")).toBe(true);
  });

  test("does not claim a referral account priced at infinity", async () => {
    const s = await claimSetup({ transactions: [] });
    const claim = spyOn(s.provider, "claimAllV2");
    expect(
      await __test_runReferralSweep(
        s.connection as any,
        s.payer,
        referral,
        price(Infinity),
        () => s.provider as any,
      ),
    ).toBe(0);
    expect(claim).not.toHaveBeenCalled();
  });

  test("skips empty entries and sends each referral claim once in provider order", async () => {
    const first = { ...fakeTx(), serialize: () => new Uint8Array([8]) };
    const second = { ...fakeTx(), serialize: () => new Uint8Array([9]) };
    const s = await claimSetup({ transactions: [undefined, first, undefined, second] });
    expect(
      await __test_runReferralSweep(
        s.connection as unknown as SweepInputs[0],
        s.payer,
        referral,
        price(1),
        () => s.provider as unknown as ReturnType<NonNullable<SweepInputs[4]>>,
      ),
    ).toBe(2);
    expect(s.sent.map((raw) => Array.from(raw))).toEqual([[8], [9]]);
    // The log counts claims by their position in the provider list.
    expect(logSpy).toHaveBeenCalledWith("   ✅ Referral claim 2/4: claim-1");
    expect(logSpy).toHaveBeenCalledWith("   ✅ Referral claim 4/4: claim-2");
    expect(first.sign).toHaveBeenCalledTimes(1);
    expect(second.sign).toHaveBeenCalledTimes(1);
  });

  test.each([
    [300, 300_000],
    [0, 0],
    [null, 1_800_000_000_000],
  ] as const)(
    "signs each claim and records only an outgoing delta with block time %p",
    async (blockTime, timestamp) => {
      const tx = fakeTx();
      const s = await claimSetup({ transactions: [undefined, tx] });
      const incoming = (await Keypair.generate()).publicKey;
      const unchanged = (await Keypair.generate()).publicKey;
      const absent = (await Keypair.generate()).publicKey;
      const list = spyOn(s.provider, "getReferralTokenAccountsV2").mockResolvedValue({
        tokenAccounts: [s.accountKey, incoming, unchanged, absent].map((pubkey) => ({
          pubkey,
          account: { mint: s.mint, amount: 10_000_000_000n },
        })),
        token2022Accounts: [],
      });
      const clock = spyOn(Date, "now").mockReturnValue(1_800_000_000_321);
      const events: FinanceEventRecord[] = [];
      const history = TransactionHistory.getInstance();
      const record = spyOn(history, "recordFinanceEvent").mockImplementation((event) => {
        events.push(event);
      });
      const balance = (accountIndex: number, amount: string) => ({
        accountIndex,
        mint: s.mint.toBase58(),
        uiTokenAmount: { amount },
      });
      const confirmed = {
        slot: 12,
        blockTime,
        meta: {
          fee: 5000,
          preTokenBalances: [balance(1, "9"), balance(2, "3"), balance(3, "5")],
          postTokenBalances: [balance(1, "2"), balance(2, "8"), balance(3, "5")],
        },
        transaction: {
          message: { staticAccountKeys: [s.payer.publicKey, s.accountKey, incoming, unchanged] },
        },
      };
      const connection = { ...s.connection, getTransaction: async () => confirmed };
      try {
        const claims = await __test_runReferralSweep(
          connection as unknown as SweepInputs[0],
          s.payer,
          referral,
          price(1),
          () => s.provider as unknown as ReturnType<NonNullable<SweepInputs[4]>>,
        );

        expect(claims).toBe(1);
        expect(tx.message.recentBlockhash).toBe("11111111111111111111111111111111");
        expect(tx.sign).toHaveBeenCalledWith([s.payer]);
        expect(events).toEqual([
          {
            eventId: `jupiter:claim-1:${s.accountKey.toBase58()}:claimed`,
            source: "sweeper",
            category: "swap_fee",
            kind: "claimed",
            signature: "claim-1",
            account: s.accountKey.toBase58(),
            mint: s.mint.toBase58(),
            amountRaw: "7",
            networkFeeLamports: "5000",
            timestamp,
            slot: 12,
          },
        ]);
        expect(warnSpy.mock.calls).toEqual([]);
      } finally {
        record.mockRestore();
        clock.mockRestore();
        list.mockRestore();
      }
    },
  );

  test("a claim that cannot be recorded is still counted", async () => {
    const s = await claimSetup({ transactions: [fakeTx()] });
    (s.connection as any).getTransaction = async () => {
      throw new Error("rpc down");
    };

    expect(
      await __test_runReferralSweep(
        s.connection as any,
        s.payer,
        referral,
        price(1),
        () => s.provider as any,
      ),
    ).toBe(1);
    expect(logged(warnSpy, "Unable to record referral claim claim-1")).toBe(true);
  });

  test.each([
    ["an unconfirmed claim", null],
    ["a claim without meta", { slot: 1, blockTime: 1, meta: null, transaction: { message: {} } }],
  ])("%s records nothing and logs no ledger error", async (_label, confirmed) => {
    const s = await claimSetup({ transactions: [fakeTx()], confirmed });
    const record = spyOn(TransactionHistory.getInstance(), "recordFinanceEvent");
    try {
      expect(
        await __test_runReferralSweep(
          s.connection as unknown as SweepInputs[0],
          s.payer,
          referral,
          price(1),
          () => s.provider as unknown as ReturnType<NonNullable<SweepInputs[4]>>,
        ),
      ).toBe(1);
      expect(record).not.toHaveBeenCalled();
      expect(warnSpy.mock.calls).toEqual([]);
    } finally {
      record.mockRestore();
    }
  });

  test("reads the blockhash and the claim at confirmed commitment", async () => {
    const s = await claimSetup({ transactions: [fakeTx()] });
    const blockhash = spyOn(s.connection, "getLatestBlockhash");
    const transaction = spyOn(s.connection, "getTransaction");

    await __test_runReferralSweep(
      s.connection as unknown as SweepInputs[0],
      s.payer,
      referral,
      price(1),
      () => s.provider as unknown as ReturnType<NonNullable<SweepInputs[4]>>,
    );

    expect(blockhash.mock.calls).toEqual([["confirmed"]]);
    expect(transaction.mock.calls).toEqual([
      ["claim-1", { commitment: "confirmed", maxSupportedTransactionVersion: 0 }],
    ]);
  });
});

describe("sweepFees orchestration", () => {
  const context = (
    connection: Record<string, unknown> = {},
    program: Record<string, unknown> = {},
  ) =>
    (() => ({
      provider: { connection: { getBalance: async () => 0, ...connection } },
      program: { programId: new PublicKey("11111111111111111111111111111112"), ...program },
    })) as any;

  test("keeps going after token, referral and swap failures", async () => {
    const admin = await Keypair.generate();
    const result = await sweepFees({
      walletManager: { getOperatorKeypair: async () => admin, formatSolBalance: String } as any,
      tokenConfigs: [{ mint: "A", ticker: "AAA" }],
      referralAccount: "referral",
      priceResolver: price(1),
      contextFactory: context(),
      tokenFeeProcessor: async () => {
        throw new Error("withdraw failed");
      },
      referralSweeper: async () => {
        throw new Error("claim failed");
      },
      tokenToSolSweeper: async () => {
        throw new Error("swap failed");
      },
    });

    expect(result).toEqual({ tokenWithdrawals: 0, referralClaims: 0 });
    expect(logged(errorSpy, "Failed withdrawing referral fees")).toBe(true);
    expect(logged(errorSpy, "Failed to sweep tokens to SOL")).toBe(true);
    expect(logged(errorSpy, "Failed withdrawing AAA")).toBe(contractCapabilities.gameTokenAccount);
  });

  test("counts successful token withdrawals and ignores an invalid threshold", async () => {
    const admin = await Keypair.generate();
    const result = await sweepFees({
      walletManager: { getOperatorKeypair: async () => admin, formatSolBalance: String } as any,
      tokenConfigs: [
        { mint: "A", ticker: "AAA" },
        { mint: "B", ticker: "BBB" },
      ],
      referralAccount: "referral",
      solUsdThreshold: -1,
      enableSwapToSol: false,
      contextFactory: context(),
      tokenFeeProcessor: async (_program, _connection, _wallet, _payer, _operator, token) =>
        token.ticker === "AAA",
      referralSweeper: async () => 0,
    });

    expect(result.tokenWithdrawals).toBe(contractCapabilities.gameTokenAccount ? 1 : 0);
  });

  test("legacy game fee sweeping counts only successful withdrawals and continues after an error", async () => {
    const admin = await Keypair.generate();
    const wallet = {
      getOperatorKeypair: async () => admin,
      formatSolBalance: String,
    } as unknown as NonNullable<FeeSweepOptions["walletManager"]>;
    const tokenConfigs = [
      { mint: "one", ticker: "ONE" },
      { mint: "bad", ticker: "BAD" },
      { mint: "empty", ticker: "EMPTY" },
      { mint: "two", ticker: "TWO" },
    ];
    const visited: string[] = [];
    const failure = new Error("withdraw failed");
    const result = await sweepFees({
      walletManager: wallet,
      tokenConfigs,
      referralAccount: "referral",
      enableSwapToSol: false,
      contextFactory: context(),
      tokenFeeProcessor: async (_program, _connection, actualWallet, payer, _operator, token) => {
        expect(actualWallet).toBe(wallet);
        expect(payer).toBe(admin);
        visited.push(token.ticker);
        if (token.ticker === "BAD") throw failure;
        return token.ticker !== "EMPTY";
      },
      referralSweeper: async () => 3,
    });

    if (contractCapabilities.gameTokenAccount) {
      expect(visited).toEqual(["ONE", "BAD", "EMPTY", "TWO"]);
      expect(result).toEqual({ tokenWithdrawals: 2, referralClaims: 3 });
      expect(errorSpy.mock.calls).toEqual([["❌ Failed withdrawing BAD:", failure]]);
    } else {
      expect(visited).toEqual([]);
      expect(result).toEqual({ tokenWithdrawals: 0, referralClaims: 3 });
      expect(errorSpy.mock.calls).toEqual([]);
    }
  });

  test("builds the default swap manager for token sweeps", async () => {
    const admin = await Keypair.generate();
    let manager: unknown;
    await sweepFees({
      walletManager: {
        getOperatorKeypair: async () => admin,
        formatSolBalance: String,
        getTokenMetadata: async () => ({ decimals: 9 }),
      } as any,
      tokenConfigs: [],
      referralAccount: "referral",
      priceResolver: price(1),
      contextFactory: context(),
      referralSweeper: async () => 0,
      balanceFetcher: async () => 0n,
      tokenToSolSweeper: async (_wallet, connection, _tokens, factory) => {
        manager = factory(connection, {} as any);
      },
    });

    const { SwapManager } = await import("../src/utils/swap-manager");
    expect(manager).toBeInstanceOf(SwapManager);
  });

  describe("game fee withdrawal", () => {
    const setupWithdrawal = async (options: {
      feeAmount?: bigint;
      hasConfig?: boolean;
      tokenProgram?: PublicKey;
      confirmed?: unknown;
    }) => {
      const admin = await Keypair.generate();
      const mint = (await Keypair.generate()).publicKey;
      const sent: unknown[][] = [];
      const events: any[] = [];
      const wallet = {
        formatTokenBalance: String,
        getTokenMetadata: async () => ({ decimals: 6 }),
        ensureAssociatedTokenAccount: async () => ({
          address: (await Keypair.generate()).publicKey,
          instructions: [],
          programId: options.tokenProgram ?? TOKEN_PROGRAM_ID,
        }),
        sendAndConfirmWithResubmits: async (...args: unknown[]) => {
          sent.push(args);
          return "withdraw-sig";
        },
      };
      const program = {
        programId: new PublicKey("11111111111111111111111111111112"),
        account: {
          gameToken: { fetch: async () => ({ feeAmount: options.feeAmount ?? 10_000_000n }) },
        },
        methods: {
          withdrawTokenFee: () => ({
            accounts: () => ({ instruction: async () => ({ ix: "withdraw" }) }),
          }),
        },
      };
      const connection = {
        getAccountInfo: async () => (options.hasConfig === false ? null : { data: [] }),
        getTransaction: async () => options.confirmed ?? null,
      };
      const record = spyOn(
        TransactionHistory.getInstance(),
        "recordFinanceEvent",
      ).mockImplementation((event: any) => {
        events.push(event);
      });
      try {
        const withdrawn = await __test_processTokenFee(
          program as any,
          connection as any,
          wallet as any,
          admin,
          admin,
          { mint: mint.toBase58(), ticker: "TKN" },
          price(1),
        );
        return { withdrawn, sent, events, mint };
      } finally {
        record.mockRestore();
      }
    };

    test("withdraws pending fees and records the claim", async () => {
      const { withdrawn, sent, events, mint } = await setupWithdrawal({
        confirmed: { slot: 4, blockTime: 50, meta: { fee: 5000 } },
      });

      expect(withdrawn).toBe(true);
      expect((sent[0]![0] as unknown[]).at(-1)).toEqual({ ix: "withdraw" });
      expect(sent[0]![2]).toEqual({ operationLabel: "Withdraw TKN fees" });
      expect(events).toEqual([
        expect.objectContaining({
          eventId: `program:withdraw-sig:claim:${mint.toBase58()}`,
          kind: "claimed",
          amountRaw: "10000000",
          networkFeeLamports: "5000",
          timestamp: 50_000,
          slot: 4,
        }),
      ]);
    });

    test("an unconfirmed withdrawal is counted without a ledger entry", async () => {
      const { withdrawn, events } = await setupWithdrawal({});
      expect(withdrawn).toBe(true);
      expect(events).toEqual([]);
    });

    test.each([
      ["no configuration", { hasConfig: false }],
      ["no pending fees", { feeAmount: 0n }],
      ["fees below the threshold", { feeAmount: 1n }],
    ])("skips a token with %s", async (_label, options) => {
      const { withdrawn, sent } = await setupWithdrawal(options);
      expect(withdrawn).toBe(false);
      expect(sent).toEqual([]);
    });

    test("refuses Token-2022 mints", async () => {
      await expect(setupWithdrawal({ tokenProgram: TOKEN_2022_PROGRAM_ID })).rejects.toThrow(
        "Timba only supports legacy SPL Token mints",
      );
    });

    test("a withdrawal that cannot be recorded is still counted", async () => {
      const { withdrawn } = await setupWithdrawal({
        confirmed: {
          get slot(): number {
            throw new Error("bad response");
          },
          meta: {},
        },
      });
      expect(withdrawn).toBe(true);
      expect(logged(warnSpy, "Unable to record game-fee withdrawal withdraw-sig")).toBe(true);
    });
  });
});
