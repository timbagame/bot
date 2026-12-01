import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  answers,
  botModule,
  buttons,
  lastMessage,
  lastText,
  messageCalls,
  calls,
  press,
  resetCalls,
  restoreStubs,
  sendText,
  stub,
  texts,
  useBotHarness,
  wallet,
} from "./helpers/bot-harness";
import { fake } from "./helpers/fakes";
import * as priceService from "../src/utils/price-service";
import { WSOL_MINT } from "../src/utils/constants";
import { clearAllInputSessions, storePendingTransaction } from "../src/utils/user-state";
import type { SwapQuote } from "../src/utils/swap/types";
import type { SwapService } from "../src/utils/swap/service";
import type { SwapManager } from "../src/utils/swap-manager";
import type { TokenManager } from "../src/utils/token-manager";

useBotHarness();

const LAMPORTS = 1_000_000_000;
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
let USER = 451_300;

let saved: ReturnType<typeof botModule.__test_getSwapManagers>;
let savedTokens: ReturnType<typeof botModule.__test_getTokenManager>;
let savedRent: number;
let prepareSwap: ReturnType<typeof mock>;
let execute: ReturnType<typeof mock>;
let spies: Array<ReturnType<typeof spyOn>>;

const quote = (overrides: Partial<SwapQuote> = {}): SwapQuote => ({
  provider: "jupiter",
  inputMint: WSOL_MINT,
  outputMint: USDC,
  inputAmount: "500000000",
  inputAmountRaw: "500000000",
  outputAmount: "75000000",
  estimatedRate: 150,
  slippage: 1,
  inputDecimals: 9,
  outputDecimals: 6,
  inputTicker: "SOL",
  ...overrides,
});

beforeEach(() => {
  USER += 1;
  resetCalls();
  clearAllInputSessions();
  spies = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
    spyOn(priceService, "getUsdPrice").mockResolvedValue({
      price: 150,
      identifier: WSOL_MINT,
      resolvedAt: 0,
    }),
  ];
  saved = botModule.__test_getSwapManagers();
  savedTokens = botModule.__test_getTokenManager();
  savedRent = botModule.__test_getSolWrapRentReserveLamports();
  botModule.__test_setSolWrapRentReserveLamports(2_039_280);
  botModule.__test_resetPrepareTokenTradeQuote();
  botModule.__test_swapQuoteRetryStore.clear();
  prepareSwap = mock(async (): Promise<SwapQuote | null> => quote());
  execute = mock(async (): Promise<string> => "swap-signature");
  botModule.__test_setSwapManagers({
    swapManager: fake<SwapManager>(),
    swapService: fake<SwapService>({ prepareSwap, execute }),
  });
  botModule.__test_setTokenManager(
    fake<TokenManager>({
      resolveMintForTicker: async (ticker: string) =>
        ({ SOL: WSOL_MINT, USDC, BONK })[ticker.toUpperCase()] ?? null,
      getAllKnownTokensWithMetadata: () => [],
      resolveSwapToken: async () => null,
    }),
  );
  stub(wallet, "getBalance", async () => 5 * LAMPORTS);
  stub(wallet, "getAllWalletTokenBalances", async () => [
    { mint: USDC, ticker: "USDC", balance: 20_000_000, decimals: 6, rawBalance: "20000000" },
  ]);
  stub(wallet, "getTokenMetadata", async (mint: string) => ({ decimals: mint === USDC ? 6 : 5 }));
});

afterEach(() => {
  botModule.__test_setTokenManager(savedTokens);
  botModule.__test_setSwapManagers(saved);
  botModule.__test_setSolWrapRentReserveLamports(savedRent);
  for (const spy of spies) spy.mockRestore();
  restoreStubs();
  clearAllInputSessions();
});

const at = (data: string) => press(data, { userId: USER });

const confirmCallback = () => {
  const confirm = buttons(lastMessage()).find((button) => button.data.startsWith("confirm_swap_"));
  if (!confirm) throw new Error("No confirm button on the last message");
  return confirm.data;
};

