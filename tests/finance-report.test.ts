import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  buildFinanceReport,
  resolveFinanceWindow,
  type FinanceReportDependencies,
} from "../src/services/finance-report";
import {
  createFinanceHandlers,
  FINANCE_ADMIN_TELEGRAM_IDS,
  FINANCE_CONTRACT_RENT_LAMPORTS,
  FINANCE_MONTHLY_EXPENSES,
  formatFinanceReport,
} from "../src/handlers/finance";
import type { FinanceEventRecord } from "../src/utils/transaction-history";
import { makeTestTelegramContext } from "./helpers/grammy";

const TIMBA = "timba-mint";
const USDC = "usdc-mint";
const SOL = "So11111111111111111111111111111111111111112";
const NOW = Date.UTC(2026, 6, 22);
const COMPLETE_BACKFILL = {
  totalSources: 2,
  completedSources: 2,
  processedTransactions: 100,
  lastError: null,
};

const event = (overrides: Partial<FinanceEventRecord>): FinanceEventRecord => ({
  eventId: "event-1",
  source: "program",
  category: "game_fee",
  kind: "earned",
  signature: "signature-1",
  mint: TIMBA,
  amountRaw: "1000000",
  networkFeeLamports: "10000",
  timestamp: NOW - 1_000,
  ...overrides,
});

const metadata = async (mint: string) =>
  mint === TIMBA
    ? { ticker: "TIMBA", decimals: 6 }
    : mint === USDC
      ? { ticker: "USDC", decimals: 6 }
      : { ticker: "SOL", decimals: 9 };
const price = async (mint: string) => (mint === TIMBA ? 0.01 : mint === SOL ? 100 : 1);

describe("finance configuration", () => {
  test("keeps finance access and expenses in code", () => {
    expect([...FINANCE_ADMIN_TELEGRAM_IDS]).toEqual(["5162530"]);
    expect(FINANCE_MONTHLY_EXPENSES).toEqual([
      { category: "hosting", description: "DigitalOcean VPS", amountUsd: 7 },
      { category: "domain", description: "timba.cc domain", amountUsd: 8 / 12 },
    ]);
    expect(FINANCE_CONTRACT_RENT_LAMPORTS).toBe(2_437_788_720n);
  });

  test("offers rolling 7, 30, and 90 day windows", () => {
    expect(resolveFinanceWindow("7d", NOW).label).toBe("Last 7 days");
    expect(resolveFinanceWindow("30d", NOW).monthlyExpenseFactor).toBe(1);
    expect(resolveFinanceWindow("90d", NOW)).toMatchObject({
      label: "Last 90 days",
      monthlyExpenseFactor: 3,
    });
  });

  test.each([
    ["7d", 7, 7 / 30],
    ["30d", 30, 1],
    ["90d", 90, 3],
  ] as const)("pins the inclusive window and prorating for %s", (period, days, factor) => {
    const clock = spyOn(Date, "now").mockReturnValue(NOW);
    try {
      expect(resolveFinanceWindow(period)).toEqual({
        startTimeMs: NOW - days * 86_400_000,
        endTimeMs: NOW + 1,
        label: `Last ${days} days`,
        monthlyExpenseFactor: factor,
      });
    } finally {
      clock.mockRestore();
    }
  });
});

