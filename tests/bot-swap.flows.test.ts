import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import type { Context } from "grammy";
import { Keypair } from "#solana";
import {
  answers,
  callsTo,
  failApiMethod,
  botModule,
  buttons,
  lastMessage,
  lastText,
  messageCalls,
  messageText,
  overrideApiMethod,
  press,
  resetCalls,
  restoreStubs,
  sendText,
  stub,
  texts,
  useBotHarness,
  wallet,
} from "./helpers/bot-harness";
import * as priceService from "../src/utils/price-service";
import * as pricesModule from "../src/utils/prices";
import * as holderModule from "../src/services/buy-alerts/holder";
import * as integratorFees from "../src/utils/integrator-fees";
import {
  DEFAULT_TOKEN_MINT,
  INPUT_TIMEOUT_HINT,
  TOKENS_LIST,
  WSOL_MINT,
} from "../src/utils/constants";
import { ZERO_PERCENTAGE_TEXT } from "../src/utils/errors/formatter";
import {
  __test_listInputSessions,
  clearAllInputSessions,
  getInputSession,
  markInputSessionProcessing,
  setInputSession,
  storePendingTransaction,
} from "../src/utils/user-state";
import { reached } from "./helpers/timers";
import type { CachedPriceLookup } from "../src/utils/price-service";
import type { SwapManager } from "../src/utils/swap-manager";
import type { SwapService } from "../src/utils/swap/service";
import type { SwapQuote } from "../src/utils/swap/types";
import type { TokenManager } from "../src/utils/token-manager";
import { fake, findItem, itemAt, type FakeMembers } from "./helpers/fakes";

useBotHarness();

const LAMPORTS = 1_000_000_000;
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
let USER = 83_000;

let saved: {
  tokenManager: TokenManager;
  swaps: ReturnType<typeof botModule.__test_getSwapManagers>;
  rent: number;
};
/** The quote call. It may return null, because the bot guards against a missing quote. */
type PrepareSwap = (...args: Parameters<SwapService["prepareSwap"]>) => Promise<SwapQuote | null>;
let prepareSwap: ReturnType<typeof mock<PrepareSwap>>;
let execute: ReturnType<typeof mock<SwapService["execute"]>>;
/** The token manager fake. A test can replace a member before it sends a command. */
let tokens: FakeMembers<TokenManager>;
let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
let priceSpy: ReturnType<typeof spyOn>;

const quote = (overrides: Partial<Record<keyof SwapQuote, unknown>> = {}) =>
  fake<SwapQuote>({
    provider: "jupiter",
    inputMint: WSOL_MINT,
    outputMint: USDC,
    inputAmountRaw: "500000000",
    outputAmount: "75000000",
    inputDecimals: 9,
    outputDecimals: 6,
    inputTicker: "SOL",
    ...overrides,
  });

beforeEach(() => {
  USER += 1;
  resetCalls();
  clearAllInputSessions();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  saved = {
    tokenManager: botModule.__test_getTokenManager(),
    swaps: botModule.__test_getSwapManagers(),
    rent: botModule.__test_getSolWrapRentReserveLamports(),
  };
  botModule.__test_setSolWrapRentReserveLamports(2_039_280);
  botModule.__test_resetPrepareTokenTradeQuote();
  botModule.__test_swapQuoteRetryStore.clear();
  prepareSwap = mock<PrepareSwap>(async () => quote());
  execute = mock<SwapService["execute"]>(async () => "swap-signature");
  botModule.__test_setSwapManagers({
    swapManager: fake<SwapManager>(),
    swapService: fake<SwapService>({ prepareSwap, execute }),
  });
  tokens = {
    resolveMintForTicker: async (ticker: string) =>
      ({ SOL: WSOL_MINT, USDC, BONK })[ticker.toUpperCase()] ?? null,
    getAllKnownTokensWithMetadata: () => [],
    resolveSwapToken: async (input: string) =>
      input.toUpperCase() === "BONK"
        ? { token_mint: BONK, token_ticker: "bonk", decimals: 5, newlyDiscovered: true }
        : null,
  };
  botModule.__test_setTokenManager(fake<TokenManager>(tokens));
  priceSpy = spyOn(priceService, "getUsdPrice").mockResolvedValue(
    fake<CachedPriceLookup>({ price: 150 }),
  );
  stub(wallet, "getBalance", async () => 5 * LAMPORTS);
  stub(wallet, "getAllWalletTokenBalances", async () => [
    { mint: USDC, ticker: "USDC", balance: 20_000_000, decimals: 6, rawBalance: "20000000" },
  ]);
  stub(wallet, "getTokenMetadata", async (mint: string) => ({
    decimals: mint === USDC ? 6 : 5,
  }));
});

