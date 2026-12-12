import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import {
  FINANCE_ADMIN_TELEGRAM_IDS,
  createFinanceHandlers,
  formatFinanceReport,
} from "../src/handlers/finance";
import { buildFinanceReport, resolveFinanceWindow } from "../src/services/finance-report";
import { fake } from "./helpers/fakes";

const NOW = Date.UTC(2026, 6, 22);
const BACKFILL = {
  totalSources: 2,
  completedSources: 2,
  processedTransactions: 100,
  lastError: null,
};
const [ADMIN] = [...FINANCE_ADMIN_TELEGRAM_IDS];

type Dependencies = Parameters<typeof createFinanceHandlers>[0];

/** Runs /finance for an admin and returns the report text and what the handlers read. */
const runCommand = async (overrides: Partial<Dependencies> = {}) => {
  const windows: Array<[string, number, number]> = [];
  const tasks: Promise<void>[] = [];
  const handlers = createFinanceHandlers({
    financeLedger: {
      getSnapshot: async () => ({
        gameClaimable: [],
        swapClaimable: [],
        coverage: "complete",
        backfill: BACKFILL,
      }),
    },
    transactionHistory: {
      getFinanceEvents: (start: number, end: number) => {
        windows.push(["events", start, end]);
        return [];
      },
      getReferralFees: (start: number, end: number) => {
        windows.push(["fees", start, end]);
        return [];
      },
    },
    resolveTokenMetadata: async () => ({ ticker: "SOL", decimals: 9 }),
    resolveTokenPriceUsd: async () => 100,
    trackBackgroundTask: (task) => {
      tasks.push(task);
    },
    ...overrides,
  });
  const edits: unknown[][] = [];
  const replies: unknown[][] = [];
  const ctx = fake<Context>({
    chat: { id: Number(ADMIN), type: "private" },
    from: { id: Number(ADMIN) },
    reply: async (...args: unknown[]) => {
      replies.push(args);
      return { chat: { id: Number(ADMIN) }, message_id: 7 };
    },
    api: {
      editMessageText: async (...args: unknown[]) => {
        edits.push(args);
      },
    },
  });
  await handlers.handleCommand(ctx);
  await Promise.all(tasks);
  return { text: String(edits[0]?.[2]), edits, replies, windows, tasks };
};

let warnSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
});

describe("/finance with the default settings", () => {
  test("answers the built-in admin with the built-in monthly expenses", async () => {
    const { text } = await runCommand({ now: () => NOW });

    expect(text).toContain("DigitalOcean VPS: $7.00");
    expect(text).toContain("timba.cc domain: $0.67");
  });

  test("says first that the report is being built, then puts the report in that message", async () => {
    const { replies, edits } = await runCommand({ now: () => NOW });

    expect(replies).toEqual([["⏳ Building the finance report. You can continue using the bot."]]);
    expect(edits.map(([chatId, messageId]) => [chatId, messageId])).toEqual([[Number(ADMIN), 7]]);
  });

  test("shows the fallback contract deposit as an estimate, without a warning", async () => {
    const { text } = await runCommand({ now: () => NOW });

    expect(text).toContain("Contract deposits: 2.437789 SOL ≈ $243.78 <i>estimated</i>");
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("reads the 30 days that end at the given time", async () => {
    const { windows } = await runCommand({ now: () => NOW });
    const { startTimeMs, endTimeMs } = resolveFinanceWindow("30d", NOW);

    expect(windows).toEqual([
      ["events", startTimeMs, endTimeMs],
      ["fees", startTimeMs, endTimeMs],
    ]);
    // The window ends one millisecond after the given time, so it includes that time.
    expect(endTimeMs).toBe(NOW + 1);
  });

  test("reads the 30 days that end now when no clock is given", async () => {
    const before = Date.now();
    const { windows } = await runCommand();
    const after = Date.now();

    const [, , endTimeMs] = windows[0] ?? [];
    expect(endTimeMs).toBeGreaterThanOrEqual(before + 1);
    expect(endTimeMs).toBeLessThanOrEqual(after + 1);
  });

  test("runs the report without a background task tracker", async () => {
    const { edits, tasks } = await runCommand({ now: () => NOW, trackBackgroundTask: undefined });

    expect(tasks).toEqual([]);
    // The untracked task finishes on its own.
    for (let turn = 0; turn < 50 && edits.length === 0; turn += 1) await Bun.sleep(1);
    expect(edits).toHaveLength(1);
  });
});

describe("the fee status section", () => {
  test("names each fee list that has a token", async () => {
    const total = { mint: "mint", ticker: "TOK", decimals: 0, rawAmount: 5n, usdValue: null };
    const report = await buildFinanceReport("30d", {
      now: NOW,
      financeEvents: [],
      sponsorRecords: [],
      gameClaimable: [],
      swapClaimable: [],
      coverage: "complete",
      backfill: BACKFILL,
      monthlyExpenses: [],
      contractRentLamports: 0n,
      resolveTokenMetadata: async () => ({ ticker: "TOK", decimals: 0 }),
      resolveTokenPriceUsd: async () => null,
    });

    const lines = formatFinanceReport({
      ...report,
      gameClaimable: [{ ...total, rawAmount: 1n }],
      swapClaimable: [{ ...total, rawAmount: 2n }],
      gameClaimed: [{ ...total, rawAmount: 3n }],
      swapClaimed: [{ ...total, rawAmount: 4n }],
    }).split("\n");

    const feeStatus = lines.slice(
      lines.indexOf("<b>Fee status</b>") + 1,
      lines.indexOf("<b>Capital (not profit)</b>"),
    );
    expect(feeStatus).toEqual([
      "",
      "<b>Game fees claimable</b>",
      "1 TOK (unpriced)",
      "",
      "<b>Swap fees claimable</b>",
      "2 TOK (unpriced)",
      "",
      "<b>Game fees claimed in this period</b>",
      "3 TOK (unpriced)",
      "",
      "<b>Swap fees claimed in this period</b>",
      "4 TOK (unpriced)",
      "",
    ]);
  });
});
