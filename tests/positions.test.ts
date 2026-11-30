import { expect, spyOn, test } from "bun:test";
import { WALLET_RPC_CACHE_TTL_MS, WSOL_MINT } from "../src/utils/constants";
import {
  USDC_MINT,
  USDT_MINT,
  applyFillsToLots,
  buildTokenPositions,
  clearPositionSnapshot,
  createDecimalResolver,
  fillsFromSwaps,
  formatPositionMessage,
  formatPositionSpent,
  formatPositionsPage,
  loadTokenPositionsForWallet,
  resolveTokenDecimals,
  formatSolSpent,
  formatSignedPercent,
  quoteAmountToSol,
  rawAmountToNumber,
  sortTokenPositions,
  formatUnrealizedScopeLine,
  type TokenPosition,
} from "../src/services/positions";
import type { SwapStatRecord } from "../src/utils/transaction-history";

const TIMBA = "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const UNKNOWN_MINT = "Unk1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const knownDecimals = (extra: Array<{ mint: string; decimals: number }> = []) =>
  createDecimalResolver([{ mint: TIMBA, decimals: 6 }, ...extra]);

const fromSwaps = (swaps: SwapStatRecord[], extra?: Array<{ mint: string; decimals: number }>) =>
  fillsFromSwaps(swaps, knownDecimals(extra));

const card = (overrides: Partial<TokenPosition> = {}): TokenPosition => ({
  mint: TIMBA,
  ticker: "TIMBA",
  balance: 123,
  trackedBalance: 123,
  decimals: 6,
  avgEntrySol: 0.01,
  avgEntryUsd: 0.00000441,
  priceUsd: 0.00000524,
  pnlPercent: 0.184,
  unrealizedUsd: 0.95,
  buyCount: 1,
  sellCount: 0,
  solSpent: 0.42,
  usdcSpent: 0,
  usdtSpent: 0,
  ...overrides,
});

const swap = (overrides: Partial<SwapStatRecord>): SwapStatRecord => ({
  signature: overrides.signature ?? "sig",
  wallet: "wallet-1",
  input_mint: WSOL_MINT,
  output_mint: TIMBA,
  input_ticker: "SOL",
  output_ticker: "TIMBA",
  amount_in: "420000000",
  amount_out: "123000000",
  referral_applied: false,
  timestamp: 1,
  ...overrides,
});

test("rawAmountToNumber converts raw units with decimals", () => {
  expect(rawAmountToNumber("123000000", 6)).toBe(123);
  expect(rawAmountToNumber("420000000", 9)).toBe(0.42);
});

test("fillsFromSwaps maps SOL buys and sells and skips wraps", () => {
  const fills = fromSwaps([
    swap({ signature: "buy", timestamp: 1 }),
    swap({
      signature: "sell",
      input_mint: TIMBA,
      output_mint: WSOL_MINT,
      input_ticker: "TIMBA",
      output_ticker: "SOL",
      amount_in: "23000000",
      amount_out: "80000000",
      timestamp: 2,
    }),
    swap({
      signature: "wrap",
      input_mint: WSOL_MINT,
      output_mint: USDC_MINT,
      input_ticker: "SOL",
      output_ticker: "USDC",
      amount_in: "1000000000",
      amount_out: "100000000",
      timestamp: 3,
    }),
  ]);

  expect(fills).toHaveLength(2);
  expect(fills[0]).toMatchObject({ side: "buy", mint: TIMBA, tokenAmount: 123, quoteAmount: 0.42 });
  expect(fills[1]).toMatchObject({ side: "sell", mint: TIMBA, tokenAmount: 23, quoteAmount: 0.08 });
});

test("buildTokenPositions uses weighted average entry after a partial sell", () => {
  const fills = fromSwaps([
    swap({ signature: "buy-1", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
    swap({
      signature: "sell-1",
      input_mint: TIMBA,
      output_mint: WSOL_MINT,
      input_ticker: "TIMBA",
      output_ticker: "SOL",
      amount_in: "40000000",
      amount_out: "500000000",
      timestamp: 2,
    }),
  ]);

  const [position] = buildTokenPositions({
    fills,
    holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 60, decimals: 6 }],
    pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1.2 },
  });

  expect(position?.avgEntrySol).toBeCloseTo(0.01, 8);
  expect(position?.avgEntryUsd).toBeCloseTo(1, 8);
  expect(position?.pnlPercent).toBeCloseTo(0.2, 8);
  expect(position?.unrealizedUsd).toBeCloseTo(12, 8);
  expect(position?.buyCount).toBe(1);
  expect(position?.sellCount).toBe(1);
});

test("resolveTokenDecimals uses MAGAIBA's on-chain 8 decimals, not the 6-decimal default", () => {
  const magaiba = "A6rSPi9JmJgVkW6BatsA6MjFYLseizPM2Fnt92coFjf4";
  expect(resolveTokenDecimals(magaiba, "MAGAIBA")).toBe(8);
  expect(createDecimalResolver([{ mint: magaiba, decimals: 8 }])(magaiba, "MAGAIBA")).toBe(8);
});

test("resolveTokenDecimals does not invent 6 decimals for an unknown mint", () => {
  expect(resolveTokenDecimals(UNKNOWN_MINT, "NOPE")).toBeNull();
  expect(fromSwaps([swap({ output_mint: UNKNOWN_MINT, output_ticker: "NOPE" })])).toEqual([]);
  expect(fillsFromSwaps([swap({ output_mint: UNKNOWN_MINT, output_ticker: "NOPE" })])).toEqual([]);
});

test("position metadata accepts the whole-number endpoints and skips invalid scales", () => {
  const resolve = createDecimalResolver([
    { mint: "zero", decimals: 0 },
    { token_mint: "maximum", decimals: 18 },
    { mint: "negative", decimals: -1 },
    { mint: "fractional", decimals: 5.5 },
    { mint: "too-large", decimals: 19 },
    { mint: "infinite", decimals: Infinity },
  ]);
  expect(resolve("zero", "NOPE")).toBe(0);
  expect(resolve("maximum", "NOPE")).toBe(18);
  for (const invalid of ["negative", "fractional", "too-large", "infinite"]) {
    expect(resolve(invalid, "NOPE")).toBeNull();
  }
});

test("buildTokenPositions does not treat a small bot buy as the cost of a larger bag", () => {
  const magaiba = "A6rSPi9JmJgVkW6BatsA6MjFYLseizPM2Fnt92coFjf4";
  const fills = fillsFromSwaps(
    [
      {
        signature: "tiny-buy",
        wallet: "wallet-1",
        input_mint: WSOL_MINT,
        output_mint: magaiba,
        input_ticker: "SOL",
        output_ticker: "MAGAIBA",
        amount_in: "5000000",
        amount_out: "325953344985",
        referral_applied: false,
        timestamp: 1,
      },
    ],
    createDecimalResolver([{ mint: magaiba, decimals: 8 }]),
  );

  const [position] = buildTokenPositions({
    fills,
    holdings: [{ mint: magaiba, ticker: "MAGAIBA", balance: 4259.53344985, decimals: 8 }],
    pricesUsd: { [WSOL_MINT]: 103, [magaiba]: 0.000155 },
  });

  expect(fills[0]?.tokenAmount).toBeCloseTo(3259.53344985, 6);
  expect(position?.avgEntryUsd).toBeCloseTo(0.000158, 6);
  expect(position?.pnlPercent).toBeGreaterThan(-0.05);
  expect(position?.pnlPercent).toBeLessThan(0.05);
  expect(position?.trackedBalance).toBeCloseTo(3259.53344985, 4);
  expect(position?.unrealizedUsd).toBeLessThan(0.05);
});

