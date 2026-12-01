import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Database, Statement } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GameDatabase, type LeaderboardStatsRecord } from "../src/utils/game-database";

const CHAT = 77;
const NOW = 1_700_000_000_000;

describe("GameDatabase stored values and lookups", () => {
  let dir: string;
  let originalDir: string | undefined;
  let db: GameDatabase;
  let logSpy: ReturnType<typeof spyOn>;

  function sqlite(): Database {
    return Reflect.get(db, "db");
  }

  function row(sql: string, ...values: Array<string | number>): Record<string, unknown> | null {
    return sqlite()
      .query<Record<string, unknown>, Array<string | number>>(sql)
      .get(...values);
  }

  /** A completed coinflip in CHAT: the creator and one other player each stake the amount. */
  function playedGame(
    address: string,
    creatorId: string,
    joinerId: string,
    winnerKey: string,
    amount = 100,
    tokenMint = "MINT_A",
  ): void {
    db.saveGame(address, creatorId, amount, "coinflip", tokenMint, "TKN", 2, 2, CHAT);
    db.saveGameParticipant(address, creatorId, `PK${creatorId}`);
    db.saveGameParticipant(address, joinerId, `PK${joinerId}`);
    db.completeGame(address, winnerKey, NOW);
  }

  /**
   * A blank stored wallet key for one player, and a completed game in CHAT between players 5 and 6
   * with a blank winner.
   */
  function blankKeyAndBlankWinner(blankKeyOwner: string): void {
    sqlite().run("INSERT INTO player_mappings (public_key, telegram_id) VALUES (?, ?)", [
      "",
      blankKeyOwner,
    ]);
    playedGame("G_NO_WINNER", "5", "6", "");
  }

  /** Both players lost their stake, and nobody else is on the board. */
  function expectNoWinForBlankKey(stats: Array<{ telegramId: string }>): void {
    expect(stats.map((entry) => entry.telegramId).sort()).toEqual(["5", "6"]);
    for (const entry of stats) {
      expect(entry).toMatchObject({
        totalGames: 1,
        gamesWon: 0,
        winRate: 0,
        netAmountByToken: { MINT_A: -100 },
      });
    }
  }

  /**
   * 31 players who each create a game and lose it to player 999. The SQL groups ids in text
   * order, so 999 comes after the 31 others.
   */
  function topPlayerAfterManyOthers(): void {
    db.savePlayerMapping("PK999", "999");
    for (let id = 100; id <= 130; id++) playedGame(`G_RANK_${id}`, String(id), "999", "PK999");
  }

  /**
   * Completed games in the chat, written in one transaction. Each pair is
   * [creator id, joiner ids]. The creator wins with key `PK<creator>`, which maps to the creator.
   */
  function manyPlayerGames(prefix: string, games: Array<[string, string[]]>, amount = 100): void {
    const insertGame = sqlite().prepare(
      `INSERT INTO games (game_address, creator_telegram_id, amount, created_at, status, winner_address, completed_at, chat_id, game_type, token_mint)
       VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, 'coinflip', 'MINT_A')`,
    );
    const insertPlayer = sqlite().prepare(
      `INSERT INTO game_participants (game_address, telegram_id, public_key, joined_at, status)
       VALUES (?, ?, ?, ?, 'confirmed')`,
    );
    const insertMapping = sqlite().prepare(
      "INSERT OR IGNORE INTO player_mappings (public_key, telegram_id) VALUES (?, ?)",
    );
    sqlite().transaction(() => {
      games.forEach(([creatorId, joinerIds], index) => {
        const address = `${prefix}_${index}`;
        insertGame.run(address, creatorId, amount, NOW, `PK${creatorId}`, NOW, CHAT);
        insertMapping.run(`PK${creatorId}`, creatorId);
        for (const id of [creatorId, ...joinerIds]) insertPlayer.run(address, id, `PK${id}`, NOW);
      });
    })();
  }

  /** One game of player "1" against `count - 1` other players, which "1" wins. */
  function oneGameWithPlayers(count: number): void {
    manyPlayerGames("G_ONE_BIG", [
      ["1", Array.from({ length: count - 1 }, (_, index) => String(index + 2))],
    ]);
  }

  /** Expects the stats of oneGameWithPlayers(count). */
  function expectOneGameWithPlayers(stats: LeaderboardStatsRecord[], count: number): void {
    expect(stats).toHaveLength(count);
    expect(stats.find((entry) => entry.telegramId === "1")).toMatchObject({
      totalGames: 1,
      gamesWon: 1,
      netAmountByToken: { MINT_A: 100 * (count - 1) },
    });
    expect(stats.find((entry) => entry.telegramId === String(count))).toMatchObject({
      totalGames: 1,
      gamesWon: 0,
      netAmountByToken: { MINT_A: -100 },
    });
  }

  /**
   * The parameter count of each statement that `run` prepares. The database caches statements
   * by SQL text, so a call that prepares nothing runs the same SQL with the same values count.
   */
  function preparedParamCounts(run: () => void): number[] {
    const prepareSpy = spyOn(sqlite(), "prepare");
    try {
      run();
      return prepareSpy.mock.results.map((result) => (result.value as Statement).paramsCount);
    } finally {
      prepareSpy.mockRestore();
    }
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "game-db-survivors-"));
    originalDir = process.env["BOT_DB_DIR"];
    process.env["BOT_DB_DIR"] = dir;
    logSpy = spyOn(console, "log").mockImplementation(() => {});
    const created: unknown = Reflect.construct(GameDatabase, []);
    if (!(created instanceof GameDatabase)) throw new Error("GameDatabase was not constructed");
    db = created;
  });

  afterEach(() => {
    sqlite().close();
    logSpy.mockRestore();
    if (originalDir === undefined) delete process.env["BOT_DB_DIR"];
    else process.env["BOT_DB_DIR"] = originalDir;
    rmSync(dir, { recursive: true, force: true });
  });

  describe("saveGame", () => {
    test("stores no timeout or expiry for an infinite value and uses the current time for an infinite creation time", () => {
      const before = Date.now();
      db.saveGame(
        "G_INF",
        "1",
        10,
        "coinflip",
        "MINT",
        "TKN",
        2,
        2,
        CHAT,
        Number.POSITIVE_INFINITY,
        Number.POSITIVE_INFINITY,
        Number.POSITIVE_INFINITY,
      );
      const game = db.getGame("G_INF");

      expect(game?.timeout_seconds ?? null).toBeNull();
      expect(game?.expires_at ?? null).toBeNull();
      expect(Number(game?.created_at)).toBeGreaterThanOrEqual(before);
      expect(Number(game?.created_at)).toBeLessThanOrEqual(Date.now());
    });

    test("stores finite timing values as given", () => {
      db.saveGame("G_FIN", "1", 10, "coinflip", "MINT", "TKN", 2, 2, CHAT, 90, NOW + 90_000, NOW);
      const game = db.getGame("G_FIN");

      expect(game?.timeout_seconds).toBe(90);
      expect(game?.expires_at).toBe(NOW + 90_000);
      expect(game?.created_at).toBe(NOW);
    });
  });

  describe("participant addresses", () => {
    test("drops entries that are not strings or are blank", () => {
      db.saveGame("G_ADDR", "1", 10, "coinflip");
      db.saveGameParticipantAddresses("G_ADDR", [
        "PK_A",
        5 as unknown as string,
        "   ",
        "PK_B",
        "PK_A",
      ]);

      expect(db.getGameParticipantAddresses("G_ADDR")).toEqual(["PK_A", "PK_B"]);
    });

    test("a join keeps only as many addresses as there are tickets", () => {
      db.saveGame("G_JOIN", "1", 10, "coinflip");
      db.saveGameParticipantAddresses("G_JOIN", ["PK_A", "PK_B"]);

      db.recordGameParticipantJoined("G_JOIN", "PK_C", 2, 2);

      expect(db.getGameParticipantAddresses("G_JOIN")).toEqual(["PK_A", "PK_B"]);
    });

    test("an unjoin keeps only as many addresses as there are tickets", () => {
      db.saveGame("G_UNJOIN", "1", 10, "coinflip");
      db.saveGameParticipantAddresses("G_UNJOIN", ["PK_A", "PK_B", "PK_C", "PK_D"]);

      db.recordGameParticipantUnjoined("G_UNJOIN", "PK_D", 3, 2);

      expect(db.getGameParticipantAddresses("G_UNJOIN")).toEqual(["PK_A", "PK_B"]);
    });
  });

  describe("recordGameCompletionFinance", () => {
    function finance(): Record<string, unknown> | null {
      return row(
        "SELECT fee_amount_raw, completion_signature, completion_network_fee_lamports FROM games WHERE game_address = ?",
        "G_FIN",
      );
    }

    beforeEach(() => {
      db.saveGame("G_FIN", "1", 10, "coinflip");
      db.recordGameCompletionFinance("G_FIN", {
        feeAmountRaw: "500",
        signature: "SIG_FIRST",
        networkFeeLamports: 5000,
      });
    });

    test("an update of one field keeps the other fields", () => {
      db.recordGameCompletionFinance("G_FIN", { signature: "SIG_SECOND" });
      expect(finance()).toEqual({
        fee_amount_raw: "500",
        completion_signature: "SIG_SECOND",
        completion_network_fee_lamports: "5000",
      });

      db.recordGameCompletionFinance("G_FIN", { feeAmountRaw: "700" });
      expect(finance()).toMatchObject({
        fee_amount_raw: "700",
        completion_signature: "SIG_SECOND",
      });

      db.recordGameCompletionFinance("G_FIN", { networkFeeLamports: 6000 });
      expect(finance()).toEqual({
        fee_amount_raw: "700",
        completion_signature: "SIG_SECOND",
        completion_network_fee_lamports: "6000",
      });
    });

    test("an empty update changes nothing and does not fail", () => {
      expect(() => db.recordGameCompletionFinance("G_FIN", {})).not.toThrow();
      expect(finance()).toEqual({
        fee_amount_raw: "500",
        completion_signature: "SIG_FIRST",
        completion_network_fee_lamports: "5000",
      });
    });
  });

  describe("cleanupOldGames", () => {
    test("reports a cleanup when only a game row was deleted", () => {
      sqlite().run(
        "INSERT INTO games (game_address, creator_telegram_id, amount, created_at, game_type) VALUES (?, ?, ?, ?, ?)",
        ["G_OLD", "1", 10, 0, "coinflip"],
      );
      logSpy.mockClear();

      const result = db.cleanupOldGames(1);

      expect(result).toEqual({ gamesDeleted: 1, participantsDeleted: 0 });
      expect(logSpy).toHaveBeenCalledWith(
        "🧹 Cleaned up 1 games and 0 participants older than 1 days",
      );
    });
  });

  describe("lookups", () => {
    test("getCreatorTelegramId gives null for an unknown game", () => {
      db.saveGame("G_KNOWN", "42", 10, "coinflip");

      expect(db.getCreatorTelegramId("G_KNOWN")).toBe("42");
      expect(db.getCreatorTelegramId("G_MISSING")).toBeNull();
    });

    test("completeGameMessageDelivery stores the message id on the game", () => {
      db.saveGame("G_MSG", "1", 10, "coinflip", undefined, undefined, 2, 2, CHAT);

      db.completeGameMessageDelivery("G_MSG", CHAT, 321, NOW);

      expect(db.getGame("G_MSG")?.message_id).toBe(321);
      expect(db.getGameMessages("G_MSG")).toEqual([{ chatId: CHAT, messageId: 321 }]);
    });

    test("clearGameMessage removes the message id and every sent message", () => {
      db.saveGame("G_CLEAR", "1", 10, "coinflip", undefined, undefined, 2, 2, CHAT);
      db.completeGameMessageDelivery("G_CLEAR", CHAT, 321, NOW);
      db.saveGameMessage("G_CLEAR", 654, CHAT + 1);

      db.clearGameMessage("G_CLEAR");

      expect(db.getGame("G_CLEAR")?.message_id ?? null).toBeNull();
      expect(db.getGame("G_CLEAR")?.chat_id).toBe(CHAT);
      expect(db.getGameMessages("G_CLEAR")).toEqual([]);
    });

    test("getGamesByCreator, getGamesByPlayer and getPlayer return stored rows", () => {
      db.savePlayerMapping("PK1", "1", "Fictional One");
      playedGame("G_ROWS", "1", "2", "PK1");

      expect(db.getGamesByCreator(1n).map((game) => game.game_address)).toEqual(["G_ROWS"]);
      expect(db.getGamesByPlayer(2n).map((game) => game.game_address)).toEqual(["G_ROWS"]);
      expect(db.getPlayer("1")).toMatchObject({ public_key: "PK1", display_name: "Fictional One" });
    });
  });

  describe("player and username mappings", () => {
    test("ignores a player mapping whose key or id is not a string", () => {
      db.savePlayerMapping(5 as unknown as string, "1");
      db.savePlayerMapping("PK1", 5 as unknown as string);

      expect(db.getAllPlayerMappings()).toEqual([]);
    });

    test("ignores a username mapping whose name or id is not a string", () => {
      db.saveUsernameMapping(5 as unknown as string, "1");
      db.saveUsernameMapping("name", 5 as unknown as string);

      expect(row("SELECT COUNT(*) AS count FROM username_mappings")).toEqual({ count: 0 });
    });

    test("rejects a username mapping id that has letters before or after the digits", () => {
      db.saveUsernameMapping("trailing", "12a");
      db.saveUsernameMapping("leading", "a12");
      db.saveUsernameMapping("digits", " 12 ");

      expect(db.findTelegramIdByNormalizedUsername("trailing")).toBeNull();
      expect(db.findTelegramIdByNormalizedUsername("leading")).toBeNull();
      expect(db.findTelegramIdByNormalizedUsername("digits")).toBe("12");
    });

    test("deleteUsernameMapping removes only the matching row", () => {
      db.saveUsernameMapping("first", "11");
      db.saveUsernameMapping("second", "22");

      db.deleteUsernameMapping("first", "22");
      expect(db.findTelegramIdByNormalizedUsername("first")).toBe("11");

      db.deleteUsernameMapping("first", "11");
      expect(db.findTelegramIdByNormalizedUsername("first")).toBeNull();
      expect(db.findTelegramIdByNormalizedUsername("second")).toBe("22");
    });

    test("a blank username matches no row, even a stored blank one", () => {
      sqlite().run(
        "INSERT INTO username_mappings (normalized_username, telegram_id, updated_at, trusted) VALUES (?, ?, ?, 1)",
        ["", "33", NOW],
      );

      expect(db.findTelegramIdByNormalizedUsername("   ")).toBeNull();
      expect(db.findTelegramIdByUsername(" @ ")).toBeNull();
    });

    test("a blank public key matches no row, even a stored blank one", () => {
      sqlite().run("INSERT INTO player_mappings (public_key, telegram_id) VALUES (?, ?)", [
        "",
        "44",
      ]);
      db.saveGameParticipant("G_BLANK", "45", "");

      expect(db.getPlayerTelegramId("   ")).toBeNull();
      expect(db.getPlayerTelegramId("")).toBeNull();
    });

    test("an unknown player has no display name", () => {
      db.savePlayerMapping("PK_NAMED", "47", "Fictional Named");

      expect(db.getPlayerDisplayName("47")).toBe("Fictional Named");
      expect(db.getPlayerDisplayName("48")).toBeNull();
    });

    test("an unknown public key gives null", () => {
      db.savePlayerMapping("PK_KNOWN", "46");

      expect(db.getPlayerTelegramId(" PK_KNOWN ")).toBe("46");
      expect(db.getPlayerTelegramId("PK_UNKNOWN")).toBeNull();
    });
  });

  describe("saveGameParticipant", () => {
    function verifiedAt(telegramId: string): unknown {
      return row(
        "SELECT last_verified_at FROM game_participants WHERE game_address = ? AND telegram_id = ?",
        "G_PART",
        telegramId,
      )?.["last_verified_at"];
    }

    test("stores an explicit verification time, and the current time for a confirmed join without one", () => {
      const before = Date.now();
      db.saveGameParticipant("G_PART", "1", "PK1", { status: "confirmed", lastVerifiedAt: NOW });
      db.saveGameParticipant("G_PART", "2", "PK2", { status: "confirmed" });
      db.saveGameParticipant("G_PART", "3", "PK3", { status: "pending" });
      db.saveGameParticipant("G_PART", "4", "PK4", { status: "confirmed", lastVerifiedAt: null });

      expect(verifiedAt("1")).toBe(NOW);
      expect(Number(verifiedAt("2"))).toBeGreaterThanOrEqual(before);
      expect(verifiedAt("3")).toBeNull();
      expect(verifiedAt("4")).toBeNull();
    });
  });

  describe("getRecentGames", () => {
    test("without a wallet mapping, returns only completed games the player created", () => {
      playedGame("G_CREATED", "1", "2", "PK2");
      playedGame("G_JOINED", "2", "1", "PK2");

      expect(db.getRecentGames("1").map((game) => game.game_address)).toEqual(["G_CREATED"]);
    });
  });

  describe("chat leaderboard", () => {
    // Player 7 has no game in the chat, so only the blank key could make 7 a member.
    test.each([["5"], ["7"]])(
      "a blank stored wallet key of player %s gives no win and no membership for a blank winner",
      (blankKeyOwner) => {
        blankKeyAndBlankWinner(blankKeyOwner);

        expectNoWinForBlankKey(db.getLeaderboardStats(CHAT));
      },
    );

    test("returns every player in the chat, so the top player is not cut", () => {
      topPlayerAfterManyOthers();

      const stats = db.getLeaderboardStats(CHAT);

      expect(stats).toHaveLength(32);
      expect(stats.find((entry) => entry.telegramId === "999")).toMatchObject({
        totalGames: 31,
        gamesWon: 31,
        netAmountByToken: { MINT_A: 3100 },
      });
    });

    // The aggregate query bound each member id 3 times and the net amount query bound one
    // value per player. Bun's SQLite allows 250,000 values, so the aggregate query failed above
    // 83,333 players (also on main) and the net amount query above 250,000 players. Now each
    // query binds the same values for any number of players.
    test("binds the same values for 1 player and for 300 players", () => {
      manyPlayerGames("G_SOLO", [["0", []]]);
      const one = preparedParamCounts(() => {
        expect(db.getLeaderboardStats(CHAT).map((entry) => entry.telegramId)).toEqual(["0"]);
      });
      oneGameWithPlayers(300);
      let stats: LeaderboardStatsRecord[] = [];

      const many = preparedParamCounts(() => {
        stats = db.getLeaderboardStats(CHAT);
      });

      // The member query binds the chat twice, and the other two bind one JSON array.
      expect(one).toEqual([2, 1, 1]);
      expect(many).toEqual([]);
      expectOneGameWithPlayers(
        stats.filter((entry) => entry.telegramId !== "0"),
        300,
      );
    });

    // Every game is in the chat, so the chat stats are the global stats, in the same order.
    test("gives the global rows in the global order when every game is in the chat", () => {
      manyPlayerGames(
        "G_PAIR",
        Array.from({ length: 1_000 }, (_, index) => [
          String(index * 7 + 1),
          [String(index * 7 + 2)],
        ]),
      );
      manyPlayerGames("G_THREE", [["3", ["4", "1"]]], 30);

      const chat = db.getLeaderboardStats(CHAT);

      expect(chat).toHaveLength(2_002);
      expect(chat).toEqual(db.getGlobalLeaderboardStats());
    });

    test("gives no rows for a chat with only an active game", () => {
      db.saveGame("G_ACTIVE", "1", 10, "coinflip", "MINT_A", "TKN", 2, 2, CHAT);

      expect(db.getLeaderboardStats(CHAT)).toEqual([]);
    });

    test("adds no row for a game whose creator id is blank", () => {
      playedGame("G_BLANK_CREATOR", "", "2", "PK2");

      expect(db.getLeaderboardStats(CHAT).map((entry) => entry.telegramId)).toEqual(["2"]);
    });

    test("counts created and played games and keeps net amounts for each token", () => {
      db.savePlayerMapping("PK1", "1");
      db.savePlayerMapping("PK2", "2");
      playedGame("G_ONE", "1", "2", "PK1", 100, "MINT_A");
      playedGame("G_TWO", "2", "1", "PK1", 50, "MINT_B");
      playedGame("G_THREE", "1", "2", "PK2", 30, "MINT_A");

      const stats = db.getLeaderboardStats(CHAT);
      const one = stats.find((entry) => entry.telegramId === "1");
      const two = stats.find((entry) => entry.telegramId === "2");

      expect(one).toMatchObject({
        totalGames: 3,
        gamesWon: 2,
        gamesCreated: 2,
        gamesJoined: 3,
        netAmountByToken: { MINT_A: 70, MINT_B: 50 },
      });
      expect(two).toMatchObject({
        totalGames: 3,
        gamesWon: 1,
        gamesCreated: 1,
        gamesJoined: 3,
        netAmountByToken: { MINT_A: -70, MINT_B: -50 },
      });
    });
  });

  describe("membership cache", () => {
    // The lookup bound one value per id, and Bun's SQLite allows 250,000. `/leaderboard` asks
    // for every ranked player in the chat, so above that limit it got no cached answer. Now it
    // binds the same 3 values for any number of ids.
    test("binds the same values for 1 id and for 300 ids", () => {
      const ids = Array.from({ length: 300 }, (_, index) => String(index + 1));
      db.saveMembershipCacheBatch(
        CHAT,
        ids.map((telegramId) => ({ telegramId, isMember: telegramId !== "2" })),
      );
      const one = preparedParamCounts(() => {
        expect([...db.getCachedMemberships(CHAT, ["2"])]).toEqual([["2", false]]);
      });
      let cached = new Map<string, boolean>();

      const many = preparedParamCounts(() => {
        cached = db.getCachedMemberships(CHAT, [...ids, "absent"]);
      });

      expect(one).toEqual([3]);
      expect(many).toEqual([]);
      expect(cached.size).toBe(300);
      expect(cached.get("1")).toBe(true);
      expect(cached.get("2")).toBe(false);
      expect(cached.get("300")).toBe(true);
      expect(cached.has("absent")).toBe(false);
    });
  });

  describe("getPlayerGlobalStats", () => {
    test("a player without a wallet key does not win a game that has no winner address", () => {
      db.saveGame("G_NO_WINNER", "5", 100, "coinflip", "MINT_A", "TKN", 2, 2, CHAT);
      db.saveGameParticipant("G_NO_WINNER", "5", "PK5");
      db.saveGameParticipant("G_NO_WINNER", "6", "PK6");
      db.completeGame("G_NO_WINNER", "", NOW);

      expect(db.getPlayerGlobalStats("5")).toMatchObject({
        telegramId: "5",
        totalGames: 1,
        gamesWon: 0,
        winRate: 0,
        wonAmountByToken: { MINT_A: 0 },
        lostAmountByToken: { MINT_A: 100 },
        netAmountByToken: { MINT_A: -100 },
      });
    });

    test("a blank stored wallet key does not win a game that has no winner address", () => {
      sqlite().run("INSERT INTO player_mappings (public_key, telegram_id) VALUES (?, ?)", [
        "",
        "5",
      ]);
      db.saveGame("G_NO_WINNER", "5", 100, "coinflip", "MINT_A", "TKN", 2, 2, CHAT);
      db.saveGameParticipant("G_NO_WINNER", "5", "PK5");
      db.saveGameParticipant("G_NO_WINNER", "6", "PK6");
      db.completeGame("G_NO_WINNER", "", NOW);

      expect(db.getPlayerGlobalStats("5")).toMatchObject({
        telegramId: "5",
        totalGames: 1,
        gamesWon: 0,
        winRate: 0,
        wonAmountByToken: { MINT_A: 0 },
        lostAmountByToken: { MINT_A: 100 },
        netAmountByToken: { MINT_A: -100 },
      });
    });
  });

  describe("last slot tracking", () => {
    test("does not log an accepted update while debugging is off", () => {
      const originalDebug = process.env["TIMBA_DEBUG"];
      db.saveGame("G_SLOT", "1", 100, "coinflip");
      try {
        for (const debug of [undefined, "false"]) {
          if (debug === undefined) delete process.env["TIMBA_DEBUG"];
          else process.env["TIMBA_DEBUG"] = debug;
          logSpy.mockClear();

          expect(db.updateGameLastSlotWithTimestamp("G_SLOT", `slot-${debug}`, NOW)).toBe(true);
          expect(logSpy).not.toHaveBeenCalled();
        }
      } finally {
        if (originalDebug === undefined) delete process.env["TIMBA_DEBUG"];
        else process.env["TIMBA_DEBUG"] = originalDebug;
      }
    });
  });

  describe("expiring games", () => {
    test("adds games without an expiry time when fewer games than the limit expire", () => {
      db.saveGame("G_EXPIRES", "1", 100, "coinflip", "MINT_A", "TKN", 2, 2, CHAT, 60, NOW - 1);
      db.saveGame("G_NO_EXPIRY", "1", 100, "coinflip", "MINT_A", "TKN", 2, 2, CHAT);

      expect(db.getGamesExpiringBefore(NOW, 2).map((game) => game.game_address)).toEqual([
        "G_EXPIRES",
        "G_NO_EXPIRY",
      ]);
      expect(db.getGamesExpiringBefore(NOW, 1).map((game) => game.game_address)).toEqual([
        "G_EXPIRES",
      ]);
    });
  });

  describe("global leaderboard", () => {
    test.each([["5"], ["7"]])(
      "a blank stored wallet key of player %s gives no win for a blank winner",
      (blankKeyOwner) => {
        blankKeyAndBlankWinner(blankKeyOwner);

        expectNoWinForBlankKey(db.getGlobalLeaderboardStats());
      },
    );

    test("returns every player, so the top player is not cut", () => {
      topPlayerAfterManyOthers();

      const stats = db.getGlobalLeaderboardStats();

      expect(stats).toHaveLength(32);
      expect(stats.find((entry) => entry.telegramId === "999")).toMatchObject({
        totalGames: 31,
        gamesWon: 31,
        netAmountByToken: { MINT_A: 3100 },
      });
    });

    // The net amount query bound one SQL variable per player, and Bun's SQLite allows 250,000.
    // On main the 3,000-row cut hid this. Now neither query binds a value.
    test("binds no values for 1 player and for 300 players", () => {
      manyPlayerGames("G_SOLO", [["0", []]]);
      const one = preparedParamCounts(() => {
        expect(db.getGlobalLeaderboardStats().map((entry) => entry.telegramId)).toEqual(["0"]);
      });
      oneGameWithPlayers(300);
      let stats: LeaderboardStatsRecord[] = [];

      const many = preparedParamCounts(() => {
        stats = db.getGlobalLeaderboardStats();
      });

      expect(one).toEqual([0, 0]);
      expect(many).toEqual([]);
      expectOneGameWithPlayers(
        stats.filter((entry) => entry.telegramId !== "0"),
        300,
      );
    });

    test("counts created and played games, the win rate and net amounts for each token", () => {
      db.savePlayerMapping("PK1", "1");
      db.savePlayerMapping("PK2", "2");
      playedGame("G_ONE", "1", "2", "PK1", 100, "MINT_A");
      playedGame("G_TWO", "2", "1", "PK1", 50, "MINT_B");
      playedGame("G_THREE", "1", "2", "PK2", 30, "MINT_A");

      const stats = db.getGlobalLeaderboardStats();
      const one = stats.find((entry) => entry.telegramId === "1");
      const two = stats.find((entry) => entry.telegramId === "2");

      expect(one).toMatchObject({
        totalGames: 3,
        gamesWon: 2,
        gamesCreated: 2,
        gamesJoined: 3,
        winRate: 66.7,
        netAmountByToken: { MINT_A: 70, MINT_B: 50 },
      });
      expect(two).toMatchObject({
        gamesCreated: 1,
        gamesJoined: 3,
        winRate: 33.3,
        netAmountByToken: { MINT_A: -70, MINT_B: -50 },
      });
    });

    test("gives no rows when no game was played", () => {
      db.saveGame("G_ACTIVE", "1", 10, "coinflip");

      expect(db.getGlobalLeaderboardStats()).toEqual([]);
    });
  });
});
