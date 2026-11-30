import { Buffer } from "buffer";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  asBlockhash,
  type Connection,
} from "#solana";
import { AccountLayout, AccountState, TOKEN_PROGRAM_ID } from "#token";
import {
  SwapManager,
  __test_resetJupiterQuoteExpirationMs,
  __test_setJupiterQuoteExpirationMs,
} from "../src/utils/swap-manager";
import type { PreparedJupiterBuild, SwapQuote, SwapRequest } from "../src/utils/swap/types";
import type { WalletManager } from "../src/utils/wallet";
import type { FeeBudgetProvider } from "../src/utils/fee-budget";
import type { IntegratorSwapParams } from "../src/utils/integrator-fees";
import type {
  JupiterBuildInstruction,
  JupiterBuildResponse,
  JupiterOrderResponse,
  JupiterQuoteRequest,
  JupiterQuoteResponse,
  JupiterSwapRequest,
} from "../src/utils/jupiter";
import { WSOL_MINT } from "../src/utils/constants";
import {
  __test_resetReferralConfig,
  __test_setReferralConfig,
  getReferralConfig,
} from "../src/utils/token-registry";
import { __test_clearPriceServiceCache, rememberPriceLookup } from "../src/utils/price-service";
import { fake, itemAt, type FakeMembers } from "./helpers/fakes";

const TOKEN_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const OTHER_MINT = "4Nd1mFatW4Kfo7oyi7T5C5x64K8jKe3SWP7WRHnS8svB";
const REFERRAL = "11111111111111111111111111111114";

const user = await Keypair.generate();
const admin = await Keypair.generate();
const stranger = await Keypair.generate();

type ManagerSetup = {
  connection?: FakeMembers<Connection>;
  wallet?: FakeMembers<WalletManager>;
  feeBudget?: FakeMembers<FeeBudgetProvider>;
};

const makeManager = (setup: ManagerSetup = {}): SwapManager =>
  new SwapManager(
    fake<Connection>({ rpcEndpoint: "http://swap-manager-mutants", ...setup.connection }),
    fake<WalletManager>({
      formatSolBalance: (lamports: number) => `${lamports} lamports`,
      ...setup.wallet,
    }),
    fake<FeeBudgetProvider>({
      getGameSafetyBufferLamports: async () => 1_000_000,
      getJitSwapFeeBufferLamports: async () => 500_000,
      ...setup.feeBudget,
    }),
  );

const jupQuote = (overrides: Partial<JupiterQuoteResponse> = {}): JupiterQuoteResponse => ({
  inputMint: TOKEN_MINT,
  inAmount: "1000000",
  outputMint: WSOL_MINT,
  outAmount: "500000",
  otherAmountThreshold: "0",
  swapMode: "ExactIn",
  slippageBps: 50,
  priceImpactPct: "0",
  routePlan: [],
  ...overrides,
});

const jupOrder = (overrides: Partial<JupiterOrderResponse> = {}): JupiterOrderResponse => ({
  mode: "order",
  inputMint: TOKEN_MINT,
  inAmount: "1000000",
  outputMint: WSOL_MINT,
  outAmount: "1000000",
  otherAmountThreshold: "0",
  swapMode: "ExactIn",
  slippageBps: 50,
  routePlan: [],
  ...overrides,
});

const swapRequest = (overrides: Partial<SwapRequest> = {}): SwapRequest => ({
  inputMint: TOKEN_MINT,
  outputMint: WSOL_MINT,
  amount: "1000000",
  userKeypair: user,
  inputDecimals: 6,
  outputDecimals: 9,
  inputTicker: "USDC",
  outputTicker: "SOL",
  ...overrides,
});

const integratorFor = (
  payerKind: IntegratorSwapParams["payerKind"],
  overrides: Partial<IntegratorSwapParams> = {},
): IntegratorSwapParams => ({
  referralAccount: REFERRAL,
  referralFee: 100,
  payer: admin.publicKey.toBase58(),
  closeAuthority: admin.publicKey.toBase58(),
  payerKind,
  ...overrides,
});

const swapQuote = (overrides: Partial<SwapQuote> = {}): SwapQuote => ({
  inputMint: TOKEN_MINT,
  outputMint: WSOL_MINT,
  inputAmount: "1000000",
  inputAmountRaw: "1000000",
  outputAmount: "500000",
  estimatedRate: 0.5,
  slippage: 0.5,
  provider: "jupiter",
  ...overrides,
});

const serializedTx = (payer: Keypair): string =>
  Buffer.from(
    new VersionedTransaction(
      new TransactionMessage({
        payerKey: payer.publicKey,
        recentBlockhash: "11111111111111111111111111111111",
        instructions: [],
      }).compileToV0Message(),
    ).serialize(),
  ).toString("base64");

// A v0 transaction with no signatures and no static account keys.
const keylessTx = Buffer.from([
  0,
  0x80,
  0,
  0,
  0,
  0,
  ...new Array<number>(32).fill(1),
  0,
  0,
]).toString("base64");

const apiInstruction = (instruction: TransactionInstruction): JupiterBuildInstruction => ({
  programId: instruction.programId.toBase58(),
  accounts: instruction.keys.map((key) => ({
    pubkey: key.pubkey.toBase58(),
    isSigner: key.isSigner,
    isWritable: key.isWritable,
  })),
  data: Buffer.from(instruction.data).toString("base64"),
});

const programInstruction = (programId: PublicKey, account: PublicKey): JupiterBuildInstruction =>
  apiInstruction(
    new TransactionInstruction({
      programId,
      keys: [{ pubkey: account, isSigner: true, isWritable: true }],
      data: Buffer.from([1, 2, 3]),
    }),
  );

const BLOCKHASH_BYTES = new Array<number>(32).fill(7);
const BLOCKHASH = asBlockhash(new PublicKey(Uint8Array.from(BLOCKHASH_BYTES)).toBase58());

const makeBuild = (overrides: Partial<JupiterBuildResponse> = {}): JupiterBuildResponse => ({
  inputMint: TOKEN_MINT,
  outputMint: WSOL_MINT,
  inAmount: "1000000",
  outAmount: "10000000",
  otherAmountThreshold: "0",
  swapMode: "ExactIn",
  slippageBps: 50,
  routePlan: [],
  computeBudgetInstructions: [],
  setupInstructions: [],
  swapInstruction: programInstruction(stranger.publicKey, user.publicKey),
  cleanupInstruction: null,
  otherInstructions: [],
  tipInstruction: null,
  addressesByLookupTableAddress: null,
  blockhashWithMetadata: { blockhash: BLOCKHASH_BYTES, lastValidBlockHeight: 123 },
  ...overrides,
});

/** Returns the unit limit of the first instruction when it is a SetComputeUnitLimit. */
const computeUnitLimitOf = (message: VersionedTransaction["message"]): number => {
  const first = itemAt(message.compiledInstructions, 0);
  const programId = itemAt(message.staticAccountKeys, first.programIdIndex);
  expect(programId.equals(ComputeBudgetProgram.programId)).toBe(true);
  expect(first.data[0]).toBe(2);
  return Buffer.from(first.data).readUInt32LE(1);
};

let logSpy: ReturnType<typeof spyOn<Console, "log">>;
let warnSpy: ReturnType<typeof spyOn<Console, "warn">>;
let errorSpy: ReturnType<typeof spyOn<Console, "error">>;

beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  mock.restore();
  __test_resetJupiterQuoteExpirationMs();
  __test_resetReferralConfig();
  __test_clearPriceServiceCache();
});

describe("SwapManager timing helpers", () => {
  test("the default sleep waits for the requested time", async () => {
    const manager = makeManager();
    const started = performance.now();

    await manager["sleep"](30);

    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
  });

  test("resetting the quote expiration restores the two-minute default", async () => {
    const manager = makeManager();
    manager["createTokenAccountsIfNeeded"] = async () => [];
    manager["jupiterClient"].getSwapTransaction = async () => {
      throw new Error("reached Jupiter");
    };
    __test_setJupiterQuoteExpirationMs(1);
    __test_resetJupiterQuoteExpirationMs();

    await expect(
      manager.executeJupiterSwap(
        swapRequest(),
        swapQuote({ providerQuote: jupQuote(), providerQuoteTimestamp: Date.now() - 1_000 }),
      ),
    ).rejects.toThrow("reached Jupiter");
  });
});

