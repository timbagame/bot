import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GameDatabase } from "../src/utils/game-database";

type RawDb = { db: Database; run: (...args: unknown[]) => unknown };

const NOW = 1_700_000_000_000;

function pendingInput(overrides: Record<string, unknown> = {}) {
  return {
    gameAddress: "PENDING_1",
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

describe("GameDatabase pending game creation lifecycle", () => {
  let dir: string;
  let originalDir: string | undefined;
  let db: GameDatabase;
  let raw: Database;
  let logSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "game-db-pending-"));
    originalDir = process.env["BOT_DB_DIR"];
    process.env["BOT_DB_DIR"] = dir;
    logSpy = spyOn(console, "log").mockImplementation(() => {});
    db = Reflect.construct(GameDatabase, []) as GameDatabase;
    raw = (db as unknown as RawDb).db;
  });

  afterEach(() => {
    raw.close();
    logSpy.mockRestore();
    if (originalDir === undefined) delete process.env["BOT_DB_DIR"];
    else process.env["BOT_DB_DIR"] = originalDir;
    rmSync(dir, { recursive: true, force: true });
  });

  test("audit lookup returns an exact game or none and includes failed creations in order", () => {
    db.savePendingGameCreation({ ...pendingInput(), state: "submitted" });
    db.savePendingGameCreation({
      ...pendingInput({
        gameAddress: "FAILED_GAME",
        transactionSignature: "FAILED_SIG",
        now: NOW + 1,
      }),
      state: "failed",
    });

    expect(db.getPendingGameCreationAuditRecords("MISSING_GAME")).toEqual([]);
    expect(db.getPendingGameCreationAuditRecords("FAILED_GAME")).toMatchObject([
      { game_address: "FAILED_GAME", transaction_signature: "FAILED_SIG", state: "failed" },
    ]);
    expect(db.getPendingGameCreationAuditRecords().map((record) => record.game_address)).toEqual([
      "FAILED_GAME",
      "PENDING_1",
    ]);
    expect(db.getPendingGameCreations(NOW + 1).map((record) => record.game_address)).toEqual([
      "PENDING_1",
    ]);
  });

  describe("savePendingGameCreation", () => {
    test("rejects a second game for a creation request that already has a game", () => {
      db.savePendingGameCreation(pendingInput({ replyToMessageId: 7 }) as never);

      expect(() =>
        db.savePendingGameCreation(
          pendingInput({
            gameAddress: "PENDING_2",
            transactionSignature: "SIG_TWO",
            replyToMessageId: 7,
          }) as never,
        ),
      ).toThrow("Game request already submitted");
      expect(db.getPendingGameCreation("PENDING_2")).toBeNull();
      expect(db.hasGameCreationRequest("1001", 55, 7)).toBe(true);
    });

    test("updates an existing record for the same transaction, keeping stored values when omitted", () => {
      db.savePendingGameCreation(pendingInput({ state: "prepared" }) as never);

      db.savePendingGameCreation(
        pendingInput({
          state: "submitted",
          creatorDisplayName: "Fictional Creator",
          isPrivate: true,
          transactionBlockhash: "FAKE_BLOCKHASH",
          lastValidBlockHeight: 4242,
          signedTransactionBase64: "c2lnbmVk",
          replyToMessageId: 9,
          onChainCreatedAt: 1234,
          now: NOW + 10,
        }) as never,
      );

      const updated = db.getPendingGameCreation("PENDING_1");
      expect(updated).toMatchObject({
        state: "submitted",
        creator_display_name: "Fictional Creator",
        is_private: 1,
        transaction_blockhash: "FAKE_BLOCKHASH",
        last_valid_block_height: 4242,
        signed_transaction_base64: "c2lnbmVk",
        reply_to_message_id: 9,
        on_chain_created_at: 1234,
        next_attempt_at: NOW + 10,
        updated_at: NOW + 10,
      });

      // A later write without a state or optional fields leaves them alone.
      db.savePendingGameCreation(pendingInput({ now: NOW + 20 }) as never);
      const kept = db.getPendingGameCreation("PENDING_1");
      expect(kept).toMatchObject({
        state: "submitted",
        creator_display_name: "Fictional Creator",
        is_private: 1,
        transaction_blockhash: "FAKE_BLOCKHASH",
        updated_at: NOW + 20,
      });

      db.savePendingGameCreation(pendingInput({ isPrivate: false, now: NOW + 30 }) as never);
      expect(db.getPendingGameCreation("PENDING_1")?.is_private).toBe(0);
    });

    test("refuses to move a submitted record back to prepared or to swap its transaction", () => {
      db.savePendingGameCreation(pendingInput({ state: "submitted" }) as never);

      expect(() =>
        db.savePendingGameCreation(pendingInput({ state: "prepared" }) as never),
      ).toThrow("cannot be rewritten to prepared");
      expect(() =>
        db.savePendingGameCreation(pendingInput({ transactionSignature: "SIG_OTHER" }) as never),
      ).toThrow("different transaction");
      expect(db.getPendingGameCreation("PENDING_1")).toMatchObject({
        state: "submitted",
        transaction_signature: "SIG_ONE",
      });
    });
  });

  describe("setPendingGameCreationState", () => {
    test("refuses to move a submitted record back to prepared", () => {
      db.savePendingGameCreation(pendingInput({ state: "submitted" }) as never);

      expect(() => db.setPendingGameCreationState("PENDING_1", "prepared")).toThrow(
        "cannot be rewritten to prepared",
      );
      expect(db.getPendingGameCreation("PENDING_1")?.state).toBe("submitted");

      db.setPendingGameCreationState("PENDING_1", "unknown", { error: "boom", now: NOW + 5 });
      expect(db.getPendingGameCreation("PENDING_1")).toMatchObject({
        state: "unknown",
        last_error: "boom",
      });
    });
  });

  describe("claimPendingGameCreationSubmission", () => {
    test("reports a missing record", () => {
      expect(db.claimPendingGameCreationSubmission("NOPE", "lease-a", NOW + 1000, NOW)).toEqual({
        acquired: false,
        reason: "not-found",
      });
    });

    test("reports a record that is already past submission as terminal", () => {
      db.savePendingGameCreation(pendingInput({ state: "delivered" }) as never);

      expect(
        db.claimPendingGameCreationSubmission("PENDING_1", "lease-a", NOW + 1000, NOW),
      ).toEqual({ acquired: false, reason: "terminal", state: "delivered" });
    });

    test("reports in-flight when the lease has an expiry but no owner id", () => {
      db.savePendingGameCreation(pendingInput({ state: "prepared" }) as never);
      raw.exec(
        `UPDATE pending_game_creations SET submission_lease_expires_at = ${NOW + 5000} WHERE game_address = 'PENDING_1'`,
      );

      expect(
        db.claimPendingGameCreationSubmission("PENDING_1", "lease-a", NOW + 1000, NOW),
      ).toEqual({ acquired: false, reason: "in-flight", state: "prepared" });
      expect(db.getPendingGameCreation("PENDING_1")?.state).toBe("prepared");
    });

    test.each([null, NOW + 1])(
      "reports an active competing lease with expiry %p without a write",
      (expiry) => {
        db.savePendingGameCreation({ ...pendingInput(), state: "submitted" });
        raw
          .query(
            "UPDATE pending_game_creations SET submission_lease_id = ?, submission_lease_expires_at = ? WHERE game_address = ?",
          )
          .run("lease-other", expiry, "PENDING_1");
        raw.exec("PRAGMA query_only = ON");
        try {
          expect(
            db.claimPendingGameCreationSubmission("PENDING_1", "lease-new", NOW + 2, NOW),
          ).toEqual({
            acquired: false,
            reason: "in-flight",
            state: "submitted",
            leaseExpiresAt: expiry,
          });
        } finally {
          raw.exec("PRAGMA query_only = OFF");
        }
      },
    );

    test.each([-1, 0, 1] as const)(
      "fences a competing worker at lease expiry offset %i",
      (offset) => {
        db.savePendingGameCreation({ ...pendingInput(), state: "prepared" });
        expect(
          db.claimPendingGameCreationSubmission("PENDING_1", "lease-a", NOW + offset, NOW - 2),
        ).toEqual({ acquired: true });

        const result = db.claimPendingGameCreationSubmission("PENDING_1", "lease-b", NOW + 10, NOW);
        if (offset <= 0) {
          expect(result).toEqual({ acquired: true });
          expect(db.getPendingGameCreation("PENDING_1")).toMatchObject({
            submission_lease_id: "lease-b",
            submission_lease_expires_at: NOW + 10,
          });
        } else {
          expect(result).toEqual({
            acquired: false,
            reason: "in-flight",
            state: "submitted",
            leaseExpiresAt: NOW + 1,
          });
          expect(db.getPendingGameCreation("PENDING_1")).toMatchObject({
            submission_lease_id: "lease-a",
            submission_lease_expires_at: NOW + 1,
          });
        }
      },
    );

    test("allows only the current owner to renew a lease without waiting for expiry", () => {
      db.savePendingGameCreation({ ...pendingInput(), state: "prepared" });
      expect(db.claimPendingGameCreationSubmission("PENDING_1", "lease-a", NOW + 10, NOW)).toEqual({
        acquired: true,
      });
      expect(
        db.claimPendingGameCreationSubmission("PENDING_1", "lease-a", NOW + 20, NOW + 1),
      ).toEqual({ acquired: true });
      expect(db.getPendingGameCreation("PENDING_1")).toMatchObject({
        submission_lease_id: "lease-a",
        submission_lease_expires_at: NOW + 20,
      });
    });

    describe("when another writer wins the race after the pre-check", () => {
      let runSpy: ReturnType<typeof spyOn>;

      /** Let a "concurrent" statement land right before our compare-and-set update. */
      function raceWith(sql: string): void {
        runSpy = spyOn(db as unknown as RawDb, "run").mockImplementationOnce(() => {
          raw.exec(sql);
          return { changes: 0 };
        });
      }

      beforeEach(() => {
        db.savePendingGameCreation(pendingInput({ state: "prepared" }) as never);
      });

      afterEach(() => {
        runSpy.mockRestore();
      });

      test("reports the competing lease as in-flight", () => {
        raceWith(
          `UPDATE pending_game_creations SET state = 'submitted', submission_lease_id = 'lease-b', submission_lease_expires_at = ${NOW + 9000}`,
        );

        expect(
          db.claimPendingGameCreationSubmission("PENDING_1", "lease-a", NOW + 1000, NOW),
        ).toEqual({
          acquired: false,
          reason: "in-flight",
          state: "submitted",
          leaseExpiresAt: NOW + 9000,
        });
      });

      test("reports a lease without an expiry as in-flight with an unknown expiry", () => {
        raceWith(
          `UPDATE pending_game_creations SET submission_lease_id = 'lease-b', submission_lease_expires_at = NULL`,
        );

        expect(
          db.claimPendingGameCreationSubmission("PENDING_1", "lease-a", NOW + 1000, NOW),
        ).toEqual({
          acquired: false,
          reason: "in-flight",
          state: "prepared",
          leaseExpiresAt: null,
        });
      });

      test("reports a record that finished meanwhile as terminal", () => {
        raceWith(`UPDATE pending_game_creations SET state = 'delivered'`);

        expect(
          db.claimPendingGameCreationSubmission("PENDING_1", "lease-a", NOW + 1000, NOW),
        ).toEqual({ acquired: false, reason: "terminal", state: "delivered" });
      });

      test("reports a record that vanished meanwhile as not found", () => {
        raceWith(`DELETE FROM pending_game_creations`);

        expect(
          db.claimPendingGameCreationSubmission("PENDING_1", "lease-a", NOW + 1000, NOW),
        ).toEqual({ acquired: false, reason: "not-found" });
      });
    });
  });

  describe("setPendingGameCreationStateIfCurrent", () => {
    test("works without options and honours an active lease unless the owner id is given", () => {
      db.savePendingGameCreation(pendingInput({ state: "prepared" }) as never);
      expect(
        db.claimPendingGameCreationSubmission("PENDING_1", "lease-a", Date.now() + 60_000),
      ).toEqual({ acquired: true });

      // A stale worker without the lease cannot change the state.
      expect(db.setPendingGameCreationStateIfCurrent("PENDING_1", ["submitted"], "unknown")).toBe(
        false,
      );
      expect(db.getPendingGameCreation("PENDING_1")?.state).toBe("submitted");

      // The lease owner can, optionally pinned to the signature.
      expect(
        db.setPendingGameCreationStateIfCurrent("PENDING_1", ["submitted"], "unknown", {
          submissionLeaseId: "lease-a",
          expectedSignature: "WRONG_SIG",
        }),
      ).toBe(false);
      expect(
        db.setPendingGameCreationStateIfCurrent("PENDING_1", ["submitted"], "unknown", {
          submissionLeaseId: "lease-a",
          expectedSignature: "SIG_ONE",
          clearSubmissionLease: true,
        }),
      ).toBe(true);
      expect(db.getPendingGameCreation("PENDING_1")).toMatchObject({
        state: "unknown",
        submission_lease_id: null,
      });

      // Without options, an unleased record can be transitioned.
      expect(db.setPendingGameCreationStateIfCurrent("PENDING_1", ["unknown"], "failed")).toBe(
        true,
      );
      expect(db.getPendingGameCreation("PENDING_1")?.state).toBe("failed");
    });

    test("treats a stale snapshot as a no-op even when another worker started submission", () => {
      db.savePendingGameCreation({ ...pendingInput(), state: "prepared" });
      expect(db.claimPendingGameCreationSubmission("PENDING_1", "owner", NOW + 1_000, NOW)).toEqual(
        { acquired: true },
      );
      expect(
        db.failPreparedGameCreationIfCurrent("PENDING_1", "stale prepared row", NOW + 2_000),
      ).toBe(false);
      expect(db.clearPendingGameCreationIfState("PENDING_1", ["failed"])).toBe(false);
      expect(
        db.setPendingGameCreationStateIfCurrent("PENDING_1", [], "failed", { now: NOW + 2_000 }),
      ).toBe(false);
      expect(db.clearPendingGameCreationIfState("PENDING_1", [])).toBe(false);
      expect(db.getPendingGameCreation("PENDING_1")).toMatchObject({
        state: "submitted",
        submission_lease_id: "owner",
        submission_lease_expires_at: NOW + 1_000,
        transaction_signature: "SIG_ONE",
        last_error: null,
      });
      expect(
        db.setPendingGameCreationStateIfCurrent("PENDING_1", ["prepared", "submitted"], "failed", {
          now: NOW + 1_000,
          expectedSignature: "SIG_ONE",
          clearSubmissionLease: true,
          error: "confirmed failure",
        }),
      ).toBe(true);
      expect(db.clearPendingGameCreationIfState("PENDING_1", ["failed"])).toBe(true);
      expect(db.getPendingGameCreation("PENDING_1")).toBeNull();
    });

    test("caps a recovery error without releasing the current sender's lease", () => {
      const game = "PENDING_1";
      const leaseEnds = NOW + 500;
      const error = "provider timeout ".repeat(40);
      db.savePendingGameCreation({ ...pendingInput(), state: "prepared" });
      expect(db.claimPendingGameCreationSubmission(game, "owner", leaseEnds, NOW)).toEqual({
        acquired: true,
      });

      expect(
        db.setPendingGameCreationStateIfCurrent(game, ["submitted"], "unknown", {
          submissionLeaseId: "owner",
          error,
          now: NOW + 1,
          nextAttemptAt: NOW + 20,
        }),
      ).toBe(true);
      expect(db.getPendingGameCreation(game)).toMatchObject({
        state: "unknown",
        submission_lease_id: "owner",
        submission_lease_expires_at: leaseEnds,
        last_error: error.slice(0, 500),
        next_attempt_at: NOW + 20,
        updated_at: NOW + 1,
      });
      expect(db.claimPendingGameCreationSubmission(game, "other", leaseEnds + 1, NOW + 2)).toEqual({
        acquired: false,
        reason: "in-flight",
        state: "unknown",
        leaseExpiresAt: leaseEnds,
      });
    });

    test("deletes only the requested row if either terminal state still matches", () => {
      const game = "PENDING_1";
      db.savePendingGameCreation({ ...pendingInput(), state: "failed" });
      db.savePendingGameCreation({
        ...pendingInput(),
        gameAddress: "OTHER_GAME",
        transactionSignature: "OTHER_SIG",
        state: "confirmed",
      });

      expect(db.clearPendingGameCreationIfState(game, ["confirmed", "failed"])).toBe(true);
      expect(db.clearPendingGameCreationIfState(game, ["confirmed", "failed"])).toBe(false);
      expect(db.getPendingGameCreation(game)).toBeNull();
      expect(db.getPendingGameCreation("OTHER_GAME")?.state).toBe("confirmed");
    });
  });

  describe("replacing a proven-absent game transaction", () => {
    const game = "PENDING_1";
    const replacement = {
      signature: "SIG_TWO",
      blockhash: "new-blockhash",
      lastValidBlockHeight: 250,
      wire: "bmV3LXRyYW5zYWN0aW9u",
    };

    beforeEach(() => {
      db.savePendingGameCreation({
        ...pendingInput(),
        state: "unknown",
        transactionBlockhash: "old-blockhash",
        lastValidBlockHeight: 100,
      });
    });

    test.each([
      ["missing record", "OTHER_GAME", "SIG_ONE", "SIG_TWO"],
      ["stale signature", game, "SIG_STALE", "SIG_TWO"],
      ["unchanged signature", game, "SIG_ONE", "SIG_ONE"],
    ] as const)("leaves the transaction intact for a %s", (_label, address, previous, next) => {
      const original = db.getPendingGameCreation(game);
      expect(
        db.replaceExpiredGameCreation(
          address,
          previous,
          { ...replacement, signature: next },
          NOW + 1,
        ),
      ).toBe(false);
      expect(db.getPendingGameCreation(game)).toEqual(original);
      expect(db.getPendingGameCreationAuditRecords()).toHaveLength(1);
    });

    test("fences replacement at the exact end of the game deadline", () => {
      expect(db.replaceExpiredGameCreation(game, "SIG_ONE", replacement, NOW + 60_000)).toBe(false);
      expect(db.getPendingGameCreation(game)?.transaction_signature).toBe("SIG_ONE");
    });

    test("releases an expired lease and preserves the full proof of the previous attempt", () => {
      const leaseEnds = NOW + 20_000;
      expect(db.claimPendingGameCreationSubmission(game, "sender", leaseEnds, NOW)).toEqual({
        acquired: true,
      });
      expect(db.replaceExpiredGameCreation(game, "SIG_ONE", replacement, leaseEnds - 1)).toBe(
        false,
      );
      expect(db.replaceExpiredGameCreation(game, "SIG_ONE", replacement, leaseEnds)).toBe(true);

      const record = db.getPendingGameCreation(game);
      expect(record).toMatchObject({
        state: "prepared",
        transaction_signature: replacement.signature,
        transaction_blockhash: replacement.blockhash,
        last_valid_block_height: replacement.lastValidBlockHeight,
        signed_transaction_base64: replacement.wire,
        replacement_count: 1,
        submission_lease_id: null,
        submission_lease_expires_at: null,
        next_attempt_at: leaseEnds,
        updated_at: leaseEnds,
        transaction_prepared_at: leaseEnds,
      });
      expect(JSON.parse(record?.replacement_history ?? "null")).toEqual([
        {
          signature: "SIG_ONE",
          blockhash: "old-blockhash",
          lastValidBlockHeight: 100,
          resolvedAt: leaseEnds,
          reason:
            "Absent from complete finalized blockhash lifetime; independent anchor corroborated",
        },
      ]);
    });
  });

  describe("finishing a pending game submission", () => {
    test("truncates only the stored error and uses the supplied zero epoch and retry time", () => {
      const game = "PENDING_1";
      db.savePendingGameCreation({ ...pendingInput(), state: "prepared" });
      expect(db.claimPendingGameCreationSubmission(game, "worker", NOW + 1, NOW)).toEqual({
        acquired: true,
      });

      const diagnostic = "x".repeat(500);
      expect(
        db.finishPendingGameCreationSubmission(game, "another-worker", "failed", { now: 0 }),
      ).toBe(false);
      expect(db.getPendingGameCreation(game)?.submission_lease_id).toBe("worker");
      expect(
        db.finishPendingGameCreationSubmission(game, "worker", "unknown", {
          error: `${diagnostic}omitted`,
          nextAttemptAt: 123,
          now: 0,
        }),
      ).toBe(true);
      expect(db.getPendingGameCreation(game)).toMatchObject({
        state: "unknown",
        submission_lease_id: null,
        submission_lease_expires_at: null,
        last_error: diagnostic,
        updated_at: 0,
        next_attempt_at: 123,
      });
    });
  });

  describe("resolvePendingGameCreation", () => {
    test.each([
      ["blockhash", { transactionBlockhash: "FAKE_BLOCKHASH" }],
      ["signed transaction", { signedTransactionBase64: "ZmFrZS13aXJl" }],
      ["last valid height zero", { lastValidBlockHeight: 0 }],
      ["chain creation time zero", { onChainCreatedAt: 0 }],
    ] as const)(
      "keeps a confirmed record with %s on the automatic recovery path",
      (_label, evidence) => {
        db.savePendingGameCreation({ ...pendingInput(), state: "confirmed", ...evidence });

        expect(
          db.resolvePendingGameCreation("PENDING_1", "confirmed", "reason", "admin", NOW),
        ).toBe(false);
        expect(db.getPendingGameCreation("PENDING_1")?.state).toBe("confirmed");
      },
    );

    test.each([
      ["blank reason", "PENDING_1", "unknown", " \t ", "operator"],
      ["blank operator", "PENDING_1", "unknown", "checked", " \n "],
      ["stale state", "PENDING_1", "confirmed", "checked", "operator"],
      ["missing record", "MISSING", "unknown", "checked", "operator"],
    ] as const)("leaves recovery untouched for a %s", (_label, game, state, reason, operator) => {
      db.savePendingGameCreation({ ...pendingInput(), state: "unknown" });
      const original = db.getPendingGameCreation("PENDING_1");

      expect(db.resolvePendingGameCreation(game, state, reason, operator, NOW)).toBe(false);
      expect(db.getPendingGameCreation("PENDING_1")).toEqual(original);
    });

    test("allows an operator resolution only after the active lease ends", () => {
      const game = "PENDING_1";
      db.savePendingGameCreation({ ...pendingInput(), state: "prepared" });
      const leaseEnds = NOW + 500;
      expect(db.claimPendingGameCreationSubmission(game, "worker", leaseEnds, NOW)).toEqual({
        acquired: true,
      });
      expect(
        db.resolvePendingGameCreation(game, "submitted", "verified", "operator", leaseEnds - 1),
      ).toBe(false);
      expect(db.getPendingGameCreation(game)?.submission_lease_id).toBe("worker");

      const reason = "verified ".repeat(100).trim();
      const operator = "agent ".repeat(50).trim();
      expect(
        db.resolvePendingGameCreation(game, "submitted", ` ${reason} `, ` ${operator} `, leaseEnds),
      ).toBe(true);
      expect(db.getPendingGameCreation(game)).toMatchObject({
        state: "failed",
        resolved_at: leaseEnds,
        next_attempt_at: leaseEnds,
        updated_at: leaseEnds,
        resolution_reason: reason.slice(0, 500),
        resolved_by: operator.slice(0, 200),
        last_error: `operator resolution: ${reason}`.slice(0, 500),
        submission_lease_id: null,
        submission_lease_expires_at: null,
      });
      expect(db.getPendingGameCreationForCreator("1001")).toBeNull();
    });

    test("resolves a legacy confirmed record that has no evidence", () => {
      db.savePendingGameCreation(pendingInput({ state: "confirmed" }) as never);

      expect(
        db.resolvePendingGameCreation("PENDING_1", "confirmed", "operator checked", "admin", NOW),
      ).toBe(true);
      expect(db.getPendingGameCreation("PENDING_1")).toMatchObject({
        state: "failed",
        resolution_reason: "operator checked",
        resolved_by: "admin",
      });
    });
  });
});
