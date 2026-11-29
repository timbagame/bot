import { expect, test } from "bun:test";
import {
  abbreviateMint,
  resolveTokenDisplaySymbols,
  sanitizeTokenSymbol,
  truncateTokenDisplay,
} from "../src/utils/token-display";

test.each([
  [undefined, "TOKEN"],
  ["   ", "TOKEN"],
  [" 1234567890 ", "1234567890"],
  [" 12345678901 ", "1234…8901"],
] as const)("shows a stable mint fallback for %p", (mint, expected) => {
  expect(abbreviateMint(mint)).toBe(expected);
});

test("normalizes token metadata and cuts after nine whole graphemes only when needed", () => {
  expect(sanitizeTokenSymbol(" ＡＢＣ    Ｄ\u200B ")).toBe("ABC D");
  expect(sanitizeTokenSymbol(undefined)).toBe("TOKEN");
  expect(sanitizeTokenSymbol("1234567890")).toBe("1234567890");
  const grapheme = "x\u0301";
  expect(sanitizeTokenSymbol(grapheme.repeat(11))).toBe(grapheme.repeat(9) + "…");
});

test("truncates general display text by grapheme instead of UTF-16 code units", () => {
  const grapheme = "e\u0301";
  expect(truncateTokenDisplay(` \u200B${grapheme.repeat(2)} `, 2)).toBe(grapheme.repeat(2));
  expect(truncateTokenDisplay(grapheme.repeat(3), 2)).toBe(grapheme + "…");
  expect(truncateTokenDisplay(grapheme, 0)).toBe("…");
  expect(truncateTokenDisplay(null)).toBe("");
  expect(truncateTokenDisplay("x".repeat(64))).toBe("x".repeat(64));
  expect(truncateTokenDisplay("x".repeat(65))).toBe("x".repeat(63) + "…");
});

test("treats a flag as one displayed character at both truncation limits", () => {
  const flag = "🇦🇷";
  expect(sanitizeTokenSymbol(`${flag.repeat(9)}A`)).toBe(`${flag.repeat(9)}A`);
  expect(sanitizeTokenSymbol(`${flag.repeat(9)}AB`)).toBe(`${flag.repeat(9)}…`);
  expect(truncateTokenDisplay(`${flag}A`, 2)).toBe(`${flag}A`);
  expect(truncateTokenDisplay(`${flag}AB`, 2)).toBe(`${flag}…`);
});

test("adds the mint only to tickers that collide after normalization", () => {
  expect(
    resolveTokenDisplaySymbols([
      { ticker: "ＡＢＣ", mint: "12345678901" },
      { ticker: " ABC ", mint: "mnopqrstuvw" },
      { ticker: "XYZ", mint: "98765432101" },
    ]),
  ).toEqual(["ABC (1234…8901)", "ABC (mnop…tuvw)", "XYZ"]);
});

test("uses a stable fallback when a token is removed during display name resolution", () => {
  const tokens: Array<{ ticker: string; mint: string }> = [
    { ticker: "XYZ", mint: "12345678901" },
    {
      get ticker() {
        tokens.pop();
        return "XYZ";
      },
      mint: "temporary-token",
    },
  ];

  expect(resolveTokenDisplaySymbols(tokens)).toEqual(["XYZ (1234…8901)", "XYZ (TOKEN)"]);
});