describe("SwapManager.getQuote routing", () => {
  const unusedJupiter = (manager: SwapManager) => {
    manager["jupiterClient"].getQuote = async () => {
      throw new Error("Jupiter must not be called");
    };
  };

  test("wraps the SOL alias into WSOL without Jupiter and logs the request", async () => {
    const manager = makeManager();
    unusedJupiter(manager);

    const quote = await manager.getQuote(
      swapRequest({
        inputMint: "SOL",
        outputMint: WSOL_MINT,
        amount: "2500",
        inputTicker: "sol",
        outputTicker: "wsol",
        inputDecimals: 9,
        outputDecimals: 9,
      }),
    );

    expect(quote).toEqual({
      inputMint: "SOL",
      outputMint: WSOL_MINT,
      inputAmount: "2500",
      inputAmountRaw: "2500",
      outputAmount: "2500",
      estimatedRate: 1,
      slippage: 0,
      provider: "wrap",
      priceImpact: "0",
      platformFee: null,
      providerQuoteTimestamp: expect.any(Number),
      integrator: null,
      integratorApplied: false,
      inputDecimals: 9,
      outputDecimals: 9,
      inputTicker: "sol",
      outputTicker: "wsol",
    });
    expect(logSpy.mock.calls).toEqual([
      ["🔍 SwapManager.getQuote called:"],
      ["   Input: SOL (sol)"],
      [`   Output: ${WSOL_MINT} (wsol)`],
      ["   Amount: 2500"],
      [`   Network: ${manager["network"]}`],
      ["   🚀 Using Jupiter for quote"],
      ["   🧊 Handling wrap without Jupiter"],
    ]);
  });

  test("unwraps for an admin integrator with no referral fee", async () => {
    const manager = makeManager();
    unusedJupiter(manager);
    const integrator = integratorFor("admin", { referralFee: 150 });

    const quote = await manager.getQuote(
      swapRequest({
        inputMint: WSOL_MINT,
        outputMint: "SOL",
        inputTicker: "WSOL",
        outputTicker: "SOL",
        integrator,
      }),
    );

    expect(quote.provider).toBe("unwrap");
    expect(quote.integrator).toEqual({ ...integrator, referralFee: 0 });
    expect(logSpy).toHaveBeenCalledWith("   🧊 Handling unwrap without Jupiter");
  });

  test("drops a user integrator and tolerates a missing integrator on unwrap", async () => {
    const manager = makeManager();
    unusedJupiter(manager);
    const unwrap = { inputMint: WSOL_MINT, outputMint: WSOL_MINT, inputTicker: "WSOL" };

    const withUser = await manager.getQuote(
      swapRequest({ ...unwrap, integrator: integratorFor("user") }),
    );
    const withoutIntegrator = await manager.getQuote(swapRequest(unwrap));

    expect(withUser.integrator).toBeNull();
    expect(withoutIntegrator.integrator).toBeNull();
    expect(withoutIntegrator.provider).toBe("unwrap");
  });

  test.each([
    ["WSOL", "WSOL"],
    ["SOL", "SOL"],
  ])("refuses a %s to %s swap on the same SOL mint", async (inputTicker, outputTicker) => {
    const manager = makeManager();
    unusedJupiter(manager);

    await expect(
      manager.getQuote(
        swapRequest({ inputMint: WSOL_MINT, outputMint: WSOL_MINT, inputTicker, outputTicker }),
      ),
    ).rejects.toThrow("Cannot swap the same token");
  });

  test("routes a token named WSOL to SOL through Jupiter", async () => {
    const manager = makeManager();
    manager["jupiterClient"].getQuote = async () => jupQuote();

    const quote = await manager.getQuote(swapRequest({ inputTicker: "WSOL", outputTicker: "SOL" }));

    expect(quote.provider).toBe("jupiter");
  });

  test("quotes a request without tickers", async () => {
    const manager = makeManager();
    manager["jupiterClient"].getQuote = async () => jupQuote();

    const quote = await manager.getQuote(
      fake<SwapRequest>({
        inputMint: TOKEN_MINT,
        outputMint: WSOL_MINT,
        amount: "1000000",
        userKeypair: user,
      }),
    );

    expect(quote.provider).toBe("jupiter");
    expect(logSpy).toHaveBeenCalledWith(`   Input: ${TOKEN_MINT} (undefined)`);
  });

  test("sends the integrator fields to Jupiter and builds the quote", async () => {
    const manager = makeManager();
    const requests: JupiterQuoteRequest[] = [];
    const response = jupQuote({ platformFee: { amount: "10", feeBps: 150 } });
    manager["jupiterClient"].getQuote = async (params) => {
      requests.push(params);
      return response;
    };
    const integrator = integratorFor("user", {
      referralFee: 150,
      payer: user.publicKey.toBase58(),
      closeAuthority: stranger.publicKey.toBase58(),
    });

    const quote = await manager.getQuote(swapRequest({ integrator }));

    expect(requests).toEqual([
      {
        inputMint: TOKEN_MINT,
        outputMint: WSOL_MINT,
        amount: "1000000",
        taker: user.publicKey.toBase58(),
        referralAccount: REFERRAL,
        referralFee: 150,
        payer: user.publicKey.toBase58(),
        closeAuthority: stranger.publicKey.toBase58(),
      },
    ]);
    expect(logSpy).toHaveBeenCalledWith("   🧾 Integrator fee 150 bps via user payer");
    expect(quote).toEqual({
      inputMint: TOKEN_MINT,
      outputMint: WSOL_MINT,
      inputAmount: "1000000",
      inputAmountRaw: "1000000",
      outputAmount: "500000",
      estimatedRate: 0.5,
      slippage: 0.5,
      provider: "jupiter",
      priceImpact: "0",
      platformFee: { amount: "10", feeBps: 150 },
      providerQuote: response,
      providerQuoteTimestamp: expect.any(Number),
      integrator,
      integratorApplied: true,
      inputDecimals: 6,
      outputDecimals: 9,
      inputTicker: "USDC",
      outputTicker: "SOL",
    });
  });

  test("sends no integrator fields without an integrator", async () => {
    const manager = makeManager();
    const requests: JupiterQuoteRequest[] = [];
    manager["jupiterClient"].getQuote = async (params) => {
      requests.push(params);
      return jupQuote();
    };

    await manager.getQuote(swapRequest());

    expect(requests).toStrictEqual([
      {
        inputMint: TOKEN_MINT,
        outputMint: WSOL_MINT,
        amount: "1000000",
        taker: user.publicKey.toBase58(),
      },
    ]);
  });

  test("reports a zero rate when Jupiter quotes no input", async () => {
    const manager = makeManager();
    manager["jupiterClient"].getQuote = async () => jupQuote({ inAmount: "0" });

    const quote = await manager.getQuote(swapRequest());

    expect(quote.estimatedRate).toBe(0);
  });

  test("prepares the atomic build when Jupiter falls back without the integrator", async () => {
    const manager = makeManager({ wallet: { getOperatorKeypair: async () => admin } });
    const fallbackQuote = jupQuote({ integratorFallback: true, outAmount: "750000" });
    manager["jupiterClient"].getQuote = async () => fallbackQuote;
    const preparedBuild: PreparedJupiterBuild = {
      build: makeBuild(),
      computeUnitLimit: 200_000,
      reimbursementLamports: 5_000,
      grossOutputAmount: "740000",
      netOutputAmount: "735000",
    };
    const prepareCalls: Array<Parameters<SwapManager["prepareAtomicBuildFallback"]>[0]> = [];
    manager["prepareAtomicBuildFallback"] = async (options) => {
      prepareCalls.push(options);
      return preparedBuild;
    };
    const request = swapRequest({ integrator: integratorFor("admin", { referralFee: 150 }) });

    const quote = await manager.getQuote(request);

    const call = itemAt(prepareCalls, 0);
    expect(prepareCalls).toHaveLength(1);
    expect(call.request).toBe(request);
    expect(call.jupiterQuote).toEqual(fallbackQuote);
    expect(call.operatorKeypair).toBe(admin);
    expect(call.quote).toBe(quote);
    expect(quote.preparedBuild).toBe(preparedBuild);
    expect(quote.outputAmount).toBe("735000");
    expect(quote.executionOutputAmount).toBe("735000");
    expect(quote.executionSponsorReimbursementLamports).toBe(5_000);
    expect(quote.executionFeeMint).toBe(WSOL_MINT);
    expect(quote.executionReferralApplied).toBe(true);
    expect(quote.providerQuote).toEqual({
      ...fallbackQuote,
      outAmount: "740000",
      feeMint: WSOL_MINT,
      feeBps: 150,
      referralApplied: true,
      payerApplied: true,
    });
  });
});

