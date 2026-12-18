import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GameDatabase } from "../src/utils/game-database";

type RawDb = { db: Database };
type SpyHandle = { mock: { calls: unknown[][] }; mockClear(): void; mockRestore(): void };

/** A statement fails when its SQL contains every listed part and none of `unless`. */
type Failing = { parts: string[]; unless?: string[] };

/**
 * Each query names its step in the operator error log. A missing or wrong name hides which
 * write or read failed, so these tests make one statement fail at a time and read the log.
 */
describe("GameDatabase error context", () => {
  let dir: string;
  let originalDir: string | undefined;
  let db: GameDatabase;
  let raw: Database;
  let logSpy: SpyHandle;
  let errorSpy: SpyHandle;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "game-db-error-context-"));
    originalDir = process.env["BOT_DB_DIR"];
    process.env["BOT_DB_DIR"] = dir;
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
    rmSync(dir, { recursive: true, force: true });
  });

  /** Prepares each statement as usual, except the matching one, which fails. */
  const failStatement = ({ parts, unless = [] }: Failing): void => {
    const prepare = raw.prepare.bind(raw);
    spyOn(raw, "prepare").mockImplementation(((sql: string) => {
      if (parts.every((part) => sql.includes(part)) && !unless.some((part) => sql.includes(part))) {
        throw new Error("test statement failure");
      }
      return prepare(sql);
    }) as Database["prepare"]);
  };

  const errorLabels = () => errorSpy.mock.calls.map((call) => call[0]);

  const seedPending = (gameAddress = "PENDING", state?: "prepared" | "unknown") =>
    db.savePendingGameCreation({
      gameAddress,
      creatorTelegramId: "7",
      amount: 5,
      gameType: "coinflip",
      tokenMint: "MINT",
      tokenTicker: "TKN",
      maxPlayers: 2,
      minPlayers: 2,
      chatId: -100,
      timeoutSeconds: 60,
      expiresAt: Date.now() + 3_600_000,
      transactionSignature: "SIG",
      ...(state ? { state } : {}),
    });

  const seedCompletedGame = () => {
    db.savePlayerMapping("WINNER_KEY", "7");
    db.saveGame("DONE", "7", 5, "coinflip", "MINT", "TKN", 2, 2, -100);
    db.saveGameParticipant("DONE", "8", "LOSER_KEY");
    db.completeGame("DONE", "WINNER_KEY", 1_000, 10);
  };

  const throwingCases: Array<[string, Failing, () => unknown, (() => void)?]> = [
    ["saving game", { parts: ["INSERT INTO games"] }, () => db.saveGame("G", "1", 5, "coinflip")],
    [
      "getting game",
      { parts: ["SELECT * FROM games WHERE game_address = ?"] },
      () => db.getGame("G"),
    ],
    [
      "getting game participant addresses",
      { parts: ["SELECT participant_addresses"] },
      () => db.getGameParticipantAddresses("G"),
    ],
    [
      "saving game participant addresses",
      { parts: ["SET participant_addresses"] },
      () => db.saveGameParticipantAddresses("G", ["A"]),
    ],
    ["completing game", { parts: ["SET winner_address"] }, () => db.completeGame("G", "W", 1)],
    [
      "recording game completion finance",
      { parts: ["completion_signature = ?"] },
      () => db.recordGameCompletionFinance("G", { signature: "S" }),
    ],
    [
      "getting all games",
      { parts: ["SELECT * FROM games"], unless: ["WHERE"] },
      () => db.getAllGames(),
    ],
    [
      "getting completed game finance totals",
      { parts: ["exactFeeAmountRaw"] },
      () => db.getCompletedGameFinance(0, 1),
    ],
    ["getting expiring games", { parts: ["expires_at <= ?"] }, () => db.getGamesExpiringBefore(1)],
    [
      "getting games missing expiration",
      { parts: ["expires_at IS NULL"] },
      () => db.getGamesExpiringBefore(1),
    ],
    [
      "getting creator telegram ID",
      { parts: ["SELECT creator_telegram_id FROM games"] },
      () => db.getCreatorTelegramId("G"),
    ],
    [
      "getting creator info",
      { parts: ["LEFT JOIN player_mappings pm"] },
      () => db.getCreatorInfo("G"),
    ],
    [
      "saving game challenge",
      { parts: ["INSERT INTO game_challenges"] },
      () => db.saveGameChallenge("G", [{ telegramId: "1", displayName: "One" }]),
    ],
    [
      "saving game challenge",
      { parts: ["INSERT INTO game_challenge_extra_players"] },
      () =>
        db.saveGameChallenge("G", [
          { telegramId: "1", displayName: "One" },
          { telegramId: "2", displayName: "Two" },
        ]),
    ],
    ["getting game challenge", { parts: ["UNION ALL"] }, () => db.getGameChallenge("G")],
    ["checking if game exists", { parts: ["SELECT 1 FROM games"] }, () => db.gameExists("G")],
    [
      "saving game message",
      { parts: ["UPDATE games SET message_id = ?"] },
      () => db.saveGameMessage("G", 1, -100),
    ],
    [
      "saving game message to new table",
      { parts: ["INSERT OR REPLACE INTO game_messages"], unless: ["SELECT"] },
      () => db.saveGameMessage("G", 1, -100),
    ],
    [
      "checking existing game message delivery",
      { parts: ["SELECT message_id FROM game_messages"] },
      () => db.reserveGameMessageDelivery("G", -100),
    ],
    [
      "checking game message delivery reservation",
      { parts: ["SELECT status, message_id, updated_at"] },
      () => db.reserveGameMessageDelivery("G", -100),
    ],
    [
      "reserving game message delivery",
      { parts: ["'reserved', NULL"] },
      () => db.reserveGameMessageDelivery("G", -100),
    ],
    [
      "saving game message",
      { parts: ["UPDATE games SET message_id = ?"] },
      () => db.completeGameMessageDelivery("G", -100, 1),
    ],
    [
      "saving game message to new table",
      { parts: ["INSERT OR REPLACE INTO game_messages"], unless: ["SELECT"] },
      () => db.completeGameMessageDelivery("G", -100, 1),
    ],
    [
      "committing game message delivery",
      { parts: ["'sent', ?"] },
      () => db.completeGameMessageDelivery("G", -100, 1),
    ],
    [
      "releasing game message delivery",
      { parts: ["DELETE FROM game_message_deliveries WHERE game_address"] },
      () => db.releaseGameMessageDelivery("G", -100),
    ],
    [
      "updating pending game creation",
      { parts: ["SET creator_display_name = COALESCE"] },
      () => seedPending(),
      () => seedPending(),
    ],
    [
      "saving pending game creation",
      { parts: ["INSERT INTO pending_game_creations"] },
      () => seedPending(),
    ],
    [
      "loading pending game creations",
      { parts: ["ORDER BY next_attempt_at ASC"] },
      () => db.getPendingGameCreations(),
    ],
    [
      "loading pending game creation",
      { parts: ["SELECT * FROM pending_game_creations WHERE game_address = ?"] },
      () => db.getPendingGameCreation("G"),
    ],
    [
      "loading pending game creation audit records",
      { parts: ["ORDER BY updated_at DESC"] },
      () => db.getPendingGameCreationAuditRecords(),
    ],
    [
      "replacing proven absent game creation",
      { parts: ["replacement_count = replacement_count + 1"] },
      () =>
        db.replaceExpiredGameCreation("PENDING", "SIG", {
          signature: "SIG2",
          blockhash: "B",
          lastValidBlockHeight: 1,
          wire: "W",
        }),
      () => seedPending(),
    ],
    [
      "saving validated recovery progress",
      { parts: ["SET recovery_checkpoint"] },
      () => db.saveCreationRecoveryCheckpoint("G", "SIG", "{}"),
    ],
    [
      "recording creation placeholder",
      { parts: ["SET creation_message_id"] },
      () => db.setPendingCreationMessage("G", 1),
    ],
    [
      "claiming pending game creation submission",
      { parts: ["SET state = 'submitted'"] },
      () => db.claimPendingGameCreationSubmission("PENDING", "LEASE", Date.now() + 1_000),
      () => seedPending("PENDING", "prepared"),
    ],
    [
      "finishing pending game creation submission",
      { parts: ["WHERE game_address = ? AND submission_lease_id = ?"] },
      () => db.finishPendingGameCreationSubmission("G", "LEASE", "submitted"),
    ],
    [
      "resolving expired prepared game creation",
      { parts: ["WHERE game_address = ? AND state = 'prepared'"] },
      () => db.failPreparedGameCreationIfCurrent("G", "expired"),
    ],
    [
      "conditionally updating pending game creation state",
      { parts: ["UPDATE pending_game_creations", "state IN (?)"] },
      () => db.setPendingGameCreationStateIfCurrent("G", ["confirmed"], "delivered"),
    ],
    [
      "conditionally clearing pending game creation",
      { parts: ["DELETE FROM pending_game_creations", "state IN (?)"] },
      () => db.clearPendingGameCreationIfState("G", ["failed"]),
    ],
    [
      "resolving pending game creation by operator",
      { parts: ["resolution_reason = ?"] },
      () => db.resolvePendingGameCreation("PENDING", "unknown", "stuck", "admin"),
      () => seedPending("PENDING", "unknown"),
    ],
    [
      "loading pending game creation for creator",
      { parts: ["WHERE creator_telegram_id = ? AND state IN"] },
      () => db.getPendingGameCreationForCreator("7"),
    ],
    [
      "saving pending game chain timing",
      { parts: ["SET on_chain_created_at = ?"] },
      () => db.setPendingGameCreationChainTiming("G", 1, 2),
    ],
    [
      "saving game chain timing",
      { parts: ["UPDATE games", "SET created_at = ?"] },
      () => db.setGameChainTiming("G", 1, 2),
    ],
    [
      "updating pending game creation state",
      { parts: ["SET state = ?, last_error = ?"], unless: ["state IN ("] },
      () => db.setPendingGameCreationState("G", "confirmed"),
    ],
    [
      "recording pending game creation attempt",
      { parts: ["attempts = attempts + 1"], unless: ["recovery_started_at"] },
      () => db.recordPendingGameCreationAttempt("G", "error", 1),
    ],
    [
      "clearing pending game creation",
      { parts: ["DELETE FROM pending_game_creations WHERE game_address = ?"], unless: ["state"] },
      () => db.clearPendingGameCreation("G"),
    ],
    [
      "saving game origin chat",
      { parts: ["UPDATE games SET chat_id = ? WHERE game_address"] },
      () => db.setGameOriginChat("G", -100),
    ],
    [
      "migrating game origin chat",
      { parts: ["UPDATE games SET chat_id = ? WHERE chat_id"] },
      () => db.migrateChatId(-1, -2),
    ],
    [
      "migrating game message targets",
      { parts: ["FROM game_messages WHERE chat_id = ?", "INSERT"] },
      () => db.migrateChatId(-1, -2),
    ],
    [
      "removing legacy game message targets",
      { parts: ["DELETE FROM game_messages WHERE chat_id"] },
      () => db.migrateChatId(-1, -2),
    ],
    [
      "migrating game message reservations",
      { parts: ["FROM game_message_deliveries WHERE chat_id = ?", "INSERT"] },
      () => db.migrateChatId(-1, -2),
    ],
    [
      "removing legacy game message reservations",
      { parts: ["DELETE FROM game_message_deliveries WHERE chat_id"] },
      () => db.migrateChatId(-1, -2),
    ],
    [
      "migrating pending game creations",
      { parts: ["UPDATE pending_game_creations SET chat_id"] },
      () => db.migrateChatId(-1, -2),
    ],
    [
      "getting game messages",
      { parts: ["SELECT chat_id, message_id FROM game_messages"] },
      () => db.getGameMessages("G"),
    ],
    ["clearing game message", { parts: ["SET message_id = NULL"] }, () => db.clearGameMessage("G")],
    [
      "clearing all game messages",
      { parts: ["DELETE FROM game_messages WHERE game_address"] },
      () => db.clearGameMessage("G"),
    ],
    [
      "saving player mapping",
      { parts: ["INSERT OR REPLACE INTO player_mappings"] },
      () => db.savePlayerMapping("KEY", "7"),
    ],
    [
      "removing previous usernames",
      { parts: ["normalized_username <> ?"] },
      () => db.saveUsernameMapping("name", "7"),
    ],
    [
      "saving username mapping",
      { parts: ["INSERT INTO username_mappings"] },
      () => db.saveUsernameMapping("name", "7"),
    ],
    [
      "removing usernames",
      { parts: ["DELETE FROM username_mappings WHERE telegram_id = ?"], unless: ["<>"] },
      () => db.deleteUsernameMappingsForTelegramId("7"),
    ],
    [
      "removing stale username",
      { parts: ["WHERE normalized_username = ? AND telegram_id = ?"] },
      () => db.deleteUsernameMapping("name", "7"),
    ],
    [
      "getting player telegram ID",
      { parts: ["SELECT telegram_id FROM player_mappings WHERE public_key"] },
      () => db.getPlayerTelegramId("KEY"),
    ],
    [
      "getting player telegram ID from participants",
      { parts: ["WHEN 'confirmed' THEN 0"] },
      () => db.getPlayerTelegramId("KEY"),
    ],
    [
      "getting player public key",
      { parts: ["SELECT public_key FROM player_mappings WHERE telegram_id"] },
      () => db.getPlayerPublicKey("7"),
    ],
    [
      "getting player display name",
      { parts: ["SELECT display_name FROM player_mappings"] },
      () => db.getPlayerDisplayName("7"),
    ],
    [
      "finding telegram id by normalized username",
      { parts: ["trusted = 1 LIMIT 1"] },
      () => db.findTelegramIdByNormalizedUsername("name"),
    ],
    [
      "getting all player mappings",
      { parts: ["SELECT * FROM player_mappings"], unless: ["WHERE"] },
      () => db.getAllPlayerMappings(),
    ],
    [
      "saving game participant",
      { parts: ["INSERT INTO game_participants"] },
      () => db.saveGameParticipant("G", "7", "KEY"),
    ],
    [
      "getting game participants",
      { parts: ["SELECT telegram_id", "ORDER BY joined_at ASC"], unless: ["LIMIT"] },
      () => db.getGameParticipants("G"),
    ],
    [
      "counting game participants",
      { parts: ["COUNT(*) as count", "FROM game_participants"] },
      () => db.getGameParticipantsCount("G"),
    ],
    [
      "getting game participant preview",
      { parts: ["SELECT telegram_id", "ORDER BY joined_at ASC", "LIMIT ?"] },
      () => db.getGameParticipantsPreview("G", 2),
    ],
    [
      "checking game participant membership",
      { parts: ["SELECT 1 as one"] },
      () => db.isGameParticipant("G", "7"),
    ],
    [
      "getting pending game participants",
      { parts: ["status = 'pending'"] },
      () => db.getPendingParticipants("G"),
    ],
    [
      "getting player participated games",
      { parts: ["SELECT game_address", "WHERE telegram_id = ? AND status = 'confirmed'"] },
      () => db.getPlayerParticipatedGames("7"),
    ],
    [
      "removing game participant",
      { parts: ["DELETE FROM game_participants WHERE game_address"] },
      () => db.removeGameParticipant("G", "7"),
    ],
    [
      "getting active games",
      { parts: ["SELECT DISTINCT g.* FROM games g", "g.status = 'active'"] },
      () => db.getActiveGames("7"),
    ],
    [
      "getting active games by chat",
      { parts: ["g.chat_id = ?"] },
      () => db.getActiveGamesByChat(-100),
    ],
    [
      "getting all active public games",
      { parts: ["g.chat_id < 0"] },
      () => db.getAllActivePublicGames(),
    ],
    [
      "counting active games by creator",
      { parts: ["COUNT(*) as count", "status = 'active'"] },
      () => db.countActiveGamesByCreator("7"),
    ],
    [
      "counting recent games by creator",
      { parts: ["COUNT(*) as count", "created_at >= ?"] },
      () => db.countRecentGamesByCreator("7", 0),
    ],
    [
      "getting recent games without player mapping",
      { parts: ["status = 'completed' AND creator_telegram_id = ?"] },
      () => db.getRecentGames("7"),
    ],
    [
      "getting recent games",
      { parts: ["g.winner_address = ? OR gp.telegram_id = ?"] },
      () => db.getRecentGames("7"),
      () => db.savePlayerMapping("KEY", "7"),
    ],
    [
      "getting chat member telegram ids",
      { parts: ["chat_games AS"] },
      () => db.getLeaderboardStats(-100),
    ],
    [
      "getting leaderboard aggregate stats (global for chat members)",
      { parts: ["WITH member_ids AS", "HAVING"] },
      () => db.getLeaderboardStats(-100),
      seedCompletedGame,
    ],
    [
      "getting leaderboard net amounts per token (global)",
      { parts: ["WITH ranked_ids AS", "net_amount"] },
      () => db.getLeaderboardStats(-100),
      seedCompletedGame,
    ],
    [
      "getting global leaderboard aggregate stats",
      { parts: ["WITH relevant_games AS", "HAVING"] },
      () => db.getGlobalLeaderboardStats(),
    ],
    [
      "getting global leaderboard net amounts per token",
      { parts: ["WITH relevant_games AS", "net_amount"] },
      () => db.getGlobalLeaderboardStats(),
      seedCompletedGame,
    ],
    [
      "getting player global stats",
      { parts: ["WITH relevant_games AS", "win_rate"], unless: ["HAVING"] },
      () => db.getPlayerGlobalStats("7"),
    ],
    [
      "getting player won/lost amounts per token",
      { parts: ["won_amount"] },
      () => db.getPlayerGlobalStats("7"),
      seedCompletedGame,
    ],
    [
      "saving confirmed tip",
      { parts: ["INSERT INTO wrapped_tips"] },
      () => db.recordWrappedTip("SIG", "7", "8"),
    ],
    [
      "reserving Wrapped group announcement",
      { parts: ["INSERT OR IGNORE INTO wrapped_announcements"] },
      () => db.reserveWrappedAnnouncement(-100),
    ],
    [
      "getting Wrapped player wallet",
      { parts: ["SELECT DISTINCT public_key FROM player_mappings"] },
      () => db.getWrappedPlayerContext("7", 0, 10),
    ],
    [
      "getting Wrapped tip counts",
      { parts: ["FROM wrapped_tips WHERE sender = ?"] },
      () => db.getWrappedPlayerContext("7", 0, 10),
      () => db.savePlayerMapping("WALLET_7", "7"),
    ],
  ];

  test.each(throwingCases)(
    "names the failed step %p and rethrows",
    (label, failing, call, seed) => {
      seed?.();
      errorSpy.mockClear();
      failStatement(failing);

      expect(call).toThrow("test statement failure");
      expect(errorLabels()[0]).toBe(`[Game DB] Error during ${label}:`);
    },
  );

  test.each([
    [
      "getLeaderboardStats",
      "chat_games AS",
      () => db.getLeaderboardStats(-100),
      "getting leaderboard stats",
    ],
    [
      "getGlobalLeaderboardStats",
      "WITH relevant_games AS",
      () => db.getGlobalLeaderboardStats(),
      "getting global leaderboard stats",
    ],
    [
      "getPlayerGlobalStats",
      "WITH relevant_games AS",
      () => db.getPlayerGlobalStats("7"),
      "getting player global stats",
    ],
  ] as const)("%s logs the whole lookup after the failed step", (_name, part, call, label) => {
    failStatement({ parts: [part] });

    expect(call).toThrow("test statement failure");
    expect(errorLabels()).toEqual([
      expect.stringContaining("Error during"),
      `[Game DB] Error ${label}:`,
    ]);
  });

  test.each([
    [
      "updating game last slot timestamp",
      ["SET last_slot = ?"],
      () => db.updateGameLastSlotWithTimestamp("G", "1", 1),
      false,
    ],
    [
      "getting game last slot with timestamp",
      ["SELECT last_slot, last_slot_timestamp"],
      () => db.getGameLastSlotWithTimestamp("G"),
      { lastSlot: null, timestamp: null },
    ],
    [
      "getting game last slot",
      ["SELECT last_slot FROM games"],
      () => db.getGameLastSlot("G"),
      null,
    ],
    [
      "getting games by creator",
      ["creator_telegram_id = ? ORDER BY created_at DESC"],
      () => db.getGamesByCreator(7n),
      [],
    ],
    ["getting games by player", ["ORDER BY g.created_at DESC"], () => db.getGamesByPlayer(7n), []],
    [
      "getting player",
      ["SELECT * FROM player_mappings WHERE telegram_id = ?"],
      () => db.getPlayer("7"),
      null,
    ],
    [
      "getting cached membership",
      ["SELECT is_member FROM chat_membership_cache"],
      () => db.getCachedMembership(-100, "7"),
      null,
    ],
    [
      "saving membership cache",
      ["INSERT OR REPLACE INTO chat_membership_cache"],
      () => db.saveMembershipCache(-100, "7", true),
      undefined,
    ],
    [
      "saving membership cache",
      ["INSERT OR REPLACE INTO chat_membership_cache"],
      () => db.saveMembershipCacheBatch(-100, [{ telegramId: "7", isMember: true }]),
      undefined,
    ],
    [
      "getting cached memberships",
      ["SELECT telegram_id, is_member FROM chat_membership_cache"],
      () => db.getCachedMemberships(-100, ["7"]),
      new Map(),
    ],
    [
      "cleaning up membership cache",
      ["DELETE FROM chat_membership_cache"],
      () => db.cleanupMembershipCache(),
      0,
    ],
  ] as const)(
    "names the failed step %p and returns its fallback",
    (label, parts, call, fallback) => {
      failStatement({ parts: [...parts] });

      expect(call()).toEqual(fallback);
      expect(errorLabels()[0]).toBe(`[Game DB] Error during ${label}:`);
    },
  );
});
