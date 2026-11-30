import { expect, test } from "bun:test";
import { isMintDecimals, MAX_MINT_DECIMALS } from "../src/utils/token-decimals";

test.each([0, 6, 9, MAX_MINT_DECIMALS, -0])("accepts %p as mint decimals", (value) => {
  expect(isMintDecimals(value)).toBe(true);
});

test.each([
  -1,
  MAX_MINT_DECIMALS + 1,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  "6",
  6n,
  null,
  undefined,
  true,
  { valueOf: () => 6 },
])("refuses %p as mint decimals", (value) => {
  expect(isMintDecimals(value)).toBe(false);
});