describe("SwapManager.performJustInTimeSolSwap", () => {
  const PROBE_DOWN = { type: "PROBE_FAILED" as const, message: "probe down" };

  test("names the token and the game by default", async () => {
    const empty = makeManager({ connection: { getBalance: async () => 0 } });
    const funded = makeManager({ connection: { getBalance: async () => 10_000_000 } });
    const base = { userKeypair: user, tokenMint: TOKEN_MINT, tokenDecimals: 6 };

    const missing = await empty.performJustInTimeSolSwap({ ...base, availableTokenAmountRaw: 0 });
    const satisfied = await funded.performJustInTimeSolSwap({
      ...base,
      availableTokenAmountRaw: 1,
    });

    expect(missing).toEqual({
      swapped: false,
      error:
        "Not enough TOKEN available to convert into SOL for fees. Add SOL manually or deposit additional tokens.",
    });
    expect(satisfied).toEqual({ swapped: false });
    expect(logSpy).toHaveBeenCalledWith(
      "💤 No just-in-time SOL swap needed for game. Current balance 10000000 ≥ target 2900000.",
    );
  });

  test("tries the full target and then the bare shortfall", async () => {
    const manager = makeManager({ connection: { getBalance: async () => 900_000 } });
    const integratorCalls: Array<Parameters<SwapManager["buildJitIntegrator"]>[0]> = [];
    manager["buildJitIntegrator"] = async (options) => {
      integratorCalls.push(options);
      return null;
    };
    const targets: number[] = [];
    manager["attemptJupiterSwap"] = async (options) => {
      targets.push(options.targetLamportsOut);
      return { status: "error", error: PROBE_DOWN };
    };

    const result = await manager.performJustInTimeSolSwap({
      userKeypair: user,
      tokenMint: TOKEN_MINT,
      tokenDecimals: 6,
      availableTokenAmountRaw: 5_000_000,
      tokenTicker: "bonk",
      logContext: "raffle",
    });

    expect(integratorCalls).toEqual([
      {
        tokenMint: TOKEN_MINT,
        tokenDecimals: 6,
        availableTokenAmountRaw: 5_000_000,
        shortfallLamports: 2_000_000,
        tokenTicker: "BONK",
      },
    ]);
    expect(targets).toEqual([2_500_000, 2_000_000]);
    expect(logSpy).toHaveBeenCalledWith(
      "⚡ Executing just-in-time SOL swap for raffle. Need 2000000 lamports (target 2500000).",
    );
    expect(logSpy).toHaveBeenCalledWith("⚠️ Jupiter swap (primary) failed: probe down");
    expect(logSpy).toHaveBeenCalledWith("⚠️ Jupiter swap (secondary) failed: probe down");
    expect(result).toEqual({
      swapped: false,
      error: "probe down",
      userMessage:
        "Jupiter could not prepare the automatic SOL fee top-up. Try again shortly or add a small amount of SOL manually.",
    });
  });

  test("tries once when the fee buffer adds nothing to the shortfall", async () => {
    const manager = makeManager({
      connection: { getBalance: async () => 0 },
      feeBudget: { getJitSwapFeeBufferLamports: async () => 0 },
    });
    manager["buildJitIntegrator"] = async () => null;
    const targets: number[] = [];
    manager["attemptJupiterSwap"] = async (options) => {
      targets.push(options.targetLamportsOut);
      return { status: "error", error: PROBE_DOWN };
    };

    await manager.performJustInTimeSolSwap({
      userKeypair: user,
      tokenMint: TOKEN_MINT,
      tokenDecimals: 6,
      availableTokenAmountRaw: 5_000_000,
    });

    expect(targets).toEqual([2_400_000]);
  });

  test("tries once when the balance is not a number", async () => {
    const manager = makeManager({ connection: { getBalance: async () => Number.NaN } });
    manager["buildJitIntegrator"] = async () => null;
    const targets: number[] = [];
    manager["attemptJupiterSwap"] = async (options) => {
      targets.push(options.targetLamportsOut);
      return { status: "error", error: PROBE_DOWN };
    };

    await manager.performJustInTimeSolSwap({
      userKeypair: user,
      tokenMint: TOKEN_MINT,
      tokenDecimals: 6,
      availableTokenAmountRaw: 5_000_000,
    });

    expect(targets).toHaveLength(1);
  });

  test("unwraps WSOL first and labels the unwrap attempts", async () => {
    const manager = makeManager({ connection: { getBalance: async () => 900_000 } });
    manager["buildJitIntegrator"] = async () => null;
    const targets: number[] = [];
    manager["attemptWsolUnwrap"] = async (options) => {
      targets.push(options.target);
      return { status: "error", error: { type: "UNWRAP_FAILED", message: "unwrap down" } };
    };

    const result = await manager.performJustInTimeSolSwap({
      userKeypair: user,
      tokenMint: WSOL_MINT,
      tokenDecimals: 9,
      availableTokenAmountRaw: 5_000_000,
    });

    expect(targets).toEqual([2_500_000, 2_000_000]);
    expect(logSpy).toHaveBeenCalledWith(
      "⚡ Executing just-in-time WSOL unwrap for game. Need 2000000 lamports (target 2500000).",
    );
    expect(logSpy).toHaveBeenCalledWith("⚠️ WSOL unwrap (primary) failed: unwrap down");
    expect(result.userMessage).toBe(
      "Unable to unwrap WSOL for fees. Add a small amount of SOL manually and try again.",
    );
  });

  test("explains each strategy when every attempt is skipped", async () => {
    const manager = makeManager({ connection: { getBalance: async () => 900_000 } });
    manager["buildJitIntegrator"] = async () => null;
    manager["attemptJupiterSwap"] = async () => ({ status: "skipped" });
    manager["attemptWsolUnwrap"] = async () => ({ status: "skipped" });
    const base = { userKeypair: user, tokenDecimals: 6, availableTokenAmountRaw: 5_000_000 };

    const swap = await manager.performJustInTimeSolSwap({ ...base, tokenMint: TOKEN_MINT });
    const unwrap = await manager.performJustInTimeSolSwap({ ...base, tokenMint: WSOL_MINT });

    const swapMessage = "Unable to route swap on Jupiter. Add SOL manually and try again.";
    const unwrapMessage = "Unable to unwrap WSOL for SOL fees. Add SOL manually and try again.";
    expect(swap).toEqual({ swapped: false, error: swapMessage, userMessage: swapMessage });
    expect(unwrap).toEqual({ swapped: false, error: unwrapMessage, userMessage: unwrapMessage });
  });
});

describe("SwapManager JIT helpers", () => {
  const seedPrices = () => {
    rememberPriceLookup({ price: 1, identifier: "token" }, { tokenMint: TOKEN_MINT });
    rememberPriceLookup({ price: 100, identifier: "sol" }, { tokenMint: WSOL_MINT });
  };
  const jitOptions = {
    tokenMint: TOKEN_MINT,
    tokenDecimals: 6,
    availableTokenAmountRaw: 1_000_000,
    shortfallLamports: 1_000_000,
    tokenTicker: "USDC",
  };

  test("caps the dynamic fee at the configured extra fee", async () => {
    __test_setReferralConfig({ referralAccount: REFERRAL, maxExtraFeeBps: 20 });
    seedPrices();
    const manager = makeManager({ wallet: { getOperatorKeypair: async () => admin } });

    const integrator = await manager["buildJitIntegrator"](jitOptions);

    expect(integrator).toEqual(integratorFor("admin", { referralFee: 120 }));
  });

  test("prices the fee on the sized input when one is given", async () => {
    __test_setReferralConfig({ referralAccount: REFERRAL });
    seedPrices();
    const manager = makeManager({ wallet: { getOperatorKeypair: async () => admin } });

    const integrator = await manager["buildJitIntegrator"]({
      ...jitOptions,
      inputAmountRawOverride: 10_000_000,
    });

    expect(integrator?.referralFee).toBe(200);
  });

  test("targets the desired lamports when they exceed the safety buffer", async () => {
    const manager = makeManager({ connection: { getBalance: async () => 1_000_000 } });

    const result = await manager["computeTargets"]({
      userKeypair: user,
      availableTokenAmountRaw: 3.7,
      desiredLamports: 5_000_000,
      tokenTicker: "USDC",
    });

    expect(result).toEqual({
      ok: true,
      value: {
        status: "needs-funding",
        currentLamports: 1_000_000,
        targetLamports: 5_000_000,
        lamportsShortfall: 4_000_000,
        swapTarget: 4_500_000,
        availableRaw: 3,
        availableRawBig: 3n,
        jitFeeBuffer: 500_000,
      },
    });
  });

  test("treats a balance equal to the target as enough", async () => {
    const manager = makeManager({ connection: { getBalance: async () => 2_900_000 } });

    const result = await manager["computeTargets"]({
      userKeypair: user,
      availableTokenAmountRaw: 1,
      tokenTicker: "USDC",
    });

    expect(result).toEqual({
      ok: true,
      value: { status: "satisfied", currentLamports: 2_900_000, targetLamports: 2_900_000 },
    });
  });
});