afterEach(() => {
  botModule.__test_setTokenManager(saved.tokenManager);
  botModule.__test_setSwapManagers(saved.swaps);
  botModule.__test_setSolWrapRentReserveLamports(saved.rent);
  priceSpy.mockRestore();
  restoreStubs();
  clearAllInputSessions();
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

const at = (data: string) => press(data, { userId: USER });
const callbackStarting = (prefix: string) =>
  findItem(
    buttons(
      messageCalls()
        .filter((call) => buttons(call).some((button) => button.data?.startsWith(prefix)))
        .at(-1),
    ),
    (button) => button.data.startsWith(prefix),
  ).data;
/** The messages of the errors that the quote step logged. */
const quoteErrors = () => {
  const calls: unknown[][] = errorSpy.mock.calls;
  return calls
    .filter((call) => call[0] === "Error getting swap quote:")
    .map((call) => (call[1] instanceof Error ? call[1].message : call[1]));
};
const replyToPrompt = async (text: string) => {
  const prompt = itemAt(
    messageCalls().filter((call) =>
      /Reply to this message|Send the token|symbol/i.test(messageText(call)),
    ),
    -1,
  );
  await sendText(text, { userId: USER, replyTo: prompt.result?.message_id ?? 77 });
};

describe("choosing a swap pair", () => {
  test("offers SOL and popular tokens when swapping from a token", async () => {
    await at("swap_from_USDC");

    expect(lastText()).toContain("💱 <b>Swap USDC</b>");
    expect(buttons(lastMessage()).map((button) => button.data)).toEqual([
      "swap_to_USDC_SOL",
      "swap_to_USDC_WSOL",
      "swap_to_USDC_TIMBA",
      "swap_to_USDC_OTHER",
      "cmd_swap",
    ]);
  });

  test("a wallet failure while opening the pair is acknowledged", async () => {
    stub(wallet, "getKeyPair", async () => {
      throw new Error("keystore unavailable");
    });

    await at("swap_from_USDC");

    expect(errorSpy).toHaveBeenCalledWith("Error in swap_from selection:", expect.any(Error));
    expect(answers().at(-1)).toBe("❌ Error processing swap selection");
  });

  test("does not offer SOL as a target when swapping from SOL", async () => {
    await at("swap_from_SOL");

    const data = buttons(lastMessage()).map((button) => button.data);
    expect(data).not.toContain("swap_to_SOL_SOL");
    expect(data).toContain("swap_to_SOL_USDC");
  });

  test("shows the amount choices with the source balance", async () => {
    await at("swap_to_SOL_USDC");

    expect(lastText()).toContain("<b>From:</b> SOL (5");
    expect(lastText()).toContain("<b>To:</b> USDC");
    expect(answers().at(-1)).toBe("SOL → USDC");
  });

  test("an incomplete pair passes through", async () => {
    await at("swap_to_SOL");
    expect(answers()).not.toContain("❌ Invalid swap pair");
  });
});

describe("quoting and confirming a swap", () => {
  test("quotes a percentage, then executes it on confirmation", async () => {
    await at("swap_amount_SOL_USDC_50%");

    expect(texts().some((text) => text.includes("⏳ <b>Getting a quote…</b>"))).toBe(true);
    expect(lastText()).toContain("Confirm this swap?");
    const [request, integrator] = itemAt(prepareSwap.mock.calls, 0);
    expect(request).toMatchObject({ inputMint: WSOL_MINT, outputMint: USDC, outputDecimals: 6 });
    // The user pays the fees from their own wallet.
    const address = (await wallet.getKeyPair(BigInt(USER))).publicKey.toBase58();
    expect(integrator).toMatchObject({
      payer: address,
      closeAuthority: address,
      payerKind: "user",
    });

    await at(callbackStarting("confirm_swap_"));

    expect(execute).toHaveBeenCalledTimes(1);
    expect(lastText()).toContain("✅ <b>Swap Completed</b>");
    expect(lastText()).toContain("Received ~75 USDC");
    expect(answers().at(-1)).toBe("✅ Swap submitted");
    const swapLogs = logSpy.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .filter((line: string) => /^(✅ Confirmed swap|🚀 Swap transaction)/u.test(line));
    expect(swapLogs).toEqual([
      "✅ Confirmed swap: 2.495 SOL → USDC",
      "🚀 Swap transaction submitted: swap-signature",
    ]);
  });

  test("after a reset of the quote hook, the bot builds the quote itself again", async () => {
    const replaced = mock(async () => {});
    botModule.__test_setPrepareTokenTradeQuote(replaced);

    botModule.__test_resetPrepareTokenTradeQuote();
    await at("swap_amount_SOL_USDC_50%");

    expect(replaced).not.toHaveBeenCalled();
    expect(lastText()).toContain("Confirm this swap?");
  });

  test("a percentage uses the balance of the resolved mint, not another token with the same ticker", async () => {
    stub(wallet, "getAllWalletTokenBalances", async () => [
      {
        mint: "FakeBonk1111111111111111111111111111111111",
        ticker: "BONK",
        balance: 9_000_000_000,
        decimals: 9,
        rawBalance: "9000000000",
      },
      { mint: BONK, ticker: "BONK", balance: 1_000_000, decimals: 5, rawBalance: "1000000" },
    ]);
    prepareSwap.mockImplementation(async () =>
      quote({ inputMint: BONK, outputMint: WSOL_MINT, inputAmountRaw: "500000", inputDecimals: 5 }),
    );

    await at("swap_amount_BONK_SOL_50%");

    expect(prepareSwap).toHaveBeenCalledTimes(1);
    expect(prepareSwap.mock.calls[0]?.[0]).toMatchObject({
      inputMint: BONK,
      amount: "500000",
      inputDecimals: 5,
      outputMint: WSOL_MINT,
      outputDecimals: 9,
    });
  });

  test("the fee setup is resolved from the trade and the wallet", async () => {
    const resolve = spyOn(integratorFees, "resolveIntegratorSwapParams");
    try {
      await at("swap_amount_USDC_SOL_50%");

      expect(resolve.mock.calls).toEqual([
        [
          {
            inputMint: USDC,
            outputMint: WSOL_MINT,
            inputTicker: "USDC",
            inputDecimals: 6,
            inputAmountRaw: 10_000_000,
            userPublicKey: (await wallet.getKeyPair(BigInt(USER))).publicKey.toBase58(),
            availableSolLamports: 5 * LAMPORTS,
            solFeeBufferLamports: 10_000_000,
          },
        ],
      ]);
    } finally {
      resolve.mockRestore();
    }
  });

  test("a SOL percentage uses the native balance, not a wrapped SOL account", async () => {
    stub(wallet, "getAllWalletTokenBalances", async () => [
      { mint: WSOL_MINT, ticker: "WSOL", balance: 40 * LAMPORTS, decimals: 9 },
    ]);

    await at("swap_amount_SOL_USDC_50%");

    // Half of the 5 SOL that can be spent after the fee buffer.
    expect(itemAt(prepareSwap.mock.calls, 0)[0].amount).toBe("2495000000");
  });

  test("a held token takes its decimals from the wallet and needs no metadata", async () => {
    stub(wallet, "getAllWalletTokenBalances", async () => [
      { mint: BONK, ticker: "BONK", balance: 1_000_000, decimals: 3 },
    ]);
    const metadata = mock(async (mint: string) => {
      if (mint === BONK) throw new Error("metadata is down");
      return { decimals: 6 };
    });
    stub(wallet, "getTokenMetadata", metadata);

    await at("swap_amount_BONK_USDC_50%");

    expect(itemAt(prepareSwap.mock.calls, 0)[0]).toMatchObject({
      inputMint: BONK,
      inputDecimals: 3,
      amount: "500000",
    });
    expect(metadata.mock.calls.map((call) => call[0])).not.toContain(BONK);
  });

  test("a token that the wallet does not hold is refused for its balance", async () => {
    await at("swap_amount_BONK_USDC_50%");

    expect(prepareSwap).not.toHaveBeenCalled();
    expect(quoteErrors()).toEqual(["No BONK balance found"]);
  });

  test("a failed execution explains the error", async () => {
    execute.mockImplementation(async () => {
      throw new Error("Jupiter error: no route found");
    });
    await at("swap_amount_SOL_USDC_25%");

    await at(callbackStarting("confirm_swap_"));

    expect(lastText()).toContain("No swap route");
  });

  test("a failed quote offers to try again", async () => {
    prepareSwap.mockImplementation(async () => null);

    await at("swap_amount_USDC_SOL_50%");

    expect(buttons(lastMessage())[0]).toMatchObject({
      text: "← Try Again",
      data: "swap_to_USDC_SOL",
    });
  });

  test("a slow provider offers a one-tap retry for the same user", async () => {
    prepareSwap.mockImplementationOnce(async () => {
      throw new Error("Failed to request Jupiter order: The operation timed out.", {
        cause: Object.assign(new Error("timed out"), { name: "TimeoutError" }),
      });
    });
    await at("swap_amount_SOL_USDC_25%");
    const retry = itemAt(buttons(lastMessage()), 0).data;

    await press(retry, { userId: USER + 10_000 });
    expect(answers().at(-1)).toBe("❌ This quote belongs to someone else");

    await at(retry);
    expect(lastText()).toContain("Confirm this swap?");

    botModule.__test_swapQuoteRetryStore.clear();
    await at(retry);
    expect(answers().at(-1)).toBe("⌛ This quote expired. Pick the amount again.");
  });

  test("confirmations expire and belong to their creator", async () => {
    await at("confirm_swap_missing");
    expect(answers().at(-1)).toBe("❌ Transaction expired or not found");

    await at("swap_amount_SOL_USDC_25%");
    await press(callbackStarting("confirm_swap_"), { userId: USER + 20_000, chatId: USER });
    expect(answers().at(-1)).toBe("❌ Unauthorized transaction");
  });

  test("a stored swap without a quote fails safely", async () => {
    storePendingTransaction("noquote", {
      type: "swap",
      fromToken: "USDC",
      toToken: "SOL",
      amount: "1",
      rawAmount: "1000000",
      userId: String(USER),
    });

    await at("confirm_swap_noquote");

    expect(execute).not.toHaveBeenCalled();
    expect(lastText()).toBe(
      "❌ Something went wrong\nThat didn't go through. Try again in a moment, or ask an admin if it keeps happening.",
    );
    // The log names the missing quote for whoever reads it.
    expect(errorSpy).toHaveBeenCalledWith(
      "Swap transaction failed:",
      new Error("Quote not found for this transaction"),
    );
    expect(answers().at(-1)).toBe("✅ Swap submitted");
  });

  test("SOL to WSOL swaps wrap natively", async () => {
    const wraps: unknown[][] = [];
    stub(wallet, "wrapSol", async (...args: unknown[]) => {
      wraps.push(args);
      return "wrap-sig";
    });
    stub(wallet, "confirmTransaction", async () => {});
    storePendingTransaction("wrap-swap", {
      type: "swap",
      fromToken: "SOL",
      toToken: "WSOL",
      amount: "0.5",
      rawAmount: String(LAMPORTS / 2),
      userId: String(USER),
    });

    await at("confirm_swap_wrap-swap");

    expect(wraps).toEqual([[BigInt(USER), LAMPORTS / 2]]);
    expect(answers().at(-1)).toBe("✅ Wrapped SOL to WSOL");
  });

  test.each([
    ["wrap", "valid"],
    ["unwrap", "valid"],
    ["wrap", "expired"],
    ["unwrap", "expired"],
  ] as const)(
    "a confirmed %s swap retains its signature after a refused menu with a %s callback",
    async (kind, callback) => {
      const expired = callback === "expired";
      if (expired) {
        overrideApiMethod("answerCallbackQuery", () => ({
          ok: false,
          error_code: 400,
          description: "Bad Request: query is too old",
        }));
      }
      const signature = "sealed-swap-signature";
      const convert = mock(async () => signature);
      stub(wallet, "wrapSol", convert);
      stub(wallet, "unwrapSol", async () => ({
        signature: await convert(),
        amountLamports: LAMPORTS / 2,
      }));
      for (const method of ["editMessageText", "sendMessage"]) {
        overrideApiMethod(method, ({ text, message_id, chat_id }) =>
          typeof text === "string" && text.includes("Completed")
            ? {
                ok: false,
                error_code: expired ? 429 : 400,
                description: expired ? "Too Many Requests" : "Bad Request: message can't be edited",
              }
            : { message_id: message_id ?? 500_020, chat: { id: chat_id }, date: 1, text },
        );
      }
      storePendingTransaction("swap-delivery", {
        type: "swap",
        fromToken: kind === "wrap" ? "SOL" : "WSOL",
        toToken: kind === "wrap" ? "WSOL" : "SOL",
        amount: "0.5",
        rawAmount: String(LAMPORTS / 2),
        userId: String(USER),
      });

      await at("confirm_swap_swap-delivery");
      expect(convert).toHaveBeenCalledTimes(1);
      expect(callsTo("answerCallbackQuery").at(-1)?.payload).toMatchObject({
        text: `Transaction confirmed. Do not retry.\nSignature: ${signature}`,
        show_alert: true,
      });
      const receipts = callsTo("sendMessage").filter(
        (call) =>
          messageText(call) === `Transaction confirmed. Do not retry.\nSignature: ${signature}`,
      );
      expect(receipts.map((call) => call.payload.chat_id)).toEqual(expired ? [USER] : []);
      expect(texts().some((text) => /didn.t go through|Try again/.test(text))).toBe(false);
    },
  );
});

describe("custom swap inputs", () => {
  test("another token can be looked up by symbol", async () => {
    await at("swap_to_SOL_OTHER");
    expect(answers().at(-1)).toBe("Send token mint or symbol");

    await replyToPrompt("bonk");

    expect(lastText()).toContain("<b>To:</b> BONK");
  });

  test("an unknown token keeps the prompt open", async () => {
    await at("swap_to_SOL_OTHER");

    await replyToPrompt("nothing");

    expect(lastText()).toContain("❌ <b>Token Not Found</b>");
  });

  test("the custom amount prompt names the pair, gives examples and can be cancelled", async () => {
    await at("swap_amount_SOL_USDC_CUSTOM");

    expect(lastText()).toBe(
      [
        "✏️ <b>Custom Amount</b>",
        "",
        "<b>Swap:</b> SOL → USDC",
        "",
        "Reply to this message with the amount of SOL to swap.",
        "",
        "<b>Examples:</b>",
        "• <code>10</code>",
        "• <code>0.5</code>",
        "• <code>max</code> (all balance)",
        "",
        "⏱️ <i>Reply to this message with your input. This will timeout in 15 minutes</i>",
      ].join("\n"),
    );
    expect(buttons(lastMessage())).toEqual([{ text: "❌ Cancel", data: "swap_to_SOL_USDC" }]);
    expect(logSpy.mock.calls).toContainEqual(["🔔 Swap amount selected: CUSTOM SOL → USDC"]);
  });

  test("the steps of a swap are logged", async () => {
    await at("swap_from_SOL");
    await at("swap_to_SOL_USDC");
    await at("swap_to_SOL_OTHER");
    await replyToPrompt("bonk");

    const calls: unknown[][] = logSpy.mock.calls;
    expect(calls.filter((call) => /^(🔔|🔍)/.test(String(call[0])))).toEqual([
      ["🔔 Swap FROM token selected:", "SOL"],
      ["🔔 Swap pair selected: SOL → USDC"],
      ["🔔 Swap pair selected: SOL → OTHER"],
      ["🔍 Token input received for swap from SOL: bonk"],
    ]);
  });

  test("a custom amount is quoted", async () => {
    await at("swap_amount_SOL_USDC_CUSTOM");
    expect(answers().at(-1)).toBe("Send amount as message");

    await replyToPrompt("0.5");

    expect(lastText()).toContain("Confirm this swap?");
    expect(itemAt(prepareSwap.mock.calls, 0)[0].amount).toBe(String(LAMPORTS / 2));
  });
});

describe("refused custom swap amounts", () => {
  const FORMAT = "Reply to the prompt with an amount such as 10, 0.5, 25% or max.";

  test.each([
    ["SOL", "USDC"],
    ["USDC", "SOL"],
  ])("a %s amount the swap refuses keeps the prompt open for the next reply", async (from, to) => {
    await at(`swap_amount_${from}_${to}_CUSTOM`);
    const prompt = lastText();
    const refusals: (string | undefined)[] = [];
    for (const invalid of ["abc", "150%", "1e2", "999999"]) {
      await replyToPrompt(invalid);
      refusals.push(lastText());
    }

    expect(refusals).toEqual([
      `❌ Invalid amount format\n\n${FORMAT}`,
      `❌ Invalid percentage format\n\n${FORMAT}`,
      `❌ Invalid amount format\n\n${FORMAT}`,
      `❌ ${from === "SOL" ? "Insufficient SOL balance" : "Insufficient token balance"}\n\n${FORMAT}`,
    ]);
    // The prompt itself was not replaced by an error card.
    expect(messageCalls().filter((call) => messageText(call) === prompt)).toHaveLength(1);
    expect(prepareSwap).not.toHaveBeenCalled();

    await replyToPrompt("0.5");
    expect(lastText()).toContain("Confirm this swap?");
  });
});

describe("custom SOL swap amounts inside the fee buffer", () => {
  const FORMAT = "Reply to the prompt with an amount such as 10, 0.5, 25% or max.";

  test("an exact amount that leaves less than the fee buffer names the SOL to keep", async () => {
    stub(wallet, "getBalance", async () => 0.03 * LAMPORTS);
    await at("swap_amount_SOL_USDC_CUSTOM");

    // 0.025 fits the balance, but not the 0.01 SOL fee buffer, and it is too small for gasless.
    await replyToPrompt("0.025");

    expect(lastText()).toBe(
      `❌ Not enough SOL to swap this amount and pay fees (keep ~0.01 SOL for fees)\n\n${FORMAT}`,
    );
    expect(prepareSwap).not.toHaveBeenCalled();

    await replyToPrompt("0.02");
    expect(lastText()).toContain("Confirm this swap?");
  });

  test("a percentage that leaves exactly the Jupiter minimum is quoted with the fee buffer", async () => {
    // Half of the balance leaves exactly 0.01 SOL.
    stub(wallet, "getBalance", async () => 20_000_000);
    // At this price the trade is large enough to go gasless, if it left less than the minimum.
    priceSpy.mockResolvedValue(fake<CachedPriceLookup>({ price: 2_000 }));

    await at("swap_amount_SOL_USDC_50%");

    expect(prepareSwap.mock.calls.map((call) => call[0].amount)).toEqual(["5000000"]);
    expect(lastText()).toContain("Confirm this swap?");
  });

  test("a trade worth exactly the gasless minimum may spend into the fee buffer", async () => {
    stub(wallet, "getBalance", async () => 0.105 * LAMPORTS);
    priceSpy.mockResolvedValue(fake<CachedPriceLookup>({ price: 100 }));
    await at("swap_amount_SOL_USDC_CUSTOM");

    // 0.1 SOL at 100 USD is 10 USD.
    await replyToPrompt("0.1");

    expect(itemAt(prepareSwap.mock.calls, 0)[0].amount).toBe(String(0.1 * LAMPORTS));
    expect(lastText()).toContain("Confirm this swap?");
  });

  test("without a SOL price the swap is held to the gasless minimum, with no warning", async () => {
    stub(wallet, "getBalance", async () => 0.009 * LAMPORTS);
    priceSpy.mockResolvedValue(null);
    await at("swap_amount_SOL_USDC_CUSTOM");

    await replyToPrompt("50%");

    expect(lastText()).toStartWith("❌ Swaps under ~");
    expect(warnSpy).not.toHaveBeenCalledWith(
      "Failed to fetch SOL price for gasless eligibility check:",
      expect.anything(),
    );
    expect(prepareSwap).not.toHaveBeenCalled();
  });

  test("a percentage under the gasless minimum gives the gasless reason without a second hint", async () => {
    stub(wallet, "getBalance", async () => 0.009 * LAMPORTS);
    await at("swap_amount_SOL_USDC_CUSTOM");

    await replyToPrompt("50%");

    expect(lastText()).toMatch(
      /^❌ Swaps under ~\S+ must keep at least 0\.01 SOL for fees\. Add SOL or try a larger swap\.\n\n/,
    );
    expect(lastText()).not.toContain("(keep ~");
    expect(lastText()).toEndWith(FORMAT);
    expect(prepareSwap).not.toHaveBeenCalled();
  });

  test.each([
    ["0.5", "❌ Insufficient SOL balance"],
    ["50%", "❌ Not enough SOL to swap this amount and pay fees"],
    ["max", "❌ Not enough SOL to swap this amount and pay fees"],
  ])("with no SOL, %s is refused without a fee hint", async (amount, reason) => {
    stub(wallet, "getBalance", async () => 0);
    await at("swap_amount_SOL_USDC_CUSTOM");

    await replyToPrompt(amount);

    expect(lastText()).toBe(`${reason}\n\n${FORMAT}`);
    expect(prepareSwap).not.toHaveBeenCalled();
  });

  test("a percentage when the fee buffer takes the whole balance uses swap wording", async () => {
    // A large wrap rent makes the fee buffer as large as the 0.04 SOL balance.
    botModule.__test_setSolWrapRentReserveLamports(0.05 * LAMPORTS);
    stub(wallet, "getBalance", async () => 0.04 * LAMPORTS);
    await at("swap_amount_SOL_USDC_CUSTOM");

    await replyToPrompt("50%");

    expect(lastText()).toBe(
      `❌ Not enough SOL to swap this amount and pay fees (keep ~0.04 SOL for fees)\n\n${FORMAT}`,
    );
    expect(prepareSwap).not.toHaveBeenCalled();
  });
});

describe("custom swap amounts that end the prompt", () => {
  const FORMAT = "Reply to the prompt with an amount such as 10, 0.5, 25% or max.";

  test.each([
    ["SOL", "USDC"],
    ["USDC", "SOL"],
  ])("a %s percentage that leaves nothing gives the friendly text", async (from, to) => {
    stub(wallet, "getBalance", async () => 50);
    stub(wallet, "getAllWalletTokenBalances", async () => [
      { mint: USDC, ticker: "USDC", balance: 50, decimals: 6, rawBalance: "50" },
    ]);
    await at(`swap_amount_${from}_${to}_CUSTOM`);

    await replyToPrompt("1%");

    expect(lastText()).toBe(`${ZERO_PERCENTAGE_TEXT}\n\n${FORMAT}`);
    expect(__test_listInputSessions()).toHaveLength(1);
    expect(prepareSwap).not.toHaveBeenCalled();
  });

  test.each([
    ["SOL", "USDC", "formatSolBalance"],
    ["USDC", "SOL", "formatTokenBalance"],
  ] as const)(
    "a bug in the %s amount step is logged and ends the prompt with the generic error",
    async (from, to, formatter) => {
      await at(`swap_amount_${from}_${to}_CUSTOM`);
      stub(wallet, formatter, () => {
        throw new TypeError("format bug");
      });

      await replyToPrompt("max");

      expect(lastText()).toContain("❌ Something went wrong");
      expect(lastText()).not.toContain(FORMAT);
      expect(
        errorSpy.mock.calls.filter((call: unknown[]) => call[0] === "Error getting swap quote:"),
      ).toEqual([
        ["Error getting swap quote:", expect.objectContaining({ message: "format bug" })],
      ]);
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("Refused an amount reply"));
      expect(__test_listInputSessions()).toHaveLength(0);
      expect(prepareSwap).not.toHaveBeenCalled();
    },
  );
});

describe("swap confirmation side effects", () => {
  let chatId: number;
  let fetchSpy: ReturnType<typeof spyOn>;
  let pricesSpy: ReturnType<typeof spyOn>;
  let holderSpy: ReturnType<typeof spyOn>;
  const originalRpcUrl = process.env["RPC_URL"];
  let signature = 0;

  beforeEach(() => {
    // Buy alerts for the swapped-into token are posted to the user's own chat.
    chatId = USER;
    execute.mockImplementation(async () => `swap-signature-${++signature}`);
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 404 }));
    pricesSpy = spyOn(pricesModule, "getPricesUSD").mockResolvedValue({ [WSOL_MINT]: 150 });
    holderSpy = spyOn(holderModule, "detectNewHolder").mockResolvedValue(true);
    tokens.getChatDefaultToken = () => null;
    tokens.getDefaultToken = () => ({ tokenMint: BONK, tokenTicker: "BONK" });
  });

  afterEach(() => {
    botModule.__test_getChatDatabase().upsertChatBuyAlerts(chatId, { enabled: false });
    fetchSpy.mockRestore();
    pricesSpy.mockRestore();
    holderSpy.mockRestore();
    if (originalRpcUrl === undefined) delete process.env["RPC_URL"];
    else process.env["RPC_URL"] = originalRpcUrl;
  });

  const enableAlerts = (media: Record<string, unknown> = {}) =>
    botModule.__test_getChatDatabase().upsertChatBuyAlerts(chatId, {
      enabled: true,
      token_mint: USDC,
      token_ticker: "USDC",
      ...media,
    });

  const confirmSwap = async () => {
    await at("swap_amount_SOL_USDC_50%");
    await at(callbackStarting("confirm_swap_"));
    // The alert is published in the background.
    await Bun.sleep(5);
  };

  test("a completed swap into an alerted token posts a buy alert with SOL value", async () => {
    enableAlerts();

    await confirmSwap();

    const alert = messageCalls().find(
      (call) => call.method === "sendMessage" && call.payload.chat_id === chatId,
    );
    expect(messageText(alert)).toContain("USDC");
    expect(pricesSpy).toHaveBeenCalledWith([WSOL_MINT]);
    expect(holderSpy).toHaveBeenCalledTimes(1);
  });

  test("buy alerts use the chat's photo, GIF or video", async () => {
    for (const [mediaType, method] of [
      ["photo", "sendPhoto"],
      ["animation", "sendAnimation"],
      ["video", "sendVideo"],
    ] as const) {
      resetCalls();
      chatId = USER * 10 + method.length;
      enableAlerts({ media_file_id: `${mediaType}-file`, media_type: mediaType });
      // Route the alert to this chat by making it the user's chat.
      await press("swap_amount_SOL_USDC_50%", { userId: USER, chatId });
      await press(callbackStarting("confirm_swap_"), { userId: USER, chatId });
      await Bun.sleep(5);

      const call = messageCalls().find((entry) => entry.method === method);
      expect(call?.payload).toMatchObject({ chat_id: chatId, parse_mode: "HTML" });
      botModule.__test_getChatDatabase().upsertChatBuyAlerts(chatId, { enabled: false });
    }
  });

  test("a failing buy alert publish is logged without affecting the swap", async () => {
    enableAlerts();
    const db = botModule.__test_getChatDatabase();
    stub(db, "getEnabledChatBuyAlerts", () => {
      throw new Error("chat db locked");
    });

    await confirmSwap();

    expect(lastText()).toContain("✅ <b>Swap Completed</b>");
    expect(errorSpy).toHaveBeenCalledWith("Failed to ingest swap buy alert:", expect.any(Error));
  });

  test("mainnet swaps link to the transaction", async () => {
    process.env["RPC_URL"] = "https://api.mainnet-beta.solana.com";

    await confirmSwap();

    expect(lastText()).toContain("🔗 View transaction");
    expect(lastText()).toContain("swap-signature-");
  });

  test("unexpected failures in the confirmation are reported to the user", async () => {
    stub(wallet, "formatSolBalance", () => {
      throw new Error("formatter exploded");
    });
    storePendingTransaction("wrap-boom", {
      type: "swap",
      fromToken: "SOL",
      toToken: "WSOL",
      amount: "0.5",
      rawAmount: String(LAMPORTS / 2),
      userId: String(USER),
    });

    await at("confirm_swap_wrap-boom");

    expect(errorSpy).toHaveBeenCalledWith("Error in swap confirmation:", expect.any(Error));
    expect(answers().at(-1)).toBe("❌ Error processing swap");
  });
});

