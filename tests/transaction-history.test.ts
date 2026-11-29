import { describe, test, expect, beforeAll, beforeEach, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TransactionHistory,
  createTransactionRecord,
  type TransactionRecord,
} from "../src/utils/transaction-history";
import { getTestDatabasePath, resetTestDatabase } from "./helpers/database";

const dbPath = getTestDatabasePath("transaction-history.sqlite");

describe("TransactionHistory", () => {
  beforeAll(() => {
    resetTestDatabase("transaction-history.sqlite");
    TransactionHistory.resetForTesting();
  });

  test("initializes schema with updated_at column", () => {
    const txDb = TransactionHistory.getInstance();
    // Force DB creation and schema init
    expect(txDb).toBeDefined();

    const verifier = new Database(dbPath, { create: true });
    const cols = verifier.query("PRAGMA table_info(transaction_history)").all() as Array<{
      name: string;
    }>;
    const colNames = new Set(cols.map((c) => c.name));

    expect(colNames.has("created_at")).toBeTrue();
    expect(colNames.has("updated_at")).toBeTrue();
  });

  test("inserts and updates transactions", () => {
    const txDb = TransactionHistory.getInstance();

    const rec: TransactionRecord = createTransactionRecord(
      "user-1",
      "BUY",
      "sig-123",
      "SOL",
      "PUMP",
      "1.0",
      "100.0",
      "PENDING",
    );

    const id = txDb.addTransaction(rec);
    expect(id).toBeGreaterThan(0);

    // Update to SUCCESS with block height
    txDb.updateTransactionStatus("sig-123", "SUCCESS", 999);

    // Verify update applied
    const verifier = new Database(dbPath, { create: true });
    const row = verifier
      .query("SELECT status, block_height FROM transaction_history WHERE signature = ?")
      .get("sig-123") as { status: string; block_height: number };

    expect(row.status).toBe("SUCCESS");
    expect(row.block_height).toBe(999);
  });

  test("aggregates traded and referral fee mints", () => {
    const txDb = TransactionHistory.getInstance();
    txDb.recordSwap({
      signature: "swap-1",
      wallet: "wallet",
      input_mint: "USDC-mint",
      output_mint: "TOKEN-mint",
      fee_mint: "USDC-mint",
      input_ticker: "USDC",
      output_ticker: "TOKEN",
      amount_in: "1000000",
      amount_out: "2000000",
      referral_applied: true,
      fee_amount: "10000",
      fee_bps: 100,
      timestamp: 1234,
    });

    const stats = txDb.getSwapTokenStats();
    expect(stats.find((stat) => stat.mint === "USDC-mint")).toMatchObject({
      inputSwaps: 1,
      outputSwaps: 0,
      feeMintSelections: 1,
    });
    expect(stats.find((stat) => stat.mint === "TOKEN-mint")).toMatchObject({
      inputSwaps: 0,
      outputSwaps: 1,
      feeMintSelections: 0,
    });

    expect(txDb.getSwapsByWallet("wallet")).toEqual([
      expect.objectContaining({
        signature: "swap-1",
        wallet: "wallet",
        output_mint: "TOKEN-mint",
        amount_out: "2000000",
        referral_applied: true,
      }),
    ]);
    expect(txDb.getSwapsByWallet("other")).toEqual([]);

    expect(txDb.getReferralFees(1000, 2000)).toEqual([
      {
        feeMint: "USDC-mint",
        inputMint: "USDC-mint",
        outputMint: "TOKEN-mint",
        amountIn: "1000000",
        amountOut: "2000000",
        feeAmount: "10000",
        feeBps: 100,
        sponsorCostLamports: null,
        sponsorReimbursementLamports: null,
        sponsorCostEstimated: null,
      },
    ]);
  });

  test("stores finance events once in the append-only ledger", () => {
    const txDb = TransactionHistory.getInstance();
    const financeEvent = {
      eventId: "program:sig-finance:game:game-1",
      source: "program" as const,
      category: "game_fee" as const,
      kind: "earned" as const,
      signature: "sig-finance",
      account: "game-1",
      mint: "TIMBA-mint",
      amountRaw: "12345",
      networkFeeLamports: "5000",
      timestamp: 1500,
      slot: 42,
    };

    txDb.recordFinanceEvent(financeEvent);
    txDb.recordFinanceEvent(financeEvent);

    expect(txDb.getFinanceEvents(1000, 2000)).toContainEqual(financeEvent);
    expect(
      txDb.getFinanceEvents(1000, 2000).filter(({ eventId }) => eventId === financeEvent.eventId),
    ).toHaveLength(1);
  });

  test("persists resumable finance backfill cursors and progress", () => {
    const txDb = TransactionHistory.getInstance();
    txDb.ensureFinanceBackfillSource({
      sourceKey: "program:test",
      sourceType: "program",
      address: "11111111111111111111111111111111",
      startTimeMs: 1_000,
    });

    expect(txDb.getNextFinanceBackfillSource()).toMatchObject({
      sourceKey: "program:test",
      beforeSignature: null,
      completed: false,
      processedTransactions: 0,
    });

    txDb.advanceFinanceBackfillSource("program:test", "signature-1", false, 1);
    txDb.recordFinanceBackfillError("program:test", "429 Too Many Requests");
    expect(txDb.getFinanceBackfillProgress()).toEqual({
      totalSources: 1,
      completedSources: 0,
      processedTransactions: 1,
      lastError: "429 Too Many Requests",
    });

    txDb.advanceFinanceBackfillSource("program:test", "signature-2", true, 1);
    expect(txDb.getNextFinanceBackfillSource()).toBeNull();
    expect(txDb.getFinanceBackfillProgress()).toEqual({
      totalSources: 1,
      completedSources: 1,
      processedTransactions: 2,
      lastError: null,
    });
  });
});

