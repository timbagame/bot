import { describe, expect, test, vi, beforeEach, afterEach } from "bun:test";
import { Connection, Keypair } from "#solana";

import { SwapManager } from "../src/utils/swap-manager";
import { WalletManager } from "../src/utils/wallet";
import { WSOL_MINT } from "../src/utils/token-registry";
import { JupiterReferralUnavailableError } from "../src/utils/jupiter";

const tokenMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

describe("SwapManager.getQuote SOL/WSOL handling", async () => {
  const connection = new Connection("http://localhost:8899", "confirmed");
  const wallet = WalletManager.createForTest(
    "test walk nut penalty hip pave soap entry language right filter choice",
    { connection, fetch: globalThis.fetch as any, timeNow: () => Date.now() },
  );
  const user = await Keypair.generate();
  const baseRequest = {
    amount: "123000000",
    inputDecimals: 9,
    outputDecimals: 9,
    userKeypair: user,
  } as const;

  let manager: SwapManager;
  let networkEnv: string | undefined;
  let hadNetworkEnv = false;

  beforeEach(() => {
    hadNetworkEnv = "SOLANA_NETWORK" in process.env;
    networkEnv = process.env.SOLANA_NETWORK;
    process.env.SOLANA_NETWORK = "https://api.mainnet-beta.solana.com";
    manager = new SwapManager(connection, wallet);
  });

  afterEach(() => {
    if (hadNetworkEnv) {
      process.env.SOLANA_NETWORK = networkEnv!;
    } else {
      Reflect.deleteProperty(process.env, "SOLANA_NETWORK");
    }
    vi.restoreAllMocks();
  });

  test("returns synthetic wrap quote without calling Jupiter", async () => {
    const jupiterSpy = vi
      .spyOn((manager as any).jupiterClient, "getQuote")
      .mockResolvedValue(null as any);

    const quote = await manager.getQuote({
      ...baseRequest,
      inputMint: WSOL_MINT,
      outputMint: WSOL_MINT,
      inputTicker: "SOL",
      outputTicker: "WSOL",
      integrator: {
        payerKind: "admin",
        payer: "ADMIN",
        closeAuthority: "ADMIN_CLOSE",
        referralAccount: "REF",
        referralFee: 50,
      },
    });

    expect(quote.provider).toBe("wrap");
    expect(quote.inputAmount).toBe(baseRequest.amount);
    expect(quote.outputAmount).toBe(baseRequest.amount);
    expect(quote.slippage).toBe(0);
    expect(quote.integrator).toBeNull();
    expect(quote.integratorApplied).toBe(false);
    expect(jupiterSpy).not.toHaveBeenCalled();
  });

  test("returns synthetic unwrap quote without calling Jupiter", async () => {
    const jupiterSpy = vi
      .spyOn((manager as any).jupiterClient, "getQuote")
      .mockResolvedValue(null as any);

    const quote = await manager.getQuote({
      ...baseRequest,
      inputMint: WSOL_MINT,
      outputMint: WSOL_MINT,
      inputTicker: "WSOL",
      outputTicker: "SOL",
      integrator: {
        payerKind: "admin",
        payer: "ADMIN",
        closeAuthority: "ADMIN_CLOSE",
        referralAccount: "REF",
        referralFee: 50,
      },
    });

    expect(quote.provider).toBe("unwrap");
    expect(quote.inputAmount).toBe(baseRequest.amount);
    expect(quote.outputAmount).toBe(baseRequest.amount);
    expect(quote.slippage).toBe(0);
    expect(quote.integrator).toEqual({
      payerKind: "admin",
      payer: "ADMIN",
      closeAuthority: "ADMIN_CLOSE",
      referralAccount: "REF",
      referralFee: 0,
    });
    expect(quote.integratorApplied).toBe(false);
    expect(jupiterSpy).not.toHaveBeenCalled();
  });

  test("still requests Jupiter quote for non wrap/unwrap pairs", async () => {
    const jupiterSpy = vi.spyOn((manager as any).jupiterClient, "getQuote").mockResolvedValue({
      inputMint: WSOL_MINT,
      outputMint: tokenMint,
      inAmount: baseRequest.amount,
      outAmount: "1000",
      otherAmountThreshold: "0",
      swapMode: "ExactIn",
      slippageBps: 100,
      priceImpactPct: "0",
      routePlan: [],
    });

    const quote = await manager.getQuote({
      ...baseRequest,
      inputMint: WSOL_MINT,
      outputMint: tokenMint,
      inputTicker: "SOL",
      outputTicker: "USDC",
    });

    expect(quote.provider).toBe("jupiter");
    expect(quote.estimatedRate).toBe(1 / 123_000);
    expect(quote.slippage).toBe(1);
    expect(quote.inputAmountRaw).toBe("123000000");
    expect(jupiterSpy).toHaveBeenCalledTimes(1);
    const [params] = jupiterSpy.mock.calls[0]!;
    expect(params).toMatchObject({
      inputMint: WSOL_MINT,
      outputMint: tokenMint,
      amount: baseRequest.amount,
    });
  });

  test.each([
    ["input", tokenMint, WSOL_MINT],
    ["output", WSOL_MINT, tokenMint],
  ] as const)(
    "requires a SOL mint on the %s even if both ticker labels look native",
    async (_side, inputMint, outputMint) => {
      const providerQuote = {
        inputMint,
        outputMint,
        inAmount: "200",
        outAmount: "50",
        otherAmountThreshold: "49",
        swapMode: "ExactIn" as const,
        slippageBps: 75,
        priceImpactPct: "0",
        routePlan: [],
      };
      const getQuote = vi
        .spyOn(manager["jupiterClient"], "getQuote")
        .mockResolvedValue(providerQuote);
      const quote = await manager.getQuote({
        ...baseRequest,
        amount: "200",
        inputMint,
        outputMint,
        inputTicker: "SoL",
        outputTicker: "wSoL",
      });

      expect(getQuote).toHaveBeenCalledTimes(1);
      expect(quote).toMatchObject({
        provider: "jupiter",
        inputMint,
        outputMint,
        inputAmountRaw: "200",
        outputAmount: "50",
        estimatedRate: 0.25,
        slippage: 0.75,
      });
    },
  );

  test.each([
    ["admin token-to-SOL", tokenMint, WSOL_MINT, "admin", true],
    ["admin SOL-to-token", WSOL_MINT, tokenMint, "admin", false],
    [
      "admin token-to-token",
      tokenMint,
      "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump",
      "admin",
      false,
    ],
    ["user token-to-SOL", tokenMint, WSOL_MINT, "user", false],
    ["unsponsored token-to-SOL", tokenMint, WSOL_MINT, undefined, false],
  ] as const)(
    "checks plain-quote fallback for %s",
    async (_case, inputMint, outputMint, payerKind, allowed) => {
      const unavailable = new JupiterReferralUnavailableError("Referral quote unavailable");
      const fallback = new Error("Plain quote unavailable");
      const getQuote = vi
        .spyOn(manager["jupiterClient"], "getQuote")
        .mockRejectedValueOnce(unavailable)
        .mockRejectedValue(fallback);

      await expect(
        manager.getQuote({
          ...baseRequest,
          inputMint,
          outputMint,
          inputTicker: inputMint === WSOL_MINT ? "SOL" : "USDC",
          outputTicker:
            outputMint === WSOL_MINT ? "SOL" : outputMint === tokenMint ? "USDC" : "TIMBA",
          ...(payerKind
            ? {
                integrator: {
                  payerKind,
                  payer: "PAYER",
                  closeAuthority: "CLOSE",
                  referralAccount: "REF",
                  referralFee: 50,
                },
              }
            : {}),
        }),
      ).rejects.toBe(allowed ? fallback : unavailable);

      expect(getQuote).toHaveBeenCalledTimes(allowed ? 2 : 1);
      if (allowed) {
        expect(getQuote.mock.calls[1]?.[0]).toEqual({
          inputMint,
          outputMint,
          amount: baseRequest.amount,
          taker: user.publicKey.toBase58(),
          swapMode: undefined,
          slippageBps: undefined,
        });
      }
    },
  );
});