describe("swap menu", () => {
  test("lists SOL and funded tokens, and each token opens its swap targets", async () => {
    stub(wallet, "getAllWalletTokenBalances", async () => [
      { mint: USDC, ticker: "USDC", balance: 20, decimals: 6, rawBalance: "20000000" },
      { mint: BONK, ticker: "BONK", balance: 3, decimals: 5 },
      {
        mint: "EmptyMint1111111111111111111111111111111111",
        ticker: "EMPTY",
        balance: 0,
        decimals: 6,
      },
      {
        mint: "ZeroRaw11111111111111111111111111111111111",
        ticker: "ZRAW",
        balance: 1,
        decimals: 6,
        rawBalance: "0",
      },
    ]);

    await at("cmd_swap");

    expect(lastText()).toContain("💱 <b>Swap Tokens</b>");
    expect(lastText()).toContain("Select token to swap FROM");
    expect(answers().at(-1)).toBe("💱 Select token to swap from");
    const labels = buttons(lastMessage()).map((button) => button.text);
    expect(labels.join(" ")).toContain("USDC");
    expect(labels.join(" ")).toContain("BONK");
    expect(labels.join(" ")).not.toContain("EMPTY");
    expect(labels.join(" ")).not.toContain("ZRAW");

    const usdc = findItem(buttons(lastMessage()), (button) => button.text.includes("USDC"));
    expect(usdc.data).toMatch(/^swap_from_/);
    await at(usdc.data);
    expect(lastText()).toContain("💱 <b>Swap USDC</b>");
  });

  test("shows the wallet address, and SOL only when the wallet holds SOL", async () => {
    await at("cmd_swap");

    expect(lastText()).toMatch(
      /^💱 <b>Swap Tokens<\/b>\n\n<b>From Wallet:<\/b> <code>[1-9A-HJ-NP-Za-km-z]{32,44}<\/code>\n\n<b>Select token to swap FROM:<\/b>$/,
    );
    expect(buttons(lastMessage())[0]).toEqual({ text: "SOL (5)", data: "swap_from_SOL" });

    // A new user, so the cached balance of the first one is not used.
    stub(wallet, "getBalance", async () => 0);
    await press("cmd_swap", { userId: USER + 100_000 });

    expect(buttons(lastMessage()).map((button) => button.text)).toEqual([
      "USDC (20)",
      "← Back to Wallet",
    ]);
  });

  test("a wallet that cannot be read is acknowledged as a menu error", async () => {
    stub(wallet, "getKeyPair", async () => {
      throw new Error("keys are down");
    });

    await at("cmd_swap");

    expect(errorSpy).toHaveBeenCalledWith("Error in cmd_swap:", expect.any(Error));
    expect(answers().at(-1)).toBe("❌ Error loading swap menu");
  });

  test("an empty wallet has nothing to swap", async () => {
    stub(wallet, "getBalance", async () => 0);
    stub(wallet, "getAllWalletTokenBalances", async () => []);

    await at("cmd_swap");

    expect(buttons(lastMessage()).map((button) => button.text)).toContain(
      "❌ No tokens available to swap",
    );
  });
});

