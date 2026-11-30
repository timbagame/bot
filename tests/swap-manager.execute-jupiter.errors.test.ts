import { Buffer } from "buffer";
import { describe, expect, spyOn, test } from "bun:test";
import { Connection, Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "#solana";
import { AccountLayout, AccountState, TOKEN_PROGRAM_ID } from "#token";
import type { IntegratorSwapParams } from "../src/utils/integrator-fees";
import type { JupiterOrderResponse } from "../src/utils/jupiter";
import { SwapManager } from "../src/utils/swap-manager";
import { WalletManager } from "../src/utils/wallet";
import { calculateRouteCosts, DEFAULT_ROUTE_LAMPORTS_PADDING } from "../src/utils/swap/route-cost";

const buildBase64Tx = (payer: Keypair): string => {
  const message = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: "11111111111111111111111111111111",
    instructions: [],
  }).compileToV0Message();

  const tx = new VersionedTransaction(message);
  return Buffer.from(tx.serialize()).toString("base64");
};

describe("SwapManager.executeJupiterTransaction errors", () => {
  test("throws friendly error when deserialization fails before hitting execute", async () => {
    const wallet = {} as any;
    const connection = {} as any;
    const sm = new SwapManager(connection, wallet);
    const user = await Keypair.generate();
    (sm as any).jupiterClient.executeOrder = async () => {
      throw new Error("execute should not be called");
    };

    await expect(
      (sm as any).executeJupiterTransaction("not-base64-!!", "req-1", [user]),
    ).rejects.toThrow(/Failed to execute Jupiter transaction/);
  });

  test("surfaces execute endpoint errors", async () => {
    const wallet = {} as any;
    const connection = {} as any;
    const sm = new SwapManager(connection, wallet);
    const user = await Keypair.generate();
    const base64Tx = buildBase64Tx(user);

    (sm as any).jupiterClient.executeOrder = async () => ({
      status: "Failed",
      errorMessage: "Minimum $10 for gasless",
    });

    await expect((sm as any).executeJupiterTransaction(base64Tx, "req-2", [user])).rejects.toThrow(
      "Minimum $10 for gasless",
    );
  });
});

describe("SwapManager.executeJupiterSwap requestId handling", () => {
  test("continues when swapResponse requestId differs from quote provider", async () => {
    const connection = new Connection("http://localhost:8899", "confirmed");
    const wallet = WalletManager.createForTest(
      "test walk nut penalty hip pave soap entry language right filter choice",
      { connection, fetch: globalThis.fetch as any, timeNow: () => Date.now() },
    );
    const sm = new SwapManager(connection, wallet);
    (sm as any).createTokenAccountsIfNeeded = async () => [];
    (sm as any).executeJupiterTransaction = async () => "SIG";

    const user = await Keypair.generate();
    const message = new TransactionMessage({
      payerKey: user.publicKey,
      recentBlockhash: "11111111111111111111111111111111",
      instructions: [],
    }).compileToV0Message();
    const transaction = new VersionedTransaction(message);
    (sm as any).jupiterClient.getSwapTransaction = async () => ({
      swapTransaction: Buffer.from(transaction.serialize()).toString("base64"),
      requestId: "req-exec",
    });

    const quote = {
      inputMint: "So11111111111111111111111111111111111111112",
      outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      inputAmount: "1000",
      inputAmountRaw: "1000",
      outputAmount: "2000",
      estimatedRate: 2,
      slippage: 1,
      provider: "jupiter" as const,
      providerQuote: {
        inputMint: "So11111111111111111111111111111111111111112",
        outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        inAmount: "1000",
        outAmount: "2000",
        otherAmountThreshold: "0",
        swapMode: "ExactIn",
        slippageBps: 100,
        priceImpactPct: "0",
        routePlan: [],
        requestId: "req-quote",
      },
      providerQuoteTimestamp: Date.now(),
    };

    await expect(
      sm.executeJupiterSwap(
        {
          inputMint: quote.inputMint,
          outputMint: quote.outputMint,
          amount: quote.inputAmount,
          userKeypair: user,
          inputDecimals: 9,
          outputDecimals: 6,
          inputTicker: "SOL",
          outputTicker: "USDC",
        },
        quote,
      ),
    ).resolves.toBe("SIG");
  });
});

