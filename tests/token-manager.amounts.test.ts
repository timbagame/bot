import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import { formatParseAmountError, TokenManager } from "../src/utils/token-manager";
import * as amountModule from "../src/utils/amount";
import * as priceService from "../src/utils/price-service";
import { __test_clearPriceServiceCache } from "../src/utils/price-service";
import type { ParseAmountResult } from "../src/types";
import { createWalletStub, resetTokenManagerState } from "./helpers/fixtures";

const priceLookup = (price: number) => ({
  price,
  identifier: "TOK",
  resolvedAt: 1_000,
});

const makeManager = (decimals = 6) =>
  TokenManager.getInstance(createWalletStub({ decimals }), "MINT", "TOK");

type Failure = Extract<ParseAmountResult, { success: false }>;
const failure = (result: ParseAmountResult): Failure => {
  if (result.success) throw new Error("expected a failed parse");
  return result;
};

beforeEach(() => {
  resetTokenManagerState();
  __test_clearPriceServiceCache();
  spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  resetTokenManagerState();
});

describe("parseAmount argument validation", () => {
  test("rejects missing, empty and marker-only amounts", async () => {
    const tm = makeManager();

    expect(await tm.parseAmount(["/cf"], 1, 1, "game")).toEqual({
      success: false,
      error: "invalid_amount",
    });
    expect(await tm.parseAmount(["/cf", ""], 1, 1, "game")).toEqual({
      success: false,
      error: "invalid_amount",
    });
    expect(await tm.parseAmount(["/cf", "$"], 1, 1, "game")).toEqual({
      success: false,
      error: "invalid_amount",
    });
    expect(await tm.parseAmount(["/cf", " $ "], 1, 1, "game")).toEqual({
      success: false,
      error: "invalid_amount",
    });
  });

  test("rejects an absent command argument list without looking up a price", async () => {
    const tm = makeManager();
    const quote = spyOn(priceService, "getUsdPrice");
    for (const args of [undefined, null, []]) {
      expect(await Reflect.apply(tm.parseAmount, tm, [args, 0, 1, "game"])).toEqual({
        success: false,
        error: "invalid_amount",
      });
    }
    expect(quote).not.toHaveBeenCalled();
  });

  test("rejects a non-numeric token amount", async () => {
    const tm = makeManager();

    expect(await tm.parseAmount(["/cf", "abc"], 1, 1, "game")).toEqual({
      success: false,
      error: "invalid_amount",
    });
    expect(await tm.parseAmount(["/cf", "abc", "USDC"], 1, 1, "game")).toEqual({
      success: false,
      error: "invalid_amount",
    });
  });

  test("reports unknown tokens that are neither tickers nor mints", async () => {
    const tm = makeManager();

    expect(await tm.parseAmount(["/cf", "1", "ab1c"], 1, 1, "game")).toEqual({
      success: false,
      error: "unknown_token",
      unknownToken: "AB1C",
    });
  });

  test("rejects a numeric following argument only when it has more than 18 digits", async () => {
    const tm = makeManager();
    expect(await tm.parseAmount(["/cf", "1", " 123456789.123456789 "], 1, 1, "game")).toMatchObject(
      { success: true, data: { amount: 1_000_000, tokenWasSpecified: false } },
    );
    expect(await tm.parseAmount(["/cf", "1", "123456789.1234567890"], 1, 1, "game")).toEqual({
      success: false,
      error: "invalid_amount",
    });
  });

  test.each(["7", "10", "123456789012345678", "10.125"])(
    "keeps a following numeric argument %s separate from a first-position stake",
    async (following) => {
      const tm = makeManager();
      expect(await tm.parseAmount(["2.25", following], 0, 1, "game")).toEqual({
        success: true,
        data: {
          amount: 2_250_000,
          formattedAmount: "2.25 DISC",
          tokenMint: "MINT",
          tokenTicker: "DISC",
          decimals: 6,
          isSol: false,
          tokenWasSpecified: false,
          requestedNativeSol: false,
        },
      });
    },
  );
});

