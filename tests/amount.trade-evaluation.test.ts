import { describe, expect, test } from "bun:test";
import {
  evaluateTradeAmount,
  formatSolFeeBufferHint,
  presentTradeAmount,
} from "../src/utils/amount";

const token = (balance: number) => ({ balance });

describe("evaluateTradeAmount SOL balance boundaries", () => {
  const sol = { assetTicker: "SOL", decimals: 9, solBalance: 100_000_000 };

  test("allows spending the exact balance when no fee reservation is requested", () => {
    expect(
      evaluateTradeAmount({ ...sol, amount: "0.1", solFeeBufferLamports: 50_000_000 }),
    ).toEqual({
      kind: "absolute",
      rawAmount: 100_000_000,
      displayAmount: undefined,
      normalizedAmount: "0.1",
    });
  });

  test("rejects one unit beyond an unbuffered SOL balance", () => {
    expect(() => evaluateTradeAmount({ ...sol, amount: "0.100000001" })).toThrow(
      "Insufficient SOL balance",
    );
  });

  test("leaves the safety reserve behind and presents max without a formatter", () => {
    expect(presentTradeAmount({ ...sol, amount: "max", userSolBufferLamports: 1 })).toEqual({
      kind: "max",
      rawAmount: 99_999_999,
      normalizedAmount: "max",
      displayAmount: "max",
    });
  });

  test("allows spending down to the exact fee reserve", () => {
    const defaults = { ...sol, applySolFeeBuffer: true, solFeeBufferLamports: 25_000_000 };
    expect(evaluateTradeAmount({ ...defaults, amount: "0.075" }).rawAmount).toBe(75_000_000);
    expect(() => evaluateTradeAmount({ ...defaults, amount: "0.075000001" })).toThrow(
      "Insufficient SOL balance for this purchase",
    );
  });

  test("calculates percentages against the spendable balance", () => {
    expect(
      evaluateTradeAmount({
        ...sol,
        amount: "50%",
        applySolFeeBuffer: true,
        solFeeBufferLamports: 20_000_000,
      }),
    ).toEqual({
      kind: "percentage",
      rawAmount: 40_000_000,
      displayAmount: undefined,
      normalizedAmount: "0.04",
    });
  });

  test("shows the reserve when fees use all SOL and no display callback is provided", () => {
    expect(() =>
      evaluateTradeAmount({
        ...sol,
        amount: "max",
        applySolFeeBuffer: true,
        solFeeBufferLamports: sol.solBalance,
      }),
    ).toThrow("Not enough SOL to cover purchase and fees (keep ~100000000 lamports for fees)");
  });

  test("names the SOL to keep when a SOL formatter is given", () => {
    expect(() =>
      evaluateTradeAmount({
        ...sol,
        amount: "max",
        applySolFeeBuffer: true,
        solFeeBufferLamports: sol.solBalance,
        formatSol: (lamports) => String(lamports / 1_000_000_000),
      }),
    ).toThrow("Not enough SOL to cover purchase and fees (keep ~0.1 SOL for fees)");
  });

  test("the fee hint names nothing to keep for a buffer of 0 or less", () => {
    const formatSol = (lamports: number) => String(lamports / 1_000_000_000);
    expect(formatSolFeeBufferHint(1, formatSol)).toBe(" (keep ~1e-9 SOL for fees)");
    expect(formatSolFeeBufferHint(0, formatSol)).toBe("");
    expect(formatSolFeeBufferHint(-1)).toBe("");
  });

  test("omits fee hints when the reserve is zero or the caller suppresses it", () => {
    expect(() =>
      evaluateTradeAmount({ ...sol, solBalance: 0, amount: "max", applySolFeeBuffer: true }),
    ).toThrow(/^Not enough SOL to cover purchase and fees$/);
    expect(() =>
      evaluateTradeAmount({
        ...sol,
        amount: "max",
        applySolFeeBuffer: true,
        solFeeBufferLamports: sol.solBalance,
        omitSolFeeBufferHint: true,
      }),
    ).toThrow(/^Not enough SOL to cover purchase and fees$/);
  });

  test("names the safety reserve if max would leave no spendable SOL", () => {
    expect(() =>
      evaluateTradeAmount({ ...sol, amount: "max", userSolBufferLamports: sol.solBalance }),
    ).toThrow("Not enough SOL to keep 100000000 lamports as a safety buffer when using max amount");
  });
});

