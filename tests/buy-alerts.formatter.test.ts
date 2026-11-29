import { expect, test } from "bun:test";
import {
  formatBuyAlertMessage,
  dexLabel,
  dexMark,
  formatBuyTokenAmount,
  formatMarketCapUsd,
} from "../src/services/buy-alerts/formatter";
import type { BuyEvent, PairStats } from "../src/services/buy-alerts/types";

const event: BuyEvent = {
  signature: "5Ksig",
  mint: "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump",
  trader: "AYhV2U111111111111111111111111111111Coqy",
  solAmount: 1.8998,
  tokenAmount: 1_270_000,
  dex: "raydium",
  newHolder: true,
};

test("formatBuyAlertMessage matches the MAGAIBA buy-bot layout", () => {
  const originalNetwork = process.env.SOLANA_NETWORK;
  process.env.SOLANA_NETWORK = "https://api.mainnet-beta.solana.com";

  try {
    const text = formatBuyAlertMessage({
      event,
      ticker: "MAGAIBA",
      pair: {
        priceUsd: 0.000152,
        marketCapUsd: 132_750,
        priceChangeH24: 14.44,
        url: "https://dexscreener.com/solana/pair",
        dexId: "raydium",
        quoteSymbol: "SOL",
        pairAddress: "pair-1",
        tokenName: "🔮 MAGAIBA Oracle 🔮",
      },
      solPriceUsd: 101.41,
    });

    expect(text).toContain("<b>💰 BUY - 🔮 MAGAIBA Oracle 🔮</b>");
    expect(text).not.toContain("👛");
    expect(text).not.toContain("☀️");
    expect(text).not.toContain("🆕");
    expect(text).toContain("AYhV2U...Coqy");
    expect(text).toContain("Spent: <code>1.8998</code> SOL ($192.66)");
    expect(text).toContain("Got: <code>1.27M</code> MAGAIBA");
    expect(text).toContain("DEX: ⚡ Raydium AMM SOL");
    expect(text).not.toContain("💊");
    expect(text).toContain("Price: $0.000152");
    expect(text).toContain("[Txn]");
    expect(text).toContain("New Holder!");
    expect(text).toContain("📈 MarketCap: $132.75K");
    expect(text).toContain("24h: +14.44%");
    expect(text).toContain("🔗 ");
    expect(text).toContain("DexScreener");
    expect(text).not.toContain("Tap to copy");
    expect(text).toContain("https://solscan.io/tx/5Ksig");
    expect(text).toContain('Price: $0.000152 | <a href="https://solscan.io/tx/5Ksig">[Txn]</a>');
    expect(text.split("\n")[1]).toBe("");
    expect(text.split("\n").at(-2)).toBe("");
  } finally {
    if (originalNetwork === undefined) {
      Reflect.deleteProperty(process.env, "SOLANA_NETWORK");
    } else {
      process.env.SOLANA_NETWORK = originalNetwork;
    }
  }
});

test("formatBuyAlertMessage escapes attacker-controlled ticker text", () => {
  const text = formatBuyAlertMessage({
    event: { ...event, newHolder: false },
    ticker: "TIMBA<script>",
    pair: null,
    solPriceUsd: null,
  });

  expect(text).toContain("TIMBA&lt;script&gt;");
  expect(text).not.toContain("<script>");
  expect(text).not.toContain("New Holder");
});

test("formatBuyAlertMessage shows the actual input token when SOL value is unknown", () => {
  const text = formatBuyAlertMessage({
    event: {
      ...event,
      solAmount: null,
      inputAmount: 2.5,
      inputSymbol: "USDC<script>",
    },
    ticker: "TIMBA",
    pair: null,
    solPriceUsd: 100,
  });

  expect(text).toContain("Spent: <code>2.5</code> USDC&lt;script&gt;");
  expect(text).not.toContain("Spent: <code>0</code> SOL");
});

test("dexLabel maps explicit venue metadata and preserves unknown venues", () => {
  expect(dexLabel("pump", "raydium")).toBe("Raydium AMM");
  expect(dexLabel("unknown", "pumpswap")).toBe("PumpSwap");
  expect(dexLabel("pump", null)).toBe("Pump.fun");
  expect(dexLabel("unknown", null)).toBe("Unknown");
});

test.each([
  [" RAYDIUM-clmm ", "Raydium AMM"],
  ["pump-amm", "PumpSwap"],
  ["pump", "Pump.fun"],
  ["pumpfun", "Pump.fun"],
  ["meteora-dlmm", "Meteora"],
  ["orca", "Orca"],
  ["whirlpool", "Orca"],
  ["jupiter", "Jupiter"],
  ["  Lifinity  ", "Lifinity"],
])("labels provider venue %s", (dex, label) => {
  expect(dexLabel("unknown", dex)).toBe(label);
});

test("formatBuyAlertMessage prefers the event venue over the market-data pair", () => {
  const text = formatBuyAlertMessage({
    event: {
      ...event,
      dex: "pump",
      dexId: "pumpfun",
      quoteSymbol: "USDC",
    },
    ticker: "TIMBA",
    pair: {
      priceUsd: 1,
      marketCapUsd: 1,
      priceChangeH24: 0,
      url: null,
      dexId: "raydium",
      quoteSymbol: "SOL",
      pairAddress: "unrelated-top-pair",
      tokenName: "TIMBA",
    },
  });

  expect(text).toContain("DEX: 💊 Pump.fun USDC");
  expect(text).not.toContain("Raydium AMM");
});