describe("parseAmount USD conversion", () => {
  test.each([
    ["leading marker", ["$ 7.000003"], false],
    ["trailing marker", ["7.000003 $"], false],
    ["currency code", ["7.000003", " usd "], true],
    ["dollar token", ["7.000003", "$"], true],
    ["US dollar token", ["7.000003", "US$"], true],
    ["both marker and code", ["$7.000003", "USD"], true],
  ] as const)("floors to whole token units once for a %s", async (_label, args, explicit) => {
    const quote = priceLookup(2.5);
    const lookup = spyOn(priceService, "getUsdPrice").mockResolvedValue(quote);

    expect(await makeManager().parseAmount(["/cf", ...args], 1, 1, "game")).toEqual({
      success: true,
      data: {
        amount: 2_800_001,
        isSol: false,
        formattedAmount: "2.800001 DISC",
        tokenMint: "MINT",
        tokenTicker: "DISC",
        decimals: 6,
        tokenWasSpecified: explicit,
        requestedNativeSol: false,
        priceLookup: quote,
      },
    });
    expect(lookup.mock.calls).toEqual([[{ tokenMint: "MINT" }]]);
  });

  test.each([
    [1, "$1.000006", 1_000_006],
    [1.0000000000000002, "$1.000006", 1_000_005],
    [9.007199254740991, "$81064793292.668910", 8_999_999_999_999_999],
    [9.007199254740993, "$81064793292.668910", 8_999_999_999_999_997],
    [2e-15, "$0.000001", 500_000_000_000_000],
    [5e-16, "$0.000001", 2_000_000_000_000_000],
    [1, "$9007199254.740991", 9_007_199_254_740_991],
  ])(
    "uses the quoted price %p before rounding %s to %i whole units",
    async (price, input, amount) => {
      const quote = priceLookup(price);
      spyOn(priceService, "getUsdPrice").mockResolvedValue(quote);

      expect(await makeManager().parseAmount(["/cf", input], 1, 1, "game")).toMatchObject({
        success: true,
        data: { amount, decimals: 6, tokenMint: "MINT", priceLookup: quote },
      });
    },
  );

  test("rejects the first raw unit beyond the safe integer range", async () => {
    spyOn(priceService, "getUsdPrice").mockResolvedValue(priceLookup(1));

    expect(await makeManager().parseAmount(["/cf", "$9007199254.740992"], 1, 1, "game")).toEqual({
      success: false,
      error: "amount_too_large",
      reason: undefined,
    });
  });

  test("converts a quote with a positive exponent using the selected token precision", async () => {
    spyOn(priceService, "getUsdPrice").mockResolvedValue(priceLookup(1e21));

    expect(await makeManager(18).parseAmount(["/cf", "$1000000000"], 1, 1, "game")).toMatchObject({
      success: true,
      data: { amount: 1_000_000, decimals: 18 },
    });
  });
});

describe("parseAmount USD conversion failures", () => {
  test.each([0, -0, -1, Infinity, NaN, 4.999999999999999e-16])(
    "does not convert with price %p outside the supported range",
    async (price) => {
      spyOn(priceService, "getUsdPrice").mockResolvedValue(priceLookup(price));

      expect(await makeManager().parseAmount(["/cf", "$1"], 1, 1, "game")).toEqual({
        success: false,
        error: "unsupported_token",
        unknownToken: "USD",
        reason: "fiat_pricing_unavailable",
      });
    },
  );

  test("marker amounts that are not numbers are invalid, not unsupported", async () => {
    const priceSpy = spyOn(priceService, "getUsdPrice").mockResolvedValue(priceLookup(1));
    const tm = makeManager();

    expect(await tm.parseAmount(["/cf", "$abc"], 1, 1, "game")).toEqual({
      success: false,
      error: "invalid_amount",
      reason: undefined,
    });
    // Parsing fails before any price lookup is attempted.
    expect(priceSpy).not.toHaveBeenCalled();
  });

  test("hint amounts that are not numbers are invalid", async () => {
    spyOn(priceService, "getUsdPrice").mockResolvedValue(priceLookup(1));
    const tm = makeManager();

    expect(await tm.parseAmount(["/cf", "abc", "USD"], 1, 1, "game")).toEqual({
      success: false,
      error: "invalid_amount",
      reason: undefined,
    });
  });

  test("a parser overflow is reported as amount_too_large", async () => {
    spyOn(priceService, "getUsdPrice").mockResolvedValue(priceLookup(1));
    spyOn(amountModule, "parseDecimalAmount").mockImplementation(() => {
      throw new Error("Amount is too large");
    });
    const tm = makeManager();

    expect(await tm.parseAmount(["/cf", "$5"], 1, 1, "game")).toEqual({
      success: false,
      error: "amount_too_large",
      reason: undefined,
    });
    expect(await tm.parseAmount(["/cf", "5"], 1, 1, "game")).toEqual({
      success: false,
      error: "amount_too_large",
    });
  });

  test("marker amounts without a usable price report pricing as unavailable", async () => {
    const lookup = spyOn(priceService, "getUsdPrice").mockResolvedValue(null);
    const tm = makeManager();

    expect(await tm.parseAmount(["/cf", "$5"], 1, 1, "game")).toEqual({
      success: false,
      error: "unsupported_token",
      unknownToken: "USD",
      reason: "fiat_pricing_unavailable",
    });

    lookup.mockResolvedValue(priceLookup(1e-30));
    // A price too small to scale into a non-zero integer is unusable as well.
    expect(await tm.parseAmount(["/cf", "$5"], 1, 1, "game")).toEqual({
      success: false,
      error: "unsupported_token",
      unknownToken: "USD",
      reason: "fiat_pricing_unavailable",
    });
    expect(await tm.parseAmount(["/cf", "5", "USD"], 1, 1, "game")).toEqual({
      success: false,
      error: "unsupported_token",
      unknownToken: "USD",
      reason: "fiat_pricing_unavailable",
    });
  });

  test("amounts below one raw unit are reported as too small", async () => {
    // $0.000001 at $1,000,000 per token with 6 decimals is less than one raw unit.
    spyOn(priceService, "getUsdPrice").mockResolvedValue(priceLookup(1_000_000));
    const tm = makeManager();

    expect(await tm.parseAmount(["/cf", "$0.000001"], 1, 1, "game")).toEqual({
      success: false,
      error: "invalid_amount",
      reason: "fiat_amount_too_small",
    });
    expect(await tm.parseAmount(["/cf", "0.000001", "USD"], 1, 1, "game")).toEqual({
      success: false,
      error: "invalid_amount",
      reason: "fiat_amount_too_small",
    });
  });

  test("results beyond the safe integer range are reported as too large", async () => {
    spyOn(priceService, "getUsdPrice").mockResolvedValue(priceLookup(1e-9));
    const tm = makeManager();

    expect(await tm.parseAmount(["/cf", "$1000000"], 1, 1, "game")).toEqual({
      success: false,
      error: "amount_too_large",
      reason: undefined,
    });
    expect(await tm.parseAmount(["/cf", "1000000", "USD"], 1, 1, "game")).toEqual({
      success: false,
      error: "amount_too_large",
      reason: undefined,
    });
  });

  test("failure objects carry the structured error for the formatter", async () => {
    spyOn(priceService, "getUsdPrice").mockResolvedValue(priceLookup(1_000_000));
    const result = failure(await makeManager().parseAmount(["/cf", "$0.000001"], 1, 1, "game"));

    expect(formatParseAmountError(result, "fallback")).toBe(
      "❌ USD amount is too small for this token's minimum units. Please try a larger amount.",
    );
  });
});