describe("evaluateTradeAmount token edge cases", () => {
  test("accepts spending the exact token balance", () => {
    expect(
      evaluateTradeAmount({
        amount: "1.23",
        assetTicker: "TOK",
        decimals: 2,
        solBalance: 0,
        tokenBalance: token(123),
      }),
    ).toEqual({
      kind: "absolute",
      rawAmount: 123,
      displayAmount: undefined,
      normalizedAmount: "1.23",
    });
  });

  test("rejects spending one raw unit above the token balance", () => {
    expect(() =>
      evaluateTradeAmount({
        amount: "1.24",
        assetTicker: "TOK",
        decimals: 2,
        solBalance: 0,
        tokenBalance: token(123),
      }),
    ).toThrow("Insufficient token balance");
  });
  test("rejects a token trade when no balance snapshot exists", () => {
    expect(() =>
      evaluateTradeAmount({ amount: "1", assetTicker: "BONK", decimals: 5, solBalance: 1e9 }),
    ).toThrow("No BONK balance found");
  });

  test("rejects a token trade with a zero balance", () => {
    expect(() =>
      evaluateTradeAmount({
        amount: "50%",
        assetTicker: "BONK",
        decimals: 5,
        solBalance: 0,
        tokenBalance: token(0),
      }),
    ).toThrow("No BONK balance found");
  });

  test("rejects max when only a fraction of a raw unit is held", () => {
    expect(() =>
      evaluateTradeAmount({
        amount: "max",
        assetTicker: "BONK",
        decimals: 5,
        solBalance: 0,
        tokenBalance: token(0.5),
      }),
    ).toThrow("No BONK balance found");
  });

  test("rejects a percentage that rounds down to zero raw units", () => {
    expect(() =>
      evaluateTradeAmount({
        amount: "10%",
        assetTicker: "BONK",
        decimals: 0,
        solBalance: 0,
        tokenBalance: token(9),
      }),
    ).toThrow("Percentage results in zero amount");
  });

  test("a token percentage without a formatter displays the normalized amount", () => {
    expect(
      evaluateTradeAmount({
        amount: "50%",
        assetTicker: "BONK",
        decimals: 2,
        solBalance: 0,
        tokenBalance: token(1_001),
      }),
    ).toEqual({ kind: "percentage", rawAmount: 500, displayAmount: "5", normalizedAmount: "5" });
  });
});

describe("presentTradeAmount display fallbacks", () => {
  test("shows 'max' for a token max trade without a formatter", () => {
    expect(
      presentTradeAmount({
        amount: "MAX",
        assetTicker: "BONK",
        decimals: 5,
        solBalance: 0,
        tokenBalance: token(123_456),
      }),
    ).toEqual({ kind: "max", rawAmount: 123_456, normalizedAmount: "max", displayAmount: "max" });
  });

  test("formats SOL amounts from lamports without a formatter", () => {
    expect(
      presentTradeAmount({
        amount: "0.25",
        assetTicker: "SOL",
        decimals: 9,
        solBalance: 1_000_000_000,
      }),
    ).toEqual({
      kind: "absolute",
      rawAmount: 250_000_000,
      normalizedAmount: "0.25",
      displayAmount: "0.25",
    });
  });

  test("formats the fallback display with the trade decimals", () => {
    expect(
      presentTradeAmount({
        amount: "1.5",
        assetTicker: "USDC",
        decimals: 6,
        solBalance: 0,
        tokenBalance: token(5_000_000),
      }).displayAmount,
    ).toBe("1.5");
    expect(
      presentTradeAmount({
        amount: "1.5",
        assetTicker: "TOK",
        decimals: 2,
        solBalance: 0,
        tokenBalance: token(5_000),
      }).displayAmount,
    ).toBe("1.5");
  });

  test("uses the exact amount if a display callback produces an empty string", () => {
    expect(
      presentTradeAmount({
        amount: "0.5",
        assetTicker: "SOL",
        decimals: 9,
        solBalance: 1_000_000_000,
        formatSol: () => "",
      }).displayAmount,
    ).toBe("0.5");
  });

  test("prefers the provided formatters", () => {
    expect(
      presentTradeAmount({
        amount: "0.5",
        assetTicker: "SOL",
        decimals: 9,
        solBalance: 1_000_000_000,
        formatSol: (lamports) => `${lamports} lamports`,
      }).displayAmount,
    ).toBe("500000000 lamports");
    expect(
      presentTradeAmount({
        amount: "2",
        assetTicker: "USDC",
        decimals: 6,
        solBalance: 0,
        tokenBalance: token(5_000_000),
        formatToken: (raw, decimals) => `${raw}/${decimals}`,
      }).displayAmount,
    ).toBe("2000000/6");
  });
});
