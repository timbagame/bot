import { afterEach, describe, expect, test } from "bun:test";
import { WSOL_MINT } from "../src/utils/constants";
import {
  USDC_MINT,
  USDT_MINT,
  applyFillsToLots,
  buildTokenPositions,
  clearPositionSnapshot,
  createDecimalResolver,
  fillsFromSwaps,
  formatPositionMessage,
  formatPositionsPage,
  formatSolSpent,
  formatUnrealizedScopeLine,
  loadTokenPositionsForWallet,
  positionUsdValue,
  resolveTokenDecimals,
  sortTokenPositions,
  type PositionFill,
  type PositionSnapshotLoader,
  type TokenHolding,
  type TokenPosition,
} from "../src/services/positions";
import type { SwapStatRecord } from "../src/utils/transaction-history";

const TOKEN = "Tok1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "Oth1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const THIRD = "Thr1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

afterEach(() => {
  clearPositionSnapshot();
});

const swap = (overrides: Partial<SwapStatRecord> = {}): SwapStatRecord => ({
  signature: "sig",
  wallet: "wallet-1",
  input_mint: WSOL_MINT,
  output_mint: TOKEN,
  input_ticker: "SOL",
  output_ticker: "TOK",
  amount_in: "2000000000",
  amount_out: "100000000",
  referral_applied: false,
  timestamp: 1,
  ...overrides,
});

const decimals = createDecimalResolver([
  { mint: TOKEN, decimals: 6 },
  { mint: OTHER, decimals: 6 },
]);

const fill = (overrides: Partial<PositionFill> = {}): PositionFill => ({
  mint: TOKEN,
  ticker: "TOK",
  side: "buy",
  tokenAmount: 100,
  quoteMint: WSOL_MINT,
  quoteAmount: 2,
  timestamp: 1,
  ...overrides,
});

const holding = (overrides: Partial<TokenHolding> = {}): TokenHolding => ({
  mint: TOKEN,
  ticker: "TOK",
  balance: 100,
  decimals: 6,
  ...overrides,
});

const position = (overrides: Partial<TokenPosition> = {}): TokenPosition => ({
  mint: TOKEN,
  ticker: "TOK",
  balance: 100,
  trackedBalance: 100,
  decimals: 6,
  rawBalance: "100000000",
  avgEntrySol: 0.01,
  avgEntryUsd: 1,
  priceUsd: 1.5,
  pnlPercent: 0.5,
  unrealizedUsd: 50,
  buyCount: 1,
  sellCount: 0,
  solSpent: 0.5,
  usdcSpent: 0,
  usdtSpent: 0,
  ...overrides,
});

describe("token decimals", () => {
  test("a built-in mint keeps its decimals under an unknown ticker", () => {
    expect(resolveTokenDecimals(USDC_MINT, "NOT-A-TICKER")).toBe(6);
  });
});

describe("fills from swaps", () => {
  test("a cash sell and a rotate are recorded in full", () => {
    const fills = fillsFromSwaps(
      [
        swap({
          signature: "sell",
          input_mint: TOKEN,
          input_ticker: "TOK",
          output_mint: WSOL_MINT,
          output_ticker: "SOL",
          amount_in: "50000000",
          amount_out: "1000000000",
          timestamp: 2,
        }),
        swap({
          signature: "",
          input_mint: TOKEN,
          input_ticker: "TOK",
          output_mint: OTHER,
          output_ticker: "OTH",
          amount_in: "10000000",
          amount_out: "30000000",
          timestamp: 3,
        }),
      ],
      decimals,
    );

    expect(fills).toEqual([
      {
        mint: TOKEN,
        ticker: "TOK",
        side: "sell",
        tokenAmount: 50,
        quoteMint: WSOL_MINT,
        quoteAmount: 1,
        timestamp: 2,
        source: "cash",
      },
      {
        mint: TOKEN,
        ticker: "TOK",
        side: "sell",
        tokenAmount: 10,
        quoteMint: "",
        quoteAmount: 0,
        timestamp: 3,
        source: "rotate",
        groupId: `3:${TOKEN}:${OTHER}`,
      },
      {
        mint: OTHER,
        ticker: "OTH",
        side: "buy",
        tokenAmount: 30,
        quoteMint: "",
        quoteAmount: 0,
        timestamp: 3,
        source: "rotate",
        groupId: `3:${TOKEN}:${OTHER}`,
      },
    ]);
  });

  test.each([
    ["an empty input mint", { input_mint: "", input_ticker: "SOL" }],
    ["an empty output mint", { output_mint: "", output_ticker: "TOK" }],
    ["the same mint on both sides", { input_mint: TOKEN, input_ticker: "TOK" }],
    ["unknown input decimals", { input_mint: THIRD, input_ticker: "THR" }],
    ["unknown output decimals", { output_mint: THIRD, output_ticker: "THR" }],
    ["a zero input amount", { amount_in: "0" }],
    ["a zero output amount", { amount_out: "0" }],
  ])("a swap with %s gives no fill", (_label, overrides) => {
    expect(fillsFromSwaps([swap(overrides)], decimals)).toEqual([]);
  });
});