describe("formatParseAmountError", () => {
  const failed = (
    error: Failure["error"],
    extra: Partial<Omit<Failure, "success" | "error">> = {},
  ): ParseAmountResult => ({ success: false, error, ...extra });

  test("returns the fallback for successful or unrecognised results", () => {
    const ok: ParseAmountResult = {
      success: true,
      data: {
        amount: 1,
        isSol: false,
        formattedAmount: "1 TOK",
        tokenMint: "MINT",
        tokenTicker: "TOK",
        decimals: 0,
        tokenWasSpecified: false,
      },
    };
    expect(formatParseAmountError(ok, "fallback")).toBe("fallback");
    expect(formatParseAmountError(failed("something_else" as never), "fallback")).toBe("fallback");
  });

  test("describes invalid amounts by reason", () => {
    expect(formatParseAmountError(failed("invalid_amount"), "fallback")).toBe("fallback");
    expect(
      formatParseAmountError(
        failed("invalid_amount", { reason: "fiat_pricing_unavailable" }),
        "fallback",
      ),
    ).toBe(
      "❌ USD pricing is unavailable right now for the selected token. Please provide the token amount directly.",
    );
    expect(
      formatParseAmountError(
        failed("invalid_amount", { reason: "fiat_amount_too_small" }),
        "fallback",
      ),
    ).toBe(
      "❌ USD amount is too small for this token's minimum units. Please try a larger amount.",
    );
  });

  test("describes oversized amounts", () => {
    expect(formatParseAmountError(failed("amount_too_large"), "fallback")).toBe(
      "Amount is too large; please use a smaller value.",
    );
  });

  test("escapes the unknown token name, or falls back when it is missing", () => {
    expect(
      formatParseAmountError(failed("unknown_token", { unknownToken: "<B>&" }), "fallback"),
    ).toBe("❌ Unknown token <code>&lt;B&gt;&amp;</code>");
    expect(formatParseAmountError(failed("unknown_token"), "fallback")).toBe("fallback");
  });

  test("describes unsupported tokens with and without a name", () => {
    expect(
      formatParseAmountError(failed("unsupported_token", { unknownToken: "A<B" }), "fallback"),
    ).toBe("❌ <code>A&lt;B</code> is not supported yet. Contact an admin if you'd like it added.");
    expect(formatParseAmountError(failed("unsupported_token"), "fallback")).toBe(
      "❌ This token is not supported yet. Contact an admin if you'd like it added.",
    );
    expect(
      formatParseAmountError(
        failed("unsupported_token", { unknownToken: "USD", reason: "fiat_pricing_unavailable" }),
        "fallback",
      ),
    ).toBe(
      "❌ USD pricing is unavailable for this token. Please specify the token amount instead.",
    );
  });
});
