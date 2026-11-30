import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  TransactionHistory,
  createTransactionRecord,
  formatTransactionForDisplay,
  type SwapStatRecord,
  type TransactionRecord,
} from "../src/utils/transaction-history";
import { getTestDatabasePath, resetTestDatabase } from "./helpers/database";

const dbFile = "transaction-history.sqlite";

const withRawDatabase = <T>(fn: (raw: Database) => T): T => {
  const raw = new Database(getTestDatabasePath(dbFile), { create: true });
  try {
    return fn(raw);
  } finally {
    raw.close();
  }
};

const record = (signature: string, overrides: Partial<TransactionRecord> = {}) => ({
  ...createTransactionRecord("user-f", "BUY", signature, "SOL", "TOK", "1", "10", "SUCCESS"),
  ...overrides,
});

let errorSpy: ReturnType<typeof spyOn>;
let logSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  resetTestDatabase(dbFile);
  TransactionHistory.resetForTesting();
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
  logSpy.mockRestore();
  TransactionHistory.resetForTesting();
  resetTestDatabase(dbFile);
});

const loggedErrors = () => errorSpy.mock.calls.map((call: unknown[]) => String(call[0]));

describe("swap_stats finance schema migration", () => {
  const dropSwapStats = () => withRawDatabase((raw) => raw.run("DROP TABLE IF EXISTS swap_stats"));

  afterEach(() => {
    // Rebuild swap_stats with the current schema for other files sharing the database.
    TransactionHistory.resetForTesting();
    dropSwapStats();
    TransactionHistory.getInstance();
    TransactionHistory.resetForTesting();
  });

  test("adds the fee and sponsor columns to a legacy swap_stats table", () => {
    TransactionHistory.getInstance();
    TransactionHistory.resetForTesting();
    dropSwapStats();
    withRawDatabase((raw) => {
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
          network TEXT NOT NULL DEFAULT 'mainnet',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`,
      );
      raw.run(
        `INSERT INTO swap_stats (signature, wallet, input_mint, output_mint, input_ticker,
          output_ticker, amount_in, timestamp)
         VALUES ('legacy-sig', 'wallet-f', 'in', 'out', 'IN', 'OUT', '5', 1500)`,
      );
    });

    const db = TransactionHistory.getInstance();

    const columns = withRawDatabase((raw) =>
      (raw.query("PRAGMA table_info(swap_stats)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    expect(columns).toEqual(
      expect.arrayContaining([
        "fee_amount",
        "fee_bps",
        "sponsor_cost_lamports",
        "sponsor_reimbursement_lamports",
        "sponsor_cost_estimated",
      ]),
    );
    expect(db.getSwapsByWallet("wallet-f")).toEqual([
      expect.objectContaining({
        signature: "legacy-sig",
        amount_in: "5",
        sponsor_cost_lamports: null,
        sponsor_reimbursement_lamports: null,
        sponsor_cost_estimated: undefined,
      }),
    ]);
    // The upgraded table accepts rows that use the new columns.
    db.recordSwap({
      signature: "new-sig",
      wallet: "wallet-f",
      input_mint: "in",
      output_mint: "out",
      fee_mint: "in",
      input_ticker: "IN",
      output_ticker: "OUT",
      amount_in: "7",
      amount_out: "8",
      referral_applied: true,
      fee_amount: "70",
      fee_bps: 100,
      timestamp: 1600,
    });
    expect(db.getReferralFees(1550, 1700)).toEqual([
      expect.objectContaining({ feeAmount: "70", feeBps: 100 }),
    ]);
  });
});

describe("swap finance evidence", () => {
  const openHistory = () => Reflect.construct(TransactionHistory, []) as TransactionHistory;

  test("keeps an exact zero cost distinct from estimates and unknown costs after reopening the database", () => {
    const wallet = "wallet-f";
    const swap: SwapStatRecord = {
      signature: "measure",
      wallet,
      input_mint: "in",
      output_mint: "out",
      input_ticker: "IN",
      output_ticker: "OUT",
      amount_in: "7",
      referral_applied: false,
      timestamp: 2000,
    };
    const db = openHistory();
    db.recordSwap({
      ...swap,
      fee_bps: 0,
      sponsor_cost_lamports: "0",
      sponsor_reimbursement_lamports: "0",
      sponsor_cost_estimated: false,
    });
    db.recordSwap({
      ...swap,
      signature: "estimate",
      sponsor_cost_lamports: "314",
      sponsor_reimbursement_lamports: "92",
      sponsor_cost_estimated: true,
      referral_applied: true,
      timestamp: 1000,
      network: "devnet",
    });
    db.recordSwap({ ...swap, signature: "unknown", timestamp: 3000 });
    db.recordSwap({ ...swap, signature: "other-wallet", wallet: "different" });
    db.recordSwap({ ...swap, sponsor_cost_estimated: true, sponsor_cost_lamports: "999" });
    db.close();

    const reopened = openHistory();
    const readSwaps = () => {
      try {
        return reopened.getSwapsByWallet(wallet);
      } finally {
        reopened.close();
      }
    };
    expect(readSwaps()).toEqual([
      expect.objectContaining({
        signature: "estimate",
        sponsor_cost_lamports: "314",
        sponsor_reimbursement_lamports: "92",
        sponsor_cost_estimated: true,
        referral_applied: true,
        network: "devnet",
      }),
      expect.objectContaining({
        signature: "measure",
        sponsor_cost_lamports: "0",
        sponsor_reimbursement_lamports: "0",
        sponsor_cost_estimated: false,
        referral_applied: false,
        fee_bps: 0,
        network: "mainnet",
      }),
      expect.objectContaining({
        signature: "unknown",
        sponsor_cost_lamports: null,
        sponsor_reimbursement_lamports: null,
        sponsor_cost_estimated: undefined,
      }),
    ]);
  });
});

describe("TransactionHistory error handling", () => {
  test("stores exact optional amounts and separates blank values from zero", () => {
    const db = TransactionHistory.getInstance();
    db.addTransaction(
      record("provided", {
        amount_out: "9007199254740993.1234",
        price_impact: "-0.25",
        fee: "0.000000001",
        network: "devnet",
      }),
    );
    db.addTransaction(
      record("zero", { amount_out: "0", price_impact: "0", fee: "0", network: "" }),
    );
    db.addTransaction(record("blank", { amount_out: "", price_impact: "", fee: "" }));

    const stored = withRawDatabase((raw) =>
      raw
        .query(
          "SELECT signature, amount_out, price_impact, fee, network FROM transaction_history ORDER BY signature",
        )
        .all(),
    );
    expect(stored).toEqual([
      { signature: "blank", amount_out: null, price_impact: null, fee: null, network: "mainnet" },
      {
        signature: "provided",
        amount_out: "9007199254740993.1234",
        price_impact: "-0.25",
        fee: "0.000000001",
        network: "devnet",
      },
      { signature: "zero", amount_out: "0", price_impact: "0", fee: "0", network: "mainnet" },
    ]);
  });

  test("applies the history offset after filtering the user and sorting newest first", () => {
    const db = TransactionHistory.getInstance();
    db.addTransaction(record("middle", { timestamp: 2 }));
    db.addTransaction(record("oldest", { timestamp: 1 }));
    db.addTransaction(record("someone-else", { user_id: "other-user", timestamp: 4 }));
    db.addTransaction(record("newest", { timestamp: 3 }));

    expect(db.getUserHistory("user-f", 1, 1).map((row) => row.signature)).toEqual(["middle"]);
    expect(db.getUserHistory("user-f", 1, 2).map((row) => row.signature)).toEqual(["oldest"]);
    expect(db.getUserHistory("user-f", 1, 3)).toEqual([]);
  });

  test("keeps block height zero distinct from an unknown height on insert and update", () => {
    const db = TransactionHistory.getInstance();
    db.addTransaction(record("high-at-insert", { block_height: 321 }));
    db.addTransaction(record("known-at-insert", { block_height: 0 }));
    db.addTransaction(record("known-at-update", { status: "PENDING" }));
    db.addTransaction(record("still-unknown"));
    db.updateTransactionStatus("known-at-update", "SUCCESS", 0);
    const rows = withRawDatabase((raw) =>
      raw
        .query<
          {
            signature: string;
            status: string;
            block_height: number | null;
          },
          []
        >("SELECT signature, status, block_height FROM transaction_history ORDER BY signature")
        .all(),
    );
    expect(rows).toEqual([
      { signature: "high-at-insert", status: "SUCCESS", block_height: 321 },
      { signature: "known-at-insert", status: "SUCCESS", block_height: 0 },
      { signature: "known-at-update", status: "SUCCESS", block_height: 0 },
      { signature: "still-unknown", status: "SUCCESS", block_height: null },
    ]);
  });

  test("addTransaction logs and rethrows on a duplicate signature", () => {
    const db = TransactionHistory.getInstance();
    db.addTransaction(record("dup-sig"));
    errorSpy.mockClear();

    expect(() => db.addTransaction(record("dup-sig"))).toThrow(/UNIQUE/i);
    expect(loggedErrors()).toContain("Error adding transaction record:");
    expect(db.getUserTransactionCount("user-f")).toBe(1);
  });

  describe("when the transaction table is gone", () => {
    let db: TransactionHistory;
    beforeEach(() => {
      db = TransactionHistory.getInstance();
      db.addTransaction(record("pending-sig", { status: "PENDING" }));
      (db as unknown as { db: Database }).db.run("DROP TABLE transaction_history");
      errorSpy.mockClear();
    });

    test("updateTransactionStatus swallows the failure and logs it", () => {
      expect(() => db.updateTransactionStatus("pending-sig", "SUCCESS", 10)).not.toThrow();
      expect(loggedErrors()).toContain("Error updating transaction status:");
    });

    test("history readers fall back to empty results and zero counts", () => {
      expect(db.getUserHistory("user-f")).toEqual([]);
      expect(loggedErrors()).toContain(
        "[TransactionHistory DB] Error during getting user history:",
      );
      expect(loggedErrors()).toContain("Error getting user history:");

      expect(db.getUserHistoryByType("user-f", "BUY")).toEqual([]);
      expect(loggedErrors()).toContain(
        "[TransactionHistory DB] Error during getting user history by type:",
      );
      expect(loggedErrors()).toContain("Error getting user history by type:");

      expect(db.getUserTransactionCount("user-f")).toBe(0);
      expect(loggedErrors()).toContain(
        "[TransactionHistory DB] Error during getting transaction count:",
      );
      expect(loggedErrors()).toContain("Error getting transaction count:");

      expect(db.getRecentTransactions(5)).toEqual([]);
      expect(loggedErrors()).toContain(
        "[TransactionHistory DB] Error during getting recent transactions:",
      );
      expect(loggedErrors()).toContain("Error getting recent transactions:");

      expect(db.cleanOldTransactions(1)).toBe(0);
      expect(loggedErrors()).toContain(
        "[TransactionHistory DB] Error during cleaning old transactions:",
      );
      expect(loggedErrors()).toContain("Error cleaning old transactions:");
    });
  });
});

describe("formatTransactionForDisplay icons and links", () => {
  test("keeps an omitted status pending until confirmed failed, and only then permits expiry", () => {
    const firstSeen = 1_800_000_000_000;
    let now = firstSeen;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const db = TransactionHistory.getInstance();
      const signature = "unsigned-tx-fixture";
      db.addTransaction(createTransactionRecord("user-f", "SWAP", signature, "SOL", "TOK", "0.25"));
      const pending = db.getUserHistory("user-f")[0];
      expect(pending).toMatchObject({ signature, status: "PENDING", timestamp: firstSeen });
      if (!pending) throw new Error("Pending transaction is missing");
      expect(formatTransactionForDisplay(pending).split("\n")[0]).toBe("⏳🔀 0.25 SOL");

      now += 91 * 86_400_000;
      expect(db.cleanOldTransactions()).toBe(0);
      db.updateTransactionStatus(signature, "FAILED", 0);
      const failed = db.getUserHistory("user-f")[0];
      expect(failed).toMatchObject({ signature, status: "FAILED", block_height: 0 });
      if (!failed) throw new Error("Failed transaction is missing");
      expect(formatTransactionForDisplay(failed).split("\n")[0]).toBe("❌🔀 0.25 SOL");
      expect(db.cleanOldTransactions()).toBe(1);
      expect(db.getUserHistory("user-f")).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  test.each([
    ["FAILED", undefined, "TOK", "❌🟢 1 SOL"],
    ["PENDING", "7", "", "⏳🟢 1 SOL"],
    ["SUCCESS", "0", "TOK", "✅🟢 1 SOL → 0 TOK"],
  ] as const)(
    "formats the %s buy with only a complete output amount",
    (status, amount, token, expected) => {
      const text = formatTransactionForDisplay(
        record("sig", { status, amount_out: amount, to_token: token }),
      );
      expect(text.split("\n")[0]).toBe(expected);
    },
  );

  test("uses a distinct icon for each transaction type", () => {
    const iconFor = (type: string) =>
      formatTransactionForDisplay(record(`sig-${type}`, { transaction_type: type as any }));

    expect(iconFor("DEPOSIT")).toContain("💰");
    expect(iconFor("WITHDRAW")).toContain("💸");
    expect(iconFor("WRAP")).toContain("🔄");
    expect(iconFor("SWAP")).toContain("🔀");
    expect(iconFor("SELL")).toContain("🔴");
    // Unknown types fall back to the generic chart icon.
    expect(iconFor("MYSTERY")).toContain("📊");
  });

  test("shows a plain View label when the network has no explorer and there is no signature", () => {
    const text = formatTransactionForDisplay(record("", { network: "localnet" }));

    expect(text).toContain("• View");
    expect(text).not.toContain("solscan.io");
  });
});