describe("lots from fills", () => {
  test("fills apply in time order, whatever order they come in", () => {
    const lot = applyFillsToLots([
      fill({ side: "sell", tokenAmount: 50, timestamp: 2 }),
      fill({ tokenAmount: 100, quoteAmount: 2, timestamp: 1 }),
      fill({ side: "sell", tokenAmount: 10, timestamp: 3 }),
    ]).get(TOKEN);

    expect(lot).toMatchObject({ qty: 40, costSol: 0.8, buyCount: 1, sellCount: 2 });
  });

  test("of two rotate sells in one group, the later one gives its cost", () => {
    const lots = applyFillsToLots([
      fill({ mint: OTHER, ticker: "OTH", quoteAmount: 3 }),
      fill({ mint: THIRD, ticker: "THR", quoteAmount: 5 }),
      fill({ mint: OTHER, side: "sell", source: "rotate", groupId: "g", timestamp: 2 }),
      fill({ mint: THIRD, side: "sell", source: "rotate", groupId: "g", timestamp: 2 }),
      fill({ side: "buy", source: "rotate", groupId: "g", timestamp: 2, tokenAmount: 7 }),
    ]);

    expect(lots.get(TOKEN)).toMatchObject({ qty: 7, costSol: 5 });
  });

  test("a later fill with a ticker renames the lot, and one without keeps it", () => {
    const lots = applyFillsToLots([
      fill({ ticker: "OLD" }),
      fill({ ticker: "NEW", timestamp: 2 }),
      fill({ ticker: "", timestamp: 3 }),
    ]);

    expect(lots.get(TOKEN)?.ticker).toBe("NEW");
  });

  test("a sell from an empty lot moves no cost and leaves no NaN", () => {
    const lots = applyFillsToLots([
      fill({ side: "sell", tokenAmount: 10, timestamp: 1 }),
      fill({ side: "sell", source: "rotate", groupId: "g", tokenAmount: 10, timestamp: 2 }),
      fill({
        mint: OTHER,
        side: "buy",
        source: "rotate",
        groupId: "g",
        tokenAmount: 5,
        timestamp: 2,
      }),
      fill({ quoteAmount: 2, timestamp: 3 }),
    ]);

    expect(lots.get(TOKEN)).toMatchObject({ qty: 100, costSol: 2, costUsdc: 0, costUsdt: 0 });
    expect(lots.get(OTHER)).toMatchObject({ qty: 5, costSol: 0, costUsdc: 0, costUsdt: 0 });
  });

  test("a part sell takes its share of USDC and USDT cost, and a rotate moves it", () => {
    const lots = applyFillsToLots([
      fill({ quoteMint: USDC_MINT, quoteAmount: 40 }),
      fill({ quoteMint: USDT_MINT, quoteAmount: 60, tokenAmount: 0 }),
      fill({ side: "sell", tokenAmount: 25, timestamp: 2 }),
      fill({ side: "sell", source: "rotate", groupId: "g", tokenAmount: 25, timestamp: 3 }),
      fill({ mint: OTHER, side: "buy", source: "rotate", groupId: "g", timestamp: 3 }),
    ]);

    expect(lots.get(TOKEN)).toMatchObject({ qty: 50, costUsdc: 20, costUsdt: 30 });
    expect(lots.get(OTHER)).toMatchObject({ qty: 100, costUsdc: 10, costUsdt: 15 });
  });

  test("a negative or unknown quote adds no cost", () => {
    const lot = applyFillsToLots([
      fill({ quoteAmount: -1 }),
      fill({ quoteMint: OTHER, quoteAmount: 3 }),
    ]).get(TOKEN);

    expect(lot).toMatchObject({ qty: 200, costSol: 0, costUsdc: 0, costUsdt: 0, buyCount: 2 });
  });

  test("a cash sell with a group id moves no cost to a rotate buy", () => {
    const lots = applyFillsToLots([
      fill({ quoteAmount: 2 }),
      fill({ side: "sell", groupId: "g", tokenAmount: 50, timestamp: 2 }),
      fill({ mint: OTHER, side: "buy", source: "rotate", groupId: "g", timestamp: 2 }),
    ]);

    expect(lots.get(TOKEN)).toMatchObject({ qty: 50, costSol: 1 });
    expect(lots.get(OTHER)).toMatchObject({ qty: 100, costSol: 0 });
  });
});

