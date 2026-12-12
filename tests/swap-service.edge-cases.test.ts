import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Keypair } from "#solana";
import { SwapService, type SwapBackend } from "../src/utils/swap/service";
import { TransactionHistory } from "../src/utils/transaction-history";
import { fake } from "./helpers/fakes";
import type { WalletManager } from "../src/utils/wallet";
import { FeeBudgetManager } from "../src/utils/fee-budget";
import type { SwapQuote, SwapRequest } from "../src/utils/swap/types";

const formatSol = (lamports: number) => `${lamports / 1e9}`;

const makeWallet = (balance: number, fee: number | bigint | null = 5_000) =>
  fake<WalletManager>({
    getConnection: () => ({
      rpcEndpoint: "http://test-swap-service",
      getBalance: async () => balance,
      getAccountInfo: async () => null,
      getMinimumBalanceForRentExemption: async () => 2_039_280,
      getTransaction: async () => (fee === null ? null : { meta: { fee } }),
    }),
    formatSolBalance: formatSol,
  });

const makeBackend = (signature = "sig-test") => {
  const executed: unknown[] = [];
  const backend: SwapBackend = {
    getQuote: async () => {
      throw new Error("not used");
    },
    executeJupiterSwap: async (_request, quote) => {
      executed.push(quote);
      return signature;
    },
    executeWrapSwap: async () => "wrap-sig",
    executeUnwrapSwap: async () => "unwrap-sig",
  };
  return { backend, executed };
};

const adminQuote = (overrides: Record<string, unknown> = {}) =>
  ({
    inputMint: "MintIn",
    outputMint: "MintOut",
    inputAmountRaw: "1000",
    outputAmount: "2000",
    provider: "jupiter",
    integrator: { payerKind: "admin", payer: "AdminKey", closeAuthority: "AdminKey" },
    ...overrides,
  }) as any;

describe("SwapService", () => {
  let errorSpy: ReturnType<typeof spyOn>;
  let recordSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    errorSpy = spyOn(console, "error").mockImplementation(() => {});
    recordSpy = spyOn(TransactionHistory.getInstance(), "recordSwap").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    recordSpy.mockRestore();
  });

  test("treats an amount beyond the safe integer range as exceeding the balance", async () => {
    const { backend } = makeBackend();
    const service = new SwapService(makeWallet(1_000_000), backend);
    const user = await Keypair.generate();
    const hugeAmount = (BigInt(Number.MAX_SAFE_INTEGER) * 4n).toString();

    await expect(
      service.ensureUserSolBufferForSwap(
        { inputMint: "SOL", inputAmountRaw: hugeAmount } as any,
        user,
      ),
    ).rejects.toThrow(/Insufficient balance/);
  });

  test("clamps the reported deficit when the shortfall exceeds the safe integer range", async () => {
    const { backend } = makeBackend();
    const maxSafe = Number.MAX_SAFE_INTEGER;
    const service = new SwapService(makeWallet(maxSafe), backend);
    const user = await Keypair.generate();
    const hugeAmount = (BigInt(maxSafe) * 4n).toString();

    await expect(
      service.ensureUserSolBufferForSwap(
        { inputMint: "SOL", inputAmountRaw: hugeAmount } as any,
        user,
      ),
    ).rejects.toThrow(`keep ${formatSol(maxSafe)} more SOL before retrying`);
  });

  test("records sponsor cost from the confirmed fee and omits an absent reimbursement", async () => {
    const { backend, executed } = makeBackend("sig-sponsor");
    const service = new SwapService(makeWallet(10_000_000, 7_500n), backend);
    const user = await Keypair.generate();
    const quote = adminQuote({
      providerQuote: { signatureFeeLamports: 5_000, prioritizationFeeLamports: 1_000 },
    });

    expect(await service.execute(quote, user)).toBe("sig-sponsor");

    expect(executed).toEqual([quote]);
    expect(recordSpy).toHaveBeenCalledTimes(1);
    const recorded = recordSpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(recorded["signature"]).toBe("sig-sponsor");
    expect(recorded["sponsor_cost_lamports"]).toBe("7500");
    expect(recorded["sponsor_reimbursement_lamports"]).toBeUndefined();
    expect(recorded["sponsor_cost_estimated"]).toBe(false);
  });

  test("estimates sponsor cost from the quote when the confirmed fee is unavailable", async () => {
    const { backend } = makeBackend("sig-estimated");
    const service = new SwapService(makeWallet(10_000_000, null), backend);
    const user = await Keypair.generate();

    await service.execute(
      adminQuote({
        providerQuote: { signatureFeeLamports: 5_000, prioritizationFeeLamports: 1_000 },
        executionSponsorReimbursementLamports: 3_000,
      }),
      user,
    );

    const recorded = recordSpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(recorded["sponsor_cost_lamports"]).toBe("6000");
    expect(recorded["sponsor_reimbursement_lamports"]).toBe("3000");
    expect(recorded["sponsor_cost_estimated"]).toBe(true);
  });

  test("still returns the signature when recording swap statistics fails", async () => {
    const { backend } = makeBackend("sig-recorded-badly");
    const service = new SwapService(makeWallet(10_000_000), backend);
    const user = await Keypair.generate();
    const failure = new Error("history db locked");
    recordSpy.mockImplementation(() => {
      throw failure;
    });

    expect(await service.execute(adminQuote(), user)).toBe("sig-recorded-badly");
    expect(errorSpy).toHaveBeenCalledWith("Failed to record swap statistics:", failure);
  });
});

