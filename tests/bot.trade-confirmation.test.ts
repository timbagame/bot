import { describe, test, expect } from "bun:test";
import {
  __test_formatSlippagePercent as formatSlippagePercent,
  __test_formatTradeConfirmationSummary as formatTradeConfirmationSummary,
  __test_shouldSkipSolFeeBuffer as shouldSkipSolFeeBuffer,
} from "../src/bot";
import type { SwapQuote } from "../src/utils/swap/types";

const defaultQuote: SwapQuote = {
  inputMint: "So11111111111111111111111111111111111111112",
  outputMint: "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump",
  inputAmount: "1000000",
  inputAmountRaw: "1000000",
  outputAmount: "10000",
  estimatedRate: 10,
  slippage: 0.01,
  provider: "jupiter",
  providerQuote: {
    inputMint: "So11111111111111111111111111111111111111112",
    outputMint: "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump",
    inAmount: "1000000",
    outAmount: "10000",
    otherAmountThreshold: "0",
    swapMode: "ExactIn",
    slippageBps: 100,
    priceImpactPct: "0",
    routePlan: [],
    platformFee: null,
  },
};

describe("formatTradeConfirmationSummary", () => {
  const baseInput = {
    payToken: "SOL",
    payDisplay: "1.000000 SOL",
    payRawAmount: 1_000_000_000,
    payDecimals: 9,
    receiveToken: "TIMBA",
    receiveDecimals: 6,
    quote: defaultQuote,
  };

  test("includes fee percent when integrator referral fee exists but provider fee absent", () => {
    const summary = formatTradeConfirmationSummary({
      ...baseInput,
      quote: {
        ...defaultQuote,
        integrator: {
          referralAccount: "dummy",
          referralFee: 130,
          payer: "a",
          closeAuthority: "b",
          payerKind: "admin",
        },
      },
    });
    expect(summary.message).toContain("Fee:");
    expect(summary.message).toContain("1.30%");
  });

  test("does not include fee line when no fee data provided", () => {
    const summary = formatTradeConfirmationSummary({
      ...baseInput,
      quote: { ...defaultQuote, integrator: null },
    });
    expect(summary.message).not.toContain("Fee:");
  });

  test("uses provider fee when integrator fee missing", () => {
    const summary = formatTradeConfirmationSummary({
      ...baseInput,
      quote: {
        ...defaultQuote,
        providerQuote: {
          ...defaultQuote.providerQuote!,
          feeBps: 90,
        },
        integrator: null,
      },
    });
    expect(summary.message).toContain("<b>Fee:</b> 0.90%");
  });

  test("keeps user payer fee percent identical to integrator base", () => {
    const summary = formatTradeConfirmationSummary({
      ...baseInput,
      quote: {
        ...defaultQuote,
        integrator: {
          referralAccount: "dummy",
          referralFee: 85,
          payer: "userPayer",
          closeAuthority: "userPayer",
          payerKind: "user",
        },
      },
    });
    expect(summary.message).toContain("<b>Fee:</b> 0.85%");
  });

  test("formats capped integrator fee bps correctly", () => {
    const summary = formatTradeConfirmationSummary({
      ...baseInput,
      quote: {
        ...defaultQuote,
        integrator: {
          referralAccount: "dummy",
          referralFee: 200,
          payer: "user",
          closeAuthority: "user",
          payerKind: "user",
        },
      },
    });
    expect(summary.message).toContain("2.00%");
  });

  test("shows the exact sponsored network cost already deducted from output", () => {
    const summary = formatTradeConfirmationSummary({
      ...baseInput,
      quote: {
        ...defaultQuote,
        executionSponsorReimbursementLamports: 5_000,
      },
    });
    expect(summary.message).toContain(
      "<b>Sponsored network cost:</b> 0.000005 SOL (already deducted)",
    );
  });
});

describe("the swap confirmation text", () => {
  const input = {
    payToken: "SOL",
    payDisplay: "2",
    payRawAmount: 2_000_000_000,
    payDecimals: 9,
    receiveToken: "<TIMBA>",
    receiveDecimals: 6,
    quote: { ...defaultQuote, outputAmount: "2469000", slippage: 0.5, providerQuote: undefined },
  };

  test("lists the amounts, rate, provider, slippage and fee in order", () => {
    const summary = formatTradeConfirmationSummary({
      ...input,
      quote: { ...input.quote, integrator: { referralFee: 125 } as SwapQuote["integrator"] },
    });

    expect(summary).toEqual({
      message: [
        "🔄 <b>Swap Confirmation</b>",
        "",
        "<b>You Pay:</b> 2 SOL",
        "<b>You Receive:</b> ~2.469 &lt;TIMBA&gt;",
        "",
        "<b>Rate:</b> 1.2345 &lt;TIMBA&gt;/SOL",
        "<b>Provider:</b> Jupiter",
        "<b>Slippage:</b> 0.5%",
        "<b>Fee:</b> 1.25%",
        "",
        "⚠️ <b>Confirm this swap?</b>",
      ].join("\n"),
      rateDisplay: "1.2345",
      providerLabel: "Jupiter",
      slippageText: "0.5%",
      receiveDisplay: "2.469",
    });
  });

  test("a contract address gets its own block before the question", () => {
    const summary = formatTradeConfirmationSummary({ ...input, contractAddress: "Mint<1>" });

    expect(summary.message).toEndWith(
      "<b>Slippage:</b> 0.5%\n\n🔗 <b>Contract:</b> <code>Mint&lt;1&gt;</code>\n\n⚠️ <b>Confirm this swap?</b>",
    );
  });

  test("a zero amount shows a zero rate and no fee", () => {
    const summary = formatTradeConfirmationSummary({
      ...input,
      payRawAmount: 0,
      quote: { ...input.quote, integrator: { referralFee: 125 } as SwapQuote["integrator"] },
    });

    expect(summary.rateDisplay).toBe("0");
    expect(summary.message).not.toContain("Fee:");
  });

  test.each([
    ["wrap", "Wrap"],
    ["unwrap", "Unwrap"],
  ] as const)("a %s quote names its provider", (provider, label) => {
    const summary = formatTradeConfirmationSummary({
      ...input,
      quote: { ...input.quote, provider },
    });

    expect(summary.providerLabel).toBe(label);
    expect(summary.message).toContain(`<b>Provider:</b> ${label}\n`);
  });
});

describe("formatSlippagePercent at its precision limits", () => {
  test.each([
    [0.1, "0.1%"],
    [0.01, "0.01%"],
    [0.009, "0.009%"],
  ])("%p shows as %s", (value, text) => {
    expect(formatSlippagePercent(value)).toBe(text);
  });
});

describe("shouldSkipSolFeeBuffer", () => {
  const sol = { ticker: "SOL" } as Parameters<typeof shouldSkipSolFeeBuffer>[0];

  test("a SOL to SOL max request skips the buffer, whatever its case and spaces", () => {
    expect(shouldSkipSolFeeBuffer(sol, "SOL", " MAX ", null)).toBe(true);
  });

  test("an admin referral payer skips the buffer only with a close authority", () => {
    expect(shouldSkipSolFeeBuffer(sol, "SOL", "1", { adminPayer: "A" })).toBe(false);
    expect(
      shouldSkipSolFeeBuffer(sol, "SOL", "1", { adminPayer: "A", adminCloseAuthority: "B" }),
    ).toBe(true);
  });
});