describe("positions from lots and holdings", () => {
  const build = (holdings: TokenHolding[], fills = [fill()], pricesUsd = {}) =>
    buildTokenPositions({ fills, holdings, pricesUsd });

  test("split holdings of one mint join their raw balances and take the first ticker", () => {
    const [joined] = build([
      holding({ ticker: "", balance: 60, rawBalance: " 60000000" }),
      holding({ ticker: "TOK2", balance: 40, rawBalance: "40000000 " }),
      holding({ ticker: "TOK3", balance: 0, rawBalance: "0" }),
    ]);

    expect(joined).toMatchObject({ ticker: "TOK2", balance: 100, rawBalance: "100000000" });
  });

  test("a held ticker wins over the lot ticker, and an empty one falls back to it", () => {
    const fills = [fill({ ticker: "LOT" })];
    expect(build([holding({ ticker: "HELD" })], fills)[0]?.ticker).toBe("HELD");
    expect(build([holding({ ticker: "" })], fills)[0]?.ticker).toBe("LOT");
    expect(
      build([holding({ ticker: "FIRST" }), holding({ ticker: "SECOND" })], fills)[0]?.ticker,
    ).toBe("FIRST");
  });

  test.each([
    ["different decimals", { decimals: 9 }, "20000000"],
    ["no raw balance", { rawBalance: undefined }, "20000000"],
    ["a raw balance with a prefix", { rawBalance: "x20000000" }, "20000000"],
    ["a raw balance with a suffix", { rawBalance: "20000000x" }, "20000000"],
    ["a first raw balance with a prefix", {}, "x20000000"],
    ["a first raw balance with a suffix", {}, "20000000x"],
  ])("split holdings with %s have no joined raw balance", (_label, second, firstRaw) => {
    const [joined] = build([
      holding({ balance: 20, rawBalance: firstRaw }),
      holding({ balance: 30, rawBalance: "30000000", ...second }),
    ]);

    expect(joined?.balance).toBe(50);
    expect(joined?.rawBalance).toBeUndefined();
  });

  test("a lot with cost but no tracked quantity is not a position", () => {
    expect(build([holding()], [fill({ tokenAmount: 0 })], { [TOKEN]: 1 })).toEqual([]);
  });

  test("an average entry that rounds to zero gives no percent", () => {
    const [tiny] = build(
      [holding({ balance: 4 })],
      [fill({ quoteMint: USDC_MINT, quoteAmount: Number.MIN_VALUE, tokenAmount: 4 })],
      { [TOKEN]: 1 },
    );

    expect(tiny).toMatchObject({ avgEntryUsd: 0, pnlPercent: null, unrealizedUsd: 4 });
  });
});

