import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GameDatabase } from "../src/utils/game-database";

type RawDb = { db: Database };
type SpyHandle = { mock: { calls: unknown[][] }; mockClear(): void; mockRestore(): void };

describe("GameDatabase query edge cases", () => {
  let dir: string;
  let originalDir: string | undefined;
  let originalDebug: string | undefined;
  let db: GameDatabase;
  let raw: Database;
  let logSpy: SpyHandle;
  let errorSpy: SpyHandle;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "game-db-queries-"));
    originalDir = process.env["BOT_DB_DIR"];
    originalDebug = process.env["TIMBA_DEBUG"];
    process.env["BOT_DB_DIR"] = dir;
    delete process.env["TIMBA_DEBUG"];
    logSpy = spyOn(console, "log").mockImplementation(() => {});
    errorSpy = spyOn(console, "error").mockImplementation(() => {});
    db = Reflect.construct(GameDatabase, []) as GameDatabase;
    raw = (db as unknown as RawDb).db;
  });

  afterEach(() => {
    raw.close();
    logSpy.mockRestore();
    errorSpy.mockRestore();
    if (originalDir === undefined) delete process.env["BOT_DB_DIR"];
    else process.env["BOT_DB_DIR"] = originalDir;
    if (originalDebug === undefined) delete process.env["TIMBA_DEBUG"];
    else process.env["TIMBA_DEBUG"] = originalDebug;
    rmSync(dir, { recursive: true, force: true });
  });

  test("saveGame stores an explicit creation time instead of the clock", () => {
    db.saveGame("G_TIME", "1", 5, "coinflip", undefined, undefined, 2, 2, 9, 60, 99, 123_456);

    expect(db.getGame("G_TIME")?.created_at).toBe(123_456);
  });

  test("normalizes invalid times without treating a zero timestamp as missing", () => {
    const clock = spyOn(Date, "now").mockReturnValue(7_000);
    try {
      db.saveGame("INVALID", "1", 5, "coinflip", "", "", 0, 0, 0, NaN, Infinity, NaN);
      expect(db.getGame("INVALID")).toMatchObject({
        created_at: 7_000,
        timeout_seconds: null,
        expires_at: null,
        token_mint: null,
        token_ticker: null,
        max_players: null,
        min_players: null,
        chat_id: null,
      });
      db.saveGame("ZERO", "1", 5, "coinflip", "mint", "TKN", 8, 2, -10, 0, 0, 0);
      expect(db.getGame("ZERO")).toMatchObject({
        created_at: 0,
        timeout_seconds: 0,
        expires_at: 0,
        token_mint: "mint",
        token_ticker: "TKN",
        max_players: 8,
        min_players: 2,
        chat_id: -10,
      });
    } finally {
      clock.mockRestore();
    }
  });

  test.each([
    ["zero", 0, 0],
    ["known", 123, 123],
    ["pre-epoch", -1, -1],
    ["unknown", undefined, 7_000],
    ["NaN", Number.NaN, 7_000],
    ["infinite", Number.POSITIVE_INFINITY, 7_000],
  ] as const)(
    "records the %s explicit completion timestamp and zero pot",
    (_label, time, expected) => {
      const clock = spyOn(Date, "now").mockReturnValue(7_000);
      try {
        db.saveGame("DONE", "1", 5, "coinflip");
        db.completeGame("DONE", "winner", time, 0);
        expect(db.getGame("DONE")).toMatchObject({
          status: "completed",
          winner_address: "winner",
          completed_at: expected,
          total_amount: 0,
        });
      } finally {
        clock.mockRestore();
      }
    },
  );

  test("keeps membership at the exact age boundary and samples a batch clock only once", () => {
    const now = 2_000_000;
    const clock = spyOn(Date, "now").mockReturnValue(now);
    try {
      db.saveMembershipCacheBatch(-99, [
        { telegramId: "present", isMember: true },
        { telegramId: "absent", isMember: false },
      ]);
      expect(clock).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + 30 * 60 * 1000);
      expect(db.getCachedMembership(-99, "present")).toBe(true);
      expect(db.getCachedMemberships(-99, ["absent", "present", "missing"])).toEqual(
        new Map([
          ["present", true],
          ["absent", false],
        ]),
      );
      expect(db.getCachedMemberships(-100, ["present"]).size).toBe(0);
      clock.mockReturnValue(now + 30 * 60 * 1000 + 1);
      expect(db.getCachedMembership(-99, "present")).toBeNull();
      expect(db.getCachedMemberships(-99, ["absent", "present"]).size).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  test("rolls back earlier membership writes if a later row fails", () => {
    db.saveMembershipCache(-99, "kept", false);
    raw.exec(`CREATE TRIGGER reject_membership_fixture BEFORE INSERT ON chat_membership_cache
      WHEN NEW.telegram_id = 'rejected'
      BEGIN SELECT RAISE(ABORT, 'fixture write rejected'); END`);
    expect(() =>
      db.saveMembershipCacheBatch(-99, [
        { telegramId: "kept", isMember: true },
        { telegramId: "new", isMember: true },
        { telegramId: "rejected", isMember: true },
      ]),
    ).not.toThrow();
    expect(db.getCachedMemberships(-99, ["kept", "new", "rejected"])).toEqual(
      new Map([["kept", false]]),
    );
    expect(errorSpy.mock.calls).toEqual([
      ["[Game DB] Error during saving membership cache:", expect.any(Error)],
      ["Error saving membership cache:", expect.any(Error)],
    ]);
  });

  test("does not query the database for an empty list of membership IDs", () => {
    raw.exec("DROP TABLE chat_membership_cache");
    expect(db.getCachedMemberships(55, []).size).toBe(0);
    expect(errorSpy.mock.calls).toEqual([]);
    expect(db.getCachedMemberships(55, ["unknown"]).size).toBe(0);
    expect(errorSpy.mock.calls).toEqual([
      ["[Game DB] Error during getting cached memberships:", expect.any(Error)],
      ["Error getting cached memberships:", expect.any(Error)],
    ]);
  });

  test("uses the same exclusions for expiring and undated games", () => {
    const save = (address: string, created: number, expires?: number) => {
      db.saveGame(
        address,
        "1",
        5,
        "coinflip",
        undefined,
        undefined,
        2,
        2,
        -99,
        undefined,
        expires,
        created,
      );
    };
    save("excluded-expiring", 0, 5);
    save("excluded-undated", 0);
    save("at-cutoff", 1, 10);
    save("later", 2, 11);
    save("undated-newer", 5);
    save("undated-older", 3);
    save("old-but-completed", 0, 5);
    db.completeGame("old-but-completed", "winner", 7);
    const ids = (rows: ReturnType<GameDatabase["getGamesExpiringBefore"]>) =>
      rows.map(({ game_address }) => game_address);
    expect(ids(db.getGamesExpiringBefore(10, 0))).toEqual([]);
    expect(ids(db.getGamesExpiringBefore(10, 1))).toEqual(["excluded-expiring"]);
    expect(
      ids(
        db.getGamesExpiringBefore(10, 2, [
          "excluded-expiring",
          "excluded-undated",
          "excluded-expiring",
        ]),
      ),
    ).toEqual(["at-cutoff", "undated-older"]);
  });

  test("reads the games without an expiry only when the expiring games leave room", () => {
    const save = (address: string, expires?: number) =>
      db.saveGame(address, "1", 5, "coinflip", undefined, undefined, 2, 2, -99, undefined, expires);
    save("expiring-1", 5);
    save("expiring-2", 6);
    save("undated");
    const prepare = raw.prepare.bind(raw);
    const statements: string[] = [];
    const spy = spyOn(raw, "prepare").mockImplementation(((sql: string) => {
      statements.push(sql);
      return prepare(sql);
    }) as Database["prepare"]);
    try {
      const full = db.getGamesExpiringBefore(10, 2);
      expect(full.map(({ game_address }) => game_address)).toEqual(["expiring-1", "expiring-2"]);
      expect(statements.filter((sql) => sql.includes("expires_at IS NULL"))).toEqual([]);

      const withRoom = db.getGamesExpiringBefore(10, 3);
      expect(withRoom.map(({ game_address }) => game_address)).toEqual([
        "expiring-1",
        "expiring-2",
        "undated",
      ]);
      expect(statements.filter((sql) => sql.includes("expires_at IS NULL"))).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  test("cleanup reports zero changes and keeps rows at the exact cutoff", () => {
    const clock = spyOn(Date, "now").mockReturnValue(30 * 86_400_000);
    try {
      db.saveGame(
        "KEEP",
        "1",
        5,
        "coinflip",
        undefined,
        undefined,
        2,
        2,
        1,
        undefined,
        undefined,
        0,
      );
      db.saveGameParticipant("KEEP", "1", "player");
      logSpy.mockClear();
      expect(db.cleanupOldGames()).toEqual({ gamesDeleted: 0, participantsDeleted: 0 });
      expect(db.getGame("KEEP")?.created_at).toBe(0);
      expect(db.getGameParticipants("KEEP")).toEqual(["1"]);
      expect(logSpy.mock.calls).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  describe("participant address bookkeeping", () => {
    test("an unknown game or a new game has no participant addresses", () => {
      expect(db.getGameParticipantAddresses("UNKNOWN")).toEqual([]);
      db.saveGame("NEW", "1", 5, "coinflip");
      expect(db.getGameParticipantAddresses("NEW")).toEqual([]);
    });

    test("ignores stored participant data that is not a list of addresses", () => {
      db.saveGame("G_P", "1", 5, "coinflip");

      raw.exec(`UPDATE games SET participant_addresses = '{"not":"a list"}'`);
      expect(db.getGameParticipantAddresses("G_P")).toEqual([]);

      raw.exec(`UPDATE games SET participant_addresses = '[broken'`);
      expect(db.getGameParticipantAddresses("G_P")).toHaveLength(0);

      raw.exec(`UPDATE games SET participant_addresses = '["A", 5, "", "B", null]'`);
      expect(db.getGameParticipantAddresses("G_P")).toEqual(["A", "B"]);
    });

    test("appends a joiner whose ticket index is not a whole number", () => {
      db.saveGame("G_J", "1", 5, "coinflip");
      db.saveGameParticipantAddresses("G_J", ["A", "B"]);

      db.recordGameParticipantJoined("G_J", "C", Number.NaN, 3);

      expect(db.getGameParticipantAddresses("G_J")).toEqual(["A", "B", "C"]);
    });

    test("removes a leaver when no replacement participant was moved into the slot", () => {
      db.saveGame("G_U", "1", 5, "coinflip");
      db.saveGameParticipantAddresses("G_U", ["A", "B", "C"]);

      db.recordGameParticipantUnjoined("G_U", "B", 1, 3);
      expect(db.getGameParticipantAddresses("G_U")).toEqual(["A", "C"]);

      // A leaver that is not in the list changes nothing.
      db.recordGameParticipantUnjoined("G_U", "ZZ", -1, 3);
      expect(db.getGameParticipantAddresses("G_U")).toEqual(["A", "C"]);

      // With a moved participant the slot is overwritten instead.
      db.recordGameParticipantUnjoined("G_U", "A", 0, 3, "C");
      expect(db.getGameParticipantAddresses("G_U")).toEqual(["C"]); // saved addresses are de-duplicated
    });
  });

  test("moves an existing joiner to the new slot and preserves order at both ends", () => {
    db.saveGame("JOIN", "1", 5, "coinflip");
    db.saveGameParticipantAddresses("JOIN", ["A", "B", "", " ", "A", "C"]);
    expect(db.getGameParticipantAddresses("JOIN")).toEqual(["A", "B", "C"]);
    db.recordGameParticipantJoined("JOIN", "B", -1, 3);
    expect(db.getGameParticipantAddresses("JOIN")).toEqual(["B", "A", "C"]);
    db.recordGameParticipantJoined("JOIN", "B", 99, 3);
    expect(db.getGameParticipantAddresses("JOIN")).toEqual(["A", "C", "B"]);
  });

  test.each([-1, NaN, 1.5, 3])(
    "uses the leaver address when the replacement index %p is invalid",
    (invalid) => {
      db.saveGame("UNJOIN", "1", 5, "coinflip");
      db.saveGameParticipantAddresses("UNJOIN", ["A", "B", "C"]);
      db.recordGameParticipantUnjoined("UNJOIN", "A", invalid, 2, "C");
      expect(db.getGameParticipantAddresses("UNJOIN")).toEqual(["B", "C"]);
    },
  );

  describe("getCreatorInfo", () => {
    test("returns null for an unknown game", () => {
      expect(db.getCreatorInfo("NOPE")).toBeNull();
    });

    test("includes the creator wallet only when one is mapped", () => {
      db.saveGame("G_C1", "10", 5, "coinflip");
      db.saveGame("G_C2", "20", 5, "coinflip");
      db.savePlayerMapping("PK_TEN", "10");

      expect(db.getCreatorInfo("G_C1")).toEqual({ telegramId: "10", publicKey: "PK_TEN" });
      expect(db.getCreatorInfo("G_C2")).toEqual({ telegramId: "20", publicKey: null });
    });
  });

  describe("input validation on lookups", () => {
    test("saveUsernameMapping ignores a telegram id that is not numeric", () => {
      db.saveUsernameMapping("someone", "not-a-number");
      db.saveUsernameMapping("   ", "123");

      expect(raw.query("SELECT COUNT(*) AS n FROM username_mappings").get()).toEqual({ n: 0 });
    });

    test("getPlayerTelegramId rejects non-string and blank keys", () => {
      db.savePlayerMapping("PK_X", "42");

      expect(db.getPlayerTelegramId(5 as unknown as string)).toBeNull();
      expect(db.getPlayerTelegramId("   ")).toBeNull();
      expect(db.getPlayerTelegramId(" PK_X ")).toBe("42");
    });

    test("username lookups reject non-string and blank names", () => {
      db.saveUsernameMapping("alice", "77", "@Alice");
      raw.exec("UPDATE username_mappings SET trusted = 1");

      expect(db.findTelegramIdByNormalizedUsername(1 as unknown as string)).toBeNull();
      expect(db.findTelegramIdByNormalizedUsername("   ")).toBeNull();
      expect(db.findTelegramIdByNormalizedUsername(" ALICE ")).toBe("77");

      expect(db.findTelegramIdByUsername(1 as unknown as string)).toBeNull();
      expect(db.findTelegramIdByUsername("   ")).toBeNull();
      expect(db.findTelegramIdByUsername("@")).toBeNull();
      expect(db.findTelegramIdByUsername("@ Alice")).toBe("77");
    });

    test("getGameParticipantsPreview returns nothing for a zero or negative limit", () => {
      db.saveGame("G_PV", "1", 5, "coinflip");
      db.saveGameParticipant("G_PV", "1", "PK1");

      expect(db.getGameParticipantsPreview("G_PV", 0)).toEqual([]);
      expect(db.getGameParticipantsPreview("G_PV", -4)).toEqual([]);
      expect(db.getGameParticipantsPreview("G_PV", 5)).toEqual(["1"]);
    });
  });

  describe("last slot tracking", () => {
    test("logs accepted updates when debugging is enabled", () => {
      db.saveGame("G_S", "1", 5, "coinflip");
      process.env["TIMBA_DEBUG"] = "TRUE";

      expect(db.updateGameLastSlotWithTimestamp("G_S", "slot-a", 100)).toBe(true);

      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining("Updated lastSlot for game G_S to slot-a (timestamp: 100)"),
      );
      // An older timestamp is rejected and not logged again.
      logSpy.mockClear();
      expect(db.updateGameLastSlotWithTimestamp("G_S", "slot-old", 50)).toBe(false);
      expect(logSpy).not.toHaveBeenCalled();
      expect(db.getGameLastSlotWithTimestamp("G_S")).toEqual({
        lastSlot: "slot-a",
        timestamp: 100,
      });
      expect(db.getGameLastSlot("G_S")).toBe("slot-a");
    });

    test("falls back to empty results when the games table cannot be read", () => {
      raw.exec("DROP TABLE games");

      expect(db.updateGameLastSlotWithTimestamp("G_S", "slot-a", 100)).toBe(false);
      expect(db.getGameLastSlotWithTimestamp("G_S")).toEqual({ lastSlot: null, timestamp: null });
      expect(db.getGameLastSlot("G_S")).toBeNull();
    });
  });

  describe("leaderboards", () => {
    function completedGame(address: string, creator: string, chatId: number): void {
      db.saveGame(address, creator, 10, "coinflip", undefined, undefined, 2, 2, chatId);
      raw
        .query(
          "UPDATE games SET status = 'completed', winner_address = 'WINNER' WHERE game_address = ?",
        )
        .run(address);
    }

    test("a chat whose only players have blank ids has no leaderboard", () => {
      completedGame("G_BLANK", "   ", 500);

      expect(db.getLeaderboardStats(500)).toEqual([]);
    });

    test("the global leaderboard has no entries when every player id is blank", () => {
      completedGame("G_BLANK", "   ", 500);

      expect(db.getGlobalLeaderboardStats()).toEqual([]);
    });

    test("the global leaderboard skips blank ids but keeps real players", () => {
      completedGame("G_BLANK", "   ", 500);
      completedGame("G_REAL", "10", 500);

      const stats = db.getGlobalLeaderboardStats();

      expect(stats.map((row) => row.telegramId)).toEqual(["10"]);
      expect(stats[0]).toMatchObject({ totalGames: 1, gamesCreated: 1, totalVolume: 10 });
    });

    test("leaderboard queries surface database failures", () => {
      completedGame("G_REAL", "10", 500);
      raw.exec("DROP TABLE game_participants");

      expect(() => db.getLeaderboardStats(500)).toThrow();
      expect(() => db.getGlobalLeaderboardStats()).toThrow();
      const messages = errorSpy.mock.calls.map((call) => String(call[0]));
      expect(messages.some((message) => message.includes("getting leaderboard stats"))).toBe(true);
      expect(messages.some((message) => message.includes("getting global leaderboard stats"))).toBe(
        true,
      );
    });
  });
});