describe("SwapManager.probePriceAndSizeInput", () => {
  type PrepareCall = Parameters<SwapManager["swapService"]["prepareSwap"]>;

  const setup = (probe: JupiterQuoteResponse | Error | undefined, prepared: SwapQuote) => {
    const manager = makeManager();
    const probeRequests: JupiterQuoteRequest[] = [];
    manager["getJupiterQuoteForRoute"] = async (params) => {
      probeRequests.push(params);
      if (!probe || probe instanceof Error) {
        throw probe;
      }
      return probe;
    };
    manager["buildJitIntegrator"] = async () => null;
    const prepareCalls: PrepareCall[] = [];
    manager["swapService"].prepareSwap = async (...args: PrepareCall) => {
      prepareCalls.push(args);
      return prepared;
    };
    return { manager, probeRequests, prepareCalls };
  };

  const probeOptions = (availableRawBig: bigint, targetLamportsOut = 10_000) => ({
    targetLamportsOut,
    availableRawBig,
    availableTokenAmountRaw: Number(availableRawBig),
    tokenMint: TOKEN_MINT,
    tokenDecimals: 6,
    tokenTicker: "USDC",
    userKeypair: user,
    integrator: null,
    shortfallLamports: 5_000,
  });

  test("probes with five percent of the balance and sizes the swap from the rate", async () => {
    const prepared = swapQuote({ providerQuote: jupQuote({ outAmount: "10000" }) });
    const { manager, probeRequests, prepareCalls } = setup(
      jupQuote({ inAmount: "5000000", outAmount: "50000" }),
      prepared,
    );

    const result = await manager["probePriceAndSizeInput"](probeOptions(100_000_000n));

    expect(probeRequests).toEqual([
      {
        inputMint: TOKEN_MINT,
        outputMint: WSOL_MINT,
        amount: "5000000",
        taker: user.publicKey.toBase58(),
      },
    ]);
    expect(prepareCalls).toEqual([
      [
        {
          inputMint: TOKEN_MINT,
          outputMint: WSOL_MINT,
          amount: "1050000",
          userKeypair: user,
          inputDecimals: 6,
          outputDecimals: 9,
          inputTicker: "USDC",
          outputTicker: "SOL",
          integrator: null,
        },
        null,
      ],
    ]);
    expect(result).toEqual({ ok: true, value: { swapQuote: prepared } });
  });

  test("probes with the minimum and clamps the swap to the balance", async () => {
    const { manager, probeRequests, prepareCalls } = setup(
      jupQuote({ inAmount: "1000000", outAmount: "1000" }),
      swapQuote({ providerQuote: jupQuote({ outAmount: "10000" }) }),
    );

    const result = await manager["probePriceAndSizeInput"](probeOptions(2_000_000n));

    expect(itemAt(probeRequests, 0).amount).toBe("1000000");
    const [prepared] = itemAt(prepareCalls, 0);
    expect(prepared.amount).toBe("2000000");
    expect(result.ok).toBe(true);
  });

  test("reports a route with no output", async () => {
    const { manager } = setup(jupQuote({ outAmount: "0" }), swapQuote());

    const result = await manager["probePriceAndSizeInput"](probeOptions(100_000_000n));

    expect(result).toEqual({
      ok: false,
      error: {
        type: "ZERO_LIQUIDITY",
        message:
          "Jupiter returned zero output for probe quote. Route likely unavailable for this pair.",
      },
    });
  });

  test("reads the output from the provider quote first and then the quote", async () => {
    const probe = jupQuote({ inAmount: "5000000", outAmount: "50000" });
    const providerFirst = setup(
      probe,
      swapQuote({ providerQuote: jupQuote({ outAmount: "20000" }), outputAmount: "1" }),
    );
    const quoteOnly = setup(probe, swapQuote({ providerQuote: undefined, outputAmount: "20000" }));

    const first = await providerFirst.manager["probePriceAndSizeInput"](probeOptions(100_000_000n));
    const second = await quoteOnly.manager["probePriceAndSizeInput"](probeOptions(100_000_000n));

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
  });

  test("reports a swap that cannot reach the target", async () => {
    const { manager } = setup(
      jupQuote({ inAmount: "5000000", outAmount: "50000" }),
      swapQuote({ providerQuote: jupQuote({ outAmount: "9999" }) }),
    );

    const result = await manager["probePriceAndSizeInput"](probeOptions(100_000_000n));

    expect(result).toEqual({
      ok: false,
      error: {
        type: "SWAP_UNDERSIZED",
        message: "Jupiter could not provide enough SOL with available tokens. Add SOL manually.",
      },
    });
  });

  test("reports a probe failure with or without an error message", async () => {
    const cause = new Error("route offline");
    const withMessage = setup(cause, swapQuote());
    const withoutError = setup(undefined, swapQuote());

    const first = await withMessage.manager["probePriceAndSizeInput"](probeOptions(100_000_000n));
    const second = await withoutError.manager["probePriceAndSizeInput"](probeOptions(100_000_000n));

    expect(first).toEqual({
      ok: false,
      error: { type: "PROBE_FAILED", message: "route offline", cause },
    });
    expect(second).toEqual({
      ok: false,
      error: {
        type: "PROBE_FAILED",
        message: "Jupiter route unavailable. Try again or add SOL manually.",
        cause: undefined,
      },
    });
  });
});

describe("SwapManager JIT execution steps", () => {
  test("reports an unwrap that fails without an error", async () => {
    const manager = makeManager();
    manager["unwrapWsolPortion"] = async () => {
      throw undefined;
    };

    const result = await manager["attemptWsolUnwrap"]({
      target: 1_000,
      availableRaw: 5_000,
      currentLamports: 10_000_000,
      jitFeeBuffer: 500_000,
      userKeypair: user,
      logContext: "game",
    });

    expect(result).toEqual({
      status: "error",
      error: {
        type: "UNWRAP_FAILED",
        message: "Unable to unwrap WSOL automatically. Add SOL manually and try again.",
        cause: undefined,
      },
    });
  });

  test("executes the sized swap and logs both ends", async () => {
    const manager = makeManager();
    const quote = swapQuote();
    manager["swapService"].execute = async (executed) => {
      expect(executed).toBe(quote);
      return "sig-1";
    };

    const result = await manager["executeSwap"]({
      swapQuote: quote,
      userKeypair: user,
      targetLamportsOut: 7,
    });

    expect(result).toEqual({
      status: "success",
      result: { swapped: true, provider: "jupiter", signature: "sig-1", lamportsReceived: 7 },
    });
    expect(logSpy.mock.calls).toEqual([
      ["🔄 JIT swap: executing swap via SwapService.execute..."],
      ["✅ JIT swap: execution complete, signature=sig-1"],
    ]);
  });

  test("reports a swap that fails without an error", async () => {
    const manager = makeManager();
    manager["swapService"].execute = async () => {
      throw undefined;
    };

    const result = await manager["executeSwap"]({
      swapQuote: swapQuote(),
      userKeypair: user,
      targetLamportsOut: 7,
    });

    expect(result).toEqual({
      status: "error",
      error: {
        type: "SWAP_EXECUTION_FAILED",
        message: "Jupiter route unavailable. Try again or add SOL manually.",
        cause: undefined,
      },
    });
  });
});