describe("position value and order", () => {
  test("the USD value is balance times price, and never negative or NaN", () => {
    expect(positionUsdValue(position({ balance: 4, priceUsd: 2 }))).toBe(8);
    expect(positionUsdValue(position({ priceUsd: null }))).toBe(0);
    expect(positionUsdValue(position({ priceUsd: -2 }))).toBe(0);
    expect(positionUsdValue(position({ balance: -4 }))).toBe(0);
    expect(positionUsdValue(position({ balance: Number.POSITIVE_INFINITY, priceUsd: 0 }))).toBe(0);
    expect(positionUsdValue(position({ balance: 0, priceUsd: Number.POSITIVE_INFINITY }))).toBe(0);
  });

  test("positions without value sort by the size of their percent", () => {
    const small = position({ ticker: "SMALL", priceUsd: null, pnlPercent: 0.1 });
    const large = position({ ticker: "LARGE", priceUsd: null, pnlPercent: -0.5 });

    expect(sortTokenPositions([small, large]).map(({ ticker }) => ticker)).toEqual([
      "LARGE",
      "SMALL",
    ]);
    expect(sortTokenPositions([large, small]).map(({ ticker }) => ticker)).toEqual([
      "LARGE",
      "SMALL",
    ]);
  });
});

describe("position cards", () => {
  const dexLink = `<a href="https://dexscreener.com/solana/${TOKEN}">📈</a>`;

  test("a flat position card shows every line", () => {
    expect(formatPositionMessage(position({ pnlPercent: 0, unrealizedUsd: 0 }))).toBe(
      [
        `📊 TOK ${dexLink}`,
        "",
        `<code>${TOKEN}</code> (Tap to copy)`,
        "",
        "Mark: $1.5",
        "Avg entry: $1",
        "Balance: <code>100</code> ($150)",
        "",
        "Unrealized: 0% (+$0)",
        "Spent: 0.5 SOL, 1 buy",
      ].join("\n"),
    );
  });

  test("a card without a price or balance shows dashes and no value", () => {
    expect(
      formatPositionMessage(
        position({
          balance: 0,
          trackedBalance: 40,
          rawBalance: undefined,
          priceUsd: null,
          pnlPercent: -0.25,
          unrealizedUsd: -5,
          buyCount: 2,
        }),
      ),
    ).toBe(
      [
        `📊 TOK ${dexLink}`,
        "",
        `<code>${TOKEN}</code> (Tap to copy)`,
        "",
        "Mark: -",
        "Avg entry: $1",
        "Balance: <code>0</code>",
        "",
        "Unrealized: -25% (-$5) 🟥",
        "Spent: 0.5 SOL, 2 buys",
      ].join("\n"),
    );
  });

  test("a priced card with no balance shows no value", () => {
    expect(formatPositionMessage(position({ balance: 0 }))).toContain(
      "Balance: <code>100</code>\n",
    );
  });

  test("the tracked share line has no value without a price", () => {
    expect(formatUnrealizedScopeLine(position({ trackedBalance: 40, priceUsd: null }))).toBe(
      "on 40",
    );
  });

  test("one page puts a blank line between cards", () => {
    const first = position();
    const second = position({ ticker: "TWO" });

    expect(formatPositionsPage([first, second])).toBe(
      `${formatPositionMessage(first)}\n\n${formatPositionMessage(second)}`,
    );
  });

  test("no SOL spent reads as zero SOL", () => {
    expect(formatSolSpent(0)).toBe("0 SOL");
  });
});