describe("swap screens", () => {
  test("choosing a source token shows the wallet and every target", async () => {
    stub(wallet, "getKeyPair", async () => ({
      publicKey: { toBase58: () => "Wallet<1>" },
    }));

    await at("swap_from_USDC");

    expect(lastText()).toBe(
      [
        "💱 <b>Swap USDC</b>",
        "",
        "<b>From:</b> <code>Wallet&lt;1&gt;</code>",
        "",
        "<b>Select token to swap TO:</b>",
      ].join("\n"),
    );
    expect(lastMessage()?.payload.parse_mode).toBe("HTML");
    expect(buttons(lastMessage())).toEqual([
      { text: "SOL", data: "swap_to_USDC_SOL" },
      { text: "WSOL", data: "swap_to_USDC_WSOL" },
      { text: "TIMBA", data: "swap_to_USDC_TIMBA" },
      { text: "🔍 Other Token", data: "swap_to_USDC_OTHER" },
      { text: "← Back to Swap", data: "cmd_swap" },
    ]);
    expect(answers()).toEqual(["Select token to receive"]);
  });

  test("a popular source token is not offered as its own target", async () => {
    await at("swap_from_TIMBA");

    expect(buttons(lastMessage()).map((button) => button.text)).toEqual([
      "SOL",
      "USDC",
      "WSOL",
      "🔍 Other Token",
      "← Back to Swap",
    ]);
  });

  test("the amount screen shows the source balance and the quick amounts", async () => {
    await at("swap_to_USDC_SOL");

    expect(lastText()).toBe(
      [
        "💱 <b>Swap Amount</b>",
        "",
        "<b>From:</b> USDC (20)",
        "<b>To:</b> SOL",
        "",
        "<b>Select amount to swap:</b>",
      ].join("\n"),
    );
    expect(buttons(lastMessage()).map((button) => button.data)).toEqual([
      "swap_amount_USDC_SOL_25%",
      "swap_amount_USDC_SOL_50%",
      "swap_amount_USDC_SOL_75%",
      "swap_amount_USDC_SOL_MAX",
      "swap_amount_USDC_SOL_CUSTOM",
      "swap_from_USDC",
    ]);
    expect(answers()).toEqual(["USDC → SOL"]);
  });

  test("a target typed in lower case is shown and quoted in upper case", async () => {
    await at("swap_to_SOL_usdc");

    expect(lastText()).toContain("<b>To:</b> USDC");
    expect(answers()).toEqual(["SOL → USDC"]);
  });

  test("a token without a balance offers no amounts", async () => {
    await at("swap_to_BONK_SOL");

    expect(lastText()).toContain("<b>From:</b> BONK (0)");
    expect(buttons(lastMessage()).map((button) => button.text)).toContain(
      "❌ Insufficient balance",
    );
  });

  test("the confirmation lists amounts, rate, provider, slippage and fee", async () => {
    prepareSwap.mockImplementation(async () =>
      quote({
        slippage: 0.05,
        integrator: null,
        providerQuote: {
          inputMint: WSOL_MINT,
          inAmount: "2495000000",
          outputMint: USDC,
          outAmount: "75000000",
          otherAmountThreshold: "0",
          swapMode: "ExactIn",
          slippageBps: 5,
          priceImpactPct: "0",
          routePlan: [],
          feeBps: 25,
        },
      }),
    );

    await at("swap_amount_SOL_USDC_50%");

    expect(texts()).toEqual([
      "⏳ <b>Getting a quote…</b>\n\n2.495 SOL → USDC\n\n<i>This usually takes a few seconds.</i>",
      [
        "🔄 <b>Swap Confirmation</b>",
        "",
        "<b>You Pay:</b> 2.495 SOL",
        "<b>You Receive:</b> ~75 USDC",
        "",
        "<b>Rate:</b> 30.0601 USDC/SOL",
        "<b>Provider:</b> Jupiter",
        "<b>Slippage:</b> 0.05%",
        "<b>Fee:</b> 0.25%",
        "",
        "⚠️ <b>Confirm this swap?</b>",
      ].join("\n"),
    ]);
    expect(messageCalls().map((call) => call.payload.parse_mode)).toEqual(["HTML", "HTML"]);
    expect(buttons(lastMessage())).toEqual([
      { text: "✅ Confirm Swap", data: confirmCallback() },
      { text: "❌ Cancel", data: "swap_to_SOL_USDC" },
    ]);
    expect(prepareSwap.mock.calls[0]?.[0]).toMatchObject({
      inputMint: WSOL_MINT,
      outputMint: USDC,
      amount: String(2_495_000_000),
      inputDecimals: 9,
      outputDecimals: 6,
      inputTicker: "SOL",
      outputTicker: "USDC",
    });
  });

  test("a completed swap reports what was swapped and links the transaction", async () => {
    const savedRpc = process.env["RPC_URL"];
    process.env["RPC_URL"] = "https://api.devnet.solana.com";
    try {
      await at("swap_amount_SOL_USDC_50%");
      await at(confirmCallback());
    } finally {
      if (savedRpc === undefined) delete process.env["RPC_URL"];
      else process.env["RPC_URL"] = savedRpc;
    }

    expect(texts().slice(-2)).toEqual([
      "⏳ <b>Swapping…</b>\n\n2.495 SOL → USDC\n\n<i>This usually takes a few seconds.</i>",
      [
        "✅ <b>Swap Completed</b>",
        "",
        "Swapped 2.495 SOL",
        "Received ~75 USDC",
        "",
        'Jupiter: <a href="https://solscan.io/tx/swap-signature?cluster=devnet">🔗 View transaction</a>',
      ].join("\n"),
    ]);
    expect(buttons(lastMessage())).toEqual([{ text: "← Back to Wallet", data: "main_wallet" }]);
    expect(answers().at(-1)).toBe("✅ Swap submitted");
  });
});

