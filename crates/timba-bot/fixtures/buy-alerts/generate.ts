/**
 * Writes `buy-alerts.json`: pools, trades and alerts, with what the TypeScript bot makes of them,
 * for `src/handlers/services/buy_alerts/tests.rs`.
 *
 * Run from the repository root: bun crates/timba-bot/fixtures/buy-alerts/generate.ts
 */
import { join } from "node:path";
import { selectSolanaPairs } from "../../../../src/services/buy-alerts/dexscreener";
import { formatBuyAlertMessage } from "../../../../src/services/buy-alerts/formatter";
import { createBuyAlertKeyboard } from "../../../../src/services/buy-alerts/keyboard";
import { parseGeckoPoolTrade } from "../../../../src/services/buy-alerts/pool-trades";
import type { BuyEvent, PairStats } from "../../../../src/services/buy-alerts/types";
import { NetworkDetector } from "../../../../src/utils/network-detector";

NetworkDetector.getCurrentNetwork = () => "mainnet";

const MINT = "TimbaMBiQDFvK4oqNUHSoc4dPp9QmtFh3xKfr9CbFgz";
const OTHER = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL = "So11111111111111111111111111111111111111112";
const TRADER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

const token = (address: string, symbol?: string, name?: string) => ({ address, symbol, name });
const TIMBA = token(MINT, "TIMBA", "Timba");
const pool = (pairAddress: string, fields: object) => ({
  chainId: "solana",
  dexId: "raydium",
  url: `https://dexscreener.com/solana/${pairAddress}`,
  pairAddress,
  baseToken: TIMBA,
  quoteToken: token(SOL, "SOL", "Wrapped SOL"),
  priceUsd: "0.0021",
  ...fields,
});

const answers = [
  [],
  [
    pool("small", { liquidity: { usd: 10 }, marketCap: 2_100_000, priceChange: { h24: -3.456 } }),
    pool("quote", {
      liquidity: { usd: 9_000_000 },
      baseToken: token(OTHER, "USDC", "USD Coin"),
      quoteToken: TIMBA,
      marketCap: 5,
      priceChange: { h24: 1 },
    }),
    pool("big", { liquidity: { usd: "5000.5" }, fdv: "12345", priceChange: { h24: "12.5" } }),
    pool("other-chain", { chainId: "ethereum", liquidity: { usd: 1e9 } }),
    pool("other-tokens", { baseToken: token(OTHER, "USDC"), liquidity: { usd: 1e9 } }),
    pool("no-money", { chainId: "Solana", marketCap: "much", fdv: 7, priceUsd: "?" }),
    pool("no-money-either", {
      url: " ",
      dexId: " ",
      baseToken: token(` ${MINT} `, " TIMBA ", " "),
    }),
    pool("no-symbols", { baseToken: token(MINT), quoteToken: token(SOL), marketCap: 0 }),
  ],
];

const trade = (fields: object) => ({
  tx_hash: "signature",
  tx_from_address: TRADER,
  from_token_amount: "1.2345678",
  to_token_amount: "75000.5",
  from_token_address: SOL,
  to_token_address: MINT,
  ...fields,
});

const trades: Array<[object, string | null, string | null]> = [
  [trade({}), "raydium", "SOL"],
  [trade({}), null, null],
  [
    trade({ tx_hash: " signature ", from_token_amount: 0.05, to_token_amount: 12 }),
    " orca ",
    " WSOL ",
  ],
  [trade({ from_token_address: OTHER }), "meteora", "USDC"],
  [trade({ from_token_address: OTHER }), "meteora", null],
  [trade({ from_token_address: undefined }), "meteora", "USDC"],
  [trade({ from_token_amount: "0" }), "raydium", "SOL"],
  [trade({ from_token_amount: undefined }), "raydium", "SOL"],
  [trade({ from_token_amount: "-1" }), "raydium", "SOL"],
  [trade({ to_token_amount: "0" }), "raydium", "SOL"],
  [trade({ to_token_amount: "many" }), "raydium", "SOL"],
  [trade({ to_token_amount: undefined }), "raydium", "SOL"],
  [trade({ to_token_address: OTHER }), "raydium", "SOL"],
  [trade({ to_token_address: undefined }), "raydium", "SOL"],
  [trade({ tx_hash: " " }), "raydium", "SOL"],
  [trade({ tx_hash: undefined }), "raydium", "SOL"],
  [trade({ tx_from_address: undefined }), "raydium", "SOL"],
];

