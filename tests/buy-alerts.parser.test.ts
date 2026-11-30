import { expect, test } from "bun:test";
import { mapDexFromPool } from "../src/services/buy-alerts/parser";
import type { BuyDex } from "../src/services/buy-alerts/types";

test.each<[string | null | undefined, BuyDex]>([
  ["pump", "pump"],
  ["pump-amm", "pump"],
  ["pump-fun", "pump"],
  ["pumpfun", "pump"],
  [" PumpSwap ", "pump"],
  [" Raydium-clmm ", "raydium"],
  ["not-raydium", "unknown"],
  ["", "unknown"],
  [null, "unknown"],
  [undefined, "unknown"],
])("recognizes the DEX from provider pool %p as %s", (pool, dex) => {
  expect(mapDexFromPool(pool)).toBe(dex);
});