test("an 8-decimal fill parsed as 6 decimals would fake a 100x PNL", () => {
  const magaiba = "A6rSPi9JmJgVkW6BatsA6MjFYLseizPM2Fnt92coFjf4";
  const rawOut = "325953344985";
  const wrongFills = fillsFromSwaps(
    [
      {
        signature: "tiny-buy",
        wallet: "wallet-1",
        input_mint: WSOL_MINT,
        output_mint: magaiba,
        input_ticker: "SOL",
        output_ticker: "MAGAIBA",
        amount_in: "5000000",
        amount_out: rawOut,
        referral_applied: false,
        timestamp: 1,
      },
    ],
    (mint, ticker) =>
      mint === magaiba || ticker === "MAGAIBA" ? 6 : resolveTokenDecimals(mint, ticker),
  );
  const [wrong] = buildTokenPositions({
    fills: wrongFills,
    holdings: [{ mint: magaiba, ticker: "MAGAIBA", balance: 4259.53344985, decimals: 8 }],
    pricesUsd: { [WSOL_MINT]: 103, [magaiba]: 0.000155 },
  });

  expect(wrongFills[0]?.tokenAmount).toBeCloseTo(325953.344985, 4);
  expect(wrong?.avgEntryUsd).toBeCloseTo(0.00000158, 8);
  expect(wrong?.pnlPercent).toBeGreaterThan(90);
});

test("buildTokenPositions skips tokens without bot buys", () => {
  expect(
    buildTokenPositions({
      fills: [],
      holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 60, decimals: 6 }],
      pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1.2 },
    }),
  ).toEqual([]);
});

test("buildTokenPositions aggregates multiple accounts for the same mint", () => {
  const fills = fromSwaps([
    swap({ signature: "buy", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
  ]);

  const positions = buildTokenPositions({
    fills,
    holdings: [
      { mint: TIMBA, ticker: "TIMBA", balance: 60, decimals: 6, rawBalance: "60000000" },
      { mint: TIMBA, ticker: "TIMBA", balance: 40, decimals: 6, rawBalance: "40000000" },
    ],
    pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1.2 },
  });

  expect(positions).toHaveLength(1);
  expect(positions[0]).toMatchObject({
    balance: 100,
    rawBalance: "100000000",
    trackedBalance: 100,
    solSpent: 1,
  });
  expect(positions[0]?.unrealizedUsd).toBeCloseTo(20, 8);
});

test("buildTokenPositions does not confuse an SPL token symbol with native SOL", () => {
  const fills = fromSwaps([
    swap({ signature: "buy", output_ticker: "SOL", amount_out: "100000000", timestamp: 1 }),
  ]);

  const positions = buildTokenPositions({
    fills,
    holdings: [{ mint: TIMBA, ticker: "SOL", balance: 100, decimals: 6 }],
    pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1.2 },
  });

  expect(positions).toHaveLength(1);
  expect(positions[0]?.mint).toBe(TIMBA);
});

test("a full sell closes the position", () => {
  const fills = fromSwaps([
    swap({ signature: "buy", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
    swap({
      signature: "sell",
      input_mint: TIMBA,
      output_mint: WSOL_MINT,
      input_ticker: "TIMBA",
      output_ticker: "SOL",
      amount_in: "100000000",
      amount_out: "900000000",
      timestamp: 2,
    }),
  ]);

  expect(
    buildTokenPositions({
      fills,
      holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 0.000001, decimals: 6 }],
      pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1.2 },
    }),
  ).toEqual([]);
});

test("a full sell then rebuy starts a new average entry", () => {
  const fills = fromSwaps([
    swap({ signature: "buy-1", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
    swap({
      signature: "sell-all",
      input_mint: TIMBA,
      output_mint: WSOL_MINT,
      input_ticker: "TIMBA",
      output_ticker: "SOL",
      amount_in: "100000000",
      amount_out: "500000000",
      timestamp: 2,
    }),
    swap({ signature: "buy-2", amount_in: "2000000000", amount_out: "50000000", timestamp: 3 }),
  ]);

  const [position] = buildTokenPositions({
    fills,
    holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 50, decimals: 6 }],
    pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 5 },
  });

  expect(position?.avgEntrySol).toBeCloseTo(0.04, 8);
  expect(position?.avgEntryUsd).toBeCloseTo(4, 8);
  expect(position?.buyCount).toBe(2);
  expect(position?.sellCount).toBe(1);
  expect(position?.solSpent).toBeCloseTo(2, 8);
});

test("two buys then a sell keep a weighted average entry", () => {
  const fills = fromSwaps([
    swap({ signature: "buy-1", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
    swap({ signature: "buy-2", amount_in: "3000000000", amount_out: "100000000", timestamp: 2 }),
    swap({
      signature: "sell-1",
      input_mint: TIMBA,
      output_mint: WSOL_MINT,
      input_ticker: "TIMBA",
      output_ticker: "SOL",
      amount_in: "50000000",
      amount_out: "800000000",
      timestamp: 3,
    }),
  ]);

  const [position] = buildTokenPositions({
    fills,
    holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 150, decimals: 6 }],
    pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 2.5 },
  });

  expect(position?.avgEntrySol).toBeCloseTo(0.02, 8);
  expect(position?.avgEntryUsd).toBeCloseTo(2, 8);
  expect(position?.trackedBalance).toBeCloseTo(150, 8);
  expect(position?.buyCount).toBe(2);
  expect(position?.sellCount).toBe(1);
});

test("a USDC buy keeps a USD average entry", () => {
  const fills = fromSwaps([
    swap({
      signature: "usdc-buy",
      input_mint: USDC_MINT,
      output_mint: TIMBA,
      input_ticker: "USDC",
      output_ticker: "TIMBA",
      amount_in: "50000000",
      amount_out: "100000000",
      timestamp: 1,
    }),
  ]);

  const [position] = buildTokenPositions({
    fills,
    holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 100, decimals: 6 }],
    pricesUsd: { [WSOL_MINT]: 200, [TIMBA]: 0.6 },
  });

  expect(position?.avgEntryUsd).toBeCloseTo(0.5, 8);
  expect(position?.avgEntrySol).toBeNull();
  expect(position?.solSpent).toBe(0);
  expect(position?.usdcSpent).toBeCloseTo(50, 8);
  expect(position?.pnlPercent).toBeCloseTo(0.2, 8);
  expect(formatPositionMessage(position!)).toContain("Spent: 50 USDC, 1 buy");
  expect(formatPositionMessage(position!)).not.toContain("SOL");
});

test("fillsFromSwaps turns token-to-token rotations into a linked sell and buy", () => {
  const fills = fromSwaps(
    [
      swap({ signature: "buy", timestamp: 1 }),
      swap({
        signature: "rotate",
        input_mint: TIMBA,
        output_mint: BONK,
        input_ticker: "TIMBA",
        output_ticker: "BONK",
        amount_in: "50000000",
        amount_out: "800000000",
        timestamp: 2,
      }),
    ],
    [{ mint: BONK, decimals: 6 }],
  );

  expect(fills).toHaveLength(3);
  expect(fills[0]).toMatchObject({ side: "buy", mint: TIMBA, source: "cash" });
  expect(fills[1]).toMatchObject({
    side: "sell",
    mint: TIMBA,
    source: "rotate",
    groupId: "rotate",
    tokenAmount: 50,
  });
  expect(fills[2]).toMatchObject({
    side: "buy",
    mint: BONK,
    source: "rotate",
    groupId: "rotate",
    tokenAmount: 800,
  });
});

