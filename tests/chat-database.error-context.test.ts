import { describe, expect, test } from "bun:test";
import { ChatDatabase } from "../src/utils/chat-database";
import { STATEMENT_FAILURE, useDatabaseErrorHarness } from "./helpers/database-errors";

describe("ChatDatabase error context", () => {
  const { failStatement, errorLabels, track } = useDatabaseErrorHarness(
    "chat-database-error-context",
  );

  const open = (): ChatDatabase => track(Reflect.construct(ChatDatabase, []) as ChatDatabase);
  const label = (operation: string): string => `[Chat DB] Error during ${operation}:`;

  /** The step name, a part of its SQL, and the call that runs it. */
  const cases: Array<[string, string, (db: ChatDatabase) => unknown]> = [
    [
      "setting chat default token",
      "INSERT OR REPLACE INTO chat_token_configs",
      (db) => db.setChatDefaultToken(1, "mint", "TOK", "7"),
    ],
    [
      "getting chat default token",
      "SELECT * FROM chat_token_configs WHERE chat_id = ?",
      (db) => db.getChatDefaultToken(1),
    ],
    [
      "removing chat default token",
      "DELETE FROM chat_token_configs",
      (db) => db.removeChatDefaultToken(1),
    ],
    ["getting all chat token configs", "ORDER BY set_at DESC", (db) => db.getAllChatTokenConfigs()],
    [
      "saving chat game settings",
      "INSERT OR REPLACE INTO chat_game_settings",
      (db) => db.upsertChatGameSettings(1, {}),
    ],
    [
      "getting chat game settings",
      "SELECT * FROM chat_game_settings WHERE chat_id = ?",
      (db) => db.getChatGameSettings(1),
    ],
    [
      "getting global public game feed chats",
      "WHERE global_public_game_feed = 1",
      (db) => db.getGlobalPublicGameFeedChatIds(),
    ],
    [
      "clearing chat game settings",
      "DELETE FROM chat_game_settings",
      (db) => db.clearChatGameSettings(1),
    ],
    [
      "migrating chat_token_configs chat id",
      "UPDATE OR REPLACE chat_token_configs",
      (db) => db.migrateChatId(1, 2),
    ],
    [
      "migrating chat_settings chat id",
      "UPDATE OR REPLACE chat_settings",
      (db) => db.migrateChatId(1, 2),
    ],
    [
      "migrating chat_game_settings chat id",
      "UPDATE OR REPLACE chat_game_settings",
      (db) => db.migrateChatId(1, 2),
    ],
    [
      "migrating chat_buy_alerts chat id",
      "UPDATE OR REPLACE chat_buy_alerts",
      (db) => db.migrateChatId(1, 2),
    ],
    ["saving chat info", "INSERT OR REPLACE INTO chat_settings", (db) => db.saveChatInfo(1)],
    [
      "getting chat info",
      "SELECT * FROM chat_settings WHERE chat_id = ?",
      (db) => db.getChatInfo(1),
    ],
    [
      "saving chat buy alerts",
      "INSERT OR REPLACE INTO chat_buy_alerts",
      (db) => db.upsertChatBuyAlerts(1, {}),
    ],
    [
      "getting chat buy alerts",
      "SELECT * FROM chat_buy_alerts WHERE chat_id = ?",
      (db) => db.getChatBuyAlerts(1),
    ],
    ["getting enabled chat buy alerts", "WHERE enabled = 1", (db) => db.getEnabledChatBuyAlerts()],
    ["getting chat count", "COUNT(DISTINCT chat_id)", (db) => db.getChatCount()],
  ];

  test.each(cases)("a failed statement is logged as %s", (operation, part, action) => {
    const db = open();
    failStatement(part);

    expect(() => action(db)).toThrow(STATEMENT_FAILURE);

    expect(errorLabels()).toEqual([label(operation)]);
  });
});
