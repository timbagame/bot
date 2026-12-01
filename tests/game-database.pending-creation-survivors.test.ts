import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GameDatabase, type PendingGameCreationRecord } from "../src/utils/game-database";

type PendingInput = Parameters<GameDatabase["savePendingGameCreation"]>[0];

const NOW = 1_700_000_000_000;
const GAME = "PENDING_1";
// 600 characters whose first 500 differ from the rest, so a cut at 500 is visible.
const LONG_ERROR = `${"a".repeat(499)}b${"c".repeat(100)}`;
const CUT_ERROR = `${"a".repeat(499)}b`;

function pendingInput(overrides: Partial<PendingInput> = {}): PendingInput {
  return {
    gameAddress: GAME,
    creatorTelegramId: "1001",
    amount: 100,
    gameType: "coinflip",
    tokenMint: "FAKE_MINT",
    tokenTicker: "FAKE",
    maxPlayers: 2,
    minPlayers: 2,
    chatId: 55,
    timeoutSeconds: 60,
    expiresAt: NOW + 60_000,
    transactionSignature: "SIG_ONE",
    now: NOW,
    ...overrides,
  };
}

describe("GameDatabase pending game creation edge cases", () => {
  let dir: string;
  let originalDir: string | undefined;
  let db: GameDatabase;
  let logSpy: ReturnType<typeof spyOn>;
  let readSpy: ReturnType<typeof spyOn> | undefined;

  function stored(): PendingGameCreationRecord {
    const record = db.getPendingGameCreation(GAME);
    if (!record) throw new Error(`Expected a pending game creation for ${GAME}`);
    return record;
  }

  /**
   * Make the next read of the row return a snapshot taken before a concurrent
   * writer changed it, as when another process writes between our read and
   * our compare-and-set update.
   */
  function serveStaleSnapshotOnce(snapshot: PendingGameCreationRecord): void {
    readSpy = spyOn(db, "getPendingGameCreation").mockImplementationOnce(() => snapshot);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "game-db-pending-survivors-"));
    originalDir = process.env["BOT_DB_DIR"];
    process.env["BOT_DB_DIR"] = dir;
    logSpy = spyOn(console, "log").mockImplementation(() => {});
    const created: unknown = Reflect.construct(GameDatabase, []);
    if (!(created instanceof GameDatabase)) throw new Error("GameDatabase was not constructed");
    db = created;
  });

  afterEach(() => {
    readSpy?.mockRestore();
    readSpy = undefined;
    Reflect.get(db, "db").close();
    logSpy.mockRestore();
    if (originalDir === undefined) delete process.env["BOT_DB_DIR"];
    else process.env["BOT_DB_DIR"] = originalDir;
    rmSync(dir, { recursive: true, force: true });
  });

  describe("savePendingGameCreation", () => {
    test("saves a prepared creation again while it is still prepared", () => {
      db.savePendingGameCreation(pendingInput({ state: "prepared" }));

      expect(() =>
        db.savePendingGameCreation(
          pendingInput({ state: "prepared", creatorDisplayName: "Later Name" }),
        ),
      ).not.toThrow();
      expect(stored()).toMatchObject({ state: "prepared", creator_display_name: "Later Name" });
    });

    test("stores the creator name and leaves privacy unknown when it is not given", () => {
      db.savePendingGameCreation(pendingInput({ creatorDisplayName: "Fictional Creator" }));

      expect(stored()).toMatchObject({
        creator_display_name: "Fictional Creator",
        is_private: null,
        state: "confirmed",
      });
    });

    test("stores a public game as 0 and a private game as 1", () => {
      db.savePendingGameCreation(pendingInput({ isPrivate: false }));
      db.savePendingGameCreation(
        pendingInput({ gameAddress: "PRIVATE_1", transactionSignature: "SIG_P", isPrivate: true }),
      );

      expect(stored().is_private).toBe(0);
      expect(db.getPendingGameCreation("PRIVATE_1")?.is_private).toBe(1);
    });

    test("fails closed when the creation request receipt cannot be stored", () => {
      // NaN binds as NULL, so INSERT OR IGNORE skips the receipt row and the
      // read-back finds nothing. The save must refuse, not crash on the lookup.
      expect(() =>
        db.savePendingGameCreation(pendingInput({ chatId: Number.NaN, replyToMessageId: 7 })),
      ).toThrow("Game request already submitted");
      expect(db.getPendingGameCreation(GAME)).toBeNull();
    });

    test("lets a submitted record advance to a later state or keep its state", () => {
      db.savePendingGameCreation(pendingInput({ state: "submitted" }));

      db.savePendingGameCreation(pendingInput({ now: NOW + 10 }));
      expect(stored()).toMatchObject({ state: "submitted", updated_at: NOW + 10 });

      db.savePendingGameCreation(pendingInput({ state: "confirmed", now: NOW + 20 }));
      expect(stored()).toMatchObject({ state: "confirmed", updated_at: NOW + 20 });
    });
  });

  describe("stored errors are cut to 500 characters", () => {
    test("scheduleGameCreationRecovery", () => {
      db.savePendingGameCreation(pendingInput({ state: "submitted" }));

      db.scheduleGameCreationRecovery(GAME, "SIG_ONE", LONG_ERROR, NOW + 5000, null, NOW + 1);

      expect(stored()).toMatchObject({
        last_error: CUT_ERROR,
        attempts: 1,
        next_attempt_at: NOW + 5000,
      });
    });

    test("failPreparedGameCreationIfCurrent", () => {
      db.savePendingGameCreation(pendingInput({ state: "prepared" }));

      expect(db.failPreparedGameCreationIfCurrent(GAME, LONG_ERROR, NOW + 1)).toBe(true);

      expect(stored()).toMatchObject({ state: "failed", last_error: CUT_ERROR });
    });

    test("setPendingGameCreationState", () => {
      db.savePendingGameCreation(pendingInput({ state: "submitted" }));

      db.setPendingGameCreationState(GAME, "unknown", { error: LONG_ERROR, now: NOW + 1 });

      expect(stored()).toMatchObject({ state: "unknown", last_error: CUT_ERROR });
    });

    test("recordPendingGameCreationAttempt", () => {
      db.savePendingGameCreation(pendingInput({ state: "submitted" }));

      db.recordPendingGameCreationAttempt(GAME, LONG_ERROR, NOW + 5000, NOW + 1);

      expect(stored()).toMatchObject({
        last_error: CUT_ERROR,
        attempts: 1,
        next_attempt_at: NOW + 5000,
        updated_at: NOW + 1,
      });
    });
  });

  describe("setPendingGameCreationState", () => {
    test("lets a prepared record stay prepared and records the error", () => {
      db.savePendingGameCreation(pendingInput({ state: "prepared" }));

      db.setPendingGameCreationState(GAME, "prepared", { error: "rpc timeout", now: NOW + 3 });

      expect(stored()).toMatchObject({
        state: "prepared",
        last_error: "rpc timeout",
        next_attempt_at: NOW + 3,
        updated_at: NOW + 3,
      });
    });
  });

  describe("finishPendingGameCreationSubmission", () => {
    test("uses the supplied time for the retry and update times", () => {
      db.savePendingGameCreation(pendingInput({ state: "prepared" }));
      expect(db.claimPendingGameCreationSubmission(GAME, "lease-a", NOW + 1000, NOW)).toEqual({
        acquired: true,
      });

      expect(
        db.finishPendingGameCreationSubmission(GAME, "lease-a", "unknown", { now: NOW + 7 }),
      ).toBe(true);

      expect(stored()).toMatchObject({
        state: "unknown",
        submission_lease_id: null,
        next_attempt_at: NOW + 7,
        updated_at: NOW + 7,
      });
    });
  });

  describe("conditional writes with an empty expected-state list", () => {
    test("setPendingGameCreationStateIfCurrent returns false and changes nothing", () => {
      db.savePendingGameCreation(pendingInput({ state: "submitted" }));
      const before = stored();

      expect(db.setPendingGameCreationStateIfCurrent(GAME, [], "failed", { now: NOW + 1 })).toBe(
        false,
      );
      expect(stored()).toEqual(before);
    });

    test("clearPendingGameCreationIfState returns false and keeps the row", () => {
      db.savePendingGameCreation(pendingInput({ state: "failed" }));

      expect(db.clearPendingGameCreationIfState(GAME, [])).toBe(false);
      expect(stored().state).toBe("failed");
    });
  });

  describe("claimPendingGameCreationSubmission", () => {
    test("reports a confirmed record as terminal even while an old lease is still active", () => {
      db.savePendingGameCreation(pendingInput({ state: "prepared" }));
      expect(db.claimPendingGameCreationSubmission(GAME, "lease-a", NOW + 1000, NOW)).toEqual({
        acquired: true,
      });
      // Confirming without clearing the lease leaves lease-a on a terminal row.
      expect(
        db.setPendingGameCreationStateIfCurrent(GAME, ["submitted"], "confirmed", {
          submissionLeaseId: "lease-a",
          now: NOW + 1,
        }),
      ).toBe(true);

      expect(db.claimPendingGameCreationSubmission(GAME, "lease-b", NOW + 2000, NOW + 2)).toEqual({
        acquired: false,
        reason: "terminal",
        state: "confirmed",
      });
      expect(stored()).toMatchObject({ state: "confirmed", submission_lease_id: "lease-a" });
    });

    describe("when the transaction is replaced and claimed after our read", () => {
      let stale: PendingGameCreationRecord;

      beforeEach(() => {
        db.savePendingGameCreation(pendingInput({ state: "submitted" }));
        stale = stored();
        expect(
          db.replaceExpiredGameCreation(
            GAME,
            "SIG_ONE",
            {
              signature: "SIG_TWO",
              blockhash: "FAKE_HASH",
              lastValidBlockHeight: 10,
              wire: "d2lyZQ==",
            },
            NOW,
          ),
        ).toBe(true);
      });

      test("does not report another worker's lease that expires exactly now", () => {
        expect(db.claimPendingGameCreationSubmission(GAME, "lease-b", NOW + 5, NOW)).toEqual({
          acquired: true,
        });
        serveStaleSnapshotOnce(stale);

        expect(db.claimPendingGameCreationSubmission(GAME, "lease-a", NOW + 1000, NOW + 5)).toEqual(
          { acquired: false, reason: "in-flight", state: "submitted" },
        );
        expect(stored()).toMatchObject({
          transaction_signature: "SIG_TWO",
          submission_lease_id: "lease-b",
        });
      });

      test("does not report this worker's own lease as a competing lease", () => {
        expect(db.claimPendingGameCreationSubmission(GAME, "lease-a", NOW + 1000, NOW)).toEqual({
          acquired: true,
        });
        serveStaleSnapshotOnce(stale);

        expect(db.claimPendingGameCreationSubmission(GAME, "lease-a", NOW + 2000, NOW + 1)).toEqual(
          { acquired: false, reason: "in-flight", state: "submitted" },
        );
        expect(stored()).toMatchObject({
          transaction_signature: "SIG_TWO",
          submission_lease_id: "lease-a",
          submission_lease_expires_at: NOW + 1000,
        });
      });
    });
  });

  describe("replaceExpiredGameCreation", () => {
    const replacement = {
      signature: "SIG_TWO",
      blockhash: "FAKE_HASH",
      lastValidBlockHeight: 10,
      wire: "d2lyZQ==",
    };

    test("refuses when the row as read has another signature, even if the row now matches", () => {
      db.savePendingGameCreation(pendingInput({ state: "submitted" }));
      serveStaleSnapshotOnce({ ...stored(), transaction_signature: "SIG_OLD" });

      expect(db.replaceExpiredGameCreation(GAME, "SIG_ONE", replacement, NOW)).toBe(false);
      expect(stored()).toMatchObject({
        transaction_signature: "SIG_ONE",
        replacement_count: 0,
      });
    });
  });

  describe("resolvePendingGameCreation", () => {
    test("refuses when the row as read has another state, even if the row now matches", () => {
      db.savePendingGameCreation(pendingInput({ state: "submitted" }));
      serveStaleSnapshotOnce({ ...stored(), state: "prepared" });

      expect(db.resolvePendingGameCreation(GAME, "submitted", "checked", "admin", NOW + 1)).toBe(
        false,
      );
      expect(stored()).toMatchObject({ state: "submitted", resolved_by: null });
    });

    test.each([
      ["a lease that is still active", NOW + 2],
      ["a lease without an expiry time", null],
    ])(
      "refuses when the row as read has %s, even if the row now has no lease",
      (_label, expiresAt) => {
        db.savePendingGameCreation(pendingInput({ state: "submitted" }));
        serveStaleSnapshotOnce({
          ...stored(),
          submission_lease_id: "lease-b",
          submission_lease_expires_at: expiresAt,
        });

        expect(db.resolvePendingGameCreation(GAME, "submitted", "checked", "admin", NOW + 1)).toBe(
          false,
        );
        expect(stored()).toMatchObject({ state: "submitted", resolved_by: null });
      },
    );

    test("refuses a record whose lease is still active", () => {
      db.savePendingGameCreation(pendingInput({ state: "submitted" }));
      expect(db.claimPendingGameCreationSubmission(GAME, "lease-b", NOW + 5, NOW)).toEqual({
        acquired: true,
      });

      expect(db.resolvePendingGameCreation(GAME, "submitted", "checked", "admin", NOW + 4)).toBe(
        false,
      );
      expect(stored()).toMatchObject({ state: "submitted", submission_lease_id: "lease-b" });
    });

    test("resolves a record whose lease expires exactly now", () => {
      db.savePendingGameCreation(pendingInput({ state: "submitted" }));
      expect(db.claimPendingGameCreationSubmission(GAME, "lease-b", NOW + 5, NOW)).toEqual({
        acquired: true,
      });

      expect(db.resolvePendingGameCreation(GAME, "submitted", "checked", "admin", NOW + 5)).toBe(
        true,
      );
      expect(stored()).toMatchObject({
        state: "failed",
        submission_lease_id: null,
        resolved_by: "admin",
      });
    });

    test("refuses a record in another state", () => {
      db.savePendingGameCreation(pendingInput({ state: "prepared" }));

      expect(db.resolvePendingGameCreation(GAME, "submitted", "checked", "admin", NOW + 1)).toBe(
        false,
      );
      expect(stored()).toMatchObject({ state: "prepared", resolved_by: null });
    });

    test("resolves a submitted record that carries transaction evidence", () => {
      db.savePendingGameCreation(
        pendingInput({
          state: "submitted",
          transactionBlockhash: "FAKE_HASH",
          lastValidBlockHeight: 10,
          signedTransactionBase64: "c2lnbmVk",
          onChainCreatedAt: NOW - 1,
        }),
      );

      expect(db.resolvePendingGameCreation(GAME, "submitted", "checked", "admin", NOW + 1)).toBe(
        true,
      );
      expect(stored()).toMatchObject({
        state: "failed",
        resolution_reason: "checked",
        resolved_by: "admin",
      });
    });

    test("returns false when a worker claims the record between the read and the write", () => {
      db.savePendingGameCreation(pendingInput({ state: "submitted" }));
      const stale = stored();
      expect(db.claimPendingGameCreationSubmission(GAME, "lease-b", NOW + 1000, NOW)).toEqual({
        acquired: true,
      });
      serveStaleSnapshotOnce(stale);

      expect(db.resolvePendingGameCreation(GAME, "submitted", "checked", "admin", NOW + 1)).toBe(
        false,
      );
      expect(stored()).toMatchObject({
        state: "submitted",
        submission_lease_id: "lease-b",
        resolution_reason: null,
        resolved_by: null,
      });
    });
  });
});