describe("swapping to a token typed by the user", () => {
  type ResolvedSwapToken = Awaited<ReturnType<TokenManager["resolveSwapToken"]>>;
  let resolve: (input: string) => ResolvedSwapToken;

  beforeEach(() => {
    resolve = () => null;
    stub(botModule.__test_getTokenManager(), "resolveSwapToken", async (input: string) =>
      resolve(input),
    );
  });

  const bonk = (overrides: Partial<NonNullable<ResolvedSwapToken>> = {}): ResolvedSwapToken => ({
    token_mint: BONK,
    token_ticker: "bonk",
    decimals: 5,
    added_at: 0,
    newlyDiscovered: true,
    ...overrides,
  });

  const openPrompt = async () => {
    await at("swap_to_SOL_OTHER");
    return lastMessage()?.result?.message_id as number;
  };

  const notFound = (input: string) =>
    [
      "❌ <b>Token Not Found</b>",
      "",
      `<b>Input:</b> ${input}`,
      "",
      "Please enter a valid token symbol or paste a contract address.",
      "",
      "<b>Examples:</b>",
      "• <code>USDC</code>",
      "• <code>EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v</code>",
      "",
      "<b>Contract format:</b>",
      "• <code>F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump</code>",
      "• <code>So11111111111111111111111111111111111111112</code>",
      "",
      "⏱️ <i>Reply to this message with your input. This will timeout in 15 minutes</i>",
    ].join("\n");

  test("an unknown token explains the formats and keeps the prompt open", async () => {
    resolve = (input) => (input === "bonk" ? bonk() : null);
    const prompt = await openPrompt();
    resetCalls();

    await sendText("nothing<b>", { userId: USER, replyTo: prompt });

    expect(texts()).toEqual([
      [
        "🔍 <b>Looking up token…</b>",
        "",
        "<b>Input:</b> nothing&lt;b&gt;",
        "",
        "<i>This usually takes a few seconds.</i>",
      ].join("\n"),
      notFound("nothing&lt;b&gt;"),
    ]);
    expect(messageCalls().map((call) => call.payload.parse_mode)).toEqual(["HTML", "HTML"]);
    for (const call of messageCalls()) {
      expect(buttons(call)).toEqual([{ text: "❌ Cancel", data: "swap_to_SOL_OTHER" }]);
    }

    resetCalls();
    await sendText("bonk", { userId: USER, replyTo: prompt });
    expect(lastText()).toContain("<b>To:</b> BONK");
  });

  test("a found token opens its amounts, quotes its mint, and closes the prompt", async () => {
    resolve = (input) => (input === "bonk" ? bonk() : null);
    const prompt = await openPrompt();

    await sendText("bonk", { userId: USER, replyTo: prompt });

    expect(lastText()).toBe(
      [
        "💱 <b>Swap Amount</b>",
        "",
        "<b>From:</b> SOL (5)",
        "<b>To:</b> BONK",
        "",
        "<b>Select amount to swap:</b>",
      ].join("\n"),
    );
    const half = buttons(lastMessage()).find((button) => button.text === "50%");
    if (!half) throw new Error("No 50% button");

    resetCalls();
    await sendText("bonk", { userId: USER, replyTo: prompt });
    expect(calls).toEqual([]);

    prepareSwap.mockImplementation(async () =>
      quote({ outputMint: BONK, outputAmount: "1234500", outputDecimals: 5 }),
    );
    await at(half.data);

    expect(prepareSwap.mock.calls[0]?.[0]).toMatchObject({
      inputMint: WSOL_MINT,
      outputMint: BONK,
      outputDecimals: 5,
      outputTicker: "BONK",
    });
    expect(lastText()).toContain("<b>You Receive:</b> ~12.345 BONK");
  });

  test("a token with zero decimals is accepted", async () => {
    resolve = () => bonk({ decimals: 0 });
    await sendText("bonk", { userId: USER, replyTo: await openPrompt() });

    expect(lastText()).toContain("<b>To:</b> BONK");
  });

  test.each([[-1], [Number.NaN], [Number.POSITIVE_INFINITY]])(
    "a token with %p decimals is not offered",
    async (decimals) => {
      resolve = () => bonk({ decimals });
      await sendText("bonk", { userId: USER, replyTo: await openPrompt() });

      expect(lastText()).toBe(notFound("bonk"));
    },
  );

  test("native SOL is shown as SOL", async () => {
    resolve = () => bonk({ token_ticker: "wsol", isNativeSol: true });
    await sendText("sol", { userId: USER, replyTo: await openPrompt() });

    expect(lastText()).toContain("<b>To:</b> SOL");
  });
});