describe("spending nearly all SOL", () => {
  test("a large enough trade may spend down to the gasless floor", async () => {
    await at("swap_amount_SOL_USDC_100%");

    const request = itemAt(prepareSwap.mock.calls, 0)[0];
    // Only the small user reserve is kept back, not the full fee buffer.
    expect(Number(request.amount)).toBeGreaterThan(4.99 * LAMPORTS);
    expect(lastText()).toContain("Confirm this swap?");
    expect(priceSpy.mock.calls[0]?.[0]).toEqual({ tokenMint: WSOL_MINT });
  });

  test("a custom max that goes gasless shows the formatted SOL it spends", async () => {
    await at("swap_amount_SOL_USDC_CUSTOM");
    await replyToPrompt("max");

    expect(lastText()).toContain("<b>You Pay:</b> 4.9995 SOL");
  });

  test("a small trade keeps the fee buffer instead of going gasless", async () => {
    stub(wallet, "getBalance", async () => 0.03 * LAMPORTS);

    await at("swap_amount_SOL_USDC_100%");

    const request = itemAt(prepareSwap.mock.calls, 0)[0];
    expect(Number(request.amount)).toBeLessThanOrEqual(0.02 * LAMPORTS);
    expect(lastText()).toContain("<b>You Pay:</b> 0.02 SOL");
  });

  test("a balance that cannot cover the fee buffer explains the gasless minimum", async () => {
    stub(wallet, "getBalance", async () => 0.009 * LAMPORTS);

    await at("swap_amount_SOL_USDC_100%");

    // The gasless minimum error is shown as the friendly "too small" message.
    expect(lastText()).toContain("⚠️ Amount too small");
    expect(prepareSwap).not.toHaveBeenCalled();
  });

  test("an unknown SOL price is treated as too small for gasless", async () => {
    stub(wallet, "getBalance", async () => 0.009 * LAMPORTS);
    priceSpy.mockRejectedValue(new Error("price api down"));

    await at("swap_amount_SOL_USDC_100%");

    expect(warnSpy).toHaveBeenCalledWith(
      "Failed to fetch SOL price for gasless eligibility check:",
      expect.any(Error),
    );
    // The gasless minimum error is shown as the friendly "too small" message.
    expect(lastText()).toContain("⚠️ Amount too small");
    expect(prepareSwap).not.toHaveBeenCalled();
  });

  test("a price without a value is treated the same way", async () => {
    stub(wallet, "getBalance", async () => 0.009 * LAMPORTS);
    priceSpy.mockResolvedValue(null);

    await at("swap_amount_SOL_USDC_100%");

    // The gasless minimum error is shown as the friendly "too small" message.
    expect(lastText()).toContain("⚠️ Amount too small");
    expect(prepareSwap).not.toHaveBeenCalled();
  });
});

