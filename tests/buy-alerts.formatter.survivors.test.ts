import { describe, expect, test } from "bun:test";
import { formatBuyAlertMessage } from "../src/services/buy-alerts/formatter";
import type { BuyEvent, PairStats } from "../src/services/buy-alerts/types";

const baseEvent: BuyEvent = {
  signature: "5Ksig",
  mint: "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump",
  trader: "AYhV2U111111111111111111111111111111Coqy",
  solAmount: 1,
  tokenAmount: 1000,
  dex: "raydium",
};

const basePair: PairStats = {
  priceUsd: null,
  marketCapUsd: null,
  priceChangeH24: null,
  url: null,
  dexId: null,
  quoteSymbol: null,
  pairAddress: null,
  tokenName: null,
};

const dexLine = (event: Partial<BuyEvent>, pair: Partial<PairStats> | null) =>
  formatBuyAlertMessage({
    event: { ...baseEvent, ...event },
    ticker: "TIMBA",
    pair: pair && { ...basePair, ...pair },
  })
    .split("\n")
    .find((line) => line.startsWith("DEX:"));

describe("buy alert DEX line", () => {
  test("trims the quote symbol of the event", () => {
    expect(dexLine({ quoteSymbol: " USDC " }, null)).toBe("DEX: ⚡ Raydium AMM USDC");
  });

  test("names the quote Unknown when no source has one", () => {
    expect(dexLine({}, basePair)).toBe("DEX: ⚡ Raydium AMM Unknown");
  });

  test("a blank DEX id of the event falls back to the pair's DEX for an unknown venue", () => {
    expect(dexLine({ dex: "unknown", dexId: "  " }, { dexId: "orca", quoteSymbol: "SOL" })).toBe(
      "DEX: 🐋 Orca SOL",
    );
  });

  test("the pair's DEX id does not replace a known venue of the event", () => {
    expect(dexLine({ dex: "raydium" }, { dexId: "orca", quoteSymbol: "SOL" })).toBe(
      "DEX: ⚡ Raydium AMM SOL",
    );
  });

  test("an unknown venue without a pair shows Unknown", () => {
    expect(dexLine({ dex: "unknown" }, null)).toBe("DEX: 📊 Unknown Unknown");
  });

  test("a padded or blank DEX id of the pair is read like a trimmed one", () => {
    expect(dexLine({ dex: "unknown" }, { dexId: " orca " })).toBe("DEX: 🐋 Orca Unknown");
    expect(dexLine({ dex: "unknown" }, { dexId: "   " })).toBe("DEX: 📊 Unknown Unknown");
  });
});