describe("TransactionHistory query helpers", () => {
  beforeEach(() => {
    resetTestDatabase("transaction-history.sqlite");
    TransactionHistory.resetForTesting();
  });

  test("keeps a failed source checkpoint and moves to the oldest pending source", () => {
    const history = TransactionHistory.getInstance();
    const clock = spyOn(Date, "now").mockReturnValue(1_000);
    const source = {
      sourceType: "program" as const,
      address: "11111111111111111111111111111111",
      startTimeMs: 123,
    };
    const error = "x".repeat(500) + " not part of the stored error";
    try {
      history.ensureFinanceBackfillSource({ ...source, sourceKey: "b" });
      history.ensureFinanceBackfillSource({ ...source, sourceKey: "a" });
      expect(history.getNextFinanceBackfillSource()?.sourceKey).toBe("a");

      clock.mockReturnValue(2_000);
      history.advanceFinanceBackfillSource("a", "checkpoint", false, 4);
      history.recordFinanceBackfillError("a", error);
      history.ensureFinanceBackfillSource({ ...source, sourceKey: "a", startTimeMs: 999 });
      expect(history.getFinanceBackfillProgress()).toEqual({
        totalSources: 2,
        completedSources: 0,
        processedTransactions: 4,
        lastError: "x".repeat(500),
      });
      expect(history.getNextFinanceBackfillSource()?.sourceKey).toBe("b");

      clock.mockReturnValue(3_000);
      history.advanceFinanceBackfillSource("b", "finished", true, 1);
      expect(history.getNextFinanceBackfillSource()).toMatchObject({
        sourceKey: "a",
        beforeSignature: "checkpoint",
        startTimeMs: 123,
        lastError: "x".repeat(500),
        processedTransactions: 4,
      });
      history.advanceFinanceBackfillSource("a", "recovered", true, 2);
      expect(history.getNextFinanceBackfillSource()).toBeNull();
      expect(history.getFinanceBackfillProgress()).toEqual({
        totalSources: 2,
        completedSources: 2,
        processedTransactions: 7,
        lastError: null,
      });
    } finally {
      clock.mockRestore();
    }
  });

  test("TransactionHistory: query helpers and cleanup", () => {
    const db = TransactionHistory.getInstance();
    const now = Date.now();

    // Insert mixed transactions
    const base = {
      user: "userA",
      signature: (s: string) => `${s}-${Math.random().toString(36).slice(2, 8)}`,
    };

    const tx1 = createTransactionRecord(
      base.user,
      "BUY",
      base.signature("sig1"),
      "SOL",
      "PUMP",
      "1",
      "100",
      "SUCCESS",
    );
    tx1.timestamp = now - 1000;
    const tx2 = createTransactionRecord(
      base.user,
      "SELL",
      base.signature("sig2"),
      "PUMP",
      "SOL",
      "50",
      "0.5",
      "FAILED",
    );
    tx2.timestamp = now - 500;
    const tx3 = createTransactionRecord(
      base.user,
      "SWAP",
      base.signature("sig3"),
      "SOL",
      "USDC",
      "0.1",
      "15",
      "SUCCESS",
    );
    tx3.timestamp = now;

    db.addTransaction(tx1);
    db.addTransaction(tx2);
    db.addTransaction(tx3);

    // Filters
    const byType = db.getUserHistoryByType(base.user, "BUY", 5);
    expect(byType.length).toBe(1);
    expect(byType[0]!.transaction_type).toBe("BUY");

    const recent = db.getRecentTransactions(5);
    expect(recent.length).toBe(2); // two SUCCESS

    const count = db.getUserTransactionCount(base.user);
    expect(count).toBe(3);

    // Cleanup: set a far-future keep window to avoid deletions
    const removedNone = db.cleanOldTransactions(3650);
    expect(removedNone).toBe(0);
  });

  test("keeps pending transactions and keeps completed ones at the exact 90-day limit", () => {
    const history = TransactionHistory.getInstance();
    const now = 1_730_000_000_000;
    const cutoff = now - 7_776_000_000;
    const clock = spyOn(Date, "now").mockReturnValue(now);
    try {
      for (const [signature, offset, status] of [
        ["old-success", -1, "SUCCESS"],
        ["old-failed", -2, "FAILED"],
        ["old-pending", -3, "PENDING"],
        ["at-limit", 0, "SUCCESS"],
        ["after-limit", 1, "FAILED"],
      ] as const) {
        const transaction = createTransactionRecord(
          "retention",
          "BUY",
          signature,
          "SOL",
          "TOK",
          "1",
          "2",
          status,
        );
        history.addTransaction({ ...transaction, timestamp: cutoff + offset });
      }
      expect(history.cleanOldTransactions()).toBe(2);
      expect(history.getUserHistory("retention").map(({ signature }) => signature)).toEqual([
        "after-limit",
        "at-limit",
        "old-pending",
      ]);
      expect(history.cleanOldTransactions()).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("TransactionHistory close", () => {
  test("close releases the database handle so later queries fail", () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-history-close-"));
    const previousDir = process.env["BOT_DB_DIR"];
    const opened: TransactionHistory[] = [];
    try {
      process.env["BOT_DB_DIR"] = dir;
      // Closing an owned connection must not close the singleton used by the bot.
      const db = Reflect.construct(TransactionHistory, []) as TransactionHistory;
      opened.push(db);
      db.addTransaction(
        createTransactionRecord(
          "closed-user",
          "BUY",
          "sig-close",
          "SOL",
          "PUMP",
          "1",
          "2",
          "SUCCESS",
        ),
      );
      expect(db.getUserTransactionCount("closed-user")).toBe(1);

      db.close();

      const errorSpy = spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(db.getUserHistory("closed-user")).toEqual([]);
        expect(errorSpy).toHaveBeenCalledWith("Error getting user history:", expect.any(Error));
      } finally {
        errorSpy.mockRestore();
      }

      resetTestDatabase("transaction-history.sqlite");
      const reopened = Reflect.construct(TransactionHistory, []) as TransactionHistory;
      opened.push(reopened);
      expect(reopened).not.toBe(db);
      expect(reopened.getUserHistory("closed-user")).toEqual([]);
    } finally {
      for (const db of opened) db.close();
      if (previousDir === undefined) delete process.env["BOT_DB_DIR"];
      else process.env["BOT_DB_DIR"] = previousDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
