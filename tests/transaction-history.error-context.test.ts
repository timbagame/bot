import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TransactionHistory,
  createTransactionRecord,
  formatTransactionForDisplay,
} from "../src/utils/transaction-history";

type SpyHandle = { mock: { calls: unknown[][] }; mockClear(): void; mockRestore(): void };

/**
 * Each statement names its step in the operator error log. A missing or wrong name hides which
 * read or write failed, so these tests make one statement fail at a time and read the log.
 */
describe("TransactionHistory error context", () => {
  let dir: string;
  let originalDir: string | undefined;
  let logSpy: SpyHandle;
  let errorSpy: SpyHandle;
  let prepareSpy: SpyHandle | undefined;
  const opened: TransactionHistory[] = [];

  const open = (): TransactionHistory => {
    const history = Reflect.construct(TransactionHistory, []) as TransactionHistory;
    opened.push(history);
    return history;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "transaction-history-error-context-"));
    originalDir = process.env["BOT_DB_DIR"];
    process.env["BOT_DB_DIR"] = dir;
    logSpy = spyOn(console, "log").mockImplementation(() => {});
    errorSpy = spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    prepareSpy?.mockRestore();
    prepareSpy = undefined;
    for (const history of opened.splice(0)) history.close();
    logSpy.mockRestore();
    errorSpy.mockRestore();
    if (originalDir === undefined) delete process.env["BOT_DB_DIR"];
    else process.env["BOT_DB_DIR"] = originalDir;
    rmSync(dir, { recursive: true, force: true });
  });

  /** Prepares each statement as usual, except the one that contains `part`, which fails. */
  const failStatement = (part: string): void => {
    const prepare = Database.prototype.prepare;
    prepareSpy = spyOn(Database.prototype, "prepare").mockImplementation(function (
      this: Database,
      sql: string,
      ...rest: unknown[]
    ) {
      if (sql.includes(part)) throw new Error("test statement failure");
      return Reflect.apply(prepare, this, [sql, ...rest]);
    } as Database["prepare"]);
  };

  const errorLabels = (): unknown[] => errorSpy.mock.calls.map((call) => call[0]);
  const label = (operation: string): string => `[TransactionHistory DB] Error during ${operation}:`;

  const swap = (signature: string) => ({
    signature,
    wallet: "wallet-a",
    input_mint: "in",
    output_mint: "out",
    input_ticker: "IN",
    output_ticker: "OUT",
    amount_in: "5",
    referral_applied: false,
    timestamp: 1_000,
  });
  const financeEvent = () =>
    ({
      eventId: "event-1",
      source: "program",
      category: "revenue",
      kind: "game_fee",
      signature: "sig-1",
      mint: "mint",
      amountRaw: "1",
      timestamp: 1_000,
    }) as Parameters<TransactionHistory["recordFinanceEvent"]>[0];

  const throwingCases: Array<[string, string, (history: TransactionHistory) => unknown]> = [
    ["getting wallet swap history", "WHERE wallet = ?", (h) => h.getSwapsByWallet("wallet-a")],
    [
      "recording swap statistics",
      "INSERT OR IGNORE INTO swap_stats",
      (h) => h.recordSwap(swap("s")),
    ],
    [
      "getting referral fee finance totals",
      "WHERE referral_applied = 1\n",
      (h) => h.getReferralFees(0, 2_000),
    ],
    [
      "recording finance event",
      "INSERT OR IGNORE INTO finance_events",
      (h) => h.recordFinanceEvent(financeEvent()),
    ],
    ["getting finance events", "FROM finance_events", (h) => h.getFinanceEvents(0, 2_000)],
    [
      "registering finance backfill source",
      "INSERT OR IGNORE INTO finance_backfill_state",
      (h) =>
        h.ensureFinanceBackfillSource({
          sourceKey: "program:a",
          sourceType: "program",
          address: "a",
          startTimeMs: 0,
        }),
    ],
    [
      "getting next finance backfill source",
      "WHERE completed = 0",
      (h) => h.getNextFinanceBackfillSource(),
    ],
    [
      "advancing finance backfill source",
      "SET before_signature = ?",
      (h) => h.advanceFinanceBackfillSource("program:a", null, false, 1),
    ],
    [
      "recording finance backfill error",
      "SET last_error = ?",
      (h) => h.recordFinanceBackfillError("program:a", "boom"),
    ],
    [
      "getting finance backfill totals",
      "COUNT(*) AS totalSources",
      (h) => h.getFinanceBackfillProgress(),
    ],
    [
      "getting finance backfill error",
      "WHERE last_error IS NOT NULL",
      (h) => h.getFinanceBackfillProgress(),
    ],
    ["getting swap token statistics", "WITH token_mints AS", (h) => h.getSwapTokenStats()],
    [
      "adding transaction record",
      "INSERT INTO transaction_history",
      (h) => h.addTransaction(createTransactionRecord("user-a", "BUY", "sig-a", "SOL", "TOK", "1")),
    ],
  ];

  test.each(throwingCases)("a failed statement is logged as %s", (operation, part, action) => {
    const history = open();
    errorSpy.mockClear();
    failStatement(part);

    expect(() => action(history)).toThrow("test statement failure");

    expect(errorLabels()).toContain(label(operation));
  });

  test("a failed status update is logged with its step and does not throw", () => {
    const history = open();
    errorSpy.mockClear();
    failStatement("UPDATE transaction_history");

    history.updateTransactionStatus("sig-a", "SUCCESS");

    expect(errorLabels()).toEqual([
      label("updating transaction status"),
      "Error updating transaction status:",
    ]);
  });

  const legacySwapStats = (): void => {
    const raw = new Database(join(dir, "transaction-history.sqlite"), { create: true });
    try {
      raw.run(
        `CREATE TABLE swap_stats (
          signature TEXT PRIMARY KEY,
          wallet TEXT NOT NULL,
          input_mint TEXT NOT NULL,
          output_mint TEXT NOT NULL,
          fee_mint TEXT,
          input_ticker TEXT NOT NULL,
          output_ticker TEXT NOT NULL,
          amount_in TEXT NOT NULL,
          amount_out TEXT,
          referral_applied INTEGER NOT NULL DEFAULT 0,
          timestamp INTEGER NOT NULL,
          network TEXT NOT NULL DEFAULT 'mainnet'
        )`,
      );
    } finally {
      raw.close();
    }
  };

  test.each([
    ["reading swap finance schema", "PRAGMA table_info(swap_stats)"],
    ["adding swap fee amount", "ADD COLUMN fee_amount"],
    ["adding swap fee bps", "ADD COLUMN fee_bps"],
    ["adding swap sponsor cost", "ADD COLUMN sponsor_cost_lamports"],
    ["adding swap sponsor reimbursement", "ADD COLUMN sponsor_reimbursement_lamports"],
    ["adding swap sponsor cost accuracy", "ADD COLUMN sponsor_cost_estimated"],
    ["indexing swap stats by wallet", "idx_swap_stats_wallet"],
  ])("a failed schema upgrade step is logged as %s", (operation, part) => {
    legacySwapStats();
    failStatement(part);

    expect(open).toThrow("test statement failure");

    expect(errorLabels()).toEqual([label(operation)]);
  });

  test("a current database needs no schema upgrade statement", () => {
    open();
    failStatement("ALTER TABLE swap_stats");

    expect(open).not.toThrow();
  });

  test("logs each stored, updated and cleaned record", () => {
    const history = open();
    logSpy.mockClear();
    const old = createTransactionRecord("user-a", "BUY", "sig-old", "SOL", "TOK", "1");
    old.timestamp = Date.now() - 91 * 24 * 60 * 60 * 1000;

    history.addTransaction(old);
    history.updateTransactionStatus("sig-old", "FAILED");
    expect(history.cleanOldTransactions()).toBe(1);

    expect(logSpy.mock.calls).toEqual([
      ["📝 Added transaction record: BUY SOL→TOK for user user-a"],
      ["🔄 Updated transaction sig-old status to FAILED"],
      ["🧹 Cleaned 1 old transaction records (older than 90 days)"],
    ]);
  });

  test("the next backfill source is reported as not completed, and totals count from zero", () => {
    const history = open();

    expect(history.getNextFinanceBackfillSource()).toBeNull();
    expect(history.getFinanceBackfillProgress()).toEqual({
      totalSources: 0,
      completedSources: 0,
      processedTransactions: 0,
      lastError: null,
    });

    history.ensureFinanceBackfillSource({
      sourceKey: "program:a",
      sourceType: "program",
      address: "a",
      startTimeMs: 5,
    });
    expect(history.getNextFinanceBackfillSource()).toEqual({
      sourceKey: "program:a",
      sourceType: "program",
      address: "a",
      beforeSignature: null,
      startTimeMs: 5,
      completed: false,
      processedTransactions: 0,
      lastError: null,
    });

    history.advanceFinanceBackfillSource("program:a", "sig-9", true, 4);
    expect(history.getNextFinanceBackfillSource()).toBeNull();
    expect(history.getFinanceBackfillProgress()).toEqual({
      totalSources: 1,
      completedSources: 1,
      processedTransactions: 4,
      lastError: null,
    });
  });

  test("counts the transactions of one user", () => {
    const history = open();
    history.addTransaction(createTransactionRecord("user-a", "BUY", "sig-1", "SOL", "TOK", "1"));
    history.addTransaction(createTransactionRecord("user-a", "SELL", "sig-2", "TOK", "SOL", "1"));
    history.addTransaction(createTransactionRecord("user-b", "BUY", "sig-3", "SOL", "TOK", "1"));

    expect(history.getUserTransactionCount("user-a")).toBe(2);
    expect(history.getUserTransactionCount("user-none")).toBe(0);
  });
});

describe("the transaction date shown to the user", () => {
  test("is a short month, the day and a 12-hour time", () => {
    const record = createTransactionRecord("user-a", "BUY", "sig-1", "SOL", "TOK", "1");
    // Noon UTC is the 15th in every time zone with a whole-hour or half-hour offset up to 11 hours.
    record.timestamp = Date.UTC(2026, 0, 15, 12, 30);

    expect(formatTransactionForDisplay(record)).toMatch(
      /\n<code>Jan 15, \d{2}:\d{2} (AM|PM)<\/code> • /,
    );
  });
});
