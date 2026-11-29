import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ChatDatabase } from "../src/utils/chat-database";
import { getTestDatabasePath, resetTestDatabase } from "./helpers/database";

beforeEach(() => {
  resetTestDatabase("chat-settings.sqlite");
  ChatDatabase.resetForTesting();
});

afterEach(() => {
  ChatDatabase.resetForTesting();
  resetTestDatabase("chat-settings.sqlite");
});

describe("ChatDatabase.upsertChatGameSettings merging", () => {
  test("keeps the stored global feed flag when a later update omits it", () => {
    const db = ChatDatabase.getInstance();
    db.upsertChatGameSettings(-2001, { global_public_game_feed: true });
    db.upsertChatGameSettings(-2002, { global_public_game_feed: false });

    const enabled = db.upsertChatGameSettings(-2001, { timeout_seconds: 90 });
    const disabled = db.upsertChatGameSettings(-2002, { timeout_seconds: 45 });

    expect(enabled).toMatchObject({ timeout_seconds: 90, global_public_game_feed: true });
    expect(disabled).toMatchObject({ timeout_seconds: 45, global_public_game_feed: false });
    expect(db.getChatGameSettings(-2001)?.global_public_game_feed).toBeTruthy();
    expect(db.getGlobalPublicGameFeedChatIds()).toEqual([-2001]);
  });

  test("leaves the global feed flag unset when it was never stored", () => {
    const db = ChatDatabase.getInstance();
    db.upsertChatGameSettings(-2003, { timeout_seconds: 30 });

    const merged = db.upsertChatGameSettings(-2003, { coinflip_max_players: 4 });

    expect(merged.global_public_game_feed).toBeNull();
    expect(db.getGlobalPublicGameFeedChatIds()).toEqual([]);
  });

  test("preserves zero and omitted fields and clears only explicitly null fields", () => {
    const db = ChatDatabase.getInstance();
    db.upsertChatGameSettings(-2004, {
      giveaway_default_privacy: "private",
      join_notifications_per_minute: 0,
      set_by_telegram_id: "9007199254740993",
    });
    const expected = {
      giveaway_default_privacy: "private",
      join_notifications_per_minute: 0,
      set_by_telegram_id: "9007199254740993",
    };
    expect(db.upsertChatGameSettings(-2004, { timeout_seconds: 30 })).toMatchObject(expected);
    expect(db.getChatGameSettings(-2004)).toMatchObject(expected);
    db.upsertChatGameSettings(-2004, { giveaway_default_privacy: null, set_by_telegram_id: null });
    expect(db.getChatGameSettings(-2004)).toMatchObject({
      giveaway_default_privacy: null,
      join_notifications_per_minute: 0,
      set_by_telegram_id: null,
      timeout_seconds: 30,
    });
  });
});

describe("ChatDatabase buy alert settings", () => {
  test.each(["photo", "video", "animation"] as const)(
    "keeps existing %s and numeric settings when a patch omits them",
    (type) => {
      const db = ChatDatabase.getInstance();
      const saved = {
        token_mint: "mint",
        token_ticker: "TMB",
        min_sol_lamports: 0,
        media_file_id: "telegram-file",
        media_type: type,
        set_by_telegram_id: "88",
      };
      expect(db.upsertChatBuyAlerts(-3042, saved)).toMatchObject({ ...saved, enabled: false });
      expect(db.getEnabledChatBuyAlerts()).toEqual([]);
      expect(db.upsertChatBuyAlerts(-3042, { enabled: true })).toMatchObject({
        ...saved,
        enabled: true,
      });
      expect(db.getChatBuyAlerts(-3042)).toMatchObject({ ...saved, enabled: true });
      expect(db.getEnabledChatBuyAlerts()).toEqual([
        expect.objectContaining({ ...saved, chat_id: -3042, enabled: true }),
      ]);
      const cleared = { media_file_id: null, media_type: null, set_by_telegram_id: null };
      db.upsertChatBuyAlerts(-3042, cleared);
      expect(db.getChatBuyAlerts(-3042)).toMatchObject({
        ...cleared,
        enabled: true,
        token_ticker: "TMB",
      });
    },
  );

  test("migrates old alert rows with no media columns", () => {
    ChatDatabase.getInstance();
    ChatDatabase.resetForTesting();
    using legacyDb = new Database(getTestDatabasePath("chat-settings.sqlite"));
    legacyDb.run("ALTER TABLE chat_buy_alerts DROP COLUMN media_file_id");
    legacyDb.run("ALTER TABLE chat_buy_alerts DROP COLUMN media_type");
    legacyDb.run(
      `INSERT INTO chat_buy_alerts (chat_id, enabled, token_mint, token_ticker, updated_at)
       VALUES (-7733, 1, 'legacy', 'OLD', 123)`,
    );

    const migrated = ChatDatabase.getInstance();
    expect(migrated.getChatBuyAlerts(-7733)).toMatchObject({
      enabled: true,
      token_mint: "legacy",
      token_ticker: "OLD",
      media_type: null,
      media_file_id: null,
    });
    migrated.upsertChatBuyAlerts(-7733, { media_type: "video", media_file_id: "new-video" });
    expect(migrated.getChatBuyAlerts(-7733)).toMatchObject({
      enabled: true,
      token_mint: "legacy",
      media_type: "video",
      media_file_id: "new-video",
    });
    legacyDb.run("UPDATE chat_buy_alerts SET media_type = 'unknown' WHERE chat_id = -7733");
    expect(migrated.getChatBuyAlerts(-7733)?.media_type).toBeNull();
  });
});