test("a token-to-token rotate moves remaining cost basis into the new mint", () => {
  const fills = fromSwaps(
    [
      swap({ signature: "buy", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
      swap({
        signature: "rotate",
        input_mint: TIMBA,
        output_mint: BONK,
        input_ticker: "TIMBA",
        output_ticker: "BONK",
        amount_in: "40000000",
        amount_out: "800000000",
        timestamp: 2,
      }),
    ],
    [{ mint: BONK, decimals: 6 }],
  );

  const positions = buildTokenPositions({
    fills,
    holdings: [
      { mint: TIMBA, ticker: "TIMBA", balance: 60, decimals: 6 },
      { mint: BONK, ticker: "BONK", balance: 800, decimals: 6 },
    ],
    pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1.2, [BONK]: 0.06 },
  });

  const timba = positions.find((position) => position.ticker === "TIMBA");
  const bonkPos = positions.find((position) => position.ticker === "BONK");

  expect(timba?.trackedBalance).toBeCloseTo(60, 8);
  expect(timba?.avgEntrySol).toBeCloseTo(0.01, 8);
  expect(timba?.solSpent).toBeCloseTo(0.6, 8);
  expect(timba?.buyCount).toBe(1);
  expect(timba?.sellCount).toBe(1);

  expect(bonkPos?.trackedBalance).toBeCloseTo(800, 8);
  expect(bonkPos?.avgEntrySol).toBeCloseTo(0.0005, 8);
  expect(bonkPos?.solSpent).toBeCloseTo(0.4, 8);
  expect(bonkPos?.buyCount).toBe(0);
  expect(bonkPos?.unrealizedUsd).toBeCloseTo(8, 8);
  expect(formatPositionMessage(bonkPos!)).toContain("Spent: 0.4 SOL");
  expect(formatPositionMessage(bonkPos!)).not.toContain("buy");
});

test("rotating a token with no bot lot does not invent a BONK entry", () => {
  const fills = fromSwaps(
    [
      swap({
        signature: "rotate",
        input_mint: TIMBA,
        output_mint: BONK,
        input_ticker: "TIMBA",
        output_ticker: "BONK",
        amount_in: "40000000",
        amount_out: "800000000",
        timestamp: 1,
      }),
    ],
    [{ mint: BONK, decimals: 6 }],
  );

  expect(
    buildTokenPositions({
      fills,
      holdings: [
        { mint: TIMBA, ticker: "TIMBA", balance: 10, decimals: 6 },
        { mint: BONK, ticker: "BONK", balance: 800, decimals: 6 },
      ],
      pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1.2, [BONK]: 0.06 },
    }),
  ).toEqual([]);
});

test("rotating the whole lot closes TIMBA and opens BONK with the same basis", () => {
  const fills = fromSwaps(
    [
      swap({ signature: "buy", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
      swap({
        signature: "rotate-all",
        input_mint: TIMBA,
        output_mint: BONK,
        input_ticker: "TIMBA",
        output_ticker: "BONK",
        amount_in: "100000000",
        amount_out: "2000000000",
        timestamp: 2,
      }),
    ],
    [{ mint: BONK, decimals: 6 }],
  );

  const positions = buildTokenPositions({
    fills,
    holdings: [
      { mint: TIMBA, ticker: "TIMBA", balance: 0.0001, decimals: 6 },
      { mint: BONK, ticker: "BONK", balance: 2000, decimals: 6 },
    ],
    pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1.2, [BONK]: 0.05 },
  });

  expect(positions.map((position) => position.ticker)).toEqual(["BONK"]);
  expect(positions[0]?.solSpent).toBeCloseTo(1, 8);
  expect(positions[0]?.avgEntrySol).toBeCloseTo(0.0005, 8);
});

test("an external sell leaves books above the on-chain bag", () => {
  const fills = fromSwaps([
    swap({ signature: "buy", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
  ]);

  const [position] = buildTokenPositions({
    fills,
    holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 40, decimals: 6 }],
    pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1.2 },
  });

  expect(position?.trackedBalance).toBeCloseTo(100, 8);
  expect(position?.balance).toBeCloseTo(40, 8);
  expect(position?.avgEntryUsd).toBeCloseTo(1, 8);
  expect(position?.unrealizedUsd).toBeCloseTo(8, 8);
  expect(position?.solSpent).toBeCloseTo(1, 8);
  expect(formatPositionMessage(position!)).not.toContain("on ");
  expect(formatPositionMessage(position!)).not.toContain("left");
  expect(formatPositionMessage(position!)).toContain("Balance: <code>40</code>");
});

test("selling the whole bag outside the bot closes the card", () => {
  const fills = fromSwaps([
    swap({ signature: "buy", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
  ]);

  expect(
    buildTokenPositions({
      fills,
      holdings: [],
      pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1.2 },
    }),
  ).toEqual([]);
  expect(
    buildTokenPositions({
      fills,
      holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 0, decimals: 6 }],
      pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1.2 },
    }),
  ).toEqual([]);
});

test("a sell to USDC reduces the lot the same way as a sell to SOL", () => {
  const fills = fromSwaps([
    swap({ signature: "buy", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
    swap({
      signature: "sell-usdc",
      input_mint: TIMBA,
      output_mint: USDC_MINT,
      input_ticker: "TIMBA",
      output_ticker: "USDC",
      amount_in: "40000000",
      amount_out: "50000000",
      timestamp: 2,
    }),
  ]);

  const [position] = buildTokenPositions({
    fills,
    holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 60, decimals: 6 }],
    pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1.2 },
  });

  expect(position?.trackedBalance).toBeCloseTo(60, 8);
  expect(position?.avgEntrySol).toBeCloseTo(0.01, 8);
  expect(position?.solSpent).toBeCloseTo(0.6, 8);
});

test("a USDT buy is treated like a USDC buy", () => {
  const fills = fromSwaps([
    swap({
      signature: "usdt-buy",
      input_mint: USDT_MINT,
      output_mint: TIMBA,
      input_ticker: "USDT",
      output_ticker: "TIMBA",
      amount_in: "50000000",
      amount_out: "100000000",
      timestamp: 1,
    }),
  ]);

  const [position] = buildTokenPositions({
    fills,
    holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 100, decimals: 6 }],
    pricesUsd: { [WSOL_MINT]: 200, [TIMBA]: 0.6 },
  });

  expect(position?.avgEntryUsd).toBeCloseTo(0.5, 8);
  expect(position?.avgEntrySol).toBeNull();
  expect(position?.solSpent).toBe(0);
  expect(position?.usdtSpent).toBeCloseTo(50, 8);
  expect(formatPositionMessage(position!)).toContain("Spent: 50 USDT, 1 buy");
});

test("mixed SOL and USDC buys share one weighted USD average", () => {
  const fills = fromSwaps([
    swap({ signature: "sol-buy", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
    swap({
      signature: "usdc-buy",
      input_mint: USDC_MINT,
      output_mint: TIMBA,
      input_ticker: "USDC",
      output_ticker: "TIMBA",
      amount_in: "50000000",
      amount_out: "50000000",
      timestamp: 2,
    }),
  ]);

  const [position] = buildTokenPositions({
    fills,
    holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 150, decimals: 6 }],
    pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1 },
  });

  expect(position?.trackedBalance).toBeCloseTo(150, 8);
  expect(position?.avgEntryUsd).toBeCloseTo(1, 8);
  expect(position?.avgEntrySol).toBeCloseTo(1 / 150, 8);
  expect(position?.solSpent).toBeCloseTo(1, 8);
  expect(position?.usdcSpent).toBeCloseTo(50, 8);
  expect(position?.buyCount).toBe(2);
  expect(formatPositionMessage(position!)).toContain("Spent: 1 SOL + 50 USDC, 2 buys");
});