test("dexMark uses a venue mark for each major Solana DEX", () => {
  expect(dexMark("pump", "pumpfun")).toBe("💊");
  expect(dexMark("raydium", "raydium")).toBe("⚡");
  expect(dexMark("unknown", "meteora")).toBe("☄️");
  expect(dexMark("unknown", "orca")).toBe("🐋");
  expect(dexMark("unknown", "jupiter")).toBe("🪐");
  expect(dexMark("unknown", "lifinity")).toBe("📊");
});

test("pump venues get a pill on the DEX line", () => {
  const text = formatBuyAlertMessage({
    event: { ...event, dex: "pump", newHolder: false },
    ticker: "TIMBA",
    pair: {
      priceUsd: 0.00000522,
      marketCapUsd: 5_220,
      priceChangeH24: -0.37,
      url: "https://dexscreener.com/solana/byxahgga9u8ruerpbfqq7n97q35u9msch3emqvxvt5dd",
      dexId: "pumpfun",
      quoteSymbol: "SOL",
      pairAddress: "BYxaHGga9U8rUERpbFqQ7N97Q35u9MScH3EmqvXvt5dD",
      tokenName: "TIMBA",
    },
    solPriceUsd: 101.43,
  });

  expect(text).toContain("DEX: 💊 Pump.fun SOL");
  expect(text).toContain("24h: -0.37%");
  expect(text).toContain(
    "https://dexscreener.com/solana/byxahgga9u8ruerpbfqq7n97q35u9msch3emqvxvt5dd",
  );
});

test("formatMarketCapUsd uses MAGAIBA-style suffixes", () => {
  expect(formatMarketCapUsd(132_750)).toBe("132.75K");
  expect(formatMarketCapUsd(5_238)).toBe("5.24K");
  expect(formatMarketCapUsd(1_500_000)).toBe("1.5M");
});

test.each<[number, string]>([
  [901.01, "901.01"],
  [1_000, "1K"],
  [1_000_000, "1M"],
  [1_000_000_000, "1B"],
])("compact market value %i displays %s", (value, expected) => {
  expect(formatMarketCapUsd(value)).toBe(expected);
});

test("formatMarketCapUsd hides missing or invalid market caps", () => {
  expect(formatMarketCapUsd(0)).toBe("");
  expect(formatMarketCapUsd(-5)).toBe("");
  expect(formatMarketCapUsd(Number.NaN)).toBe("");
  expect(formatMarketCapUsd(2_500_000_000)).toBe("2.5B");
  expect(formatMarketCapUsd(12.5)).toBe("12.5");
});

test("formatBuyTokenAmount shows 0 for invalid amounts and compacts real ones", () => {
  expect(formatBuyTokenAmount(0)).toBe("0");
  expect(formatBuyTokenAmount(-1)).toBe("0");
  expect(formatBuyTokenAmount(Number.POSITIVE_INFINITY)).toBe("0");
  expect(formatBuyTokenAmount(1_270_000)).toBe("1.27M");
});

const quietPair: PairStats = {
  priceUsd: 0,
  marketCapUsd: 0,
  priceChangeH24: -0,
  url: null,
  dexId: " meteora-dlmm ",
  quoteSymbol: "SOL",
  pairAddress: "pair-test",
  tokenName: "  <Wrapped>  ",
};

test("labeled fields stay truthful when no SOL valuation or explorer link is available", () => {
  const original = process.env.SOLANA_NETWORK;
  process.env.SOLANA_NETWORK = "http://localhost:8899";
  try {
    const text = formatBuyAlertMessage({
      event: {
        ...event,
        trader: "1234567890",
        signature: "",
        dex: "unknown",
        solAmount: 1.002,
        inputSymbol: " DAI ",
        newHolder: false,
      },
      ticker: "TOK",
      pair: quietPair,
      solPriceUsd: 0,
    });
    expect(text).toContain("<b>💰 BUY - &lt;Wrapped&gt;</b>\n\n1234567890\n");
    expect(text).toContain("Spent: <code>1.002</code> SOL\n");
    expect(text).toContain("DEX: ☄️ Meteora DAI\n");
    expect(text).toContain("24h: 0%");
    expect(text).not.toContain("Price:");
    expect(text).not.toContain("MarketCap:");
    expect(text).not.toContain("<a href=");
  } finally {
    if (original === undefined) Reflect.deleteProperty(process.env, "SOLANA_NETWORK");
    else process.env.SOLANA_NETWORK = original;
  }
});

test.each<[number | null, number | null, string]>([
  [0, 2, "Spent: <code>2</code>"],
  [null, 0, "Spent: Unknown"],
  [Infinity, 3, "Spent: <code>3</code>"],
  [null, Infinity, "Spent: Unknown"],
])("falls back from unavailable SOL %p to input %p", (solAmount, inputAmount, expected) => {
  const text = formatBuyAlertMessage({
    event: { ...event, solAmount, inputAmount, inputSymbol: undefined },
    ticker: "TOK",
    pair: { ...quietPair, tokenName: null },
    solPriceUsd: 15,
  });
  expect(text.split("\n").find((line) => line.startsWith("Spent:"))).toBe(expected);
});

test.each([
  ["a normal price", 0.0625, 100, "Spent: <code>0.0625</code> SOL ($6.25)"],
  ["a missing price", 0.0625, null, "Spent: <code>0.0625</code> SOL"],
  ["an overflowing valuation", 1e308, 2, "Spent: <code>1e+308</code> SOL"],
] as const)("renders the expected SOL cost with %s", (_label, solAmount, solPriceUsd, expected) => {
  const text = formatBuyAlertMessage({
    event: { ...event, solAmount },
    ticker: "TOK",
    pair: null,
    solPriceUsd,
  });
  expect(text.split("\n").find((line) => line.startsWith("Spent:"))).toBe(expected);
});