describe("admin gas payer for swaps into SOL", () => {
  let operator: Keypair;

  beforeEach(async () => {
    operator = await Keypair.generate();
    stub(wallet, "getOperatorKeypair", async () => operator);
    stub(wallet.getConnection(), "getBalance", async () => 5 * LAMPORTS);
  });

  test("a wallet without enough SOL for fees gets the admin as payer", async () => {
    stub(wallet, "getBalance", async () => 0.005 * LAMPORTS);

    await at("swap_amount_USDC_SOL_50%");

    const integrator = itemAt(prepareSwap.mock.calls, 0)[1];
    expect(integrator).toMatchObject({
      payerKind: "admin",
      payer: operator.publicKey.toBase58(),
      closeAuthority: operator.publicKey.toBase58(),
    });
    expect(lastText()).toContain("Confirm this swap?");
  });

  test("an underfunded admin payer blocks the quote", async () => {
    stub(wallet, "getBalance", async () => 0.005 * LAMPORTS);
    stub(wallet.getConnection(), "getBalance", async () => 1_000);

    await at("swap_amount_USDC_SOL_50%");

    expect(prepareSwap).not.toHaveBeenCalled();
    expect(
      errorSpy.mock.calls.some((call: unknown[]) => call[0] === "Error getting swap quote:"),
    ).toBe(true);
  });

  test("a SOL to SOL max request skips the fee buffer and uses the admin payer", async () => {
    // Not offered by the menus; a crafted callback still gets a consistent quote request.
    await at("swap_amount_SOL_SOL_max");

    const [request, integrator] = itemAt(prepareSwap.mock.calls, 0);
    expect(Number(request.amount)).toBeGreaterThan(4.99 * LAMPORTS);
    expect(integrator?.payerKind).toBe("admin");
  });

  test("a wallet with exactly the fee minimum pays its own gas", async () => {
    stub(wallet, "getBalance", async () => 0.01 * LAMPORTS);

    await at("swap_amount_USDC_SOL_50%");

    expect(itemAt(prepareSwap.mock.calls, 0)[1]?.payerKind).not.toBe("admin");
  });

  test.each(["swap_amount_USDC_SOL_max", "swap_amount_SOL_SOL_50%"])(
    "%s with enough SOL pays its own gas",
    async (data) => {
      await at(data);

      expect(itemAt(prepareSwap.mock.calls, 0)[1]?.payerKind).not.toBe("admin");
    },
  );

  describe("with a given integrator setup", () => {
    const admin = {
      referralAccount: "REF",
      referralFee: 150,
      payer: "ADMIN",
      closeAuthority: "ADMIN",
      payerKind: "admin" as const,
    };
    let integratorSpy: ReturnType<typeof spyOn>;
    const given = (config: Record<string, unknown> | null) =>
      integratorSpy.mockResolvedValue(config);
    const integrator = () => itemAt(prepareSwap.mock.calls, 0)[1];

    beforeEach(() => {
      integratorSpy = spyOn(integratorFees, "resolveIntegratorSwapParams");
      stub(wallet, "getBalance", async () => 0.005 * LAMPORTS);
    });
    afterEach(() => integratorSpy.mockRestore());

    test("without a setup, the admin pays with the base fee and the gas surcharge", async () => {
      given(null);

      await at("swap_amount_USDC_SOL_50%");

      expect(integrator()).toMatchObject({ payerKind: "admin", referralFee: 110 });
    });

    test("without a setup, a SOL to SOL max swap still gets the admin payer", async () => {
      given(null);
      stub(wallet, "getBalance", async () => 5 * LAMPORTS);

      await at("swap_amount_SOL_SOL_max");

      expect(integrator()?.payerKind).toBe("admin");
    });

    test("a user setup adds the surcharge to its own fee", async () => {
      given({ ...admin, payerKind: "user", payer: "USER", closeAuthority: "USER" });

      await at("swap_amount_USDC_SOL_50%");

      expect(integrator()).toMatchObject({ payerKind: "admin", referralFee: 160 });
    });

    test.each(["swap_amount_USDC_SOL_50%", "swap_amount_SOL_SOL_max"])(
      "%s keeps an admin setup as it is",
      async (data) => {
        given(admin);

        await at(data);

        expect(integrator()).toEqual(admin);
      },
    );
  });
});

