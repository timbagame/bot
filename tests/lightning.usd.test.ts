import { expect, test } from "bun:test";
import { depositUsdLimits, depositUsdPresets, usdToSats } from "../src/services/lightning/usd";

test("accepts a copied USD amount at both inclusive Lightning limits", () => {
  const market = { btcUsd: 100_000, minSats: 25_000, maxSats: 50_000 };
  expect(usdToSats(" $25.00 ", market)).toBe("25000");
  expect(usdToSats("50.00", market)).toBe("50000");
  expect(() => usdToSats("24.99", market)).toThrow("between $25.00 and $50.00");
  expect(() => usdToSats("50.01", market)).toThrow("between $25.00 and $50.00");
  expect(() => usdToSats("0", market)).toThrow("Enter a positive USD amount");
  expect(() => usdToSats("25$", market)).toThrow("Enter a positive USD amount");
});

test("uses exact input cents before rounding to satoshis at the upper limit", () => {
  const market = { btcUsd: 10_220, minSats: 15_000, maxSats: 50_000 };
  expect(depositUsdLimits(market)).toEqual({ min: 1.54, max: 5.11 });
  expect(usdToSats("$5.11", market)).toBe("50000");
});

test.each<[number, number, number[]]>([
  [5_000, 250_000, [10, 25, 50]],
  [10_000, 50_000, [10, 25, 50]],
  [25_000, 100_000, [25, 50, 100]],
  [95_000, 5_000_000, [95, 100, 250]],
  [256_000, 300_000, [260]],
])("uses at most three unique, inclusive presets for %i–%i sats", (minSats, maxSats, expected) => {
  expect(depositUsdPresets({ btcUsd: 100_000, minSats, maxSats })).toEqual(expected);
});