describe("confirming a stored swap", () => {
  const store = (id: string, overrides: Record<string, unknown> = {}) =>
    storePendingTransaction(id, {
      type: "swap",
      userId: String(USER),
      fromToken: "SOL",
      toToken: "USDC",
      amount: "0.5",
      rawAmount: String(LAMPORTS / 2),
      inputDecimals: 9,
      outputDecimals: 6,
      cancelCallback: "swap_to_SOL_USDC",
      quote: quote(),
      ...overrides,
    });

  test("the received amount uses the stored output decimals when the quote has none", async () => {
    store("decimals-from-transaction", {
      outputDecimals: 3,
      quote: quote({ outputAmount: "1234", outputDecimals: undefined }),
    });

    await at("confirm_swap_decimals-from-transaction");

    expect(lastText()).toContain("Received ~1.234 USDC");
  });

  test("the received amount falls back to 9 decimals without any decimals", async () => {
    store("decimals-default", {
      outputDecimals: undefined,
      quote: quote({ outputAmount: "1500000000", outputDecimals: undefined }),
    });

    await at("confirm_swap_decimals-default");

    expect(lastText()).toContain("Received ~1.5 USDC");
  });

  test("a callback containing confirm_swap_ after another prefix does not trigger swap confirmation", async () => {
    await at("info_confirm_swap_123");
    expect(answers()).toEqual([]);

    resetCalls();
    await at("confirm_other_confirm_swap_123");
    expect(answers()).toEqual([]);
  });

  test("a failed swap shows the reason as plain text and goes back to the wallet", async () => {
    stub(wallet, "formatSolBalance", () => "<0.01>");
    execute.mockImplementation(async () => {
      throw new Error("insufficient lamports 0, need 0");
    });
    store("failing");

    await at("confirm_swap_failing");

    expect(lastText()).toContain("💰 Not enough SOL");
    expect(lastText()).toContain("&lt;0.01&gt;");
    expect(lastText()).not.toContain("<0.01>");
    expect(lastMessage()?.payload.parse_mode).toBe("HTML");
    expect(buttons(lastMessage())).toEqual([{ text: "← Back to Wallet", data: "main_wallet" }]);
    expect(answers()).toEqual(["✅ Swap submitted"]);
  });

  test.each([
    ["SOL", "WSOL", "0"],
    ["WSOL", "SOL", "1.5"],
    ["SOL", "WSOL", "abc"],
    // Only the two SOL and WSOL pairs wrap or unwrap.
    ["WSOL", "USDC", "1500000000"],
    ["SOL", "USDC", "1500000000"],
  ])("a %s to %s swap of %s lamports goes through the swap provider", async (from, to, raw) => {
    const wraps: unknown[] = [];
    stub(wallet, "wrapSol", async (...args: unknown[]) => {
      wraps.push(args);
      return "wrap";
    });
    stub(wallet, "unwrapSol", async (...args: unknown[]) => {
      wraps.push(args);
      return "unwrap";
    });
    store("provider-route", { fromToken: from, toToken: to, rawAmount: raw });

    await at("confirm_swap_provider-route");

    expect(wraps).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe("quote fees and gas payer near the SOL minimum", () => {
  const REFERRAL = "GPBNTRmo26MRoaLSvRXwhWaQZhYjwVWgEkgwRZVU6x9U";
  const OPERATOR = "Operator1111111111111111111111111111111111";

  beforeEach(() => {
    stub(wallet, "getOperatorKeypair", async () => ({ publicKey: { toBase58: () => OPERATOR } }));
    stub(wallet.getConnection(), "getBalance", async () => 5 * LAMPORTS);
  });

  const request = () => {
    expect(prepareSwap).toHaveBeenCalledTimes(1);
    const [params, integrator] = prepareSwap.mock.calls[0] as [{ amount: string }, unknown];
    return { amount: params.amount, integrator };
  };
  const userWallet = async () => (await wallet.getKeyPair(BigInt(USER))).publicKey.toBase58();
  const adminPayer = (referralFee: number) => ({
    referralAccount: REFERRAL,
    referralFee,
    payer: OPERATOR,
    closeAuthority: OPERATOR,
    payerKind: "admin",
    adminBalanceLamports: 5 * LAMPORTS,
    adminRequiredLamports: 16_078_560,
  });

  test.each([
    ["50%", "10000000", 110],
    ["100%", "20000000", 105],
  ])(
    "a token swap into SOL with %s from a wallet short on SOL charges the admin surcharge",
    async (amount, raw, fee) => {
      stub(wallet, "getBalance", async () => 0.005 * LAMPORTS);

      await at(`swap_amount_USDC_SOL_${amount}`);

      expect(request()).toEqual({ amount: raw, integrator: adminPayer(fee) });
    },
  );

  test("a SOL to SOL max request spends all but the user buffer and pays gas with the admin", async () => {
    await at("swap_amount_SOL_SOL_max");

    expect(request()).toEqual({ amount: "4999500000", integrator: adminPayer(121) });
    expect(lastText()).toContain("<b>You Pay:</b> 4.9995 SOL");
  });

  test("MAX from SOL into a token keeps the user as payer", async () => {
    stub(wallet, "getBalance", async () => 1 * LAMPORTS);

    await at("swap_amount_SOL_USDC_MAX");

    const payer = await userWallet();
    expect(request()).toEqual({
      amount: "999500000",
      integrator: {
        referralAccount: REFERRAL,
        referralFee: 100,
        payer,
        closeAuthority: payer,
        payerKind: "user",
      },
    });
  });

  test("a token to token swap from a wallet short on SOL keeps the user as payer", async () => {
    stub(wallet, "getBalance", async () => 0.005 * LAMPORTS);

    await at("swap_amount_USDC_BONK_50%");

    const payer = await userWallet();
    expect(request()).toEqual({
      amount: "10000000",
      integrator: {
        referralAccount: REFERRAL,
        referralFee: 100,
        payer,
        closeAuthority: payer,
        payerKind: "user",
      },
    });
  });

  test("an empty quote shows a generic error and logs the pair", async () => {
    prepareSwap.mockResolvedValue(null);

    await at("swap_amount_SOL_USDC_50%");

    expect(lastText()).toBe(
      "❌ Something went wrong\nThat didn't go through. Try again in a moment, or ask an admin if it keeps happening.",
    );
    expect(buttons(lastMessage())).toEqual([{ text: "← Try Again", data: "swap_to_SOL_USDC" }]);
    const logged = (spies[2]?.mock.calls ?? []).find(
      (call: unknown[]) => call[0] === "Error getting swap quote:",
    );
    expect(String(logged?.[1])).toBe("Error: Cannot get quote for SOL → USDC");
  });
});