test("mixed-cost positions wait for the SOL quote instead of reporting a partial cost basis", async () => {
  const address = "mixed-cost-quote-outage";
  const requests: string[][] = [];
  const loader = {
    walletAddress: address,
    getHoldings: async () => [{ mint: TIMBA, ticker: "TIMBA", balance: 150, decimals: 6 }],
    getSwaps: () => [
      swap({
        signature: "sol-buy",
        amount_in: "1000000000",
        amount_out: "100000000",
        timestamp: 1,
      }),
      swap({
        signature: "usdc-buy",
        input_mint: USDC_MINT,
        input_ticker: "USDC",
        amount_in: "50000000",
        amount_out: "50000000",
        timestamp: 2,
      }),
    ],
    fetchPricesUSD: async (mints: string[]): Promise<Record<string, number>> => {
      requests.push(mints);
      return requests.length === 1 ? { [TIMBA]: 2 } : { [WSOL_MINT]: 100 };
    },
  };

  try {
    const [incomplete] = await loadTokenPositionsForWallet(loader);
    expect(incomplete).toMatchObject({
      avgEntryUsd: null,
      pnlPercent: null,
      unrealizedUsd: null,
      priceUsd: 2,
      solSpent: 1,
      usdcSpent: 50,
    });
    const incompleteCard = incomplete && formatPositionMessage(incomplete);
    expect(incompleteCard).toContain("Avg entry: -");
    expect(incompleteCard).toContain("Unrealized: -");

    const [complete] = await loadTokenPositionsForWallet(loader);
    expect(complete).toMatchObject({ avgEntryUsd: 1, pnlPercent: 1, unrealizedUsd: 150 });
    expect(requests).toEqual([[WSOL_MINT, TIMBA], [WSOL_MINT]]);
  } finally {
    clearPositionSnapshot(address);
  }
});

test("a stablecoin-only position has a complete USD cost basis without a SOL quote", () => {
  const [position] = buildTokenPositions({
    fills: fromSwaps([
      swap({
        input_mint: USDC_MINT,
        input_ticker: "USDC",
        amount_in: "50000000",
        amount_out: "50000000",
      }),
    ]),
    holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 50, decimals: 6 }],
    pricesUsd: { [TIMBA]: 2 },
  });
  expect(position).toMatchObject({ avgEntryUsd: 1, pnlPercent: 1, unrealizedUsd: 50 });
});

test("selling more than the tracked lot just closes the books", () => {
  const fills = fromSwaps([
    swap({ signature: "buy", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
    swap({
      signature: "oversell",
      input_mint: TIMBA,
      output_mint: WSOL_MINT,
      input_ticker: "TIMBA",
      output_ticker: "SOL",
      amount_in: "150000000",
      amount_out: "2000000000",
      timestamp: 2,
    }),
  ]);

  expect(
    buildTokenPositions({
      fills,
      holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 10, decimals: 6 }],
      pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1.2 },
    }),
  ).toEqual([]);
});

test("fillsFromSwaps applies later buys even if the row arrives first", () => {
  const fills = fromSwaps([
    swap({
      signature: "sell",
      input_mint: TIMBA,
      output_mint: WSOL_MINT,
      input_ticker: "TIMBA",
      output_ticker: "SOL",
      amount_in: "40000000",
      amount_out: "500000000",
      timestamp: 2,
    }),
    swap({ signature: "buy", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
  ]);

  expect(fills[0]?.side).toBe("buy");
  expect(fills[1]?.side).toBe("sell");

  const [position] = buildTokenPositions({
    fills,
    holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 60, decimals: 6 }],
    pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1.2 },
  });
  expect(position?.avgEntrySol).toBeCloseTo(0.01, 8);
  expect(position?.trackedBalance).toBeCloseTo(60, 8);
});

test("quote holdings and SOL are never positions", () => {
  const fills = fromSwaps([
    swap({ signature: "buy", timestamp: 1 }),
    swap({
      signature: "usdc-in",
      input_mint: WSOL_MINT,
      output_mint: USDC_MINT,
      input_ticker: "SOL",
      output_ticker: "USDC",
      amount_in: "1000000000",
      amount_out: "100000000",
      timestamp: 2,
    }),
  ]);

  expect(
    buildTokenPositions({
      fills,
      holdings: [
        { mint: TIMBA, ticker: "TIMBA", balance: 123, decimals: 6 },
        { mint: USDC_MINT, ticker: "USDC", balance: 100, decimals: 6 },
        { mint: WSOL_MINT, ticker: "WSOL", balance: 2, decimals: 9 },
        {
          mint: "So11111111111111111111111111111111111111112",
          ticker: "SOL",
          balance: 1,
          decimals: 9,
        },
      ],
      pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 1, [USDC_MINT]: 1 },
    }).map((position) => position.ticker),
  ).toEqual(["TIMBA"]);
});

test("fillsFromSwaps skips zero amounts and same-mint rows", () => {
  expect(
    fromSwaps([
      swap({ signature: "zero", amount_out: "0" }),
      swap({ signature: "same", input_mint: TIMBA, output_mint: TIMBA, output_ticker: "TIMBA" }),
    ]),
  ).toEqual([]);
});

test("buildTokenPositions leaves PNL blank when the token has no price", () => {
  const fills = fromSwaps([
    swap({ signature: "buy", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
  ]);

  const [position] = buildTokenPositions({
    fills,
    holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 100, decimals: 6 }],
    pricesUsd: { [WSOL_MINT]: 100 },
  });

  expect(position?.avgEntryUsd).toBeCloseTo(1, 8);
  expect(position?.priceUsd).toBeNull();
  expect(position?.pnlPercent).toBeNull();
  expect(position?.unrealizedUsd).toBeNull();
  expect(formatPositionMessage(position!)).toContain("Unrealized: -");
});

test("sortTokenPositions puts the largest USD bag first", () => {
  const small = card({
    mint: "small",
    ticker: "SMALL",
    balance: 10,
    trackedBalance: 10,
    avgEntryUsd: 1,
    priceUsd: 1,
    pnlPercent: 0.5,
    unrealizedUsd: 5,
    solSpent: 0.1,
  });
  const large = { ...small, mint: "large", ticker: "LARGE", balance: 100, unrealizedUsd: 50 };

  expect(sortTokenPositions([small, large]).map((position) => position.ticker)).toEqual([
    "LARGE",
    "SMALL",
  ]);

  const red = { ...small, mint: "red", ticker: "RED", pnlPercent: -0.8 };
  const green = { ...small, mint: "green", ticker: "GRN", pnlPercent: 0.2 };
  expect(sortTokenPositions([green, red]).map((position) => position.ticker)).toEqual([
    "RED",
    "GRN",
  ]);
});

test("quoteAmountToSol only counts native SOL", () => {
  expect(quoteAmountToSol(USDC_MINT, 50)).toBe(0);
  expect(quoteAmountToSol(USDT_MINT, 50)).toBe(0);
  expect(quoteAmountToSol(WSOL_MINT, 0.42)).toBeCloseTo(0.42, 8);
});

test.each([0, -0, -1, Number.MIN_VALUE * -1, Infinity, -Infinity, NaN])(
  "ignores invalid or empty SOL cost %p",
  (amount) => {
    expect(quoteAmountToSol(WSOL_MINT, amount)).toBe(0);
  },
);