describe("SwapService records and requests", () => {
  const WSOL = "So11111111111111111111111111111111111111112";
  let errorSpy: ReturnType<typeof spyOn>;
  let recordSpy: ReturnType<typeof spyOn>;
  let budgetSpy: ReturnType<typeof spyOn>;
  /** What the fee budget answers for the live wrap buffer: a number, or a failure to throw. */
  let liveWrapBuffer: number | Error;

  beforeEach(() => {
    liveWrapBuffer = 10_000;
    errorSpy = spyOn(console, "error").mockImplementation(() => {});
    recordSpy = spyOn(TransactionHistory.getInstance(), "recordSwap").mockImplementation(() => {});
    budgetSpy = spyOn(FeeBudgetManager, "getInstance").mockReturnValue(
      fake<FeeBudgetManager>({
        getWrapFeeBufferLamports: async () => {
          if (liveWrapBuffer instanceof Error) throw liveWrapBuffer;
          return liveWrapBuffer;
        },
        getDefaultWrapFeeBufferLamports: () => 5_000,
      }),
    );
  });

  afterEach(() => {
    errorSpy.mockRestore();
    recordSpy.mockRestore();
    budgetSpy.mockRestore();
  });

  const recorded = (): Record<string, unknown> => {
    expect(recordSpy).toHaveBeenCalledTimes(1);
    return recordSpy.mock.calls[0]?.[0] as Record<string, unknown>;
  };

  /** A wallet whose connection counts confirmed transaction reads. */
  const countingWallet = (balance: number, fee: bigint | null) => {
    const reads: unknown[] = [];
    const unwrapChecks: unknown[][] = [];
    const wallet = fake<WalletManager>({
      getConnection: () => ({
        rpcEndpoint: "http://test-swap-service",
        getBalance: async () => balance,
        getAccountInfo: async () => null,
        getMinimumBalanceForRentExemption: async () => 2_039_280,
        getTransaction: async (signature: unknown) => {
          reads.push(signature);
          return fee === null ? null : { meta: { fee } };
        },
      }),
      formatSolBalance: formatSol,
      getUnwrapFeeShortfall: async (...args: unknown[]) => {
        unwrapChecks.push(args);
        return 0;
      },
    });
    return { wallet, reads, unwrapChecks };
  };

  const capturingBackend = () => {
    const requests: Parameters<SwapBackend["executeJupiterSwap"]>[0][] = [];
    const quoteRequests: Parameters<SwapBackend["getQuote"]>[0][] = [];
    const backend: SwapBackend = {
      getQuote: async (request) => {
        quoteRequests.push(request);
        return fake<SwapQuote>({ provider: "jupiter", outputAmount: "42" });
      },
      executeJupiterSwap: async (request) => {
        requests.push(request);
        return "sig-captured";
      },
      executeWrapSwap: async () => "wrap-sig",
      executeUnwrapSwap: async () => "unwrap-sig",
    };
    return { backend, requests, quoteRequests };
  };

  const tokenQuote = (overrides: Partial<SwapQuote> = {}): SwapQuote =>
    fake<SwapQuote>({
      inputMint: "MintIn",
      outputMint: "MintOut",
      inputAmountRaw: "1000",
      outputAmount: "2000",
      provider: "jupiter",
      ...overrides,
    });

  test("a swap the user pays for records no sponsor cost and reads no transaction fee", async () => {
    const { wallet, reads } = countingWallet(10_000_000, 7_500n);
    const service = new SwapService(wallet, capturingBackend().backend);

    await service.execute(tokenQuote(), await Keypair.generate());

    const row = recorded();
    expect(row).not.toHaveProperty("sponsor_cost_lamports");
    expect(row).not.toHaveProperty("sponsor_reimbursement_lamports");
    expect(row).not.toHaveProperty("sponsor_cost_estimated");
    expect(reads).toEqual([]);
  });

  test("a sponsored swap with no confirmed fee and no quoted fee records no cost", async () => {
    const { wallet, reads } = countingWallet(10_000_000, null);
    const service = new SwapService(wallet, capturingBackend().backend);

    await service.execute(
      tokenQuote({
        integrator: fake<NonNullable<SwapQuote["integrator"]>>({ payerKind: "admin" }),
      }),
      await Keypair.generate(),
    );

    const row = recorded();
    expect(row["sponsor_cost_lamports"]).toBeUndefined();
    expect(row["sponsor_cost_estimated"]).toBe(false);
    expect(reads).toEqual(["sig-captured"]);
  });

  test("records the executed fee mint before the quoted one, and whether the referral applied", async () => {
    const { wallet } = countingWallet(10_000_000, null);
    const service = new SwapService(wallet, capturingBackend().backend);
    const user = await Keypair.generate();

    await service.execute(
      tokenQuote({
        executionFeeMint: "ExecutedFeeMint",
        executionReferralApplied: true,
        providerQuote: fake<NonNullable<SwapQuote["providerQuote"]>>({ feeMint: "QuotedFeeMint" }),
      }),
      user,
    );
    expect(recorded()).toMatchObject({ fee_mint: "ExecutedFeeMint", referral_applied: true });

    recordSpy.mockClear();
    await service.execute(
      tokenQuote({
        executionReferralApplied: false,
        providerQuote: fake<NonNullable<SwapQuote["providerQuote"]>>({ feeMint: "QuotedFeeMint" }),
      }),
      user,
    );
    expect(recorded()).toMatchObject({ fee_mint: "QuotedFeeMint", referral_applied: false });

    recordSpy.mockClear();
    await service.execute(tokenQuote(), user);
    expect(recorded()["referral_applied"]).toBe(false);
    expect(recorded()["fee_mint"]).toBeUndefined();
  });

  test("executes with the quote's decimals, tickers and integrator", async () => {
    const { wallet } = countingWallet(10_000_000, null);
    const { backend, requests } = capturingBackend();
    const integrator = fake<NonNullable<SwapQuote["integrator"]>>({ payerKind: "user" });
    const user = await Keypair.generate();

    await new SwapService(wallet, backend).execute(
      tokenQuote({
        inputDecimals: 6,
        outputDecimals: 5,
        inputTicker: "AAA",
        outputTicker: "BBB",
        integrator,
      }),
      user,
    );

    expect(requests).toEqual([
      {
        inputMint: "MintIn",
        outputMint: "MintOut",
        amount: "1000",
        userKeypair: user,
        inputDecimals: 6,
        outputDecimals: 5,
        inputTicker: "AAA",
        outputTicker: "BBB",
        integrator,
      },
    ]);
    expect(recorded()).toMatchObject({ input_ticker: "AAA", output_ticker: "BBB" });
  });

  test("executes a quote without display data with nine decimals and a placeholder ticker", async () => {
    const { wallet } = countingWallet(10_000_000, null);
    const { backend, requests } = capturingBackend();
    const user = await Keypair.generate();

    await new SwapService(wallet, backend).execute(tokenQuote(), user);

    expect(requests).toEqual([
      {
        inputMint: "MintIn",
        outputMint: "MintOut",
        amount: "1000",
        userKeypair: user,
        inputDecimals: 9,
        outputDecimals: 9,
        inputTicker: "TOKEN",
        outputTicker: "TOKEN",
        integrator: null,
      },
    ]);
    expect(recorded()).toMatchObject({ input_ticker: "TOKEN", output_ticker: "TOKEN" });
  });

  describe("prepareSwap", () => {
    const request = (integrator?: SwapRequest["integrator"]): SwapRequest =>
      fake<SwapRequest>({
        inputMint: "MintIn",
        outputMint: "MintOut",
        amount: "1000",
        inputDecimals: 6,
        outputDecimals: 5,
        inputTicker: "AAA",
        outputTicker: "BBB",
        ...(integrator === undefined ? {} : { integrator }),
      });
    const explicit = fake<NonNullable<SwapRequest["integrator"]>>({ payerKind: "admin" });
    const fromRequest = fake<NonNullable<SwapRequest["integrator"]>>({ payerKind: "user" });

    test("asks for a quote with the explicit integrator before the request's own", async () => {
      const { wallet } = countingWallet(0, null);
      const { backend, quoteRequests } = capturingBackend();

      const quote = await new SwapService(wallet, backend).prepareSwap(
        request(fromRequest),
        explicit,
      );

      expect(quoteRequests).toHaveLength(1);
      expect(quoteRequests[0]?.integrator).toBe(explicit);
      expect(quote).toEqual(
        fake<SwapQuote>({
          provider: "jupiter",
          outputAmount: "42",
          inputDecimals: 6,
          outputDecimals: 5,
          inputTicker: "AAA",
          outputTicker: "BBB",
        }),
      );
    });

    test("falls back to the request's integrator, then to none", async () => {
      const { wallet } = countingWallet(0, null);
      const { backend, quoteRequests } = capturingBackend();
      const service = new SwapService(wallet, backend);

      await service.prepareSwap(request(fromRequest));
      await service.prepareSwap(request());

      expect(quoteRequests.map(({ integrator }) => integrator)).toEqual([fromRequest, null]);
    });
  });

  describe("the SOL the user must keep", () => {
    const solQuote = (overrides: Partial<SwapQuote> = {}): SwapQuote =>
      fake<SwapQuote>({
        inputMint: "SOL",
        outputMint: WSOL,
        inputAmountRaw: "1000000",
        ...overrides,
      });
    const refusal = async (balance: number, quote: SwapQuote): Promise<string> => {
      const { wallet } = countingWallet(balance, null);
      const service = new SwapService(wallet, capturingBackend().backend);
      const error = await service.ensureUserSolBufferForSwap(quote, await Keypair.generate()).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(Error);
      return (error as Error).message;
    };

    test("a wrap that opens a WSOL account needs its rent, the priority fee and the live fee buffer", async () => {
      // Route: 2,039,280 rent + 300,000 priority + 10,000 fee buffer = 2,349,280.
      // Padding: a quarter of the route, rounded up, plus 200,000 = 787,320. Required: the route.
      const message = await refusal(
        1_000_000 + 2_349_279,
        solQuote({
          provider: "wrap",
          providerQuote: fake<NonNullable<SwapQuote["providerQuote"]>>({
            router: "wrap-router",
            prioritizationFeeLamports: 300_000,
          }),
        }),
      );

      expect(message).toBe(
        "This route (wrap-router) needs 0.00234928 SOL for rent and expects you to keep 0.00234928 SOL in the wallet. Reduce the swap amount or keep 1e-9 more SOL before retrying.",
      );
    });

    test("one lamport more is enough for the same wrap", async () => {
      const { wallet } = countingWallet(1_000_000 + 2_349_280, null);
      const service = new SwapService(wallet, capturingBackend().backend);

      expect(
        await service.ensureUserSolBufferForSwap(
          solQuote({
            provider: "wrap",
            providerQuote: fake<NonNullable<SwapQuote["providerQuote"]>>({
              router: "wrap-router",
              prioritizationFeeLamports: 300_000,
            }),
          }),
          await Keypair.generate(),
        ),
      ).toBe(0n);
    });

    test("a failed live fee read falls back to the default wrap buffer and names the provider", async () => {
      liveWrapBuffer = new Error("fee RPC failed");

      // Route: 2,039,280 rent + 5,000 default buffer = 2,044,280.
      expect(await refusal(1_000_000, solQuote({ provider: "wrap" }))).toBe(
        "This route (wrap) needs 0.00204428 SOL for rent and expects you to keep 0.00204428 SOL in the wallet. Reduce the swap amount or keep 0.00204428 more SOL before retrying.",
      );
    });

    test("a routed SOL swap without route costs keeps the base buffer and is named iris", async () => {
      // No route cost: the 500,000 lamport base buffer is the largest requirement.
      expect(await refusal(1_000_000 + 499_999, solQuote())).toBe(
        "This route (iris) needs 0 SOL for rent and expects you to keep 0.0005 SOL in the wallet. Reduce the swap amount or keep 1e-9 more SOL before retrying.",
      );
    });

    test("a quote without a raw amount only needs the base buffer", async () => {
      const { wallet } = countingWallet(500_000, null);
      const service = new SwapService(wallet, capturingBackend().backend);

      expect(
        await service.ensureUserSolBufferForSwap(
          solQuote({ inputAmountRaw: "" }),
          await Keypair.generate(),
        ),
      ).toBe(0n);
    });

    test.each([
      [
        "the raw amount when the quote has one",
        { inputAmountRaw: "5000", inputAmount: "0.000005" },
        5000,
      ],
      ["the display amount when it has no raw amount", { inputAmount: "7000" }, 7000],
    ])("an unwrap checks the fee shortfall for %s", async (_case, amounts, expected) => {
      const { wallet, unwrapChecks } = countingWallet(0, null);
      const service = new SwapService(wallet, capturingBackend().backend);
      const user = await Keypair.generate();

      expect(
        await service.ensureUserSolBufferForSwap(
          fake<SwapQuote>({ inputMint: WSOL, outputMint: "SOL", provider: "unwrap", ...amounts }),
          user,
        ),
      ).toBe(0n);
      expect(unwrapChecks).toEqual([[user, expected]]);
    });
  });
});