describe("SwapManager WSOL unwrap", () => {
  type UnwrapArgs = Parameters<WalletManager["unwrapSolWithKeypair"]>[0];

  const unwrapManager = (result = { amountLamports: 1_000, remainingLamports: 0 }) => {
    const calls: UnwrapArgs[] = [];
    let operatorReads = 0;
    const manager = makeManager({
      wallet: {
        unwrapSolWithKeypair: async (args: UnwrapArgs) => {
          calls.push(args);
          return { signature: "unwrap-sig", ...result };
        },
        getOperatorKeypair: async () => {
          operatorReads += 1;
          return admin;
        },
      },
    });
    return { manager, calls, operatorReads: () => operatorReads };
  };

  test("formats the unwrap log in SOL and passes no operator without a loan", async () => {
    const { manager, calls } = unwrapManager({
      amountLamports: 1_000_000_000,
      remainingLamports: 1_500_000_000,
    });

    const result = await manager["unwrapWsolPortion"]({
      userKeypair: user,
      unwrapLamports: 1_000_000_000,
      logContext: "raffle",
      operatorKeypair: admin,
      lendingLamports: 0,
    });

    expect(calls).toEqual([
      {
        owner: user.publicKey,
        payer: user,
        amountLamports: 1_000_000_000,
        adminTopUpLamports: 0,
        operatorKeypair: undefined,
      },
    ]);
    expect(itemAt(calls, 0).operatorKeypair).toBeUndefined();
    expect(logSpy).toHaveBeenCalledWith(
      "🧼 Unwrapping 1 WSOL for raffle. Remaining WSOL after unwrap: 1.5.",
    );
    expect(result).toEqual({ signature: "unwrap-sig", lamportsReceived: 1_000_000_000 });
  });

  test("passes the operator when it lends lamports", async () => {
    const { manager, calls } = unwrapManager();

    await manager["unwrapWsolPortion"]({
      userKeypair: user,
      unwrapLamports: 1_000,
      logContext: "game",
      operatorKeypair: admin,
      lendingLamports: 100,
    });

    expect(itemAt(calls, 0).operatorKeypair).toBe(admin);
    expect(itemAt(calls, 0).adminTopUpLamports).toBe(100);
  });

  test("rejects wrap and unwrap quotes without an amount", async () => {
    const { manager } = unwrapManager();
    const noAmount = fake<SwapQuote>({ inputMint: "SOL", outputMint: WSOL_MINT });

    await expect(manager.executeWrapSwap(swapRequest(), noAmount)).rejects.toThrow(
      "Wrap amount must be greater than zero.",
    );
    await expect(manager.executeUnwrapSwap(swapRequest(), noAmount)).rejects.toThrow(
      "Unwrap amount must be greater than zero.",
    );
  });

  test("loads the operator only for an admin loan", async () => {
    const cases: Array<[bigint, IntegratorSwapParams | null, Keypair | undefined]> = [
      [0n, integratorFor("admin"), undefined],
      [100n, integratorFor("user"), undefined],
      [100n, null, undefined],
      [100n, integratorFor("admin"), admin],
    ];

    for (const [loan, integrator, operator] of cases) {
      const { manager, calls, operatorReads } = unwrapManager();

      const signature = await manager.executeUnwrapSwap(
        swapRequest(),
        swapQuote({ inputAmountRaw: "1000", integrator }),
        loan,
      );

      expect(signature).toBe("unwrap-sig");
      expect(itemAt(calls, 0).operatorKeypair).toBe(operator);
      expect(itemAt(calls, 0).adminTopUpLamports).toBe(Number(loan));
      expect(operatorReads()).toBe(operator ? 1 : 0);
    }
  });
});

describe("SwapManager.executeJupiterSwap", () => {
  type SwapTxCall = JupiterSwapRequest;
  type ExecuteCall = Parameters<SwapManager["executeJupiterTransaction"]>;

  const freshQuote = (overrides: Partial<SwapQuote> = {}) =>
    swapQuote({ providerQuote: jupQuote(), providerQuoteTimestamp: Date.now(), ...overrides });

  const executeManager = (
    response: Awaited<ReturnType<SwapManager["jupiterClient"]["getSwapTransaction"]>> | Error,
    wallet: FakeMembers<WalletManager> = {},
  ) => {
    const manager = makeManager({
      wallet: { getOperatorKeypair: async () => admin, ...wallet },
    });
    manager["createTokenAccountsIfNeeded"] = async () => [];
    const swapCalls: SwapTxCall[] = [];
    manager["jupiterClient"].getSwapTransaction = async (request) => {
      swapCalls.push(request);
      if (response instanceof Error) {
        throw response;
      }
      return response;
    };
    const executeCalls: ExecuteCall[] = [];
    let executeResult: () => Promise<string> = async () => "sig-9";
    manager["executeJupiterTransaction"] = async (...args: ExecuteCall) => {
      executeCalls.push(args);
      return executeResult();
    };
    return {
      manager,
      swapCalls,
      executeCalls,
      failExecute: (error: unknown) => {
        executeResult = async () => {
          throw error;
        };
      },
    };
  };

  test("creates missing token accounts before the swap", async () => {
    const { manager } = executeManager(new Error("stop"));
    const instruction = SystemProgram.transfer({
      fromPubkey: user.publicKey,
      toPubkey: admin.publicKey,
      lamports: 1,
    });
    const ata = stranger.publicKey;
    manager["createTokenAccountsIfNeeded"] = async (_user, _input, _output, created) => {
      created.push(ata);
      return [instruction];
    };
    const setupCalls: Array<Parameters<WalletManager["sendAndConfirmWithResubmits"]>> = [];
    manager["wallet"].sendAndConfirmWithResubmits = async (...args) => {
      setupCalls.push(args);
      return "setup-sig";
    };
    const waited: PublicKey[][] = [];
    manager["waitForTokenAccounts"] = async (addresses) => {
      waited.push(addresses);
    };

    await expect(manager.executeJupiterSwap(swapRequest(), freshQuote())).rejects.toThrow("stop");

    expect(setupCalls).toEqual([
      [[instruction], [user], { operationLabel: "Create token accounts" }],
    ]);
    expect(waited).toEqual([[ata]]);
    expect(logSpy).toHaveBeenCalledWith("Creating 1 token accounts before Jupiter swap");
    expect(logSpy).toHaveBeenCalledWith("Token accounts created: setup-sig");
  });

  test("rejects a provider quote without a timestamp", async () => {
    const { manager, swapCalls } = executeManager(new Error("stop"));

    await expect(
      manager.executeJupiterSwap(swapRequest(), freshQuote({ providerQuoteTimestamp: undefined })),
    ).rejects.toThrow("This swap quote expired. Request a new quote before confirming.");
    expect(swapCalls).toHaveLength(0);
  });

  test("accepts a quote exactly at the expiration age", async () => {
    const { manager } = executeManager(new Error("stop"));
    spyOn(Date, "now").mockReturnValue(1_000_000);
    __test_setJupiterQuoteExpirationMs(1_000);

    await expect(
      manager.executeJupiterSwap(swapRequest(), freshQuote({ providerQuoteTimestamp: 999_000 })),
    ).rejects.toThrow("stop");
  });

  test("sends the integrator with the cached quote", async () => {
    const { manager, swapCalls } = executeManager(new Error("stop"));
    const integrator = integratorFor("user", { payer: user.publicKey.toBase58() });
    const quote = freshQuote({ integrator });

    await expect(manager.executeJupiterSwap(swapRequest(), quote)).rejects.toThrow("stop");

    expect(swapCalls).toEqual([
      {
        userPublicKey: user.publicKey.toString(),
        quoteResponse: quote.providerQuote ?? jupQuote(),
        referralAccount: REFERRAL,
        referralFee: 100,
        payer: user.publicKey.toBase58(),
        closeAuthority: admin.publicKey.toBase58(),
      },
    ]);
  });

  test.each([false, true])(
    "records Jupiter's referral flag (%p) when the fee is below the required rate",
    async (referralApplied) => {
      const { manager } = executeManager({
        swapTransaction: serializedTx(user),
        requestId: "req-1",
        order: jupOrder({ referralApplied, platformFee: { feeBps: 50 } }),
      });
      const quote = freshQuote({ integrator: integratorFor("user") });

      await expect(manager.executeJupiterSwap(swapRequest(), quote)).rejects.toThrow(
        "Jupiter did not confirm the required 100 bps swap fee; refusing execution.",
      );
      expect(quote.executionFeeBps).toBe(50);
      expect(quote.executionReferralApplied).toBe(referralApplied);
    },
  );

  test("refuses an unapplied admin payer that is not the operator", async () => {
    const { manager } = executeManager({
      swapTransaction: serializedTx(stranger),
      requestId: "req-1",
      order: jupOrder({ platformFee: { feeBps: 50 } }),
    });
    const integrator = integratorFor("admin", {
      payer: stranger.publicKey.toBase58(),
      closeAuthority: stranger.publicKey.toBase58(),
    });

    await expect(
      manager.executeJupiterSwap(swapRequest(), freshQuote({ integrator })),
    ).rejects.toThrow(
      "Jupiter could not apply the required swap fee and admin payer; refusing a fee-free fallback.",
    );
  });

  test("refuses an applied admin payer that is not the loaded operator", async () => {
    const { manager, executeCalls } = executeManager({
      swapTransaction: serializedTx(stranger),
      requestId: "req-1",
      order: jupOrder({
        feeMint: WSOL_MINT,
        platformFee: { feeBps: 200 },
        signatureFeeLamports: 5_000,
      }),
    });
    const strangerKey = stranger.publicKey.toBase58();
    const adminKey = admin.publicKey.toBase58();
    const integrator = integratorFor("admin", { payer: strangerKey, closeAuthority: adminKey });

    await expect(
      manager.executeJupiterSwap(swapRequest(), freshQuote({ integrator })),
    ).rejects.toThrow(
      `Integrator requires admin payer ${strangerKey} / closeAuthority ${adminKey}, but loaded operator keypair is ${adminKey}`,
    );
    expect(executeCalls).toHaveLength(0);
  });

  test("signs a user-paid swap with the user only", async () => {
    const swapTransaction = serializedTx(user);
    const { manager, executeCalls } = executeManager({ swapTransaction, requestId: "req-1" });

    const signature = await manager.executeJupiterSwap(swapRequest(), freshQuote());

    expect(signature).toBe("sig-9");
    expect(executeCalls).toEqual([[swapTransaction, "req-1", [user], undefined]]);
    expect(logSpy).toHaveBeenCalledWith(
      "🔄 JIT swap: calling executeJupiterTransaction with requestId=req-1",
    );
    expect(logSpy).toHaveBeenCalledWith(
      "✅ JIT swap: Jupiter transaction executed, signature=sig-9",
    );
  });

  test("logs the failure context when there is no order or integrator", async () => {
    const { manager, failExecute } = executeManager({
      swapTransaction: serializedTx(user),
      requestId: "req-1",
    });
    failExecute(new Error("boom"));
    const quote = freshQuote({ integrator: null });

    await expect(manager.executeJupiterSwap(swapRequest(), quote)).rejects.toThrow("boom");

    expect(errorSpy).toHaveBeenCalledWith("Jupiter execution failed", {
      error: "boom",
      integrator: null,
      providerQuote: quote.providerQuote,
      jupiterRequestId: "req-1",
      jupiterQuoteId: undefined,
      router: undefined,
      orderRouter: undefined,
      orderRequestId: undefined,
      orderRouteLamports: 0,
      adminBalance: undefined,
      adminRequired: undefined,
      adminRouteLamports: undefined,
    });
  });

  test("rethrows an error whose message is not text", async () => {
    const { manager, failExecute } = executeManager({
      swapTransaction: serializedTx(user),
      requestId: "req-1",
    });
    const odd = new Error();
    Object.defineProperty(odd, "message", { value: 42 });
    failExecute(odd);

    const thrown = await manager
      .executeJupiterSwap(swapRequest(), freshQuote())
      .catch((error: unknown) => error);

    expect(thrown).toBe(odd);
    expect(errorSpy).toHaveBeenCalledWith(
      "Jupiter execution failed",
      expect.objectContaining({ error: 42 }),
    );
  });
});