describe("finance report", () => {
  const reportInputs = (
    overrides: Partial<FinanceReportDependencies>,
  ): FinanceReportDependencies => ({
    now: NOW,
    financeEvents: [],
    sponsorRecords: [],
    gameClaimable: [],
    swapClaimable: [],
    coverage: "complete",
    backfill: COMPLETE_BACKFILL,
    monthlyExpenses: [],
    contractRentLamports: 0n,
    resolveTokenMetadata: metadata,
    resolveTokenPriceUsd: price,
    ...overrides,
  });

  test("bills the largest fee for each signature without billing unrelated or outside-window transactions", async () => {
    const start = NOW - 7 * 86_400_000;
    const expenses = [
      { category: "hosting", description: "VPS", amountUsd: 30 },
      { category: "storage", description: "DB", amountUsd: 60 },
    ];
    const feeEvent = (
      eventId: string,
      signature: string,
      fee: string,
      rest: Partial<FinanceEventRecord> = {},
    ) => event({ eventId, signature, networkFeeLamports: fee, ...rest });
    const report = await buildFinanceReport(
      "7d",
      reportInputs({
        financeEvents: [
          feeEvent("early", "early", "99999999999", { timestamp: start - 1 }),
          feeEvent("start", "same-game", "100000000", { timestamp: start }),
          feeEvent("duplicate-game", "same-game", "300000000", { timestamp: start }),
          feeEvent("other-game", "other-game", "200000000", { timestamp: NOW }),
          feeEvent("late", "late", "99999999999", { timestamp: NOW + 1 }),
          feeEvent("swap", "swap", "77777777777", { category: "swap_fee", mint: USDC }),
          feeEvent("swap-repeat", "swap", "88888888888", { category: "swap_fee", mint: USDC }),
          feeEvent("claim-game", "claim", "100000000", { kind: "claimed" }),
          feeEvent("claim-swap", "claim", "400000000", {
            kind: "claimed",
            category: "swap_fee",
            mint: USDC,
          }),
        ],
        monthlyExpenses: expenses,
        contractRentLamports: 2_000_000_000n,
        contractRentEstimated: true,
      }),
    );

    expect(report).toMatchObject({
      period: "7d",
      label: "Last 7 days",
      expenseFactor: 7 / 30,
      startTimeMs: start,
      endTimeMs: NOW + 1,
      completedGames: 3,
      feeGeneratingSwaps: 1,
      gameRevenue: [
        { mint: TIMBA, ticker: "TIMBA", decimals: 6, rawAmount: 3_000_000n, usdValue: 0.03 },
      ],
      swapRevenue: [
        { mint: USDC, ticker: "USDC", decimals: 6, rawAmount: 2_000_000n, usdValue: 2 },
      ],
      gameClaimed: [{ mint: TIMBA, rawAmount: 1_000_000n }],
      swapClaimed: [{ mint: USDC, rawAmount: 1_000_000n }],
      completionNetworkExpensesUsd: 50,
      sponsorNetworkExpensesUsd: 0,
      collectionNetworkExpensesUsd: 40,
      networkExpensesUsd: 90,
      recurringExpensesUsd: 21,
      grossRevenueUsd: 2.03,
      totalExpensesUsd: 111,
      netProfitUsd: -108.97,
      contractRentLamports: 2_000_000_000n,
      contractRentUsd: 200,
      contractRentEstimated: true,
      hasEstimatedSponsorExpenses: false,
      monthlyExpenses: expenses,
    });
  });

  test("counts each earned swap signature and keeps the earlier larger fee", async () => {
    const report = await buildFinanceReport(
      "30d",
      reportInputs({
        financeEvents: [
          event({ eventId: "largest", signature: "game-1", networkFeeLamports: "300000000" }),
          event({ eventId: "smaller", signature: "game-1", networkFeeLamports: "100000000" }),
          event({ eventId: "game-2", signature: "game-2", networkFeeLamports: "200000000" }),
          event({ eventId: "swap-first", signature: "swap-1", category: "swap_fee" }),
          event({ eventId: "swap-repeat", signature: "swap-1", category: "swap_fee" }),
          event({ eventId: "swap-second", signature: "swap-2", category: "swap_fee" }),
          event({
            eventId: "swap-claim",
            signature: "swap-claim",
            category: "swap_fee",
            kind: "claimed",
            networkFeeLamports: "400000000",
          }),
        ],
      }),
    );

    expect(report.feeGeneratingSwaps).toBe(2);
    expect(report.completionNetworkExpensesUsd).toBe(50);
    expect(report.collectionNetworkExpensesUsd).toBe(40);
    expect(report.networkExpensesUsd).toBe(90);
  });

  test("renders exact priced and unpriced lines, prorated expense, and negative result", async () => {
    const unknownMint = "unpriced-mint";
    const report = await buildFinanceReport(
      "7d",
      reportInputs({
        financeEvents: [
          event({ eventId: "priced", amountRaw: "2000000" }),
          event({ eventId: "unpriced", category: "swap_fee", mint: unknownMint }),
        ],
        monthlyExpenses: [{ category: "hosting", description: "VPS & DB", amountUsd: 30 }],
        contractRentLamports: 1_250_000_000n,
        coverage: "partial",
        backfill: {
          totalSources: 0,
          completedSources: 0,
          processedTransactions: 0,
          lastError: null,
        },
        resolveTokenMetadata: async (mint) =>
          mint === unknownMint ? { ticker: "UNKNOWN<&>", decimals: 6 } : metadata(mint),
        resolveTokenPriceUsd: async (mint) =>
          mint === unknownMint || mint === SOL ? null : price(mint),
      }),
    );
    expect(formatFinanceReport(report)).toBe(
      [
        "📊 <b>Timba Finance: Last 7 days</b>",
        "",
        "<b>Revenue</b>",
        "Game fees earned: $0.02",
        "Swap fees earned: $0.00",
        "<b>Total: $0.02</b>",
        "",
        "<b>Expenses</b>",
        "Game completion transactions: $0.00",
        "Sponsored swap transactions: $0.00",
        "Fee collection transactions: $0.00",
        "VPS &amp; DB: $7.00",
        "<b>Total: $7.00</b>",
        "",
        "<b>Result: −$6.98</b>",
        "",
        "<b>Activity</b>",
        "1 completed games",
        "1 fee-generating swaps",
        "",
        "<b>Fee status</b>",
        "",
        "<b>Capital (not profit)</b>",
        "Contract deposits: 1.25 SOL",
        "",
        "<b>Game revenue by token</b>",
        "2 TIMBA ≈ $0.02",
        "",
        "<b>Swap revenue by token</b>",
        "1 UNKNOWN&lt;&amp;&gt; (unpriced)",
        "",
        "<i>Data coverage: partial; historical backfill has not started.</i>",
        "<i>Unpriced tokens are excluded from USD totals.</i>",
        "<i>Token values use current market prices.</i>",
      ].join("\n"),
    );
  });

  test("combines claimable raw units and omits zero or negative totals before resolving metadata", async () => {
    const unknown = "unpriced-mint";
    const neverLookUp = "unused-mint";
    const lookedUp: string[] = [];
    const report = await buildFinanceReport(
      "30d",
      reportInputs({
        gameClaimable: [
          { mint: unknown, amountRaw: 40n },
          { mint: unknown, amountRaw: -11n },
          { mint: neverLookUp, amountRaw: 5n },
          { mint: neverLookUp, amountRaw: -5n },
        ],
        swapClaimable: [
          { mint: USDC, amountRaw: 1_250_000n },
          { mint: TIMBA, amountRaw: -10n },
        ],
        coverage: "partial",
        resolveTokenMetadata: async (mint) => {
          lookedUp.push(mint);
          return mint === unknown ? null : metadata(mint);
        },
        resolveTokenPriceUsd: async (mint) => (mint === unknown ? Infinity : price(mint)),
      }),
    );
    expect(lookedUp).toEqual([unknown, USDC]);
    expect(report.gameClaimable).toEqual([
      { mint: unknown, ticker: unknown, decimals: 0, rawAmount: 29n, usdValue: null },
    ]);
    expect(report.swapClaimable).toEqual([
      { mint: USDC, ticker: "USDC", decimals: 6, rawAmount: 1_250_000n, usdValue: 1.25 },
    ]);
    expect(report.hasUnpricedTokens).toBe(true);
    expect(report.coverage).toBe("partial");
    expect(report.backfill).toEqual(COMPLETE_BACKFILL);
  });

  test.each([null, NaN, Infinity])(
    "keeps unpriced SOL expenses finite when the price is %p",
    async (solPrice) => {
      const report = await buildFinanceReport(
        "90d",
        reportInputs({
          financeEvents: [event({})],
          contractRentLamports: 2_000_000_000n,
          resolveTokenPriceUsd: async (mint) => (mint === SOL ? solPrice : price(mint)),
        }),
      );
      expect(report.completionNetworkExpensesUsd).toBe(0);
      expect(report.networkExpensesUsd).toBe(0);
      expect(report.contractRentUsd).toBeNull();
      expect(report.netProfitUsd).toBe(0.01);
    },
  );

  test("marks non-finite token values as unpriced without dropping the raw amount", async () => {
    const overflow = "overflow-mint";
    const zero = "zero-price-mint";
    const rawAmount = 10n ** 305n;
    const report = await buildFinanceReport(
      "30d",
      reportInputs({
        financeEvents: [
          event({ mint: overflow, amountRaw: rawAmount.toString() }),
          event({ mint: zero }),
        ],
        resolveTokenMetadata: async (mint) => ({ ticker: mint, decimals: 0 }),
        resolveTokenPriceUsd: async (mint) => (mint === overflow ? 1e5 : -0),
      }),
    );
    expect(
      report.gameRevenue.map(({ mint, rawAmount, usdValue }) => ({ mint, rawAmount, usdValue })),
    ).toEqual([
      { mint: overflow, rawAmount, usdValue: null },
      { mint: zero, rawAmount: 1_000_000n, usdValue: 0 },
    ]);
    expect(report.hasUnpricedTokens).toBe(true);
    expect(report.gameRevenueUsd).toBe(0);
    expect(report.netProfitUsd).toBe(0);
  });

  test("does not value revenue, expenses or contract rent with a negative rate", async () => {
    const report = await buildFinanceReport(
      "30d",
      reportInputs({
        financeEvents: [event({})],
        contractRentLamports: 2_000_000_000n,
        resolveTokenPriceUsd: async () => -1,
      }),
    );
    expect(report.gameRevenue[0]?.usdValue).toBeNull();
    expect(report.hasUnpricedTokens).toBe(true);
    expect(report.completedGames).toBe(1);
    expect(report.contractRentUsd).toBeNull();
    expect(report.completionNetworkExpensesUsd).toBe(0);
    expect(report.netProfitUsd).toBe(0);
  });

  test("separates earned, claimed, and currently claimable fees", async () => {
    const report = await buildFinanceReport("30d", {
      now: NOW,
      financeEvents: [
        event({}),
        event({
          eventId: "swap-earned",
          source: "jupiter",
          category: "swap_fee",
          signature: "swap-1",
          mint: USDC,
          amountRaw: "100000",
          networkFeeLamports: null,
        }),
        event({
          eventId: "game-claimed",
          kind: "claimed",
          signature: "claim-1",
          amountRaw: "500000",
          networkFeeLamports: "5000",
        }),
      ],
      sponsorRecords: [],
      gameClaimable: [{ mint: TIMBA, amountRaw: 250000n }],
      swapClaimable: [{ mint: USDC, amountRaw: 30000n }],
      coverage: "complete",
      backfill: COMPLETE_BACKFILL,
      monthlyExpenses: [{ category: "hosting", description: "VPS", amountUsd: 6 }],
      contractRentLamports: FINANCE_CONTRACT_RENT_LAMPORTS,
      resolveTokenMetadata: metadata,
      resolveTokenPriceUsd: price,
    });

    expect(report.completedGames).toBe(1);
    expect(report.feeGeneratingSwaps).toBe(1);
    expect(report.gameRevenueUsd).toBeCloseTo(0.01);
    expect(report.swapRevenueUsd).toBeCloseTo(0.1);
    expect(report.gameClaimed[0]?.rawAmount).toBe(500000n);
    expect(report.gameClaimable[0]?.rawAmount).toBe(250000n);
    expect(report.completionNetworkExpensesUsd).toBeCloseTo(0.001);
    expect(report.collectionNetworkExpensesUsd).toBeCloseTo(0.0005);
    expect(report.recurringExpensesUsd).toBe(6);
    expect(formatFinanceReport(report)).toContain("complete on-chain history");
    expect(formatFinanceReport(report)).toContain("Game revenue by token");
    const partial = {
      ...report,
      coverage: "partial" as const,
      backfill: {
        totalSources: 4,
        completedSources: 1,
        processedTransactions: 30,
        lastError: null,
      },
    };
    expect(formatFinanceReport(partial).split("\n").at(-2)).toBe(
      "<i>Data coverage: partial; backfill 1/4 sources, 30 transactions indexed.</i>",
    );
    expect(
      formatFinanceReport({
        ...partial,
        backfill: { ...partial.backfill, lastError: "429 Too Many Requests" },
      })
        .split("\n")
        .at(-2),
    ).toBe(
      "<i>Data coverage: partial; backfill 1/4 sources, 30 transactions indexed; retrying after an RPC error.</i>",
    );
  });

  test("ignores malformed stored raw amounts instead of failing the report", async () => {
    const report = await buildFinanceReport("30d", {
      now: NOW,
      financeEvents: [
        event({}),
        event({ eventId: "corrupt", signature: "corrupt-1", amountRaw: "12.5" }),
        event({ eventId: "bad-fee", signature: "bad-fee-1", networkFeeLamports: "n/a" }),
      ],
      sponsorRecords: [],
      gameClaimable: [],
      swapClaimable: [],
      coverage: "complete",
      backfill: COMPLETE_BACKFILL,
      monthlyExpenses: [],
      contractRentLamports: 0n,
      resolveTokenMetadata: metadata,
      resolveTokenPriceUsd: price,
    });

    expect(report.gameRevenueUsd).toBeCloseTo(0.02);
    expect(report.completionNetworkExpensesUsd).toBeCloseTo(0.002);
  });

  test("subtracts only unreimbursed sponsored transaction costs", async () => {
    const report = await buildFinanceReport("30d", {
      now: NOW,
      financeEvents: [],
      sponsorRecords: [
        {
          feeMint: USDC,
          inputMint: USDC,
          outputMint: TIMBA,
          amountIn: "1000000",
          amountOut: "1000000",
          feeAmount: "10000",
          feeBps: 100,
          sponsorCostLamports: "10000",
          sponsorReimbursementLamports: "5000",
          sponsorCostEstimated: 0,
        },
      ],
      gameClaimable: [],
      swapClaimable: [],
      coverage: "complete",
      backfill: COMPLETE_BACKFILL,
      monthlyExpenses: [],
      contractRentLamports: 0n,
      resolveTokenMetadata: metadata,
      resolveTokenPriceUsd: price,
    });

    expect(report.sponsorNetworkExpensesUsd).toBeCloseTo(0.0005);
    expect(report.totalExpensesUsd).toBeCloseTo(0.0005);
    expect(report.hasEstimatedSponsorExpenses).toBe(false);
  });

  test.each([
    ["partial", "600000000", "100000000", 40],
    ["exact", "600000000", "500000000", 0],
    ["excess", "600000000", "600000000", 0],
  ] as const)(
    "keeps the expected expense and estimate for %s reimbursement",
    async (_label, cost, reimbursement, expected) => {
      const swap = {
        feeMint: USDC,
        inputMint: USDC,
        outputMint: TIMBA,
        amountIn: "1000000",
        amountOut: "1000000",
        feeAmount: "10000",
        feeBps: 100,
      };
      const report = await buildFinanceReport(
        "30d",
        reportInputs({
          financeEvents: [event({ networkFeeLamports: "200000000" })],
          sponsorRecords: [
            {
              ...swap,
              sponsorCostLamports: cost,
              sponsorReimbursementLamports: reimbursement,
              sponsorCostEstimated: 1,
            },
            {
              ...swap,
              sponsorCostLamports: "100000000",
              sponsorReimbursementLamports: "200000000",
              sponsorCostEstimated: 0,
            },
          ],
        }),
      );
      expect(report.hasEstimatedSponsorExpenses).toBe(true);
      expect(report.hasUnpricedTokens).toBe(false);
      expect(report.completionNetworkExpensesUsd).toBe(20);
      expect(report.sponsorNetworkExpensesUsd).toBe(expected);
      expect(report.networkExpensesUsd).toBe(expected + 20);
      expect(
        formatFinanceReport(report)
          .split("\n")
          .find((line) => line.startsWith("Sponsored swap transactions:")),
      ).toBe(`Sponsored swap transactions: $${expected}.00 <i>estimated</i>`);
    },
  );
});