test("format helpers match the wallet PNL style", () => {
  expect(formatSignedPercent(0.184)).toBe("+18.4%");
  expect(formatSignedPercent(-0.0646)).toBe("-6.46%");
  expect(formatSignedPercent(0)).toBe("0%");
  expect(formatSolSpent(0.42)).toBe("0.42 SOL");
  expect(formatPositionSpent({ solSpent: 0.2, usdcSpent: 10 })).toBe("0.2 SOL + 10 USDC");
  expect(formatPositionSpent({ usdcSpent: 12 })).toBe("12 USDC");
  expect(formatPositionSpent({ usdcSpent: 1.23e30 })).toBe("1.23e+30 USDC");
  expect(formatPositionSpent({})).toBe("-");
});

test("formatPositionMessage includes avg entry and unrealized PNL", () => {
  const text = formatPositionMessage(card());

  expect(text).toContain("📊 TIMBA");
  expect(text).not.toContain("1/2");
  expect(text).toContain(`<a href="https://dexscreener.com/solana/${TIMBA}">📈</a>`);
  expect(text).toContain(TIMBA);
  expect(text).toContain("Mark: $0.00000524");
  expect(text).not.toContain("Price:");
  expect(text).toContain("Avg entry: $0.00000441");
  expect(text).toContain("Unrealized: +18.4% (+$0.95) 🟢");
  expect(text).toContain("Spent: 0.42 SOL, 1 buy");
});

test("formatPositionMessage escapes an on-chain token symbol", () => {
  const text = formatPositionMessage(card({ ticker: "<b>T&I" }));

  expect(text).toContain("📊 &lt;b&gt;T&amp;I");
  expect(text).not.toContain("📊 <b>T&I");
});

test("formatPositionMessage scopes Unrealized when the bag is larger than the swap fill", () => {
  const text = formatPositionMessage(
    card({
      balance: 200,
      trackedBalance: 80,
      avgEntryUsd: 1,
      priceUsd: 1.2,
      pnlPercent: 0.2,
      unrealizedUsd: 16,
      solSpent: 0.8,
    }),
  );

  expect(text).toContain("on 80 ($96)");
  expect(text).toContain("Balance: <code>200</code> ($240)");
  expect(text).not.toContain("Bought here:");
  expect(text).not.toContain("Bot lot:");
  expect(text).not.toContain("Tracked:");
});

test("formatPositionMessage omits the scope line when the on-chain bag is smaller than the books", () => {
  const text = formatPositionMessage(
    card({
      balance: 40,
      trackedBalance: 100,
      avgEntryUsd: 1,
      priceUsd: 1.2,
      pnlPercent: -0.1,
      unrealizedUsd: -8,
      solSpent: 1,
    }),
  );

  expect(text).not.toContain("on ");
  expect(text).not.toContain("left");
  expect(text).toContain("Balance: <code>40</code>");
  expect(text).toContain("Unrealized: -10% (-$8) 🟥");
});

test("formatPositionMessage scopes Unrealized to the swap piece of a transferred bag", () => {
  const text = formatPositionMessage(
    card({
      balance: 16350307.619063,
      trackedBalance: 194012.995423,
      decimals: 6,
      rawBalance: "16350307619063",
      avgEntryUsd: 0.00000544,
      priceUsd: 0.00000551,
      pnlPercent: 0.0134,
      unrealizedUsd: 0.01,
      solSpent: 0,
      usdcSpent: 1.055,
    }),
  );

  expect(text).toContain("Balance: <code>16350307.619063</code> ($90.09)");
  expect(text).toContain("on 194012.995423 ($1.07)");
  expect(text).toContain("Unrealized: +1.34% (+$0.01) 🟢");
  expect(text).toContain("Spent: 1.055 USDC, 1 buy");
  expect(text).not.toContain("Bought here:");
  expect(text).not.toContain("Received");
});

test("formatPositionMessage copies the exact on-chain bag", () => {
  const magaiba = "A6rSPi9JmJgVkW6BatsA6MjFYLseizPM2Fnt92coFjf4";
  const text = formatPositionMessage(
    card({
      mint: magaiba,
      ticker: "MAGAIBA",
      balance: 3703.33795378,
      trackedBalance: 3259.53344985,
      decimals: 8,
      rawBalance: "370333795378",
      avgEntryUsd: 0.000158,
      priceUsd: 0.000155,
      pnlPercent: -0.019,
      unrealizedUsd: -0.01,
      solSpent: 0.005,
    }),
  );

  expect(text).toContain("Balance: <code>3703.33795378</code>");
  expect(text).not.toContain("3,703");
  expect(text).toContain("on 3259.53344985 ($0.51)");
});

test("formatPositionsPage lists cards and only paginates after three positions", () => {
  const onePage = formatPositionsPage(
    [card({ ticker: "AAA" }), card({ ticker: "BBB" }), card({ ticker: "CCC" })],
    { page: 0, pageCount: 1 },
  );
  expect(onePage).toContain("AAA");
  expect(onePage).toContain("BBB");
  expect(onePage).toContain("CCC");
  expect(onePage).not.toContain("Positions (");

  const paged = formatPositionsPage([card({ ticker: "DDD" })], { page: 1, pageCount: 2 });
  expect(paged).toContain("📊 Positions (2/2)");
  expect(paged).toContain("DDD");
});