describe("SwapManager.formatQuoteForDisplay", () => {
  type FormatCall = Parameters<SwapManager["jupiterClient"]["formatQuoteForDisplay"]>;

  const capture = () => {
    const manager = makeManager();
    const calls: FormatCall[] = [];
    manager["jupiterClient"].formatQuoteForDisplay = (...args: FormatCall) => {
      calls.push(args);
      return "formatted";
    };
    return { manager, calls };
  };

  test("passes the quote fields and prefers the provider fee rate", () => {
    const { manager, calls } = capture();
    const platformFee = { amount: "10", feeBps: 100 };

    const text = manager.formatQuoteForDisplay(
      swapQuote({
        slippage: 0.5,
        priceImpact: "1.5",
        platformFee,
        providerQuote: jupQuote({ feeBps: 120 }),
        integrator: integratorFor("user", { referralFee: 150 }),
      }),
      6,
      9,
      "USDC",
      "SOL",
    );

    expect(text).toBe("formatted");
    expect(calls).toEqual([
      [
        {
          inputMint: TOKEN_MINT,
          inAmount: "1000000",
          outputMint: WSOL_MINT,
          outAmount: "500000",
          otherAmountThreshold: "0",
          swapMode: "ExactIn",
          slippageBps: 50,
          priceImpactPct: "1.5",
          routePlan: [],
          totalTime: 0,
          platformFee,
          feeBps: 120,
        },
        6,
        9,
        "USDC",
        "SOL",
      ],
    ]);
  });

  test("fills defaults and falls back to the integrator fee rate", () => {
    const { manager, calls } = capture();

    manager.formatQuoteForDisplay(
      swapQuote({ slippage: Number.NaN, integrator: integratorFor("user", { referralFee: 150 }) }),
      6,
      9,
      "USDC",
      "SOL",
    );

    const [display] = itemAt(calls, 0);
    expect(display.slippageBps).toBe(0);
    expect(display.priceImpactPct).toBe("0");
    expect(display.platformFee).toBeNull();
    expect(display.feeBps).toBe(150);
  });
});