describe("position snapshots", () => {
  const loader = (
    overrides: Partial<PositionSnapshotLoader> & { priceRequests?: string[][] } = {},
  ): PositionSnapshotLoader => {
    const { priceRequests = [], ...rest } = overrides;
    return {
      walletAddress: "wallet-1",
      getHoldings: async () => [holding()],
      getSwaps: () => [swap()],
      fetchPricesUSD: async (mints) => {
        priceRequests.push(mints);
        return { [WSOL_MINT]: 100, [TOKEN]: 3 };
      },
      knownTokens: [{ mint: TOKEN, decimals: 6 }],
      ...rest,
    };
  };

  test.each([
    ["no price", {}],
    ["a zero price", { [TOKEN]: 0 }],
    ["a negative price", { [TOKEN]: -3 }],
    ["an infinite price", { [TOKEN]: Number.POSITIVE_INFINITY }],
  ])("a token with %s has no mark and is asked for again", async (_label, prices) => {
    const priceRequests: string[][] = [];
    const args = loader({
      fetchPricesUSD: async (mints) => {
        priceRequests.push(mints);
        return { [WSOL_MINT]: 100, ...prices };
      },
    });

    const [first] = await loadTokenPositionsForWallet(args);
    await loadTokenPositionsForWallet(args);

    expect(first?.priceUsd).toBeNull();
    expect(priceRequests).toEqual([[WSOL_MINT, TOKEN], [TOKEN]]);
  });

  test.each([
    ["a new last swap", ["a", "m", "c"], 3],
    ["a new first swap", ["x", "m", "b"], 3],
    ["a new last time", ["a", "m", "b"], 4],
  ])("a swap list with %s and the same length builds new fills", async (_label, next, lastAt) => {
    const swapList = (signatures: string[], lastTimestamp: number, lastSol: string) =>
      signatures.map((signature, index) =>
        index === signatures.length - 1
          ? swap({ signature, timestamp: lastTimestamp, amount_in: lastSol })
          : swap({ signature, timestamp: index + 1 }),
      );
    let swaps = swapList(["a", "m", "b"], 3, "2000000000");
    const args = loader({ getSwaps: () => swaps });

    const [before] = await loadTokenPositionsForWallet(args);
    // The last swap now spends 1 SOL instead of 2.
    swaps = swapList(next, lastAt, "1000000000");
    const [after] = await loadTokenPositionsForWallet(args);

    expect(before?.solSpent).toBe(6);
    expect(after?.solSpent).toBe(5);
  });

  test("a wallet with no swaps has no positions", async () => {
    expect(await loadTokenPositionsForWallet(loader({ getSwaps: () => [] }))).toEqual([]);
  });

  test.each([
    ["mint", { mint: OTHER, decimals: 6 }],
    ["token_mint", { token_mint: OTHER, decimals: 6 }],
  ])("a newly known %s rebuilds the fills that needed its decimals", async (_label, token) => {
    const swaps = [
      swap({ output_mint: OTHER, output_ticker: "OTH" }),
      swap({
        signature: "rotate",
        input_mint: OTHER,
        input_ticker: "OTH",
        amount_in: "100000000",
        timestamp: 2,
      }),
    ];
    const args = loader({ getSwaps: () => swaps, knownTokens: [] });

    const before = await loadTokenPositionsForWallet(args);
    const after = await loadTokenPositionsForWallet({ ...args, knownTokens: [token] });

    expect(before).toEqual([]);
    expect(after).toMatchObject([{ mint: TOKEN, solSpent: 2 }]);
  });

  test("a known token without a mint keeps the fills built with the decimals known before", async () => {
    const swaps = [
      swap({ output_mint: OTHER, output_ticker: "OTH" }),
      swap({
        signature: "rotate",
        input_mint: OTHER,
        input_ticker: "OTH",
        amount_in: "100000000",
        timestamp: 2,
      }),
    ];
    const args = loader({ getSwaps: () => swaps, knownTokens: [{ mint: OTHER, decimals: 6 }] });

    const before = await loadTokenPositionsForWallet(args);
    // A rebuild now would not know the decimals of OTHER, so it would lose the rotated cost.
    const after = await loadTokenPositionsForWallet({ ...args, knownTokens: [{ decimals: 6 }] });

    expect(before).toMatchObject([{ mint: TOKEN, solSpent: 2 }]);
    expect(after).toEqual(before);
  });

  test("clearing one wallet keeps the snapshot of another", async () => {
    const priceRequests: string[][] = [];
    const first = loader({ walletAddress: "wallet-1", priceRequests });
    const second = loader({ walletAddress: "wallet-2", priceRequests });

    await loadTokenPositionsForWallet(first);
    await loadTokenPositionsForWallet(second);
    clearPositionSnapshot("wallet-1");
    await loadTokenPositionsForWallet(first);
    await loadTokenPositionsForWallet(second);

    expect(priceRequests).toHaveLength(3);
  });

  test("clearing every wallet drops a load still in progress", async () => {
    let release = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let priceAsked = () => {};
    const asked = new Promise<void>((resolve) => {
      priceAsked = resolve;
    });
    const stale = loadTokenPositionsForWallet(
      loader({
        fetchPricesUSD: async () => {
          priceAsked();
          await blocked;
          return { [WSOL_MINT]: 100, [TOKEN]: 3 };
        },
      }),
    );

    await asked;
    clearPositionSnapshot();
    const fresh = loadTokenPositionsForWallet(
      loader({ getSwaps: () => [swap({ amount_in: "1000000000" })] }),
    );
    release();
    await stale;

    expect(await fresh).toMatchObject([{ solSpent: 1 }]);
  });
});
