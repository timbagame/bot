import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { FaucetDatabase } from "../src/utils/faucet-database";
import { STATEMENT_FAILURE, useDatabaseErrorHarness } from "./helpers/database-errors";

describe("FaucetDatabase error context", () => {
  const { dir, failStatement, errorLabels, track } = useDatabaseErrorHarness(
    "faucet-database-error-context",
  );

  const open = (): FaucetDatabase => track(Reflect.construct(FaucetDatabase, []) as FaucetDatabase);
  const label = (operation: string): string => `[Faucet DB] Error during ${operation}:`;

  const createFaucet = (db: FaucetDatabase, expiresAt = 10_000) =>
    db.createFaucet({
      creatorId: 10n,
      chatId: -100,
      creatorDisplayName: "@creator",
      tokenMint: "mint",
      tokenTicker: "TOK",
      decimals: 2,
      isSol: false,
      amountPerClaim: 100,
      maxClaims: 2,
      displayAmount: "1 TOK",
      createdAt: 1_000,
      expiresAt,
    });

  /** The step name, a part of its SQL, the data it needs, and the call that runs it. */
  type Case = [
    operation: string,
    part: string,
    prepare: (db: FaucetDatabase) => unknown,
    action: (db: FaucetDatabase) => unknown,
  ];
  const nothing = (): void => {};
  const cases: Case[] = [
    ["creating faucet", "INSERT INTO faucets", nothing, (db) => createFaucet(db)],
    ["saving message id", "SET message_id = ?", nothing, (db) => db.setMessageId(1, 2)],
    ["loading faucet", "SELECT * FROM faucets WHERE id = ?", nothing, (db) => db.getFaucet(1)],
    [
      "loading faucet claim",
      "SELECT * FROM faucet_claims WHERE faucet_id = ? AND telegram_id = ?",
      nothing,
      (db) => db.getClaim(1, 1n),
    ],
    [
      "counting paid faucet claims",
      "COUNT(*) AS count FROM faucet_claims WHERE faucet_id = ? AND status = 'paid'",
      createFaucet,
      (db) => db.getProgress(1),
    ],
    [
      "counting unsettled faucet claims",
      "AND status IN ('processing', 'submitted')",
      createFaucet,
      (db) => db.getProgress(1),
    ],
    [
      "loading faucet collectors",
      "claimant_display_name AS displayName",
      createFaucet,
      (db) => db.getProgress(1),
    ],
    [
      "loading reserved faucet amounts",
      "SELECT id, amount_per_claim, max_claims",
      nothing,
      (db) => db.getReservedAmount(10n, "mint", false, 2_000),
    ],
    ["expiring due faucets", "RETURNING *", nothing, (db) => db.expireDue(2_000)],
    [
      "expiring faucet",
      "SET status = 'expired' WHERE id = ?",
      (db) => createFaucet(db, 1_500),
      (db) => db.reserveClaim(1, 1n, 2_000),
    ],
    [
      "retrying faucet claim",
      "SET status = 'processing'",
      (db) => {
        createFaucet(db);
        db.reserveClaim(1, 1n, 2_000);
        db.failClaim(1, 1n, "failed", 2_001);
      },
      (db) => db.reserveClaim(1, 1n, 2_002),
    ],
    [
      "reserving faucet claim",
      "INSERT INTO faucet_claims",
      createFaucet,
      (db) => db.reserveClaim(1, 1n, 2_000),
    ],
    [
      "recording submitted faucet transaction",
      "SET status = 'submitted'",
      nothing,
      (db) => db.recordClaimSignature(1, 1n, "sig", 2_000),
    ],
    [
      "loading submitted faucet claims",
      "transaction_signature IS NOT NULL",
      nothing,
      (db) => db.getSubmittedClaims(),
    ],
    [
      "loading stale faucet claims",
      "SELECT faucet_id, telegram_id FROM faucet_claims",
      nothing,
      (db) => db.releaseStaleProcessing(2_000, 3_000),
    ],
    [
      "releasing interrupted faucet claim",
      "interrupted before submission",
      (db) => {
        createFaucet(db);
        db.reserveClaim(1, 1n, 1_000);
      },
      (db) => db.releaseStaleProcessing(2_000, 3_000),
    ],
    [
      "completing faucet claim",
      "SET status = 'paid'",
      nothing,
      (db) => db.completeClaim(1, 1n, "sig", 2_000),
    ],
    [
      "completing faucet",
      "SET status = 'completed'",
      nothing,
      (db) => db.completeClaim(1, 1n, "sig", 2_000),
    ],
    [
      "loading pending faucet notifications",
      "notification_status = 'pending'\n",
      nothing,
      (db) => db.getPendingNotifications(2_000),
    ],
    [
      "marking faucet notification sent",
      "SET notification_status = 'sent'",
      nothing,
      (db) => db.markNotificationSent(1, 1n),
    ],
    [
      "recording faucet notification failure",
      "notification_attempts = notification_attempts + 1",
      nothing,
      (db) => db.recordNotificationFailure(1, 1n, "failed", null),
    ],
    [
      "failing faucet claim",
      "SET status = 'failed', last_error = ?",
      nothing,
      (db) => db.failClaim(1, 1n, "failed", 2_000),
    ],
    ["marking faucet empty", "SET status = 'empty'", nothing, (db) => db.markFaucetEmpty(1)],
    ["migrating faucet chat id", "SET chat_id = ?", nothing, (db) => db.migrateChatId(-100, -200)],
    [
      "cancelling faucet",
      "SET status = 'cancelled'",
      createFaucet,
      (db) => db.cancelFaucet(1, 10n),
    ],
  ];

  test.each(cases)("a failed statement is logged as %s", (operation, part, prepare, action) => {
    const db = open();
    prepare(db);
    failStatement(part);

    expect(() => action(db)).toThrow(STATEMENT_FAILURE);

    expect(errorLabels()).toEqual([label(operation)]);
  });

  /** The tables as they were before the display names and the payment notifications. */
  const legacyTables = (): void => {
    const raw = new Database(join(dir(), "faucets.sqlite"), { create: true });
    try {
      raw.run(
        `CREATE TABLE faucets (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          creator_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          message_id INTEGER,
          token_mint TEXT NOT NULL,
          token_ticker TEXT NOT NULL,
          decimals INTEGER NOT NULL,
          is_sol INTEGER NOT NULL DEFAULT 0,
          amount_per_claim TEXT NOT NULL,
          max_claims INTEGER NOT NULL,
          display_amount TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        )`,
      );
      raw.run(
        `CREATE TABLE faucet_claims (
          faucet_id INTEGER NOT NULL,
          telegram_id TEXT NOT NULL,
          status TEXT NOT NULL,
          transaction_signature TEXT,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (faucet_id, telegram_id)
        )`,
      );
    } finally {
      raw.close();
    }
  };

  test.each([
    ["adding faucet creator display name", "ADD COLUMN creator_display_name"],
    ["adding faucet claim claimant_display_name", "ADD COLUMN claimant_display_name"],
    ["adding faucet claim notification_status", "ADD COLUMN notification_status"],
    ["adding faucet claim notification_error", "ADD COLUMN notification_error"],
    ["adding faucet claim notification_attempts", "ADD COLUMN notification_attempts"],
    ["adding faucet claim notification_next_attempt_at", "ADD COLUMN notification_next_attempt_at"],
  ])("a failed schema upgrade step is logged as %s", (operation, part) => {
    legacyTables();
    failStatement(part);

    expect(open).toThrow(STATEMENT_FAILURE);

    expect(errorLabels()).toEqual([label(operation)]);
  });

  test("a current database needs no schema upgrade statement", () => {
    open();
    failStatement("ALTER TABLE");

    expect(open).not.toThrow();
  });
});