describe("SwapManager token account setup", () => {
  type EnsureArgs = Parameters<WalletManager["ensureAssociatedTokenAccount"]>;

  const setupManager = (created: boolean) => {
    const calls: EnsureArgs[] = [];
    const accounts = new Map<string, { address: PublicKey; instruction: TransactionInstruction }>();
    const manager = makeManager({
      wallet: {
        ensureAssociatedTokenAccount: async (...args: EnsureArgs) => {
          calls.push(args);
          const mint = args[1].toBase58();
          const address = mint === TOKEN_MINT ? admin.publicKey : stranger.publicKey;
          const instruction = SystemProgram.transfer({
            fromPubkey: user.publicKey,
            toPubkey: address,
            lamports: 1,
          });
          accounts.set(mint, { address, instruction });
          return {
            address,
            instructions: [instruction],
            created,
            isToken2022: mint === TOKEN_MINT,
          };
        },
      },
    });
    return { manager, calls, accounts };
  };

  test.each([
    [WSOL_MINT, "SOL"],
    ["SOL", WSOL_MINT],
  ])("skips SOL and WSOL accounts (%s to %s)", async (inputMint, outputMint) => {
    const { manager, calls } = setupManager(true);
    const created: PublicKey[] = [];

    const instructions = await manager["createTokenAccountsIfNeeded"](
      user,
      inputMint,
      outputMint,
      created,
    );

    expect(instructions).toEqual([]);
    expect(created).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  test("creates both token accounts and names their programs", async () => {
    const { manager, accounts } = setupManager(true);
    const created: PublicKey[] = [];

    const instructions = await manager["createTokenAccountsIfNeeded"](
      user,
      TOKEN_MINT,
      OTHER_MINT,
      created,
    );

    const input = accounts.get(TOKEN_MINT);
    const output = accounts.get(OTHER_MINT);
    if (!input || !output) {
      throw new Error("Expected both token accounts to be checked");
    }
    expect(instructions).toEqual([input.instruction, output.instruction]);
    expect(created).toEqual([input.address, output.address]);
    expect(logSpy).toHaveBeenCalledWith(
      `Creating input token account for ${TOKEN_MINT} (Token-2022)`,
    );
    expect(logSpy).toHaveBeenCalledWith(
      `Creating output token account for ${OTHER_MINT} (Token-SPL)`,
    );
  });

  test("names the programs the other way round", async () => {
    const { manager } = setupManager(true);

    await manager["createTokenAccountsIfNeeded"](user, OTHER_MINT, TOKEN_MINT, []);

    expect(logSpy.mock.calls).toEqual([
      [`Creating input token account for ${OTHER_MINT} (Token-SPL)`],
      [`Creating output token account for ${TOKEN_MINT} (Token-2022)`],
    ]);
  });

  test("adds nothing for accounts that already exist", async () => {
    const { manager, calls } = setupManager(false);
    const created: PublicKey[] = [];

    const instructions = await manager["createTokenAccountsIfNeeded"](
      user,
      TOKEN_MINT,
      OTHER_MINT,
      created,
    );

    expect(instructions).toEqual([]);
    expect(created).toEqual([]);
    expect(calls).toHaveLength(2);
  });
});

describe("SwapManager.waitForTokenAccounts", () => {
  type InfoCall = Parameters<Connection["getMultipleAccountsInfo"]>;
  const address = stranger.publicKey;

  test("polls the wallet connection at confirmed commitment", async () => {
    const calls: InfoCall[] = [];
    const manager = makeManager({
      connection: {
        getMultipleAccountsInfo: async () => {
          throw new Error("the manager connection must not be used");
        },
      },
      wallet: {
        getConnection: () =>
          fake<Connection>({
            getMultipleAccountsInfo: async (...args: InfoCall) => {
              calls.push(args);
              return [{}];
            },
          }),
      },
    });

    await manager["waitForTokenAccounts"]([address]);

    expect(calls).toEqual([[[address], "confirmed"]]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("falls back to the manager connection and warns on a failed check", async () => {
    let checks = 0;
    const failure = new Error("rpc down");
    const manager = makeManager({
      connection: {
        getMultipleAccountsInfo: async () => {
          checks += 1;
          if (checks === 1) {
            throw failure;
          }
          return [{}];
        },
      },
    });
    manager["sleep"] = async () => {};

    await manager["waitForTokenAccounts"]([address]);

    expect(checks).toBe(2);
    expect(warnSpy.mock.calls).toEqual([
      ["Token account visibility check failed; retrying:", failure],
    ]);
  });

  test("warns and continues when the accounts never appear", async () => {
    let now = 0;
    spyOn(Date, "now").mockImplementation(() => (now += 300));
    const manager = makeManager({
      connection: { getMultipleAccountsInfo: async () => [null] },
    });
    manager["sleep"] = async () => {};

    await manager["waitForTokenAccounts"]([address]);

    expect(warnSpy.mock.calls).toEqual([
      ["Created token accounts not visible after 2000ms; continuing"],
    ]);
  });
});

describe("SwapManager.executeJupiterTransaction", () => {
  type ExecuteOrderArgs = Parameters<SwapManager["jupiterClient"]["executeOrder"]>[0];

  const transactionManager = (
    respond: (request: ExecuteOrderArgs) => Promise<{ status?: string; signature?: string }>,
  ) => {
    const manager = makeManager();
    manager["jupiterClient"].executeOrder = respond;
    return manager;
  };

  test("signs with the signers in the message and returns the signature", async () => {
    const requests: ExecuteOrderArgs[] = [];
    const manager = transactionManager(async (request) => {
      requests.push(request);
      return { status: "Success", signature: "exec-sig" };
    });

    const signature = await manager["executeJupiterTransaction"](
      serializedTx(user),
      "req-7",
      [user, admin],
      user.publicKey.toBase58(),
    );

    expect(signature).toBe("exec-sig");
    expect(itemAt(requests, 0).requestId).toBe("req-7");
    expect(logSpy.mock.calls).toEqual([
      ["🔄 JIT swap: deserializing Jupiter transaction..."],
      ["🔄 JIT swap: signing transaction with 1/2 signers..."],
    ]);
  });

  test("names a missing fee payer", async () => {
    const manager = transactionManager(async () => ({ status: "Success", signature: "x" }));
    const expected = admin.publicKey.toBase58();

    await expect(
      manager["executeJupiterTransaction"](keylessTx, "req-7", [user], expected),
    ).rejects.toThrow(
      `Failed to execute Jupiter transaction: Jupiter transaction fee payer missing does not match the required operator payer ${expected}.`,
    );
  });

  test("wraps execute failures and keeps the cause", async () => {
    const cause = new Error("network");
    const failing = transactionManager(async () => {
      throw cause;
    });
    const silent = transactionManager(async () => {
      throw undefined;
    });

    const first = await failing["executeJupiterTransaction"](serializedTx(user), "r", [user])
      .then(() => null)
      .catch((error: Error) => error);
    const second = await silent["executeJupiterTransaction"](serializedTx(user), "r", [user])
      .then(() => null)
      .catch((error: Error) => error);

    expect(first?.message).toBe("Failed to execute Jupiter transaction: network");
    expect(first?.cause).toBe(cause);
    expect(second?.message).toBe("Failed to execute Jupiter transaction: undefined");
  });

  test("reads the fee payer of a serialized transaction", () => {
    const manager = makeManager();

    expect(manager["getSerializedTransactionFeePayer"](keylessTx)).toBeNull();
    expect(manager["getSerializedTransactionFeePayer"](serializedTx(user))).toBe(
      user.publicKey.toBase58(),
    );
    let thrown: unknown = null;
    try {
      manager["getSerializedTransactionFeePayer"]("AAAA");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown instanceof Error && thrown.message).toBe(
      "Jupiter returned an invalid serialized transaction.",
    );
    expect(thrown instanceof Error && thrown.cause).toBeInstanceOf(Error);
  });
});

describe("SwapManager.requireSponsorCostRecovery", () => {
  const sponsoredOrder = (overrides: Partial<JupiterOrderResponse>) =>
    jupOrder({ feeMint: WSOL_MINT, outAmount: "1000000", ...overrides });

  test("rejects a fractional cost estimate", () => {
    const manager = makeManager();

    expect(() =>
      manager["requireSponsorCostRecovery"](sponsoredOrder({ signatureFeeLamports: 1.5 }), 255),
    ).toThrow("Jupiter did not provide reliable sponsor cost estimates.");
  });

  test("adds every route cost to the required fee", () => {
    const manager = makeManager();

    expect(() =>
      manager["requireSponsorCostRecovery"](
        sponsoredOrder({
          signatureFeeLamports: 5_000,
          prioritizationFeeLamports: 1_000,
          rentFeeLamports: 2_000,
        }),
        150,
      ),
    ).toThrow(
      "This trade cannot cover the operator's 180 bps sponsor cost with the confirmed 150 bps fee. Add SOL or increase the trade size.",
    );
  });

  test("accepts a required fee at the maximum referral rate", () => {
    const manager = makeManager();

    expect(() =>
      manager["requireSponsorCostRecovery"](sponsoredOrder({ signatureFeeLamports: 15_500 }), 255),
    ).not.toThrow();
  });
});

describe("SwapManager Jupiter build fallback", () => {
  const tokenAccountData = (mint: PublicKey, owner: PublicKey) => {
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
      },
      data,
    );
    return { data, executable: false, lamports: 2_039_280, owner: TOKEN_PROGRAM_ID, rentEpoch: 0 };
  };

  test("orders the build instructions around the reimbursement", () => {
    const manager = makeManager();
    const setupProgram = new PublicKey(OTHER_MINT);
    const otherProgram = new PublicKey(TOKEN_MINT);
    const reimbursement = SystemProgram.transfer({
      fromPubkey: user.publicKey,
      toPubkey: admin.publicKey,
      lamports: 5,
    });

    const instructions = manager["getJupiterBuildInstructions"](
      makeBuild({
        setupInstructions: [programInstruction(setupProgram, user.publicKey)],
        otherInstructions: [programInstruction(otherProgram, user.publicKey)],
      }),
      reimbursement,
    );

    expect(instructions.map((instruction) => instruction.programId.toBase58())).toEqual([
      setupProgram.toBase58(),
      stranger.publicKey.toBase58(),
      SystemProgram.programId.toBase58(),
      otherProgram.toBase58(),
    ]);
  });

  test("validates each fee account at confirmed commitment", async () => {
    const valid = stranger.publicKey;
    const missing = admin.publicKey;
    const referral = new PublicKey(REFERRAL);
    const commitments: unknown[] = [];
    const manager = makeManager({
      connection: {
        getAccountInfo: async (account: PublicKey, commitment: unknown) => {
          commitments.push(commitment);
          return account.equals(valid)
            ? tokenAccountData(new PublicKey(WSOL_MINT), referral)
            : null;
        },
      },
    });

    await manager["validateBuildFeeAccount"](valid, referral);
    await expect(manager["validateBuildFeeAccount"](missing, referral)).rejects.toThrow(
      `Jupiter build fee account ${missing.toBase58()} does not exist.`,
    );
    expect(commitments).toEqual(["confirmed", "confirmed"]);
  });

  type SimulateCall = Parameters<Connection["simulateTransaction"]>;
  type FeeCall = Parameters<Connection["getFeeForMessage"]>;
  type CoverCall = Parameters<SwapManager["ensureAdminCanCoverRoute"]>;

  const buildSetup = (
    options: {
      build?: Partial<JupiterBuildResponse>;
      fee?: number | null;
    } = {},
  ) => {
    const simulateCalls: SimulateCall[] = [];
    const feeCalls: FeeCall[] = [];
    const manager = makeManager({
      connection: {
        simulateTransaction: async (...args: SimulateCall) => {
          simulateCalls.push(args);
          return { value: { err: null, unitsConsumed: 100_000 } };
        },
        getFeeForMessage: async (...args: FeeCall) => {
          feeCalls.push(args);
          return { value: options.fee === undefined ? 5_000 : options.fee };
        },
      },
    });
    manager["validateBuildFeeAccount"] = async () => {};
    const build = makeBuild(options.build);
    const buildRequests: Array<
      Parameters<SwapManager["jupiterClient"]["getBuildInstructions"]>[0]
    > = [];
    manager["jupiterClient"].getBuildInstructions = async (request) => {
      buildRequests.push(request);
      return build;
    };
    const coverCalls: CoverCall[] = [];
    manager["ensureAdminCanCoverRoute"] = async (...args: CoverCall) => {
      coverCalls.push(args);
    };
    return { manager, build, simulateCalls, feeCalls, buildRequests, coverCalls };
  };

  const integrator = integratorFor("admin", { referralFee: 150 });

  test("requests, simulates and prices the build", async () => {
    const { manager, simulateCalls, feeCalls, buildRequests, coverCalls } = buildSetup();
    const jupiterQuote = jupQuote({ swapMode: "ExactOut" });

    const prepared = await manager["prepareAtomicBuildFallback"]({
      request: swapRequest(),
      quote: swapQuote({ providerQuote: jupQuote({ slippageBps: 30 }), integrator }),
      jupiterQuote,
      operatorKeypair: admin,
    });

    expect(buildRequests).toEqual([
      {
        inputMint: TOKEN_MINT,
        outputMint: WSOL_MINT,
        amount: "1000000",
        taker: user.publicKey.toBase58(),
        payer: admin.publicKey.toBase58(),
        platformFeeBps: 150,
        feeAccount: getReferralConfig().buildFeeAccount,
        swapMode: "ExactOut",
        slippageBps: 30,
      },
    ]);
    const [simulated, simulateOptions] = itemAt(simulateCalls, 0);
    expect(simulateOptions).toEqual({ replaceRecentBlockhash: true });
    expect(simulated.message.recentBlockhash).toBe(BLOCKHASH);
    expect(computeUnitLimitOf(simulated.message)).toBe(1_400_000);
    const [feeMessage, commitment] = itemAt(feeCalls, 0);
    expect(commitment).toBe("confirmed");
    expect(computeUnitLimitOf(feeMessage)).toBe(120_000);
    expect(prepared).toEqual({
      build: makeBuild(),
      computeUnitLimit: 120_000,
      reimbursementLamports: 5_000,
      grossOutputAmount: "10000000",
      netOutputAmount: "9995000",
    });
    expect(coverCalls).toEqual([
      [
        integrator,
        {
          ...jupiterQuote,
          mode: "build",
          signatureFeeLamports: 5_000,
          prioritizationFeeLamports: 0,
          rentFeeLamports: 0,
        },
        admin.publicKey,
      ],
    ]);
  });

  test("uses Jupiter's exact-in mode and slippage without a provider quote", async () => {
    const { manager, buildRequests } = buildSetup();

    await manager["prepareAtomicBuildFallback"]({
      request: swapRequest(),
      quote: swapQuote({ integrator }),
      jupiterQuote: jupQuote({ swapMode: "ExactIn", slippageBps: 50 }),
      operatorKeypair: admin,
    });

    expect(itemAt(buildRequests, 0).swapMode).toBe("ExactIn");
    expect(itemAt(buildRequests, 0).slippageBps).toBe(50);
  });

  test("rejects a quote without an integrator", async () => {
    const { manager } = buildSetup();

    await expect(
      manager["prepareAtomicBuildFallback"]({
        request: swapRequest(),
        quote: swapQuote({ integrator: null }),
        jupiterQuote: jupQuote(),
        operatorKeypair: admin,
      }),
    ).rejects.toThrow(
      `Integrator operator payer does not match loaded operator keypair ${admin.publicKey.toBase58()}`,
    );
  });

  test("rejects a fractional network fee", async () => {
    const { manager } = buildSetup({ fee: 1.5 });

    await expect(
      manager["prepareAtomicBuildFallback"]({
        request: swapRequest(),
        quote: swapQuote({ integrator }),
        jupiterQuote: jupQuote(),
        operatorKeypair: admin,
      }),
    ).rejects.toThrow("Unable to estimate the Jupiter build transaction fee.");
  });

  test("rejects an output that only equals the reimbursement", async () => {
    const { manager } = buildSetup({ build: { outAmount: "5000" } });

    await expect(
      manager["prepareAtomicBuildFallback"]({
        request: swapRequest(),
        quote: swapQuote({ integrator }),
        jupiterQuote: jupQuote(),
        operatorKeypair: admin,
      }),
    ).rejects.toThrow(
      "Jupiter build fallback output is too small to reimburse admin fees atomically.",
    );
  });

  test("sends and confirms the prepared build at confirmed commitment", async () => {
    type SendCall = Parameters<Connection["sendTransaction"]>;
    // Parameters<> reads the last, deprecated overload, so keep the calls untyped.
    type ConfirmCall = unknown[];
    const sendCalls: SendCall[] = [];
    const confirmCalls: ConfirmCall[] = [];
    const manager = makeManager({
      connection: {
        sendTransaction: async (...args: SendCall) => {
          sendCalls.push(args);
          return "atomic-sig";
        },
        confirmTransaction: async (...args: ConfirmCall) => {
          confirmCalls.push(args);
          return { context: { slot: 1 }, value: { err: null } };
        },
      },
    });
    const preparedBuild: PreparedJupiterBuild = {
      build: makeBuild(),
      computeUnitLimit: 150_000,
      reimbursementLamports: 5_000,
      grossOutputAmount: "10000000",
      netOutputAmount: "9995000",
    };
    const quote = swapQuote({ integrator });

    const signature = await manager["executeAtomicBuildFallback"]({
      request: swapRequest(),
      quote,
      operatorKeypair: admin,
      preparedBuild,
    });

    expect(signature).toBe("atomic-sig");
    const [sent, sendOptions] = itemAt(sendCalls, 0);
    expect(sendOptions).toEqual({
      skipPreflight: false,
      preflightCommitment: "confirmed",
      maxRetries: 3n,
    });
    expect(computeUnitLimitOf(sent.message)).toBe(150_000);
    const [strategy, confirmCommitment] = itemAt(confirmCalls, 0);
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCommitment).toBe("confirmed");
    expect(strategy).toEqual({
      signature: "atomic-sig",
      blockhash: BLOCKHASH,
      lastValidBlockHeight: 123n,
    });
    expect(quote.executionOutputAmount).toBe("9995000");
    expect(quote.executionSponsorReimbursementLamports).toBe(5_000);
  });

  test("refuses to send without an integrator", async () => {
    const manager = makeManager();

    await expect(
      manager["executeAtomicBuildFallback"]({
        request: swapRequest(),
        quote: swapQuote({ integrator: null }),
        operatorKeypair: admin,
        preparedBuild: {
          build: makeBuild(),
          computeUnitLimit: 150_000,
          reimbursementLamports: 5_000,
          grossOutputAmount: "10000000",
          netOutputAmount: "9995000",
        },
      }),
    ).rejects.toThrow(
      `Integrator operator payer does not match loaded operator keypair ${admin.publicKey.toBase58()}`,
    );
  });
});

describe("SwapManager.ensureAdminCanCoverRoute", () => {
  test("rounds the padding to the nearest lamport and names an unknown router", async () => {
    const manager = makeManager({
      wallet: { getConnection: () => fake<Connection>({ getBalance: async () => 2_000_001 }) },
    });
    const integrator = integratorFor("admin");

    await manager["ensureAdminCanCoverRoute"](
      integrator,
      jupOrder({ signatureFeeLamports: 1_600_001 }),
      admin.publicKey,
    );

    expect(integrator.adminRouteLamports).toBe(1_600_001);
    expect(logSpy).toHaveBeenCalledWith(
      "Route unknown needs 1600001 lamports SOL for rent/priority. Admin payer will cover it (adds 400000 lamports padding).",
    );
  });
});