describe("SwapManager.ensureAdminCanCoverRoute", () => {
  const buildSwapManagerWithBalance = (balance: number): SwapManager => {
    const walletStub = {
      getConnection: () =>
        ({
          getBalance: async () => balance,
        }) as unknown as Connection,
      formatSolBalance: (lamports: number) => `${lamports} lamports`,
    } as unknown as WalletManager;
    return new SwapManager({} as Connection, walletStub);
  };

  const buildBaseOrder = (overrides?: Partial<JupiterOrderResponse>): JupiterOrderResponse => ({
    mode: "ExactIn",
    inputMint: "So11111111111111111111111111111111111111112",
    outputMint: "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump",
    inAmount: "1000",
    outAmount: "2000",
    otherAmountThreshold: "0",
    swapMode: "ExactIn",
    slippageBps: 100,
    priceImpactPct: "0",
    routePlan: [],
    requestId: "route-rent",
    router: "iris",
    ...overrides,
  });

  const baseIntegrator: IntegratorSwapParams = {
    referralAccount: "dummy",
    referralFee: 100,
    payer: "payer",
    closeAuthority: "close",
    payerKind: "admin",
    adminRequiredLamports: 10_000_000,
  };

  test("allows admin to cover rent-heavy Jupiter routes when balanced", async () => {
    const swapManager = buildSwapManagerWithBalance(13_000_000);
    const integrator = { ...baseIntegrator };
    const order = buildBaseOrder({
      rentFeeLamports: 2_000_000,
      prioritizationFeeLamports: 300_000,
      signatureFeeLamports: 10_000,
    });

    await expect(
      (swapManager as any).ensureAdminCanCoverRoute(
        integrator,
        order,
        (await Keypair.generate()).publicKey,
      ),
    ).resolves.toBeUndefined();

    const helperCosts = calculateRouteCosts(order, {
      paddingRatio: 0.25,
      paddingRounding: "round",
      minPaddingLamports: DEFAULT_ROUTE_LAMPORTS_PADDING,
      baseRequiredLamports: integrator.adminRequiredLamports ?? 0,
      requiredStrategy: "sum",
    });

    expect(integrator.adminRouteLamports).toBe(helperCosts.routeLamports);
  });

  test.each([
    ["base", 0, 0, 0, 0, 0, 10_000_000],
    ["rent-heavy", 2_000_000, 300_000, 10_000, 2_310_000, 577_500, 12_887_500],
  ] as const)(
    "accepts the exact %s requirement and logs its route costs",
    async (
      kind,
      rentFeeLamports,
      prioritizationFeeLamports,
      signatureFeeLamports,
      routeLamports,
      paddingLamports,
      requiredLamports,
    ) => {
      const manager = buildSwapManagerWithBalance(requiredLamports);
      const integrator = { ...baseIntegrator };
      const order = buildBaseOrder({
        rentFeeLamports,
        prioritizationFeeLamports,
        signatureFeeLamports,
      });
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        await expect(
          manager["ensureAdminCanCoverRoute"](integrator, order, PublicKey.default),
        ).resolves.toBeUndefined();

        expect(integrator.adminRouteLamports).toBe(routeLamports);
        expect(log.mock.calls).toEqual([
          [
            kind === "base"
              ? "Admin payer route check"
              : "Admin payer route check (rent-heavy path)",
            {
              adminBalance: requiredLamports,
              requiredLamports,
              routeLamports,
              paddingLamports,
              routeRequestId: "route-rent",
              router: "iris",
              payerKind: "admin",
            },
          ],
          ...(kind === "base"
            ? []
            : [
                [
                  "Route iris needs 2310000 lamports SOL for rent/priority. Admin payer will cover it (adds 577500 lamports padding).",
                ],
              ]),
        ]);
      } finally {
        log.mockRestore();
      }
    },
  );

  test("throws when the admin wallet balance is below the total requirement", async () => {
    const swapManager = buildSwapManagerWithBalance(5_000_000);
    const integrator = { ...baseIntegrator, adminRequiredLamports: 8_000_000 };
    const order = buildBaseOrder({
      rentFeeLamports: 0,
      prioritizationFeeLamports: 0,
      signatureFeeLamports: 0,
    });

    const helperCosts = calculateRouteCosts(order, {
      paddingRatio: 0.25,
      paddingRounding: "round",
      minPaddingLamports: DEFAULT_ROUTE_LAMPORTS_PADDING,
      baseRequiredLamports: integrator.adminRequiredLamports ?? 0,
      requiredStrategy: "sum",
    });

    await expect(
      (swapManager as any).ensureAdminCanCoverRoute(
        integrator,
        order,
        (await Keypair.generate()).publicKey,
      ),
    ).rejects.toThrow(new RegExp(`${helperCosts.requiredLamports} lamports`));
  });

  test("throws when admin balance is insufficient for rent-heavy padded requirement", async () => {
    const routeLamports = 2_000_000;
    const integrator = { ...baseIntegrator };
    const order = buildBaseOrder({
      rentFeeLamports: routeLamports,
      prioritizationFeeLamports: 300_000,
      signatureFeeLamports: 10_000,
    });

    const helperCosts = calculateRouteCosts(order, {
      paddingRatio: 0.25,
      paddingRounding: "round",
      minPaddingLamports: DEFAULT_ROUTE_LAMPORTS_PADDING,
      baseRequiredLamports: integrator.adminRequiredLamports ?? 0,
      requiredStrategy: "sum",
    });

    const swapManager = buildSwapManagerWithBalance(helperCosts.requiredLamports - 1);

    await expect(
      (swapManager as any).ensureAdminCanCoverRoute(
        integrator,
        order,
        (await Keypair.generate()).publicKey,
      ),
    ).rejects.toThrow(new RegExp(`${helperCosts.requiredLamports} lamports`));
  });
});

