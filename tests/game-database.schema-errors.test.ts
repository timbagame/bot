import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GameDatabase } from "../src/utils/game-database";

/** A column that an older database file does not have yet. */
type MissingColumn = { table: string; column: string };

type SchemaCase = [label: string, failingSql: string, missing: MissingColumn | null];

const participants = (column: string): MissingColumn => ({ table: "game_participants", column });
const games = (column: string): MissingColumn => ({ table: "games", column });

/**
 * Each schema step names itself in the operator error log. These tests open a database file,
 * make one schema statement fail while the bot starts, and read which step the log names.
 */
describe("GameDatabase schema step errors", () => {
  let dir: string;
  let originalDir: string | undefined;
  let logSpy: ReturnType<typeof spyOn>;
  let errorSpy: ReturnType<typeof spyOn>;
  let prepareSpy: ReturnType<typeof spyOn> | undefined;
  const opened: GameDatabase[] = [];

  function open(): GameDatabase {
    const created: unknown = Reflect.construct(GameDatabase, []);
    if (!(created instanceof GameDatabase)) throw new Error("GameDatabase was not constructed");
    opened.push(created);
    return created;
  }

  function closeAll(): void {
    for (const db of opened.splice(0)) {
      const raw: Database = Reflect.get(db, "db");
      raw.close();
    }
  }

  /** Writes the current schema to the file, then removes one column as an older file would lack it. */
  function prepareOlderFile(missing: MissingColumn | null): void {
    open();
    closeAll();
    if (!missing) return;
    const raw = new Database(join(dir, "games.sqlite"));
    const indexes = raw
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL",
      )
      .all();
    for (const { name } of indexes) raw.run(`DROP INDEX ${name}`);
    raw.run(`ALTER TABLE ${missing.table} DROP COLUMN ${missing.column}`);
    raw.close();
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "game-db-schema-errors-"));
    originalDir = process.env["BOT_DB_DIR"];
    process.env["BOT_DB_DIR"] = dir;
    logSpy = spyOn(console, "log").mockImplementation(() => {});
    errorSpy = spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    prepareSpy?.mockRestore();
    prepareSpy = undefined;
    closeAll();
    logSpy.mockRestore();
    errorSpy.mockRestore();
    if (originalDir === undefined) delete process.env["BOT_DB_DIR"];
    else process.env["BOT_DB_DIR"] = originalDir;
    rmSync(dir, { recursive: true, force: true });
  });

  const cases: SchemaCase[] = [
    ["reading game_participants schema", "PRAGMA table_info(game_participants)", null],
    [
      "adding status column to game_participants",
      "game_participants ADD COLUMN status",
      participants("status"),
    ],
    [
      "adding join_signature column to game_participants",
      "game_participants ADD COLUMN join_signature",
      participants("join_signature"),
    ],
    [
      "adding last_verified_at column to game_participants",
      "game_participants ADD COLUMN last_verified_at",
      participants("last_verified_at"),
    ],
    [
      "normalizing participant status defaults",
      "UPDATE game_participants SET status = 'confirmed' WHERE status IS NULL",
      null,
    ],
    [
      "ensuring game participants index on game and status",
      "idx_game_participants_game_status ON",
      null,
    ],
    [
      "ensuring game participants index on game, status, joined_at",
      "idx_game_participants_game_status_joined ON",
      null,
    ],
    [
      "ensuring game participants index on telegram and status",
      "idx_game_participants_telegram_status ON",
      null,
    ],
    ["reading player_mappings schema", "PRAGMA table_info(player_mappings)", null],
    [
      "adding display_name column to player_mappings",
      "player_mappings ADD COLUMN display_name",
      { table: "player_mappings", column: "display_name" },
    ],
    ["creating player_mappings telegram_id index", "idx_player_mappings_telegram_id ON", null],
    ["ensuring username_mappings schema", "CREATE TABLE IF NOT EXISTS username_mappings", null],
    ["creating username_mappings telegram_id index", "idx_username_mappings_telegram_id ON", null],
    ["reading games schema", "PRAGMA table_info(games)", null],
    [
      "adding timeout_seconds column to games",
      "games ADD COLUMN timeout_seconds",
      games("timeout_seconds"),
    ],
    ["adding expires_at column to games", "games ADD COLUMN expires_at", games("expires_at")],
    ["adding total_amount column to games", "games ADD COLUMN total_amount", games("total_amount")],
    [
      "adding participant_addresses column to games",
      "games ADD COLUMN participant_addresses",
      games("participant_addresses"),
    ],
    [
      "adding fee_amount_raw column to games",
      "games ADD COLUMN fee_amount_raw",
      games("fee_amount_raw"),
    ],
    [
      "adding completion_signature column to games",
      "games ADD COLUMN completion_signature",
      games("completion_signature"),
    ],
    [
      "adding completion_network_fee_lamports column to games",
      "games ADD COLUMN completion_network_fee_lamports",
      games("completion_network_fee_lamports"),
    ],
    ["ensuring games chat_id index", "idx_games_chat_id ON", null],
    ["ensuring games creator index", "idx_games_creator_id ON", null],
    ["ensuring games winner address index", "idx_games_winner_address ON", null],
    ["ensuring games expires_at index", "idx_games_expires_at ON", null],
    [
      "ensuring games status/expires_at/created_at index",
      "idx_games_status_expires_created ON",
      null,
    ],
    ["ensuring membership cache schema", "CREATE TABLE IF NOT EXISTS chat_membership_cache", null],
    [
      "adding pending game creation resolved_at",
      "pending_game_creations ADD COLUMN resolved_at",
      { table: "pending_game_creations", column: "resolved_at" },
    ],
  ];

  test.each(cases)("names the failed schema step %p", (label, failingSql, missing) => {
    prepareOlderFile(missing);
    const prepare = Database.prototype.prepare;
    prepareSpy = spyOn(Database.prototype, "prepare").mockImplementation(function (
      this: Database,
      sql: string,
    ) {
      if (sql.includes(failingSql)) throw new Error("test statement failure");
      return prepare.call(this, sql);
    } as Database["prepare"]);
    errorSpy.mockClear();

    try {
      open();
    } catch {
      // A failed pending creation step stops the start. The log still names the step.
    }

    expect(errorSpy.mock.calls.map((call: unknown[]) => call[0])).toContain(
      `[Game DB] Error during ${label}:`,
    );
  });
});