describe("buy alert Buy button", () => {
  const GROUP = -5_550;
  const buy = (mint: string) => press(`buy_alert_${mint}`, { userId: USER, chatId: GROUP });
  const lastAnswer = () => callsTo("answerCallbackQuery").at(-1)?.payload;

  beforeEach(() => {
    tokens.resolveSwapToken = async (mint: string) =>
      mint === BONK ? { token_mint: BONK, token_ticker: "bonk", decimals: 5 } : null;
  });

  test("opens the SOL to token swap in the buyer's private chat", async () => {
    await buy(BONK);

    const dm = itemAt(callsTo("sendMessage"), -1);
    expect(dm.payload.chat_id).toBe(USER);
    expect(dm.payload.text).toContain("BONK");
    expect(lastAnswer()).toEqual({
      callback_query_id: expect.any(String),
      text: "Swap opened in your private chat.",
      show_alert: false,
    });
  });

  test("SOL itself and unknown tokens cannot be bought from an alert", async () => {
    await buy(WSOL_MINT);
    expect(lastAnswer()).toMatchObject({
      text: "This token isn't available to buy here.",
      show_alert: true,
    });

    await buy(USDC);
    expect(lastAnswer()).toMatchObject({ text: "This token isn't available to buy here." });
    expect(callsTo("sendMessage")).toHaveLength(0);
  });

  test("an answer that Telegram refuses is logged and tried again as an error", async () => {
    failApiMethod("answerCallbackQuery", "Bad Request: query is too old");

    await buy(BONK);

    expect(errorSpy).toHaveBeenCalledWith("Error in buy alert swap:", expect.anything());
    expect(callsTo("answerCallbackQuery").map((call) => call.payload.text)).toEqual([
      "Swap opened in your private chat.",
      "Couldn't open Swap. Try Wallet → Swap.",
      "Couldn't open Swap",
    ]);
  });

  test("users who never started the bot are told to open it first", async () => {
    failApiMethod("sendMessage", "Forbidden: bot can't initiate conversation with a user", 403);

    await buy(BONK);

    expect(lastAnswer()?.text).toContain("@test_bot");
    expect(lastAnswer()?.show_alert).toBe(true);
  });
});

/** A private-chat message context for calling input handlers directly. */
const directCtx = () =>
  fake<Context>({
    from: { id: USER },
    chat: { id: USER, type: "private" },
    api: botModule.bot.api,
    reply: (text: string, extra?: Record<string, unknown>) =>
      botModule.bot.api.sendMessage(USER, text, extra as never),
  });

describe("swap selection edge cases", () => {
  test("a pair without a source token is rejected", async () => {
    await at("swap_to__USDC");
    expect(answers().at(-1)).toBe("❌ Invalid swap pair");
  });

  test("amount buttons without a source token are rejected", async () => {
    await at("swap_amount__USDC_50%");
    expect(answers().at(-1)).toBe("❌ Invalid swap parameters");
    expect(prepareSwap).not.toHaveBeenCalled();
  });

  test("incomplete amount buttons fall through without quoting", async () => {
    await at("swap_amount_SOL_USDC");
    expect(prepareSwap).not.toHaveBeenCalled();
  });

  test("a wallet failure while showing amounts is acknowledged", async () => {
    stub(wallet, "getBalance", async () => {
      throw new Error("rpc down");
    });

    await at("swap_to_SOL_USDC");

    expect(errorSpy).toHaveBeenCalledWith("Error in swap_to selection:", expect.any(Error));
    expect(answers().at(-1)).toBe("❌ Error processing swap pair");
  });

  test("a custom amount prompt that cannot be shown is acknowledged as an error", async () => {
    failApiMethod("editMessageText", "Bad Request: message to edit not found");
    failApiMethod("sendMessage", "Forbidden: bot was blocked by the user", 403);

    await at("swap_amount_SOL_USDC_CUSTOM");

    expect(errorSpy).toHaveBeenCalledWith("Error in swap amount selection:", expect.anything());
    expect(answers().at(-1)).toBe("❌ Error processing swap amount");
  });

  test("tokens the bot cannot resolve are reported when quoting", async () => {
    await at("swap_amount_SOL_FAKE_50%");
    expect(prepareSwap).not.toHaveBeenCalled();
    expect(quoteErrors()).toEqual(["Unsupported token pair: SOL → FAKE"]);

    await at("swap_amount_FAKE_USDC_50%");
    expect(prepareSwap).not.toHaveBeenCalled();
    expect(quoteErrors()).toEqual([
      "Unsupported token pair: SOL → FAKE",
      "Unsupported token pair: FAKE → USDC",
    ]);
  });
});

describe("swapping into a token picked from a buy alert", () => {
  const openFromAlert = async () => {
    tokens.resolveSwapToken = async (mint: string) =>
      mint === BONK ? { token_mint: BONK, token_ticker: "bonk", decimals: 5 } : null;
    await press(`buy_alert_${BONK}`, { userId: USER, chatId: -5_551 });
    const selection = itemAt(messageCalls(), -1);
    const cacheId = itemAt(
      findItem(buttons(selection), (button) =>
        button.data.startsWith("swap_amount_SOL_"),
      ).data.split("_"),
      3,
    );
    return cacheId;
  };

  test("the id of the picked token is short and has only letters and digits", async () => {
    const ids = await Promise.all(Array.from({ length: 20 }, openFromAlert));

    for (const id of ids) expect(id).toMatch(/^[a-z0-9]{1,13}$/);
  });

  test("amount buttons quote against the cached mint and decimals", async () => {
    const cacheId = await openFromAlert();

    await at(`swap_amount_SOL_${cacheId}_25%`);

    const request = itemAt(prepareSwap.mock.calls, 0)[0];
    expect(request).toMatchObject({ outputMint: BONK, outputDecimals: 5, outputTicker: "BONK" });
  });

  test("cancelling a custom amount returns to the cached token's amounts", async () => {
    const cacheId = await openFromAlert();

    await at(`swap_amount_SOL_${cacheId}_CUSTOM`);
    await at(`swap_to_SOL_${cacheId}`);

    expect(answers().at(-1)).toBe("SOL → BONK");
    expect(lastText()).toContain("BONK");
  });

  test("a typed amount quotes the picked token, also after the selection expired", async () => {
    const cacheId = await openFromAlert();
    await at(`swap_amount_SOL_${cacheId}_CUSTOM`);
    botModule.__test_clearTransactionCache();

    await replyToPrompt("  0.5  ");

    expect(itemAt(prepareSwap.mock.calls, 0)[0]).toMatchObject({
      outputMint: BONK,
      outputDecimals: 5,
      outputTicker: "BONK",
      amount: String(LAMPORTS / 2),
    });
    expect(logSpy.mock.calls).toContainEqual(["💱 Custom swap amount received: 0.5 SOL → BONK"]);
  });
});