const buy = (fields: Partial<BuyEvent>): BuyEvent => ({
  signature: "signature",
  mint: MINT,
  trader: TRADER,
  solAmount: 1,
  inputAmount: 1,
  inputSymbol: "SOL",
  tokenAmount: 75_000,
  dex: "unknown",
  dexId: "raydium",
  quoteSymbol: "SOL",
  ...fields,
});
const stats = (fields: Partial<PairStats>): PairStats => ({
  priceUsd: 0.0021,
  marketCapUsd: 2_100_000,
  priceChangeH24: 12.5,
  url: "https://dexscreener.com/solana/pool?a=1&b=2",
  dexId: "raydium",
  quoteSymbol: "SOL",
  pairAddress: "pool",
  tokenName: "Timba <3",
  ...fields,
});
const unknown = { priceUsd: null, marketCapUsd: null, priceChangeH24: null, url: null };
const paidWith = (inputSymbol: string | null, inputAmount: number | null) =>
  buy({ solAmount: null, inputAmount, inputSymbol, quoteSymbol: inputSymbol });

const alerts: Array<[BuyEvent, PairStats | null, number | null, boolean | null]> = [
  [buy({}), stats({}), 150, true],
  [buy({ solAmount: 1.23456789 }), stats({ priceChangeH24: -0.5 }), 151.237, false],
  [buy({ solAmount: 0.00004 }), stats({ priceChangeH24: 0, marketCapUsd: 999 }), null, null],
  [buy({}), null, 0, null],
  [buy({ dexId: null, quoteSymbol: null, inputSymbol: null }), null, null, null],
  [
    buy({ dexId: null, quoteSymbol: null, inputSymbol: null }),
    stats({ dexId: "pumpswap" }),
    1,
    null,
  ],
  [paidWith("USDC", 1_234.5), stats({ marketCapUsd: 1_234 }), 150, null],
  [paidWith("<b>", 1_500_000), stats({ marketCapUsd: 1_000_000_000 }), 150, null],
  [paidWith(null, 0.129), stats({ marketCapUsd: 0, priceUsd: 0 }), 150, null],
  [paidWith("USDC", null), stats({ ...unknown, tokenName: null, quoteSymbol: null }), 150, null],
  [buy({ tokenAmount: 999.999 }), stats({ marketCapUsd: 0.5, priceUsd: 0.000000012 }), 150, null],
  [buy({ tokenAmount: 0.001 }), stats({ marketCapUsd: 1_000 }), 150, null],
  [buy({ tokenAmount: 2_500_000_000 }), stats({ marketCapUsd: 1_000_000 }), 150, null],
  ...[
    "pump",
    "pumpfun",
    "PumpSwap",
    "pump-amm",
    "pump-fun",
    "raydium-clmm",
    "meteora-dlmm",
    "orca",
    "whirlpool",
    "jupiter",
    "Phoenix & co",
  ].map((dexId): [BuyEvent, null, null, null] => [
    buy({ dexId, dex: dexId === "pump-fun" ? "pump" : "unknown" }),
    null,
    null,
    null,
  ]),
];

const buttons: Array<[string, string | undefined]> = [
  ["TIMBA", "timba_bot"],
  ["timba", undefined],
  [" my token ", "timba_bot"],
  [" ", "timba_bot"],
  ["a".repeat(70), "timba_bot"],
];

const fixture = {
  pools: answers.map((pairs) => ({ mint: MINT, pairs, pools: selectSolanaPairs(pairs, MINT) })),
  trades: trades.map(([attributes, dexId, symbol]) => ({
    mint: MINT,
    trade: attributes,
    dexId,
    symbol,
    buy: parseGeckoPoolTrade(MINT, { attributes }, dexId, symbol),
  })),
  alerts: alerts.map(([event, pair, solPriceUsd, newHolder]) => ({
    buy: event,
    pair,
    solPriceUsd,
    newHolder,
    text: formatBuyAlertMessage({
      event: { ...event, newHolder },
      ticker: "TIM&BA",
      pair,
      solPriceUsd,
    }),
  })),
  buttons: buttons.map(([ticker, bot]) => ({
    mint: MINT,
    ticker,
    bot,
    keyboard: createBuyAlertKeyboard(MINT, ticker, bot).inline_keyboard,
  })),
};
await Bun.write(join(import.meta.dir, "buy-alerts.json"), `${JSON.stringify(fixture, null, 2)}\n`);