describe("SwapManager sponsor cost recovery", () => {
  const swapManager = new SwapManager({} as Connection, {} as WalletManager);
  const order = {
    inputMint: "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump",
    outputMint: "So11111111111111111111111111111111111111112",
    inAmount: "1000000",
    outAmount: "1000000",
    feeMint: "So11111111111111111111111111111111111111112",
    signatureFeeLamports: 5_000,
    prioritizationFeeLamports: 0,
    rentFeeLamports: 0,
  } as JupiterOrderResponse;

  test("requires the 1% fee plus the actual Jupiter sponsor cost", () => {
    expect(() => (swapManager as any).requireSponsorCostRecovery(order, 149)).toThrow(/150 bps/);
    expect(() => (swapManager as any).requireSponsorCostRecovery(order, 150)).not.toThrow();
  });

  test("rejects missing cost data and uneconomic trades", () => {
    expect(() =>
      (swapManager as any).requireSponsorCostRecovery(
        { ...order, signatureFeeLamports: undefined },
        255,
      ),
    ).toThrow(/reliable sponsor cost estimates/);
    expect(() =>
      (swapManager as any).requireSponsorCostRecovery({ ...order, outAmount: "10000" }, 255),
    ).toThrow(/too small to recover/);
  });
});

describe("SwapManager build fee account validation", () => {
  const makeTokenAccountInfo = (mint: PublicKey, owner: PublicKey) => {
    const data = Buffer.alloc(AccountLayout.span);
    AccountLayout.encode(
      {
        mint,
        owner,
        amount: 0n,
        delegateOption: 0,
        delegate: owner,
        state: AccountState.Initialized,
        isNativeOption: 0,
        isNative: 0n,
        delegatedAmount: 0n,
        closeAuthorityOption: 0,
        closeAuthority: owner,
      } as any,
      data,
    );
    return {
      data,
      executable: false,
      lamports: 2_039_280,
      owner: TOKEN_PROGRAM_ID,
      rentEpoch: 0,
    };
  };

  test("accepts only a WSOL account owned by the configured referral account", async () => {
    const feeAccount = (await Keypair.generate()).publicKey;
    const referralAccount = (await Keypair.generate()).publicKey;
    const validInfo = makeTokenAccountInfo(
      new PublicKey("So11111111111111111111111111111111111111112"),
      referralAccount,
    );
    const connection = {
      getAccountInfo: async () => validInfo,
    } as unknown as Connection;
    const swapManager = new SwapManager(connection, {} as WalletManager);

    await expect(
      (swapManager as any).validateBuildFeeAccount(feeAccount, referralAccount),
    ).resolves.toBeUndefined();

    const invalidManager = new SwapManager(connection, {} as WalletManager);
    await expect(
      (invalidManager as any).validateBuildFeeAccount(
        feeAccount,
        (await Keypair.generate()).publicKey,
      ),
    ).rejects.toThrow(/not owned by the configured referral account/);
  });
});
