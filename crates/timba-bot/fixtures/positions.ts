// Writes positions.json: the cards that the TypeScript bot shows for many histories of swaps.
//
// Run from the repository root: bun crates/timba-bot/fixtures/positions.ts
import {
  buildTokenPositions,
  createDecimalResolver,
  fillsFromSwaps,
  formatPositionsPage,
  POSITIONS_PAGE_SIZE,
  USDC_MINT,
  USDT_MINT,
} from "../../../src/services/positions";
import { WSOL_MINT } from "../../../src/utils/constants";
import type { SwapStatRecord } from "../../../src/utils/transaction-history";

type Coin = { mint: string; ticker: string; decimals: number };

const MONEY: Coin[] = [
  { mint: WSOL_MINT, ticker: "SOL", decimals: 9 },
  { mint: USDC_MINT, ticker: "USDC", decimals: 6 },
  { mint: USDT_MINT, ticker: "USDT", decimals: 6 },
];
const TOKENS: Coin[] = [
  { mint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", ticker: "ETH", decimals: 8 },
  { mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", ticker: "BONK", decimals: 5 },
  { mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", ticker: "JUP", decimals: 6 },
  { mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", ticker: "WIF", decimals: 6 },
  { mint: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", ticker: "ONE", decimals: 0 },
];

// A fixed sequence, so that the file only changes with the code.
let seed = 20_261_222;
const random = (below: number): number => {
  seed = (seed * 48_271) % 2_147_483_647;
  return seed % below;
};
const pick = <T>(values: readonly T[]): T => values[random(values.length)]!;
const amountOf = (coin: Coin): number => 1 + random(5_000 * 10 ** Math.min(coin.decimals, 5));

const randomSwap = (index: number) => {
  const [input, output] = [pick([...MONEY, ...TOKENS]), pick([...MONEY, ...TOKENS, ...TOKENS])];
  return {
    signature: `swap ${index}`,
    input_mint: input.mint,
    output_mint: output.mint,
    input_ticker: input.ticker,
    output_ticker: output.ticker,
    amount_in: String(random(20) === 0 ? 0 : amountOf(input)),
    amount_out: random(20) === 0 ? undefined : String(amountOf(output)),
    timestamp: 1_000 + index,
  };
};

const randomWallet = () => {
  const swaps = Array.from({ length: random(30) }, (_, index) => randomSwap(index));
  const held = [...TOKENS, MONEY[1]!]
    .filter(() => random(8) > 0)
    .map((coin) => ({ ...coin, raw: String(amountOf(coin)) }));
  // The first one is SOL, which has a realistic price: the bot does not believe one near $1.
  const prices = Object.fromEntries(
    [MONEY[0]!, ...TOKENS]
      .map(({ mint }, index) => [
        mint,
        index === 0 ? 20 + random(300) : (1 + random(9_999)) / 10 ** random(8),
      ])
      .filter(() => random(6) > 0),
  );
  const positions = buildTokenPositions({
    fills: fillsFromSwaps(swaps as SwapStatRecord[], createDecimalResolver(TOKENS)),
    holdings: held.map(({ mint, ticker, decimals, raw }) => ({
      mint,
      ticker,
      decimals,
      balance: Number(raw) / 10 ** decimals,
      rawBalance: raw,
    })),
    pricesUsd: prices,
  });
  const pageCount = Math.ceil(positions.length / POSITIONS_PAGE_SIZE);
  const pages = Array.from({ length: pageCount }, (_, page) => {
    const start = page * POSITIONS_PAGE_SIZE;
    const shown = positions.slice(start, start + POSITIONS_PAGE_SIZE);
    return formatPositionsPage(shown, { page, pageCount });
  });
  return { swaps, held, prices, pages };
};

const wallets = Array.from({ length: 30 }, randomWallet).filter(({ pages }) => pages.length > 0);
const lines = wallets.map((wallet) => JSON.stringify(wallet)).join(",\n");
await Bun.write(new URL("positions.json", import.meta.url), `[\n${lines}\n]\n`);