test("loadTokenPositionsForWallet reuses fills and prices across /start and Positions", async () => {
  clearPositionSnapshot();
  let priceCalls = 0;
  const swaps = [
    swap({ signature: "buy", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
  ];
  const holdings = [
    { mint: TIMBA, ticker: "TIMBA", balance: 100, decimals: 6, rawBalance: "100000000" },
  ];
  const loader = {
    walletAddress: "wallet-cache-1",
    getHoldings: async () => holdings,
    getSwaps: () => swaps,
    fetchPricesUSD: async (mints: string[]) => {
      priceCalls += 1;
      expect(mints).toContain(WSOL_MINT);
      return { [WSOL_MINT]: 100, [TIMBA]: 1.2 };
    },
    knownTokens: [{ mint: TIMBA, decimals: 6 }],
  };

  const first = await loadTokenPositionsForWallet(loader);
  const second = await loadTokenPositionsForWallet(loader);
  expect(priceCalls).toBe(1);
  expect(second).toEqual(first);
  expect(first[0]?.solSpent).toBeCloseTo(1, 8);

  clearPositionSnapshot("wallet-cache-1");
  const third = await loadTokenPositionsForWallet(loader);
  expect(priceCalls).toBe(2);
  expect(third[0]?.ticker).toBe("TIMBA");
  clearPositionSnapshot();
});

test.each([
  [19_999, 1, 2],
  [20_000, 2, 3],
] as const)(
  "uses the expected price at the %i ms wallet cache boundary",
  async (age, calls, mark) => {
    const address = `position-cache-boundary-${age}`;
    const start = 1_730_000_000_000;
    const clock = spyOn(Date, "now").mockReturnValue(start);
    const requested: string[][] = [];
    const loader = {
      walletAddress: address,
      getHoldings: async () => [{ mint: TIMBA, ticker: "TIMBA", balance: 100, decimals: 6 }],
      getSwaps: () => [swap({ amount_in: "1000000000", amount_out: "100000000" })],
      fetchPricesUSD: async (mints: string[]) => {
        requested.push(mints);
        return { [WSOL_MINT]: 100, [TIMBA]: 1 + requested.length };
      },
    };
    try {
      expect((await loadTokenPositionsForWallet(loader))[0]?.priceUsd).toBe(2);
      clock.mockReturnValue(start + age);
      const [position] = await loadTokenPositionsForWallet(loader);
      expect(position?.priceUsd).toBe(mark);
      expect(requested).toEqual(Array.from({ length: calls }, () => [WSOL_MINT, TIMBA]));
    } finally {
      clock.mockRestore();
      clearPositionSnapshot(address);
    }
  },
);

test("loadTokenPositionsForWallet skips price requests when no swaps are tracked", async () => {
  clearPositionSnapshot();
  let priceCalls = 0;
  const positions = await loadTokenPositionsForWallet({
    walletAddress: "wallet-no-tracked-lots",
    getHoldings: async () =>
      Array.from({ length: 60 }, (_, index) => ({
        mint: `dust-${index}`,
        ticker: `D${index}`,
        balance: 1,
        decimals: 6,
      })),
    getSwaps: () => [],
    fetchPricesUSD: async () => {
      priceCalls += 1;
      return {};
    },
  });

  expect(positions).toEqual([]);
  expect(priceCalls).toBe(0);
  clearPositionSnapshot();
});

test("loadTokenPositionsForWallet prices only tracked lots in a dust-heavy wallet", async () => {
  clearPositionSnapshot();
  const requested: string[][] = [];
  const positions = await loadTokenPositionsForWallet({
    walletAddress: "wallet-tracked-lot-with-dust",
    getHoldings: async () => [
      { mint: TIMBA, ticker: "TIMBA", balance: 100, decimals: 6 },
      ...Array.from({ length: 60 }, (_, index) => ({
        mint: `dust-${index}`,
        ticker: `D${index}`,
        balance: 1,
        decimals: 6,
      })),
    ],
    getSwaps: () => [swap({ signature: "buy", amount_in: "1000000000", amount_out: "100000000" })],
    fetchPricesUSD: async (mints) => {
      requested.push(mints);
      return { [WSOL_MINT]: 100, [TIMBA]: 1.2 };
    },
    knownTokens: [{ mint: TIMBA, decimals: 6 }],
  });

  expect(requested).toEqual([[WSOL_MINT, TIMBA]]);
  expect(positions.map((position) => position.mint)).toEqual([TIMBA]);
  clearPositionSnapshot();
});

test("loadTokenPositionsForWallet retries a mint after a failed price fetch", async () => {
  clearPositionSnapshot();
  const swaps = [
    swap({ signature: "buy", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
  ];
  const holdings = [
    { mint: TIMBA, ticker: "TIMBA", balance: 100, decimals: 6, rawBalance: "100000000" },
  ];
  const fetches: string[][] = [];
  const loader = {
    walletAddress: "wallet-price-retry",
    getHoldings: async () => holdings,
    getSwaps: () => swaps,
    fetchPricesUSD: async (mints: string[]): Promise<Record<string, number>> => {
      fetches.push([...mints]);
      if (fetches.length === 1) {
        return { [WSOL_MINT]: 100 };
      }
      return { [WSOL_MINT]: 100, [TIMBA]: 1.2 };
    },
    knownTokens: [{ mint: TIMBA, decimals: 6 }],
  };

  const first = await loadTokenPositionsForWallet(loader);
  expect(first[0]?.priceUsd).toBeNull();
  expect(first[0]?.pnlPercent).toBeNull();

  const second = await loadTokenPositionsForWallet(loader);
  expect(fetches.length).toBe(2);
  expect(fetches[1]).toContain(TIMBA);
  expect(second[0]?.priceUsd).toBeCloseTo(1.2, 8);
  expect(second[0]?.pnlPercent).not.toBeNull();
  clearPositionSnapshot();
});

test("rawAmountToNumber handles missing, invalid and non-integer raw values", () => {
  expect(rawAmountToNumber(undefined, 6)).toBe(0);
  expect(rawAmountToNumber("", 6)).toBe(0);
  expect(rawAmountToNumber("100", -1)).toBe(0);
  expect(rawAmountToNumber("1.5e3", 3)).toBe(1.5);
  expect(rawAmountToNumber("not-a-number", 3)).toBe(0);
});

test("rawAmountToNumber preserves zero-decimal balances and signed amounts", () => {
  expect(rawAmountToNumber("9007199254740991", 0)).toBe(9_007_199_254_740_991);
  expect(rawAmountToNumber("-100", 2)).toBe(-1);
});

test.each([NaN, Infinity, 8.5, 256])("rawAmountToNumber rejects unusable scale %p", (decimals) => {
  expect(rawAmountToNumber("100", decimals)).toBe(0);
});

test("rawAmountToNumber does not return infinity for a malformed provider amount", () => {
  expect(rawAmountToNumber("9".repeat(400), 0)).toBe(0);
});

test("same-timestamp rotations apply the sell before the buy", () => {
  const buy = {
    mint: TIMBA,
    ticker: "TIMBA",
    side: "buy" as const,
    tokenAmount: 50,
    quoteMint: "",
    quoteAmount: 0,
    timestamp: 5,
    source: "rotate" as const,
    groupId: "rotation",
  };
  const sell = { ...buy, mint: BONK, ticker: "BONK", side: "sell" as const, tokenAmount: 10 };
  const seed = {
    mint: BONK,
    ticker: "BONK",
    side: "buy" as const,
    tokenAmount: 10,
    quoteMint: WSOL_MINT,
    quoteAmount: 2,
    timestamp: 1,
    source: "cash" as const,
  };

  // The buy is listed first but must inherit the cost moved out by the sell.
  const lots = applyFillsToLots([seed, buy, sell]);

  expect(lots.get(TIMBA)?.costSol).toBeCloseTo(2, 8);
  expect(lots.get(BONK)?.qty).toBeCloseTo(0, 8);
});

test("fills at the same time in different groups keep their order", () => {
  const base = {
    ticker: "TIMBA",
    quoteMint: WSOL_MINT,
    timestamp: 5,
    source: "cash" as const,
  };
  const lots = applyFillsToLots([
    { ...base, mint: TIMBA, side: "buy", tokenAmount: 10, quoteAmount: 1, groupId: "a" },
    { ...base, mint: TIMBA, side: "buy", tokenAmount: 5, quoteAmount: 0, groupId: "a" },
    { ...base, mint: TIMBA, side: "sell", tokenAmount: 5, quoteAmount: 1, groupId: "b" },
  ]);

  expect(lots.get(TIMBA)?.qty).toBe(10);
  expect(lots.get(TIMBA)?.buyCount).toBe(2);
  expect(lots.get(TIMBA)?.costSol).toBeCloseTo(2 / 3, 8);
});

test("duplicate holdings keep the first known ticker", () => {
  const positions = buildTokenPositions({
    fills: fromSwaps([swap({ amount_in: "1000000000", amount_out: "2000000" })]),
    holdings: [
      { mint: TIMBA, ticker: "", balance: 1, decimals: 6 },
      { mint: TIMBA, ticker: "TIMBA", balance: 1, decimals: 6 },
    ],
    pricesUsd: { [WSOL_MINT]: 100, [TIMBA]: 60 },
  });

  expect(positions[0]?.ticker).toBe("TIMBA");
  expect(positions[0]?.balance).toBe(2);
});

test("sortTokenPositions falls back to the ticker for equal value and PNL", () => {
  const zeroValue = { priceUsd: null, pnlPercent: null } as const;
  expect(
    sortTokenPositions([
      card({ ticker: "ZED", ...zeroValue }),
      card({ ticker: "ABE", ...zeroValue }),
      card({ ticker: "MID", priceUsd: 1, balance: 0, pnlPercent: null }),
    ]).map((position) => position.ticker),
  ).toEqual(["ABE", "MID", "ZED"]);
});

test("position cards cope with unusual balances and decimals", () => {
  expect(
    formatPositionMessage(card({ rawBalance: undefined, balance: 1.25, decimals: 2.5 })),
  ).toContain("Balance: <code>1.25</code>");
  expect(
    formatPositionMessage(card({ rawBalance: "x", balance: Number.NaN, decimals: 6 })),
  ).toContain("Balance: <code>0</code>");
});

test.each([
  ["whole amount without raw units", { balance: 120, decimals: 0, rawBalance: undefined }, "120"],
  [
    "rounded whole amount without raw units",
    { balance: 119.9, decimals: 0, rawBalance: undefined },
    "120",
  ],
  ["zero", { balance: 0, decimals: 0, rawBalance: undefined }, "0"],
  ["fractional trailing zeros", { balance: 12.25, decimals: 4, rawBalance: undefined }, "12.25"],
  [
    "huge amount without raw units",
    { balance: 1.23e30, decimals: 6, rawBalance: undefined },
    "1.23e+30",
  ],
  ["exact raw units with spaces", { balance: 12, decimals: 0, rawBalance: " 1200 " }, "1200"],
  ["negative raw units", { balance: -5, decimals: 2, rawBalance: "-454" }, "-4.54"],
  ["partially numeric raw units", { balance: 6.7, decimals: 2, rawBalance: "89units" }, "6.7"],
  ["nondecimal prefix in raw units", { balance: 6.7, decimals: 2, rawBalance: "units89" }, "6.7"],
  ["negative decimal precision", { balance: 1.25, decimals: -1, rawBalance: "50" }, "1.25"],
] as const)("position card copies the expected value for %s", (_label, amounts, expected) => {
  const text = formatPositionMessage(card({ ...amounts, priceUsd: null }));
  expect(text.split("\n").find((line) => line.startsWith("Balance:"))).toBe(
    `Balance: <code>${expected}</code>`,
  );
});

test("position scope keeps whole tokens in the tracked amount", () => {
  expect(
    formatUnrealizedScopeLine(
      card({ balance: 150, trackedBalance: 120, decimals: 0, priceUsd: null }),
    ),
  ).toBe("on 120");
});

test("position scope suppresses the USD estimate for zero and only applies below 99 percent tracked", () => {
  expect(
    formatUnrealizedScopeLine(card({ balance: 100, trackedBalance: 99, priceUsd: 2 })),
  ).toBeNull();
  expect(formatUnrealizedScopeLine(card({ balance: 100, trackedBalance: 98.9, priceUsd: 0 }))).toBe(
    "on 98.9",
  );
});

test("multipage positions have the exact heading and card spacing", () => {
  const [a, b] = [card({ ticker: "AAA" }), card({ ticker: "BBB" })];
  expect(formatPositionsPage([a, b], { pageCount: 2 })).toBe(
    ["📊 Positions (1/2)", "", formatPositionMessage(a), "", formatPositionMessage(b)].join("\n"),
  );
});

test("formatUnrealizedScopeLine ignores invalid tracked balances", () => {
  expect(formatUnrealizedScopeLine(card({ trackedBalance: 0 }))).toBeNull();
  expect(formatUnrealizedScopeLine(card({ trackedBalance: Number.NaN }))).toBeNull();
  expect(formatUnrealizedScopeLine(card({ trackedBalance: Number.POSITIVE_INFINITY }))).toBeNull();
});

test("concurrent position loads share work and price newly held mints", async () => {
  clearPositionSnapshot();
  let releaseFirst: () => void = () => {};
  const firstPrices = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const requested: string[][] = [];
  const swaps = [
    swap({ signature: "timba", amount_in: "1000000000", amount_out: "100000000", timestamp: 1 }),
    swap({
      signature: "bonk",
      output_mint: BONK,
      output_ticker: "BONK",
      amount_in: "500000000",
      amount_out: "100000",
      timestamp: 2,
    }),
  ];
  const timbaOnly = [{ mint: TIMBA, ticker: "TIMBA", balance: 100, decimals: 6 }];
  const both = [...timbaOnly, { mint: BONK, ticker: "BONK", balance: 1, decimals: 5 }];
  const loader = (holdings: typeof both) => ({
    walletAddress: "wallet-concurrent",
    getHoldings: async () => holdings,
    getSwaps: () => swaps,
    fetchPricesUSD: async (mints: string[]) => {
      requested.push(mints);
      if (requested.length === 1) await firstPrices;
      return Object.fromEntries(mints.map((mint) => [mint, mint === WSOL_MINT ? 100 : 1]));
    },
    knownTokens: [
      { mint: TIMBA, decimals: 6 },
      { mint: BONK, decimals: 5 },
    ],
  });

  const first = loadTokenPositionsForWallet(loader(timbaOnly));
  await Bun.sleep(0);
  const second = loadTokenPositionsForWallet(loader(both));
  await Bun.sleep(0);
  releaseFirst();
  const [firstPositions, secondPositions] = await Promise.all([first, second]);

  expect(requested).toEqual([[WSOL_MINT, TIMBA], [BONK]]);
  expect(firstPositions.map((position) => position.mint)).toEqual([TIMBA]);
  expect(secondPositions.map((position) => position.mint).sort()).toEqual([BONK, TIMBA].sort());
  clearPositionSnapshot();
});

test("a concurrent load with nothing new to price reuses the shared prices", async () => {
  clearPositionSnapshot();
  let priceCalls = 0;
  const loader = {
    walletAddress: "wallet-concurrent-same",
    getHoldings: async () => [{ mint: TIMBA, ticker: "TIMBA", balance: 100, decimals: 6 }],
    getSwaps: () => [swap({ amount_in: "1000000000", amount_out: "100000000" })],
    fetchPricesUSD: async () => {
      priceCalls += 1;
      await Bun.sleep(5);
      return { [WSOL_MINT]: 100, [TIMBA]: 1 };
    },
    knownTokens: [{ mint: TIMBA, decimals: 6 }],
  };

  const [a, b] = await Promise.all([
    loadTokenPositionsForWallet(loader),
    loadTokenPositionsForWallet(loader),
  ]);

  expect(priceCalls).toBe(1);
  expect(b).toEqual(a);
  clearPositionSnapshot();
});

test.each(["old quote finishes first", "new quote finishes first"] as const)(
  "keeps the refreshed wallet snapshot when the %s",
  async (order) => {
    const address = `refresh-${order}`;
    const oldQuote = Promise.withResolvers<Record<string, number>>();
    const newQuote = Promise.withResolvers<Record<string, number>>();
    const older = { [WSOL_MINT]: 100, [TIMBA]: 1 };
    const newer = { [WSOL_MINT]: 100, [TIMBA]: 2 };
    let priceCalls = 0;
    const loader = {
      walletAddress: address,
      getHoldings: async () => [{ mint: TIMBA, ticker: "TIMBA", balance: 100, decimals: 6 }],
      getSwaps: () => [swap({ amount_in: "1000000000", amount_out: "100000000" })],
      fetchPricesUSD: () => (++priceCalls === 1 ? oldQuote.promise : newQuote.promise),
    };
    const flush = async () => {
      for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
    };
    const read = async () => (await loadTokenPositionsForWallet(loader))[0]?.priceUsd;
    const initial = read();
    let updated: ReturnType<typeof read> | undefined;
    let concurrent: ReturnType<typeof read> | undefined;
    try {
      await flush();
      expect(priceCalls).toBe(1);
      clearPositionSnapshot(address);
      updated = read();
      await flush();
      expect(priceCalls).toBe(2);
      if (order === "old quote finishes first") {
        oldQuote.resolve(older);
        await initial;
        concurrent = read();
        await flush();
        expect(priceCalls).toBe(2);
      }
      newQuote.resolve(newer);
      expect(await updated).toBe(2);
      if (concurrent) expect(await concurrent).toBe(2);
      oldQuote.resolve(older);
      await initial;
      expect(await read()).toBe(2);
      expect(priceCalls).toBe(2);
    } finally {
      oldQuote.resolve(older);
      newQuote.resolve(newer);
      await Promise.allSettled([initial, updated, concurrent]);
      clearPositionSnapshot(address);
    }
  },
);

test("newly known token metadata rebuilds cached fills", async () => {
  clearPositionSnapshot();
  const swaps = [
    swap({
      output_mint: UNKNOWN_MINT,
      output_ticker: "NEW",
      amount_in: "1000000000",
      amount_out: "1000",
    }),
  ];
  const base = {
    walletAddress: "wallet-known-grew",
    getSwaps: () => swaps,
    fetchPricesUSD: async (mints: string[]) =>
      Object.fromEntries(mints.map((mint) => [mint, mint === WSOL_MINT ? 100 : 1])),
  };

  const before = await loadTokenPositionsForWallet({
    ...base,
    getHoldings: async () => [{ mint: TIMBA, ticker: "TIMBA", balance: 1, decimals: 6 }],
  });
  const after = await loadTokenPositionsForWallet({
    ...base,
    getHoldings: async () => [{ mint: UNKNOWN_MINT, ticker: "NEW", balance: 10, decimals: 2 }],
  });

  expect(before).toEqual([]);
  expect(after.map((position) => position.mint)).toEqual([UNKNOWN_MINT]);
  clearPositionSnapshot();
});

test("rebuilt fills forget a mint that left, so its return rebuilds them again", async () => {
  clearPositionSnapshot();
  const newBuy = swap({
    signature: "buy-new",
    output_mint: UNKNOWN_MINT,
    output_ticker: "NEW",
    amount_in: "1000000000",
    amount_out: "1000",
  });
  const timbaBuy = swap({ signature: "buy-timba", timestamp: 2 });
  let swaps = [newBuy];
  const newHolding = { mint: UNKNOWN_MINT, ticker: "NEW", balance: 10, decimals: 2 };
  const timbaHolding = { mint: TIMBA, ticker: "TIMBA", balance: 123, decimals: 6 };
  let holdings = [newHolding];
  const loader = {
    walletAddress: "wallet-known-left",
    getSwaps: () => swaps,
    getHoldings: async () => holdings,
    fetchPricesUSD: async (mints: string[]) =>
      Object.fromEntries(mints.map((mint) => [mint, mint === WSOL_MINT ? 100 : 1])),
  };
  const mints = async () =>
    (await loadTokenPositionsForWallet(loader)).map((position) => position.mint).sort();

  try {
    expect(await mints()).toEqual([UNKNOWN_MINT]);
    // A new swap rebuilds the fills while NEW is not held, so its decimals are unknown.
    swaps = [newBuy, timbaBuy];
    holdings = [timbaHolding];
    expect(await mints()).toEqual([TIMBA]);
    // NEW comes back with no new swap. The fills must be rebuilt to include it.
    holdings = [timbaHolding, newHolding];
    expect(await mints()).toEqual([UNKNOWN_MINT, TIMBA].sort());
  } finally {
    clearPositionSnapshot();
  }
});

test("reused fills keep the mints they were built with", async () => {
  clearPositionSnapshot();
  const first = swap({ signature: "first", timestamp: 1 });
  const last = swap({ signature: "last", timestamp: 3 });
  const middle = (amountOut: string) =>
    swap({ signature: "middle", timestamp: 2, amount_out: amountOut });
  let swaps = [first, middle("123000000"), last];
  const timba = { mint: TIMBA, ticker: "TIMBA", balance: 1_000, decimals: 6 };
  const other = { mint: UNKNOWN_MINT, ticker: "NEW", balance: 1, decimals: 2 };
  let holdings = [timba, other];
  const clock = spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  const loader = {
    walletAddress: "wallet-fill-mints",
    getSwaps: () => swaps,
    getHoldings: async () => holdings,
    fetchPricesUSD: async (mints: string[]) =>
      Object.fromEntries(mints.map((mint) => [mint, mint === WSOL_MINT ? 100 : 1])),
  };
  const tracked = async () =>
    (await loadTokenPositionsForWallet(loader)).find((position) => position.mint === TIMBA)
      ?.trackedBalance;

  try {
    expect(await tracked()).toBe(369);
    holdings = [timba];
    expect(await tracked()).toBe(369);
    // NEW was known when the fills were built, so its return is not new and the fills stay.
    swaps = [first, middle("246000000"), last];
    holdings = [timba, other];
    expect(await tracked()).toBe(369);
  } finally {
    clock.mockRestore();
    clearPositionSnapshot();
  }
});

test("cached fills are reused only while fresh and for the same swaps", async () => {
  clearPositionSnapshot();
  const first = swap({ signature: "first", timestamp: 1 });
  const last = swap({ signature: "last", timestamp: 3 });
  const middle = (amountOut: string) =>
    swap({ signature: "middle", timestamp: 2, amount_out: amountOut });
  let swaps = [first, middle("123000000"), last];
  let now = 1_800_000_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const loader = {
    walletAddress: "wallet-fill-reuse",
    getSwaps: () => swaps,
    getHoldings: async () => [{ mint: TIMBA, ticker: "TIMBA", balance: 1_000, decimals: 6 }],
    fetchPricesUSD: async (mints: string[]) =>
      Object.fromEntries(mints.map((mint) => [mint, mint === WSOL_MINT ? 100 : 1])),
  };
  const tracked = async () => (await loadTokenPositionsForWallet(loader))[0]?.trackedBalance;

  try {
    expect(await tracked()).toBe(369);
    // The same length, first and last swap give the same fingerprint, so fresh fills are kept.
    swaps = [first, middle("246000000"), last];
    expect(await tracked()).toBe(369);
    // A new swap changes the fingerprint.
    swaps = [...swaps, swap({ signature: "fourth", timestamp: 4 })];
    expect(await tracked()).toBe(615);
    // An expired cache rebuilds the fills even with the same fingerprint.
    swaps = [first, middle("123000000"), last, swap({ signature: "fourth", timestamp: 4 })];
    expect(await tracked()).toBe(615);
    now += WALLET_RPC_CACHE_TTL_MS + 1;
    expect(await tracked()).toBe(492);
  } finally {
    clock.mockRestore();
    clearPositionSnapshot();
  }
});

test.each([
  ["overflows to infinity", 1e300, 1e10],
  ["rounds to zero", 5e-324, 0.5],
])("a USD cost that %s gives no USD entry or profit", (_label, quoteAmount, solPrice) => {
  const [position] = buildTokenPositions({
    fills: [
      {
        mint: TIMBA,
        ticker: "TIMBA",
        side: "buy",
        tokenAmount: 1,
        quoteMint: WSOL_MINT,
        quoteAmount,
        timestamp: 1,
      },
    ],
    holdings: [{ mint: TIMBA, ticker: "TIMBA", balance: 1, decimals: 6 }],
    pricesUsd: { [WSOL_MINT]: solPrice, [TIMBA]: 2 },
  });

  expect(position).toMatchObject({
    avgEntrySol: quoteAmount,
    avgEntryUsd: null,
    pnlPercent: null,
    unrealizedUsd: null,
  });
});