describe("retrying a slow quote", () => {
  test("a retry that cannot be shown is acknowledged as an error", async () => {
    prepareSwap.mockImplementation(async () => {
      throw new Error("Failed to request Jupiter order: The operation timed out.", {
        cause: Object.assign(new Error("timed out"), { name: "TimeoutError" }),
      });
    });
    await at("swap_amount_SOL_USDC_50%");
    const retry = callbackStarting("swap_retry_");
    failApiMethod("editMessageText", "Bad Request: message to edit not found");
    failApiMethod("sendMessage", "Forbidden: bot was blocked by the user", 403);

    await at(retry);

    expect(errorSpy).toHaveBeenCalledWith("Error in swap_retry:", expect.anything());
    expect(answers().at(-1)).toBe("❌ Error retrying quote");
  });
});

describe("replies to a swap prompt", () => {
  const GROUP = -7_700_000;
  const PROMPT_ID = 77;
  const openGroupPrompt = () => {
    const key = `${GROUP - USER}_${PROMPT_ID}`;
    // A prompt without an owner takes a reply from each member of the chat.
    setInputSession(key, {
      type: "swap_custom_amount",
      fromToken: "SOL",
      toToken: "USDC",
      toTokenDisplay: "USDC",
      messageId: PROMPT_ID,
      chatId: GROUP - USER,
    });
    return key;
  };
  const replyInGroup = (userId: number, messageId: number) =>
    sendText("0.5", { userId, chatId: GROUP - USER, replyTo: PROMPT_ID, messageId });

  test("a reply while another message fills the prompt is ignored", async () => {
    const key = openGroupPrompt();
    markInputSessionProcessing(key, "another-message");

    await replyInGroup(USER, 9_001);

    expect(prepareSwap).not.toHaveBeenCalled();
    expect(getInputSession(key)).toMatchObject({ processingBy: "another-message" });
  });

  test("a reply to a message that is not a prompt is passed on without an error", async () => {
    await sendText("0.5", { userId: USER, replyTo: 4_242 });

    expect(errorSpy).not.toHaveBeenCalled();
    expect(prepareSwap).not.toHaveBeenCalled();
  });

  test("a reply that ends late leaves the prompt that another member took meanwhile", async () => {
    const key = openGroupPrompt();
    const gates = [Promise.withResolvers<SwapQuote>(), Promise.withResolvers<SwapQuote>()];
    const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    prepareSwap.mockImplementation(async () => {
      const call = prepareSwap.mock.calls.length - 1;
      itemAt(started, call).resolve();
      return await itemAt(gates, call).promise;
    });

    const first = replyInGroup(USER, 9_101);
    await reached(itemAt(started, 0).promise, first, "the first quote request");
    // The prompt is shown again under the same message, and another member replies to it.
    openGroupPrompt();
    const second = replyInGroup(USER + 500_000, 9_102);
    await reached(itemAt(started, 1).promise, second, "the second quote request");

    itemAt(gates, 0).resolve(quote());
    await first;

    expect(getInputSession(key)).toMatchObject({ processingBy: `${USER + 500_000}:9102` });

    itemAt(gates, 1).resolve(quote());
    await second;
    expect(getInputSession(key)).toBeUndefined();
  });
});

describe("typed swap input guards", () => {
  const ctx = () => directCtx();

  test("a custom amount without a swap pair asks to restart", async () => {
    await botModule.__test_handleSwapCustomAmountInput(ctx(), { fromToken: "SOL" }, "1");
    expect(lastText()).toContain("❌ <b>Swap session expired</b>\n\nPlease restart the swap flow.");
    expect(lastMessage()?.payload).toMatchObject({ parse_mode: "HTML" });
  });

  test("a custom amount without a sender names the step in its error", async () => {
    const anonymous = fake<Context>({ chat: { id: USER, type: "private" } });
    const state = { fromToken: "SOL", toToken: "USDC", toTokenDisplay: "USDC" };

    await expect(
      botModule.__test_handleSwapCustomAmountInput(anonymous, state, "1"),
    ).rejects.toThrow("Missing Telegram user id for swap custom amount");
  });

  test("an empty token lookup asks for a symbol or address", async () => {
    await botModule.__test_handleSwapToTokenInput(ctx(), { fromToken: "SOL" }, "   ");
    expect(lastText()).toContain("Please provide a token symbol or contract address.");
  });

  test("tokens without usable decimals are not offered", async () => {
    tokens.resolveSwapToken = async () => ({
      token_mint: BONK,
      token_ticker: "BONK",
      decimals: Number.NaN,
    });

    await botModule.__test_handleSwapToTokenInput(ctx(), { fromToken: "SOL" }, "bonk");

    expect(lastText()).toContain("❌ <b>Token Not Found</b>");
    expect(String(errorSpy.mock.calls[0]?.[1])).toContain(
      "Token metadata missing decimals for BONK",
    );
  });
});

describe("confirming a stored swap", () => {
  const MAINNET = "https://api.mainnet-beta.solana.com";
  const originalRpcUrl = process.env["RPC_URL"];
  let ingest: ReturnType<typeof spyOn>;

  beforeEach(() => {
    ingest = spyOn(botModule.__test_buyAlertService, "ingest").mockResolvedValue(undefined);
  });

  afterEach(() => {
    ingest.mockRestore();
    if (originalRpcUrl === undefined) Reflect.deleteProperty(process.env, "RPC_URL");
    else process.env["RPC_URL"] = originalRpcUrl;
  });

  /** Stores a USDC swap into `toToken` that the user can confirm. */
  const storeSwap = (id: string, toToken: string, quoteOverrides: Record<string, unknown> = {}) =>
    storePendingTransaction(id, {
      type: "swap",
      fromToken: "USDC",
      toToken,
      amount: "10",
      rawAmount: "10000000",
      userId: String(USER),
      quote: quote({
        inputMint: USDC,
        outputMint: WSOL_MINT,
        inputAmountRaw: "10000000",
        outputAmount: "1234567891",
        inputDecimals: 6,
        outputDecimals: 9,
        inputTicker: "USDC",
        ...quoteOverrides,
      }),
    });

  const edits = () =>
    callsTo("editMessageText").map((call) => ({
      text: call.payload.text,
      parse_mode: call.payload.parse_mode,
    }));

  test.each(["SOL", "WSOL"])(
    "a token to %s swap goes through the swap service and shows the full amount",
    async (toToken) => {
      const unwrap = mock(async () => "unwrap-sig");
      stub(wallet, "unwrapSol", unwrap);
      stub(wallet, "wrapSol", unwrap);
      storeSwap("to-sol", toToken);

      await at("confirm_swap_to-sol");

      expect(execute).toHaveBeenCalledTimes(1);
      expect(unwrap).not.toHaveBeenCalled();
      expect(edits()).toEqual([
        { text: expect.stringContaining("10 USDC"), parse_mode: "HTML" },
        {
          text: `✅ <b>Swap Completed</b>\n\nSwapped 10 USDC\nReceived ~1.234567891 ${toToken}`,
          parse_mode: "HTML",
        },
      ]);
      expect(answers().at(-1)).toBe("✅ Swap submitted");
    },
  );

  test("on mainnet the confirmation links to the transaction", async () => {
    process.env["RPC_URL"] = MAINNET;
    storeSwap("linked", "SOL");

    await at("confirm_swap_linked");

    expect(lastText()).toBe(
      "✅ <b>Swap Completed</b>\n\nSwapped 10 USDC\nReceived ~1.234567891 SOL\n\n" +
        'Jupiter: <a href="https://solscan.io/tx/swap-signature">🔗 View transaction</a>',
    );
  });

  test("a buy alert names the source token when the quote has no ticker", async () => {
    storeSwap("no-ticker", "SOL", { inputTicker: undefined });

    await at("confirm_swap_no-ticker");

    expect(ingest).toHaveBeenCalledTimes(1);
    expect(ingest.mock.calls[0]?.[0]).toMatchObject({
      inputSymbol: "USDC",
      signature: "swap-signature",
    });
  });

  test("a swap that received nothing posts no buy alert", async () => {
    storeSwap("nothing", "SOL", { outputAmount: "0" });

    await at("confirm_swap_nothing");

    expect(ingest).not.toHaveBeenCalled();
    expect(lastText()).toBe("✅ <b>Swap Completed</b>\n\nSwapped 10 USDC\nReceived ~0 SOL");
  });
});