describe("finance authorization", () => {
  const makeDependencies = () => ({
    financeLedger: {
      getSnapshot: async () => ({
        gameClaimable: [],
        swapClaimable: [],
        coverage: "complete" as const,
        backfill: COMPLETE_BACKFILL,
      }),
    },
    transactionHistory: { getFinanceEvents: () => [], getReferralFees: () => [] },
    resolveTokenMetadata: async () => ({ ticker: "SOL", decimals: 9 }),
    resolveTokenPriceUsd: async () => 100,
    adminIds: new Set(["123"]),
    monthlyExpenses: [],
  });

  test("silently rejects non-admins and group chats", async () => {
    const handlers = createFinanceHandlers(makeDependencies());
    let replies = 0;
    await handlers.handleCommand({
      chat: { type: "private" },
      from: { id: 999 },
      reply: async () => replies++,
    } as any);
    await handlers.handleCommand({
      chat: { type: "group" },
      from: { id: 123 },
      reply: async () => replies++,
    } as any);
    expect(replies).toBe(0);
  });

  test("requires both a private chat and a sender on the update", async () => {
    const handlers = createFinanceHandlers(makeDependencies());
    const admin = { id: 123, is_bot: false, first_name: "Admin" };
    const noChat = makeTestTelegramContext({
      update_id: 1,
      inline_query: { id: "inline", from: admin, query: "finance", offset: "" },
    });
    const noSender = makeTestTelegramContext({
      update_id: 2,
      message: {
        message_id: 15,
        date: NOW / 1_000,
        chat: { id: 123, type: "private", first_name: "Admin" },
        from: admin,
        text: "/finance",
      },
    });
    // Non-channel messages must have a sender, but the guard also handles an incomplete context.
    Object.defineProperty(noSender, "from", { value: undefined });
    for (const ctx of [noChat, noSender]) {
      expect(handlers.isAuthorized(ctx)).toBe(false);
      const reply = spyOn(ctx, "reply");
      await handlers.handleCommand(ctx);
      expect(reply).not.toHaveBeenCalled();
    }
  });

  test("returns the report to an allowlisted private-chat admin", async () => {
    const backgroundTasks: Promise<void>[] = [];
    const handlers = createFinanceHandlers({
      ...makeDependencies(),
      trackBackgroundTask: (task: Promise<void>) => backgroundTasks.push(task),
    });
    let message = "";
    let deliveredOptions: unknown;
    await handlers.handleCommand({
      chat: { type: "private" },
      from: { id: 123 },
      reply: async () => ({ chat: { id: 123 }, message_id: 456 }),
      api: {
        editMessageText: async (
          _chatId: number,
          _messageId: number,
          text: string,
          options: unknown,
        ) => {
          message = text;
          deliveredOptions = options;
        },
      },
    } as any);
    await Promise.all(backgroundTasks);
    expect(message).toContain("Timba Finance");
    expect(deliveredOptions).toMatchObject({
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "7 days", callback_data: "finance:7d" },
            { text: "30 days", callback_data: "finance:30d" },
            { text: "90 days", callback_data: "finance:90d" },
          ],
        ],
      },
    });
  });

  test("returns after acknowledging while report assembly continues in the background", async () => {
    const order: string[] = [];
    const backgroundTasks: Promise<void>[] = [];
    let finishSync!: () => void;
    const dependencies = makeDependencies();
    dependencies.financeLedger.getSnapshot = () => {
      order.push("sync");
      return new Promise((resolve) => {
        finishSync = () =>
          resolve({
            gameClaimable: [],
            swapClaimable: [],
            coverage: "complete" as const,
            backfill: COMPLETE_BACKFILL,
          });
      });
    };
    const handlers = createFinanceHandlers({
      ...dependencies,
      trackBackgroundTask: (task: Promise<void>) => backgroundTasks.push(task),
    });

    await handlers.handleCommand({
      chat: { type: "private" },
      from: { id: 123 },
      reply: async () => {
        order.push("ack");
        return { chat: { id: 123 }, message_id: 456 };
      },
      api: { editMessageText: async () => undefined },
    } as any);

    expect(order.slice(0, 2)).toEqual(["ack", "sync"]);
    expect(backgroundTasks).toHaveLength(1);
    finishSync();
    await Promise.all(backgroundTasks);
  });

  test("does not start a second background report for the same admin", async () => {
    const backgroundTasks: Promise<void>[] = [];
    const replies: string[] = [];
    let finishSync!: () => void;
    let syncCalls = 0;
    const dependencies = makeDependencies();
    dependencies.financeLedger.getSnapshot = () => {
      syncCalls += 1;
      return new Promise((resolve) => {
        finishSync = () =>
          resolve({
            gameClaimable: [],
            swapClaimable: [],
            coverage: "complete" as const,
            backfill: COMPLETE_BACKFILL,
          });
      });
    };
    const handlers = createFinanceHandlers({
      ...dependencies,
      trackBackgroundTask: (task: Promise<void>) => backgroundTasks.push(task),
    });
    const ctx = {
      chat: { type: "private" },
      from: { id: 123 },
      reply: async (text: string) => {
        replies.push(text);
        return { chat: { id: 123 }, message_id: replies.length };
      },
      api: { editMessageText: async () => undefined },
    } as any;

    await handlers.handleCommand(ctx);
    await handlers.handleCommand(ctx);

    expect(syncCalls).toBe(1);
    expect(replies.at(-1)).toContain("already being built");
    finishSync();
    await Promise.all(backgroundTasks);
  });
});