describe("swap pair and amount buttons", () => {
  const ALT_MINT = "So11111111111111111111111111111111111111113";

  test("the pair menu shows the wallet and offers each target once", async () => {
    const keypair = await Keypair.generate();
    stub(wallet, "getKeyPair", async () => keypair);

    await at("swap_from_USDC");

    expect(lastMessage()?.payload).toMatchObject({
      text: [
        "💱 <b>Swap USDC</b>",
        "",
        `<b>From:</b> <code>${keypair.publicKey.toBase58()}</code>`,
        "",
        "<b>Select token to swap TO:</b>",
      ].join("\n"),
      parse_mode: "HTML",
    });
    expect(buttons(lastMessage())).toEqual([
      { text: "SOL", data: "swap_to_USDC_SOL" },
      { text: "WSOL", data: "swap_to_USDC_WSOL" },
      { text: "TIMBA", data: "swap_to_USDC_TIMBA" },
      { text: "🔍 Other Token", data: "swap_to_USDC_OTHER" },
      { text: "← Back to Swap", data: "cmd_swap" },
    ]);
    expect(answers()).toEqual(["Select token to receive"]);
  });

  test("a user without an id gets no swap menu or quote", async () => {
    const noUser = (data: string) => press(data, { userId: 0, chatId: -5_552 });

    await noUser("swap_from_USDC");
    await noUser("swap_to_SOL_OTHER");
    await noUser("swap_amount_SOL_USDC_50%");

    expect(texts().filter((text) => /Swap|token mint|quote/i.test(text))).toEqual([]);
    expect(prepareSwap).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("another token prompt cancels back to the swap menu", async () => {
    await at("swap_to_SOL_OTHER");

    expect(buttons(lastMessage())).toEqual([{ text: "❌ Cancel", data: "cmd_swap" }]);
  });

  test("a target with an underscore stays whole", async () => {
    await at("swap_to_SOL_MY_TOKEN");

    expect(answers()).toEqual(["SOL → MY_TOKEN"]);
    expect(buttons(lastMessage()).at(0)?.data).toStartWith("swap_amount_SOL_MY_TOKEN_");
  });

  test("an amount with an underscore is not read as another number", async () => {
    await at("swap_amount_SOL_USDC_0_1");

    expect(prepareSwap).not.toHaveBeenCalled();
  });

  test("incomplete amount buttons are passed on, not refused", async () => {
    await at("swap_amount_SOL_USDC");

    // No later handler takes this data, so the callback gets no answer.
    expect(answers()).toEqual([]);
  });

  test("a cached token selection keeps its id in the amount buttons", async () => {
    botModule.__test_setTransactionCacheEntry("pick1", {
      targetToken: "ZED",
      targetTokenAddress: ALT_MINT,
      decimals: 3,
    });

    await at("swap_to_SOL_pick1");

    expect(answers()).toEqual(["SOL → ZED"]);
    expect(lastText()).toContain("<b>To:</b> ZED");
    expect(buttons(lastMessage()).at(0)?.data).toStartWith("swap_amount_SOL_pick1_");
  });

  test("a cached token named like a known token quotes its own mint and decimals", async () => {
    botModule.__test_setTransactionCacheEntry("pick2", {
      targetToken: "USDC",
      targetTokenAddress: ALT_MINT,
      decimals: 3,
    });

    await at("swap_amount_SOL_pick2_25%");

    expect(itemAt(prepareSwap.mock.calls, 0)[0]).toMatchObject({
      outputMint: ALT_MINT,
      outputDecimals: 3,
      outputTicker: "USDC",
    });
  });

  test("a cached token selection lasts five minutes", async () => {
    const FIVE_MINUTES = 5 * 60 * 1000;
    const selection = { targetToken: "ZED", targetTokenAddress: ALT_MINT, decimals: 3 };
    const pickAt = (key: string, age: number) => {
      // Store the selection as if it was picked `age` ms ago.
      setSystemTime(Date.now() - age);
      try {
        botModule.__test_setTransactionCacheEntry(key, selection);
      } finally {
        setSystemTime();
      }
    };

    pickAt("pick4", FIVE_MINUTES - 5_000);
    await at("swap_amount_SOL_pick4_25%");
    pickAt("pick5", FIVE_MINUTES + 1);
    await at("swap_amount_SOL_pick5_25%");

    expect(prepareSwap.mock.calls.map((call) => call[0].outputMint)).toEqual([ALT_MINT]);
  });

  test("a slow quote first answers that it is getting one", async () => {
    prepareSwap.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
      return quote();
    });

    await at("swap_amount_SOL_USDC_25%");

    expect(answers()).toEqual(["⏳ Getting a quote…"]);
  });
});

describe("looking up another token", () => {
  const ALT_MINT = "So11111111111111111111111111111111111111113";
  const cancel = [{ text: "❌ Cancel", data: "swap_to_SOL_OTHER" }];
  const findToken = (found: Record<string, unknown> | null) => {
    tokens.resolveSwapToken = async () => found;
  };
  const lookUp = async (text: string, from = "SOL") => {
    await at(`swap_to_${from}_OTHER`);
    await replyToPrompt(text);
  };

  test("an empty lookup asks again with a cancel button", async () => {
    await botModule.__test_handleSwapToTokenInput(directCtx(), { fromToken: "SOL" }, "   ");

    expect(lastMessage()?.payload).toMatchObject({
      text: "❌ <b>Invalid input</b>\n\nPlease provide a token symbol or contract address.",
      parse_mode: "HTML",
    });
    expect(buttons(lastMessage())).toEqual(cancel);
  });

  test("the lookup shows its progress, then amounts that quote the found mint", async () => {
    findToken({ token_mint: ALT_MINT, token_ticker: "usdc", decimals: 3 });

    await lookUp("  alt <b> ");

    const progress = messageCalls().find((call) =>
      messageText(call).startsWith("🔍 <b>Looking up token"),
    );
    expect(progress?.payload).toMatchObject({
      text: [
        "🔍 <b>Looking up token…</b>",
        "",
        "<b>Input:</b> alt &lt;b&gt;",
        "",
        "<i>This usually takes a few seconds.</i>",
      ].join("\n"),
      parse_mode: "HTML",
    });
    expect(buttons(progress)).toEqual(cancel);
    expect(lastText()).toContain("<b>To:</b> USDC");

    const amount = buttons(lastMessage()).find((button) => button.data.endsWith("_25%"));
    expect(amount?.data).not.toBe("swap_amount_SOL_USDC_25%");
    await at(amount?.data ?? "");

    expect(itemAt(prepareSwap.mock.calls, 0)[0]).toMatchObject({
      outputMint: ALT_MINT,
      outputDecimals: 3,
      outputTicker: "USDC",
    });
  });

  test("a token without decimals is offered", async () => {
    findToken({ token_mint: ALT_MINT, token_ticker: "whole", decimals: 0 });

    await lookUp("whole");

    expect(lastText()).toContain("<b>To:</b> WHOLE");
  });

  test("native SOL found by lookup is shown as SOL", async () => {
    findToken({ token_mint: WSOL_MINT, token_ticker: "wsol", decimals: 9, isNativeSol: true });

    await lookUp("sol", "USDC");

    expect(lastText()).toContain("<b>To:</b> SOL");
  });

  test("a failed lookup shows the accepted formats and keeps the first prompt open", async () => {
    findToken({ token_mint: ALT_MINT, token_ticker: "neg", decimals: -1 });

    await lookUp("neg");

    const examples = [
      ...new Set([...TOKENS_LIST.map((token) => token.mint), DEFAULT_TOKEN_MINT, WSOL_MINT]),
    ]
      .slice(0, 2)
      .map((mint) => `• <code>${mint}</code>`);
    expect(lastMessage()?.payload).toMatchObject({
      text: [
        "❌ <b>Token Not Found</b>",
        "",
        "<b>Input:</b> neg",
        "",
        "Please enter a valid token symbol or paste a contract address.",
        "",
        "<b>Examples:</b>",
        "• <code>USDC</code>",
        "• <code>EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v</code>",
        "",
        `<b>Contract format:</b>\n${examples.join("\n")}`,
        "",
        INPUT_TIMEOUT_HINT,
      ].join("\n"),
      parse_mode: "HTML",
    });
    expect(buttons(lastMessage())).toEqual(cancel);

    // The first prompt (the menu message) still takes the next reply.
    findToken({ token_mint: ALT_MINT, token_ticker: "alt", decimals: 3 });
    await sendText("alt", { userId: USER, replyTo: 77 });

    expect(lastText()).toContain("<b>To:</b> ALT");
  });
});