describe("finance handlers: capital, callbacks and failures", () => {
  let warn: ReturnType<typeof spyOn>;
  let error: ReturnType<typeof spyOn>;
  beforeEach(() => {
    warn = spyOn(console, "warn").mockImplementation(() => {});
    error = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
  });

  const baseDependencies = () => ({
    financeLedger: {
      getSnapshot: async () => ({
        gameClaimable: [],
        swapClaimable: [],
        coverage: "complete" as const,
        backfill: COMPLETE_BACKFILL,
      }),
    },
    transactionHistory: { getFinanceEvents: () => [], getReferralFees: () => [] },
    resolveTokenMetadata: async () => ({ ticker: "SOL", decimals: 9 }),
    resolveTokenPriceUsd: async () => 100,
    adminIds: new Set(["123"]),
    monthlyExpenses: [],
  });

  const commandContext = () => {
    const edits: string[] = [];
    const replies: string[] = [];
    const ctx = {
      chat: { type: "private" },
      from: { id: 123 },
      reply: async (text: string) => {
        replies.push(text);
        return { chat: { id: 123 }, message_id: 456 };
      },
      api: {
        editMessageText: async (_chat: number, _message: number, text: string) => {
          edits.push(text);
        },
      },
    } as any;
    return { ctx, edits, replies };
  };

  const callbackContext = (fromId = 123) => {
    const answers: Array<string | undefined> = [];
    const edits: string[] = [];
    const replies: string[] = [];
    const ctx = {
      chat: { type: "private" },
      from: { id: fromId },
      callbackQuery: { id: "cb" },
      answerCallbackQuery: async (text?: string) => {
        answers.push(text);
      },
      editMessageText: async (text: string) => {
        edits.push(text);
      },
      reply: async (text: string) => {
        replies.push(text);
      },
    } as any;
    return { ctx, answers, edits, replies };
  };

  const run = async (
    extra: Record<string, unknown>,
    act: (handlers: ReturnType<typeof createFinanceHandlers>) => Promise<void>,
  ) => {
    const tasks: Promise<void>[] = [];
    const handlers = createFinanceHandlers({
      ...baseDependencies(),
      trackBackgroundTask: (task: Promise<void>) => tasks.push(task),
      ...extra,
    } as any);
    await act(handlers);
    await Promise.all(tasks);
  };

  test("reports live contract capital without the estimate marker", async () => {
    const { ctx, edits } = commandContext();

    await run({ resolveContractCapital: async () => ({ lamports: 1_500_000_000n }) }, (h) =>
      h.handleCommand(ctx),
    );

    expect(edits[0]).toContain("Contract deposits: 1.5 SOL ≈ $150.00");
    expect(edits[0]).not.toContain("SOL ≈ $150.00 <i>estimated</i>");
  });

  test("falls back to the estimated rent when the live lookup fails", async () => {
    const { ctx, edits } = commandContext();
    await run(
      {
        resolveContractCapital: async () => {
          throw new Error("rpc down");
        },
      },
      (h) => h.handleCommand(ctx),
    );

    const fallbackSol = (Number(FINANCE_CONTRACT_RENT_LAMPORTS) / 1e9).toLocaleString("en-US", {
      maximumFractionDigits: 6,
    });
    expect(edits[0]).toContain(`Contract deposits: ${fallbackSol} SOL`);
    expect(edits[0]).toContain("<i>estimated</i>");
    expect(warn.mock.calls[0]?.[0]).toBe("Unable to load live contract capital; using fallback:");
  });

  test("callbacks from non-admins are only acknowledged", async () => {
    const { ctx, answers, edits } = callbackContext(999);

    await run({}, (h) => h.handleCallback(ctx, "7d"));

    expect(answers).toEqual([undefined]);
    expect(edits).toEqual([]);
  });

  test("admins refresh the report for the chosen period in place", async () => {
    const { ctx, answers, edits } = callbackContext();

    await run({}, (h) => h.handleCallback(ctx, "90d"));

    expect(answers).toEqual(["Refreshing finance report…"]);
    expect(edits).toHaveLength(1);
    expect(edits[0]).toContain("Timba Finance");
  });

  test("an unchanged report is not treated as a failure", async () => {
    const { ctx, replies } = callbackContext();
    ctx.editMessageText = async () => {
      throw new Error("Bad Request: message is not modified");
    };

    await run({}, (h) => h.handleCallback(ctx, "7d"));

    expect(replies).toEqual([]);
  });

  test("a failed refresh tells the admin and frees the slot for a retry", async () => {
    const { ctx, answers, replies } = callbackContext();
    ctx.editMessageText = async () => {
      throw "network";
    };
    const tasks: Promise<void>[] = [];
    const handlers = createFinanceHandlers({
      ...baseDependencies(),
      trackBackgroundTask: (task: Promise<void>) => tasks.push(task),
    } as any);

    await handlers.handleCallback(ctx, "7d");
    // Second click while the first is still running.
    await handlers.handleCallback(ctx, "7d");
    await Promise.all(tasks);

    expect(answers).toEqual([
      "Refreshing finance report…",
      "Your finance report is already being built.",
    ]);
    expect(replies).toEqual([
      "❌ Unable to build the finance report right now. Please try again later.",
    ]);

    await handlers.handleCallback(ctx, "7d");
    await Promise.all(tasks);
    expect(answers.at(-1)).toBe("Refreshing finance report…");
    expect(replies).toHaveLength(2);
  });

  test("a failed command report replaces the loading message", async () => {
    const { ctx, edits } = commandContext();
    await run(
      {
        financeLedger: {
          getSnapshot: async () => {
            throw new Error("db locked");
          },
        },
      },
      (h) => h.handleCommand(ctx),
    );

    expect(edits).toEqual([
      "❌ Unable to build the finance report right now. Please try again later.",
    ]);
    expect(error.mock.calls[0]?.[0]).toBe("Unable to build finance report:");
  });

  test("logs when even the failure message cannot be delivered", async () => {
    const { ctx } = commandContext();
    ctx.api.editMessageText = async () => {
      throw new Error("chat not found");
    };
    await run({}, (h) => h.handleCommand(ctx));

    expect(error.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      "Unable to build finance report:",
      "Unable to report finance background failure:",
    ]);
  });

  test("works without a background task tracker", async () => {
    const { ctx, edits } = commandContext();
    const handlers = createFinanceHandlers(baseDependencies() as any);

    await handlers.handleCommand(ctx);
    for (let i = 0; i < 20 && edits.length === 0; i += 1) await Bun.sleep(5);

    expect(edits[0]).toContain("Timba Finance");
  });
});
