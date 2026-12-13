import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Bot, GrammyError, type Context, type InlineKeyboard } from "grammy";
import {
  createChatDefaultsModule,
  isChatDefaultsMediaSetting,
  __test_buildMenuKeyboard,
  __test_buildSettingsSummary,
} from "../src/handlers/chat-defaults";
import { ChatDatabase } from "../src/utils/chat-database";
import { GameDatabase } from "../src/utils/game-database";
import type { GameManager } from "../src/utils/game";
import { fake } from "./helpers/fakes";
import { INPUT_TIMEOUT_HINT } from "../src/utils/constants";
import { resetTestDatabase } from "./helpers/database";
import { PromptInputError } from "../src/utils/errors/prompt-input";
import {
  clearAllInputSessions,
  findInputSession,
  getInputSession,
  type InputSessionState,
} from "../src/utils/user-state";

const RETRY_HINT = "\n\nReply to the prompt to try again.";

const bot = new Bot("test-token");

const createMockBot = () => {
  const listeners: Array<{ trigger: RegExp | string; handler: any }> = [];
  return {
    callbackQuery: (trigger: RegExp | string, handler: any) => {
      listeners.push({ trigger, handler });
    },
    dispatch: async (callbackData: string, ctx: any) => {
      for (const listener of listeners) {
        if (listener.trigger instanceof RegExp) {
          const match = callbackData.match(listener.trigger);
          if (match) {
            ctx.match = match;
            await listener.handler(ctx);
            return true;
          }
        } else if (listener.trigger === callbackData) {
          await listener.handler(ctx);
          return true;
        }
      }
      return false;
    },
  };
};

const baseTokenManager = () => {
  let chatDefault: any = null;
  return {
    getChatDefaultToken: () => chatDefault,
    setChatDefaultToken: (
      chatId: number,
      tokenMint: string,
      tokenTicker: string,
      setBy: string,
    ) => {
      chatDefault = {
        chat_id: chatId,
        token_mint: tokenMint,
        token_ticker: tokenTicker,
        set_by_telegram_id: setBy,
        set_at: Date.now(),
      };
    },
    removeChatDefaultToken: () => {
      chatDefault = null;
    },
    getDefaultToken: () => ({ tokenTicker: "DEF", tokenMint: "mint" }),
    getKnownTokenByTicker: (ticker: string) =>
      ticker.toUpperCase() === "AAA"
        ? { token_mint: "mint", token_ticker: "AAA", decimals: 6 }
        : ticker.toUpperCase() === "TIMBA"
          ? {
              token_mint: "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump",
              token_ticker: "TIMBA",
              decimals: 6,
            }
          : null,
    getKnownTokenByMint: (mint: string) =>
      mint === "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump"
        ? {
            token_mint: mint,
            token_ticker: "TIMBA",
            decimals: 6,
          }
        : null,
    getAllKnownTokens: () => [],
  } as any;
};

/** Awaits a reply the prompt must refuse, and returns the refusal text for the user. */
const refusalOf = async (pending: Promise<unknown>): Promise<string> => {
  const error = await pending.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof PromptInputError)) throw new Error(`Expected a refusal, got ${error}`);
  return error.message;
};

const buildMockContext = () => {
  const replies: string[] = [];
  const ctx: any = {
    chat: { id: 99, type: "supergroup" },
    from: { id: 123 },
    message: { message_id: 11, text: "" },
    reply: async (text: string) => {
      replies.push(text);
      return { message_id: 12, chat: { id: 99 } } as any;
    },
    api: {
      editMessageText: async () => ({}),
    },
  };

  return { ctx, replies };
};

describe("chat defaults module", () => {
  let chatDb: ChatDatabase;
  let gameDb: GameDatabase;

  beforeEach(() => {
    resetTestDatabase("chat-settings.sqlite");
    resetTestDatabase("games.sqlite");
    ChatDatabase.resetForTesting();
    GameDatabase.resetForTesting();
    chatDb = ChatDatabase.getInstance();
    gameDb = GameDatabase.getInstance();
  });

  test("accepts buy-alert media as a chat-defaults media setting", () => {
    expect(isChatDefaultsMediaSetting("video_buy_alerts")).toBe(true);
    expect(isChatDefaultsMediaSetting("video_coinflip")).toBe(true);
    expect(isChatDefaultsMediaSetting("video_giveaway")).toBe(true);
    expect(isChatDefaultsMediaSetting("token")).toBe(false);
    expect(isChatDefaultsMediaSetting(undefined)).toBe(false);
    expect(isChatDefaultsMediaSetting("video_coinflip")).toBe(true);
    expect(isChatDefaultsMediaSetting("token")).toBe(false);
  });

  test("uses a compact main keyboard with buy alerts", () => {
    const keyboard = __test_buildMenuKeyboard();
    expect(keyboard.inline_keyboard).toHaveLength(4);
    expect(keyboard.inline_keyboard.slice(0, 3).every((row) => row.length === 2)).toBe(true);
    expect(keyboard.inline_keyboard[3]).toHaveLength(1);
    const buttons = keyboard.inline_keyboard.flat() as Array<{
      text?: string;
      callback_data?: string;
    }>;
    const callbacks = buttons.map((button) => button.callback_data);
    expect(callbacks[0]).toBe("chat_defaults_token");
    expect(buttons.map((button) => button.text)).toContain("🚨 Buy alerts");
    expect(callbacks).toContain("chat_defaults_game_coinflip");
    expect(callbacks).toContain("chat_defaults_game_giveaway");
    expect(callbacks).toContain("chat_defaults_buy_alerts");
  });

  test("builds summary with chat overrides", async () => {
    const tokenManager = baseTokenManager();
    tokenManager.setChatDefaultToken(99, "mint", "AAA", "1");
    chatDb.upsertChatGameSettings(99, {
      coinflip_max_players: 7,
      giveaway_max_players: 20,
      timeout_seconds: 1800,
    });

    const summary = await __test_buildSettingsSummary(99, {
      bot,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () =>
        ({
          getUsernameFromTelegramId: async () => "alice",
        }) as any,
      wrapCallbackHandler: (handler) => async (ctx, next) => await handler(ctx, next),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => true,
      replyToMessage: async () => {},
      replyErrorToMessage: async () => {},
    });

    expect(summary).toContain("AAA");
    expect(summary).toContain("Coinflip: 7 players");
    expect(summary).toContain("Giveaway: 20 players");
    expect(summary).toContain("30m");
    expect(summary).toContain("🚨 Buy alerts: Off");
  });

  test("buy alerts summary shows the chat token and min buy when enabled", async () => {
    const tokenManager = baseTokenManager();
    tokenManager.setChatDefaultToken(99, "mint", "AAA", "1");
    chatDb.upsertChatBuyAlerts(99, {
      enabled: true,
      min_sol_lamports: 50_000_000,
      media_file_id: "AgAD-gif",
      set_by_telegram_id: "1",
    });

    const summary = await __test_buildSettingsSummary(99, {
      bot,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx, next) => await handler(ctx, next),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => true,
      replyToMessage: async () => {},
      replyErrorToMessage: async () => {},
    });

    expect(summary).toContain("🚨 Buy alerts: On, AAA, min 0.05 SOL, media Custom");
  });

  test("updates settings via text input handler", async () => {
    const tokenManager = baseTokenManager();
    const { ctx, replies } = buildMockContext();

    const module = createChatDefaultsModule({
      bot,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () =>
        ({
          getUsernameFromTelegramId: async () => null,
        }) as any,
      wrapCallbackHandler: (handler) => async (ctx, next) => await handler(ctx, next),
      getOracleMaxPlayers: () => 25,
      isUserGroupAdmin: async () => true,
      replyToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        replies.push(text);
      },
    });

    const session: InputSessionState = {
      type: "chat_defaults",
      chatId: 99,
      messageId: 11,
      setting: "coinflip",
    } as any;

    await module.handleSettingsInput(ctx as any, session, "8");

    const settings = chatDb.getChatGameSettings(99)!;
    expect(settings.coinflip_max_players).toBe(8);

    await module.handleSettingsInput(ctx as any, { ...session, setting: "timeout" }, "7200");
    const updated = chatDb.getChatGameSettings(99)!;
    expect(updated.timeout_seconds).toBe(7200);
    expect(replies.some((text) => text.includes("Default game timeout"))).toBe(true);
  });

  test.each([
    ["coinflip count", { setting: "coinflip" }, "coinflip_max_players", " +08 ", 8],
    ["giveaway count", { setting: "giveaway" }, "giveaway_max_players", " 07 ", 7],
    ["timeout", { setting: "timeout" }, "timeout_seconds", " +7200 ", 7200],
    ["join rate", { target: "join_rate_custom" }, "join_notifications_per_minute", " +05 ", 5],
  ] as const)(
    "changes %s only for a complete decimal integer",
    async (_label, setting, key, valid, expected) => {
      type ModuleInputs = Parameters<typeof createChatDefaultsModule>[0];
      const { ctx } = buildMockContext();
      const errors: string[] = [];
      const module = createChatDefaultsModule({
        bot: new Bot("test-token"),
        chatDb,
        gameDb,
        getTokenManager: baseTokenManager,
        getGameManager: () => ({}) as ReturnType<ModuleInputs["getGameManager"]>,
        wrapCallbackHandler: (handler) => async (context, next) => await handler(context, next),
        getOracleMaxPlayers: () => 25,
        isUserGroupAdmin: async () => true,
        replyToMessage: async () => {},
        replyErrorToMessage: async (_context, text) => {
          errors.push(text);
        },
      });
      const session: InputSessionState = {
        type: "chat_defaults",
        chatId: 99,
        initiatorId: "123",
        ...setting,
      };

      await module.handleSettingsInput(ctx, session, valid);
      expect(chatDb.getChatGameSettings(99)?.[key]).toBe(expected);
      for (const invalid of ["2.5", "2e3", "0x10", "12players", "9007199254740992"]) {
        expect(await refusalOf(module.handleSettingsInput(ctx, session, invalid))).toStartWith(
          "❌",
        );
        expect(chatDb.getChatGameSettings(99)?.[key]).toBe(expected);
      }
      expect(errors).toEqual([]);
    },
  );

  test("displays username from gameDb when available", async () => {
    const tokenManager = baseTokenManager();
    tokenManager.setChatDefaultToken(99, "mint", "AAA", "12345");

    // Save player mapping with display name
    gameDb.savePlayerMapping("pubkey123", "12345", "@alice");

    const summary = await __test_buildSettingsSummary(99, {
      bot,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx, next) => await handler(ctx, next),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => true,
      replyToMessage: async () => {},
      replyErrorToMessage: async () => {},
    });

    expect(summary).toContain("set by @alice");
    expect(summary).not.toContain("User 12345");
  });

  test("displays username with @ prefix when display name lacks it", async () => {
    const tokenManager = baseTokenManager();
    tokenManager.setChatDefaultToken(99, "mint", "AAA", "12345");

    // Save player mapping with display name without @ prefix
    gameDb.savePlayerMapping("pubkey123", "12345", "bob");

    const summary = await __test_buildSettingsSummary(99, {
      bot,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx, next) => await handler(ctx, next),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => true,
      replyToMessage: async () => {},
      replyErrorToMessage: async () => {},
    });

    expect(summary).toContain("set by @bob");
  });

  test("falls back to telegram ID when no display name in gameDb", async () => {
    const tokenManager = baseTokenManager();
    tokenManager.setChatDefaultToken(99, "mint", "AAA", "999888");
    // No player mapping saved for this telegram ID

    const summary = await __test_buildSettingsSummary(99, {
      bot,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx, next) => await handler(ctx, next),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => true,
      replyToMessage: async () => {},
      replyErrorToMessage: async () => {},
    });

    expect(summary).toContain("set by User 999888");
    expect(summary).not.toContain("Unknown user");
  });

  test("handleSettingsInput clears token when input is 'clear'", async () => {
    const tokenManager = baseTokenManager();
    tokenManager.setChatDefaultToken(99, "mint", "AAA", "123");
    const { ctx, replies } = buildMockContext();

    const module = createChatDefaultsModule({
      bot,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx, next) => await handler(ctx, next),
      getOracleMaxPlayers: () => 25,
      isUserGroupAdmin: async () => true,
      replyToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        replies.push(text);
      },
    });

    const session: InputSessionState = {
      type: "chat_defaults",
      chatId: 99,
      messageId: 11,
      setting: "token",
    } as any;

    await module.handleSettingsInput(ctx as any, session, "clear");

    expect(tokenManager.getChatDefaultToken()).toBeNull();
    expect(replies.some((text) => text.includes("Default token cleared"))).toBe(true);
  });

  test("handleSettingsInput clears token when input is 'REMOVE' (case insensitive)", async () => {
    const tokenManager = baseTokenManager();
    tokenManager.setChatDefaultToken(99, "mint", "AAA", "123");
    const { ctx, replies } = buildMockContext();

    const module = createChatDefaultsModule({
      bot,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx, next) => await handler(ctx, next),
      getOracleMaxPlayers: () => 25,
      isUserGroupAdmin: async () => true,
      replyToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        replies.push(text);
      },
    });

    const session: InputSessionState = {
      type: "chat_defaults",
      chatId: 99,
      messageId: 11,
      setting: "token",
    } as any;

    await module.handleSettingsInput(ctx as any, session, "REMOVE");

    expect(tokenManager.getChatDefaultToken()).toBeNull();
    expect(replies.some((text) => text.includes("Default token cleared"))).toBe(true);
  });

  test("handleSettingsInput shows supported tokens list for unknown token", async () => {
    const tokenManager = baseTokenManager();
    tokenManager.getSupportedGameTokens = () => [
      { mint: "m1", ticker: "TIMBA" },
      { mint: "m2", ticker: "SOL" },
    ];
    const { ctx, replies } = buildMockContext();

    const module = createChatDefaultsModule({
      bot,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx, next) => await handler(ctx, next),
      getOracleMaxPlayers: () => 25,
      isUserGroupAdmin: async () => true,
      replyToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        replies.push(text);
      },
    });

    const session: InputSessionState = {
      type: "chat_defaults",
      chatId: 99,
      messageId: 11,
      setting: "token",
    } as any;

    const errorReply = await refusalOf(module.handleSettingsInput(ctx as any, session, "UNKNOWN"));
    expect(replies).toEqual([]);
    expect(errorReply).toContain("not found");
    expect(errorReply).toContain("Supported tokens");
    expect(errorReply).toContain("TIMBA");
  });

  test("handleSettingsInput accepts a newly discovered mint as the chat default", async () => {
    const tokenManager = baseTokenManager();
    const pumpMint = "NewPumpMint111111111111111111111111111pump";
    (tokenManager as any).resolveSwapToken = async (input: string) =>
      input === pumpMint ? { token_mint: pumpMint, token_ticker: "NEWP", decimals: 6 } : null;
    const { ctx, replies } = buildMockContext();

    const module = createChatDefaultsModule({
      bot,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx, next) => await handler(ctx, next),
      getOracleMaxPlayers: () => 25,
      isUserGroupAdmin: async () => true,
      replyToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        replies.push(text);
      },
    });

    const session: InputSessionState = {
      type: "chat_defaults",
      chatId: 99,
      messageId: 11,
      setting: "token",
    } as any;

    await module.handleSettingsInput(ctx as any, session, pumpMint);

    expect(tokenManager.getChatDefaultToken()?.token_mint).toBe(pumpMint);
    expect(tokenManager.getChatDefaultToken()?.token_ticker).toBe("NEWP");
    expect(replies.some((text) => text.includes("NEWP"))).toBe(true);
  });

  test("handleSettingsInput rejects replies from non-initiators, only to them", async () => {
    const tokenManager = baseTokenManager();
    const { ctx, replies } = buildMockContext();
    const senderOnly: string[] = [];
    ctx.from.id = 222;

    const module = createChatDefaultsModule({
      bot,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx, next) => await handler(ctx, next),
      getOracleMaxPlayers: () => 25,
      isUserGroupAdmin: async () => true,
      replyToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        senderOnly.push(text);
      },
    });

    const session: InputSessionState = {
      type: "chat_defaults",
      chatId: 99,
      messageId: 11,
      setting: "token",
      initiatorId: "111",
    } as any;

    expect(await module.handleSettingsInput(ctx, session, "AAA")).toBe(true);

    expect(tokenManager.getChatDefaultToken()).toBeNull();
    expect(senderOnly).toEqual([
      "❌ <b>This prompt is no longer active for you.</b>\n\nOpen the defaults menu again to continue.",
    ]);
    expect(replies).toEqual([]);
  });

  test("handleSettingsInput requires initiator to be admin", async () => {
    const tokenManager = baseTokenManager();
    const { ctx, replies } = buildMockContext();

    const module = createChatDefaultsModule({
      bot,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx, next) => await handler(ctx, next),
      getOracleMaxPlayers: () => 25,
      isUserGroupAdmin: async () => false,
      replyToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        replies.push(text);
      },
    });

    const session: InputSessionState = {
      type: "chat_defaults",
      chatId: 99,
      messageId: 11,
      setting: "token",
      initiatorId: String(ctx.from.id),
    } as any;

    expect(await module.handleSettingsInput(ctx, session, "AAA")).toBe(true);

    expect(tokenManager.getChatDefaultToken()).toBeNull();
    expect(replies.some((text) => text.includes("Only group administrators"))).toBe(true);
  });

  test("privacy setting flow updates database and UI", async () => {
    const mockBot = createMockBot();
    const tokenManager = baseTokenManager();
    const { ctx, replies } = buildMockContext();
    ctx.callbackQuery = {
      data: "chat_defaults_privacy_coinflip",
      message: { message_id: 11, chat: { id: 99 } },
    };
    ctx.chat = { id: 99 };

    let lastMenu: any = null;
    ctx.api.editMessageText = async (
      _chatId: number,
      _msgId: number,
      text: string,
      options: any,
    ) => {
      lastMenu = { text, options };
    };
    ctx.reply = async (text: string, options: any) => {
      lastMenu = { text, options };
    };

    createChatDefaultsModule({
      bot: mockBot as any,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx) => await handler(ctx, async () => {}),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => true,
      replyToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        replies.push(text);
      },
    });

    // 1. Click "Coinflip privacy"
    await mockBot.dispatch("chat_defaults_privacy_coinflip", ctx);

    expect(lastMenu.text).toContain("Choose the default privacy setting for new Coinflip games");
    expect(JSON.stringify(lastMenu.options)).toContain("chat_defaults_set_privacy_coinflip_public");

    // 2. Click "Public" for Coinflip
    ctx.callbackQuery.data = "chat_defaults_set_privacy_coinflip_public";
    await mockBot.dispatch("chat_defaults_set_privacy_coinflip_public", ctx);

    const settingsPublic = chatDb.getChatGameSettings(99);
    expect(settingsPublic?.coinflip_default_privacy).toBe("public");

    expect(lastMenu.text).toContain("⚙️ Chat settings");
    expect(lastMenu.text).toContain("Coinflip: 2 players, Public 🌍");

    // 3. Click "Private" for Coinflip
    ctx.callbackQuery.data = "chat_defaults_set_privacy_coinflip_private";
    await mockBot.dispatch("chat_defaults_set_privacy_coinflip_private", ctx);

    const settingsPrivate = chatDb.getChatGameSettings(99);
    expect(settingsPrivate?.coinflip_default_privacy).toBe("private");
    expect(lastMenu.text).toContain("Coinflip: 2 players, Private 🔒");

    // 4. Click "Clear" for Coinflip
    ctx.callbackQuery.data = "chat_defaults_set_privacy_coinflip_clear";
    await mockBot.dispatch("chat_defaults_set_privacy_coinflip_clear", ctx);

    const settingsClear = chatDb.getChatGameSettings(99);
    expect(settingsClear?.coinflip_default_privacy).toBeNull();
    // Default is Public (bot default)
    expect(lastMenu.text).toContain("Coinflip: 2 players, Public 🌍");

    // 5. Test Giveaway Privacy (briefly)
    ctx.callbackQuery.data = "chat_defaults_privacy_giveaway";
    await mockBot.dispatch("chat_defaults_privacy_giveaway", ctx);

    expect(lastMenu.text).toContain("Choose the default privacy setting for new Giveaway games");

    ctx.callbackQuery.data = "chat_defaults_set_privacy_giveaway_public";
    await mockBot.dispatch("chat_defaults_set_privacy_giveaway_public", ctx);

    const settingsGiveaway = chatDb.getChatGameSettings(99);
    expect(settingsGiveaway?.giveaway_default_privacy).toBe("public");
    expect(lastMenu.text).toContain("Giveaway: 10 players, Public 🌍");

    // 6. Verify distinct settings persistence (Regression Test)
    // Set Coinflip to Public
    ctx.callbackQuery.data = "chat_defaults_set_privacy_coinflip_public";
    await mockBot.dispatch("chat_defaults_set_privacy_coinflip_public", ctx);

    // Set Giveaway to Private
    ctx.callbackQuery.data = "chat_defaults_set_privacy_giveaway_private";
    await mockBot.dispatch("chat_defaults_set_privacy_giveaway_private", ctx);

    const settingsDual = chatDb.getChatGameSettings(99);
    expect(settingsDual?.coinflip_default_privacy).toBe("public");
    expect(settingsDual?.giveaway_default_privacy).toBe("private");
  });

  test("non-admin callback shows toast only, no message sent", async () => {
    const mockBot = createMockBot();
    const tokenManager = baseTokenManager();
    const messagesReplied: string[] = [];
    const callbackAnswers: string[] = [];

    const ctx: any = {
      chat: { id: 99, type: "supergroup" },
      from: { id: 456 },
      callbackQuery: {
        id: "cb123",
        data: "chat_defaults_token",
        message: { message_id: 11, chat: { id: 99 } },
      },
      answerCallbackQuery: async (text?: string) => {
        if (text) callbackAnswers.push(text);
      },
      reply: async (text: string) => {
        messagesReplied.push(text);
        return { message_id: 12 };
      },
      api: {
        editMessageText: async () => ({}),
      },
    };

    createChatDefaultsModule({
      bot: mockBot as any,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx) => await handler(ctx, async () => {}),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => false, // NOT admin
      replyToMessage: async (_ctx, text) => {
        messagesReplied.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        messagesReplied.push(text);
      },
    });

    // Try to change a setting as non-admin
    await mockBot.dispatch("chat_defaults_token", ctx);

    // Should only get toast notification
    expect(callbackAnswers).toContain("Only admins can change chat defaults");
    // Should NOT send any message to the chat
    expect(messagesReplied).toHaveLength(0);
  });

  test("non-admin privacy callback shows toast only", async () => {
    const mockBot = createMockBot();
    const tokenManager = baseTokenManager();
    const messagesReplied: string[] = [];
    const callbackAnswers: string[] = [];

    const ctx: any = {
      chat: { id: 99, type: "supergroup" },
      from: { id: 456 },
      callbackQuery: {
        id: "cb123",
        data: "chat_defaults_set_privacy_coinflip_public",
        message: { message_id: 11, chat: { id: 99 } },
      },
      answerCallbackQuery: async (text?: string) => {
        if (text) callbackAnswers.push(text);
      },
      reply: async (text: string) => {
        messagesReplied.push(text);
        return { message_id: 12 };
      },
      api: {
        editMessageText: async () => ({}),
      },
    };

    createChatDefaultsModule({
      bot: mockBot as any,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx) => await handler(ctx, async () => {}),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => false, // NOT admin
      replyToMessage: async (_ctx, text) => {
        messagesReplied.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        messagesReplied.push(text);
      },
    });

    // Try to set privacy as non-admin
    await mockBot.dispatch("chat_defaults_set_privacy_coinflip_public", ctx);

    // Should only get toast notification
    expect(callbackAnswers).toContain("Only admins can change chat defaults");
    // Should NOT send any message to the chat
    expect(messagesReplied).toHaveLength(0);
    // Privacy should NOT be changed
    const settings = chatDb.getChatGameSettings(99);
    expect(settings?.coinflip_default_privacy).toBeUndefined();
  });

  test("non-admin cancel callback shows toast only", async () => {
    const mockBot = createMockBot();
    const tokenManager = baseTokenManager();
    const messagesReplied: string[] = [];
    const callbackAnswers: string[] = [];

    const ctx: any = {
      chat: { id: 99, type: "supergroup" },
      from: { id: 456 },
      callbackQuery: {
        id: "cb123",
        data: "chat_defaults_cancel",
        message: { message_id: 11, chat: { id: 99 } },
      },
      answerCallbackQuery: async (text?: string) => {
        if (text) callbackAnswers.push(text);
      },
      reply: async (text: string) => {
        messagesReplied.push(text);
        return { message_id: 12 };
      },
      api: {
        editMessageText: async () => ({}),
      },
    };

    createChatDefaultsModule({
      bot: mockBot as any,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx) => await handler(ctx, async () => {}),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => false, // NOT admin
      replyToMessage: async (_ctx, text) => {
        messagesReplied.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        messagesReplied.push(text);
      },
    });

    // Try to cancel as non-admin
    await mockBot.dispatch("chat_defaults_cancel", ctx);

    // Should only get toast notification
    expect(callbackAnswers).toContain("Only admins can change chat defaults");
    // Should NOT re-render menu or anything else visible
    expect(messagesReplied).toHaveLength(0);
  });
  test("join notification settings flow updates database and UI", async () => {
    const mockBot = createMockBot();
    const tokenManager = baseTokenManager();
    const { ctx, replies } = buildMockContext();
    ctx.callbackQuery = {
      data: "chat_defaults_join_notifications",
      message: { message_id: 11, chat: { id: 99 } },
    };
    ctx.chat = { id: 99 };

    let lastMenu: any = null;
    ctx.api.editMessageText = async (
      _chatId: number,
      _msgId: number,
      text: string,
      options: any,
    ) => {
      lastMenu = { text, options };
    };
    ctx.reply = async (text: string, options: any) => {
      lastMenu = { text, options };
    };

    const module = createChatDefaultsModule({
      bot: mockBot as any,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx) => await handler(ctx, async () => {}),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => true,
      replyToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        replies.push(text);
      },
    });

    // 1. Open Join Notifications Menu
    await mockBot.dispatch("chat_defaults_join_notifications", ctx);
    expect(lastMenu.text).toContain("📢 Join notifications");
    expect(lastMenu.text).toContain("<b>Games from other groups:</b> Off"); // Default
    expect(lastMenu.text).toContain("<b>Limit:</b> Off"); // Default

    // 2. Enable External Notifications
    ctx.callbackQuery.data = "chat_defaults_set_join_external_on";
    await mockBot.dispatch("chat_defaults_set_join_external_on", ctx);

    const settingsExt = chatDb.getChatGameSettings(99);
    expect(settingsExt?.join_notifications_external).toBeTruthy();
    // Actually chat-db.ts usually returns number for boolean columns if not mapped.
    // But let's assume the getter does what it says. If strictly mapped:
    // checking functionality directly via re-render check:
    expect(lastMenu.text).toContain("other groups On");

    // 3. Set Rate Limit to 5
    ctx.callbackQuery.data = "chat_defaults_set_join_rate_5";
    await mockBot.dispatch("chat_defaults_set_join_rate_5", ctx);

    const settingsRate = chatDb.getChatGameSettings(99);
    expect(settingsRate?.join_notifications_per_minute).toBe(5);
    expect(lastMenu.text).toContain("5/min");

    // 4. Custom Rate Limit Input Flow
    ctx.callbackQuery.data = "chat_defaults_set_join_rate_custom";
    await mockBot.dispatch("chat_defaults_set_join_rate_custom", ctx);
    expect(lastMenu.text).toContain("Enter a custom rate limit");

    // User sends "25"
    const session: InputSessionState = {
      type: "chat_defaults",
      chatId: 99,
      messageId: 11,
      target: "join_rate_custom",
      initiatorId: "123", // matches ctx.from.id
    } as any;

    await module.handleSettingsInput(ctx, session, "25");

    const settingsCustom = chatDb.getChatGameSettings(99);
    expect(settingsCustom?.join_notifications_per_minute).toBe(25);
    expect(replies.some((text) => text.includes("Rate limit set to 25/min"))).toBe(true);

    // 5. Clear/Restore Defaults
    ctx.callbackQuery.data = "chat_defaults_clear_join_notifications";
    await mockBot.dispatch("chat_defaults_clear_join_notifications", ctx);

    const settingsClear = chatDb.getChatGameSettings(99);
    expect(settingsClear?.join_notifications_external).toBeNull();
    expect(settingsClear?.join_notifications_per_minute).toBeNull();
    expect(lastMenu.text).toContain("other groups Off"); // back to default
    expect(lastMenu.text).toContain("Join notifications: Off"); // back to default
  });

  test("video settings flow updates database and UI", async () => {
    const mockBot = createMockBot();
    const tokenManager = baseTokenManager();
    const { ctx, replies } = buildMockContext();
    ctx.chat = { id: 99 };
    // Start with Coinflip Video menu
    ctx.callbackQuery = {
      data: "chat_defaults_video_coinflip",
      message: { message_id: 11, chat: { id: 99 } },
      from: { id: 123 },
    };
    ctx.answerCallbackQuery = async () => {};

    let lastMenu: any = null;
    ctx.api.editMessageText = async (
      _chatId: number,
      _msgId: number,
      text: string,
      options: any,
    ) => {
      lastMenu = { text, options };
    };
    ctx.reply = async (text: string, options: any) => {
      lastMenu = { text, options };
    };

    const module = createChatDefaultsModule({
      bot: mockBot as any,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx) => await handler(ctx, async () => {}),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => true,
      replyToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        replies.push(text);
      },
    });

    // 1. Open Video Menu
    await mockBot.dispatch("chat_defaults_video_coinflip", ctx);
    expect(lastMenu.text).toContain("Choose an option for the coinflip game media");

    // 2. Disable Media
    ctx.callbackQuery.data = "chat_defaults_disable_video_coinflip";
    await mockBot.dispatch("chat_defaults_disable_video_coinflip", ctx);

    let settings = chatDb.getChatGameSettings(99);
    expect(settings?.coinflip_video_id).toBe("__DISABLED__");
    expect(lastMenu.text).toContain("Text only");

    // 3. Clear/Restore Defaults
    ctx.callbackQuery.data = "chat_defaults_clear_video_coinflip";
    await mockBot.dispatch("chat_defaults_clear_video_coinflip", ctx);

    settings = chatDb.getChatGameSettings(99);
    expect(settings?.coinflip_video_id).toBe(""); // empty string means "use bot default" as per logic? Or null?
    // Logic says: Clear means use bot default -> set to empty string on db upsert
    expect(lastMenu.text).toContain("Default media");

    // 4. Set Custom Media (Input)
    // Simulate flow: User clicks "Set custom", then sends a file
    ctx.callbackQuery.data = "chat_defaults_set_video_coinflip";
    await mockBot.dispatch("chat_defaults_set_video_coinflip", ctx);
    expect(lastMenu.text).toContain("Send a video, image, or GIF");

    const session: InputSessionState = {
      type: "chat_defaults",
      chatId: 99,
      messageId: 11,
      setting: "video_coinflip",
      initiatorId: "123",
    } as any;

    // Simulate sending a video message
    ctx.message = {
      video: { file_id: "VIDEO_123" },
    };
    await module.handleSettingsInput(ctx, session, ""); // text is empty, has attachment

    settings = chatDb.getChatGameSettings(99);
    expect(settings?.coinflip_video_id).toBe("VIDEO_123");
    expect(settings?.coinflip_media_type).toBe("video");
    expect(replies.some((text) => text.includes("Default coinflip video set"))).toBe(true);
  });

  test("non-admin cannot access new settings", async () => {
    const mockBot = createMockBot();
    const tokenManager = baseTokenManager();
    const headers: string[] = [];

    const ctx: any = {
      chat: { id: 99, type: "supergroup" },
      from: { id: 456 },
      callbackQuery: {
        id: "cb123",
        data: "",
        message: { message_id: 11, chat: { id: 99 } },
      },
      answerCallbackQuery: async (text?: string) => {
        if (text) headers.push(text);
      },
      reply: async () => ({ message_id: 12 }),
      api: { editMessageText: async () => ({}) },
    };

    createChatDefaultsModule({
      bot: mockBot as any,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (ctx) => await handler(ctx, async () => {}),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => false, // NOT admin
      replyToMessage: async () => {},
      replyErrorToMessage: async () => {},
    });

    // List of restricted actions
    const restrictedActions = [
      "chat_defaults_join_notifications",
      "chat_defaults_set_join_external_on",
      "chat_defaults_set_join_rate_5",
      "chat_defaults_clear_join_notifications",
      "chat_defaults_video_coinflip",
      "chat_defaults_disable_video_coinflip",
      "chat_defaults_clear_video_coinflip",
      "chat_defaults_clear_timeout",
      "chat_defaults_clear_coinflip",
      "chat_defaults_public_game_feed",
      "chat_defaults_set_public_game_feed_on",
      "chat_defaults_buy_alerts",
      "chat_defaults_set_buy_alerts_on",
      "chat_defaults_buy_alerts_media",
      "chat_defaults_set_buy_alerts_min_custom",
    ];

    for (const action of restrictedActions) {
      ctx.callbackQuery.data = action;
      await mockBot.dispatch(action, ctx);
      expect(headers).toContain("Only admins can change chat defaults");
      // Reset for next
      while (headers.length > 0) headers.pop();
    }
  });

  test("global public game feed setting is admin-controlled and disabled by default", async () => {
    const mockBot = createMockBot();
    const tokenManager = baseTokenManager();
    const { ctx } = buildMockContext();
    ctx.callbackQuery = {
      id: "cb-feed",
      data: "chat_defaults_public_game_feed",
      message: { message_id: 11, chat: { id: 99 } },
    };

    let lastText = "";
    ctx.editMessageText = async (text: string) => {
      lastText = text;
      return {};
    };
    ctx.answerCallbackQuery = async () => {};

    createChatDefaultsModule({
      bot: mockBot as any,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (callbackCtx) =>
        await handler(callbackCtx, async () => {}),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => true,
      replyToMessage: async () => {},
      replyErrorToMessage: async () => {},
    });

    await mockBot.dispatch("chat_defaults_public_game_feed", ctx);
    expect(lastText).toContain("Global Public Game Feed");
    expect(lastText).toContain("Disabled");

    ctx.callbackQuery.data = "chat_defaults_set_public_game_feed_on";
    await mockBot.dispatch("chat_defaults_set_public_game_feed_on", ctx);
    expect(Boolean(chatDb.getChatGameSettings(99)?.global_public_game_feed)).toBe(true);
    expect(lastText).toContain("🌐 Public game feed: On");
  });

  test("buy alerts can be enabled by an admin and stay off by default", async () => {
    const mockBot = createMockBot();
    const tokenManager = baseTokenManager();
    const { ctx } = buildMockContext();
    ctx.callbackQuery = {
      id: "cb-buy",
      data: "chat_defaults_buy_alerts",
      message: { message_id: 11, chat: { id: 99 } },
    };

    let lastText = "";
    ctx.editMessageText = async (text: string) => {
      lastText = text;
      return {};
    };
    ctx.answerCallbackQuery = async () => {};

    let refreshed = 0;
    createChatDefaultsModule({
      bot: mockBot as any,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (callbackCtx) =>
        await handler(callbackCtx, async () => {}),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => true,
      replyToMessage: async () => {},
      replyErrorToMessage: async () => {},
      buyAlerts: {
        refresh: () => {
          refreshed += 1;
        },
      },
    });

    await mockBot.dispatch("chat_defaults_buy_alerts", ctx);
    expect(lastText).toContain("🚨 Buy alerts");
    expect(lastText).not.toContain("Post Pump.fun");
    expect(lastText).toContain("Disabled");
    expect(lastText).toContain("(chat default)");
    expect(lastText).toContain("Media: None");
    expect(lastText).toContain("Min buy: Off");
    expect(chatDb.getChatBuyAlerts(99)).toBeNull();

    ctx.callbackQuery.data = "chat_defaults_set_buy_alerts_on";
    await mockBot.dispatch("chat_defaults_set_buy_alerts_on", ctx);
    expect(chatDb.getChatBuyAlerts(99)?.enabled).toBe(true);
    expect(lastText).toContain("Enabled");
    expect(refreshed).toBe(1);

    ctx.callbackQuery.data = "chat_defaults_set_buy_alerts_min_05";
    await mockBot.dispatch("chat_defaults_set_buy_alerts_min_05", ctx);
    expect(chatDb.getChatBuyAlerts(99)?.min_sol_lamports).toBe(500_000_000);
    expect(lastText).toContain("0.5 SOL");
    expect(lastText).toContain("Media: None");
  });

  test("buy alerts accept a custom min buy amount", async () => {
    const mockBot = createMockBot();
    const tokenManager = baseTokenManager();
    const { ctx, replies } = buildMockContext();
    ctx.callbackQuery = {
      id: "cb-buy-min",
      data: "chat_defaults_set_buy_alerts_min_custom",
      message: { message_id: 11, chat: { id: 99 } },
    };

    let lastText = "";
    ctx.editMessageText = async (text: string) => {
      lastText = text;
      return {};
    };
    ctx.answerCallbackQuery = async () => {};

    const module = createChatDefaultsModule({
      bot: mockBot as any,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (callbackCtx) =>
        await handler(callbackCtx, async () => {}),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => true,
      replyToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        replies.push(text);
      },
    });

    await mockBot.dispatch("chat_defaults_set_buy_alerts_min_custom", ctx);
    expect(lastText).toContain("minimum buy in SOL");

    const session: InputSessionState = {
      type: "chat_defaults",
      chatId: 99,
      messageId: 11,
      target: "buy_alerts_min_custom",
      initiatorId: "123",
    };

    await module.handleSettingsInput(ctx as any, session, "0.05");
    expect(chatDb.getChatBuyAlerts(99)?.min_sol_lamports).toBe(50_000_000);
    expect(replies.some((text) => text.includes("0.05 SOL"))).toBe(true);

    await module.handleSettingsInput(ctx as any, session, "off");
    expect(chatDb.getChatBuyAlerts(99)?.min_sol_lamports).toBeNull();
    expect(replies.some((text) => text.includes("Min buy set to Off"))).toBe(true);

    expect(await refusalOf(module.handleSettingsInput(ctx as any, session, "nope"))).toContain(
      "Invalid amount",
    );
    expect(chatDb.getChatBuyAlerts(99)?.min_sol_lamports).toBeNull();
  });

  test("buy alert media can be set from the defaults menu", async () => {
    const mockBot = createMockBot();
    const tokenManager = baseTokenManager();
    const { ctx, replies } = buildMockContext();
    ctx.callbackQuery = {
      id: "cb-buy-media",
      data: "chat_defaults_buy_alerts_media",
      message: { message_id: 11, chat: { id: 99 } },
    };

    let lastText = "";
    ctx.editMessageText = async (text: string) => {
      lastText = text;
      return {};
    };
    ctx.answerCallbackQuery = async () => {};

    const module = createChatDefaultsModule({
      bot: mockBot as any,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (callbackCtx) =>
        await handler(callbackCtx, async () => {}),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => true,
      replyToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        replies.push(text);
      },
    });

    await mockBot.dispatch("chat_defaults_buy_alerts_media", ctx);
    expect(lastText).toContain("buy alert media");

    ctx.callbackQuery.data = "chat_defaults_set_video_buy_alerts";
    await mockBot.dispatch("chat_defaults_set_video_buy_alerts", ctx);
    expect(lastText).toContain("Send a video, image, or GIF for buy alerts");

    const session: InputSessionState = {
      type: "chat_defaults",
      chatId: 99,
      messageId: 11,
      setting: "video_buy_alerts",
      initiatorId: "123",
    };

    ctx.message = { animation: { file_id: "GIF_BUY_1" } };
    await module.handleSettingsInput(ctx as any, session, "");

    expect(chatDb.getChatBuyAlerts(99)?.media_file_id).toBe("GIF_BUY_1");
    expect(chatDb.getChatBuyAlerts(99)?.media_type).toBe("animation");
    expect(replies.some((text) => text.includes("Buy alert GIF set"))).toBe(true);
  });

  test("changing or clearing the default token refreshes buy-alert feeds", async () => {
    const tokenManager = baseTokenManager();
    tokenManager.getSupportedGameTokens = () => [];
    const { ctx } = buildMockContext();
    let refreshed = 0;
    const module = createChatDefaultsModule({
      bot,
      chatDb,
      gameDb,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({}) as any,
      wrapCallbackHandler: (handler) => async (callbackCtx, next) =>
        await handler(callbackCtx, next),
      getOracleMaxPlayers: () => 25,
      isUserGroupAdmin: async () => true,
      replyToMessage: async () => {},
      replyErrorToMessage: async () => {},
      buyAlerts: {
        refresh: () => {
          refreshed += 1;
        },
      },
    });

    const session: InputSessionState = {
      type: "chat_defaults",
      chatId: 99,
      messageId: 11,
      setting: "token",
    } as any;

    await refusalOf(module.handleSettingsInput(ctx as any, session, "UNKNOWN"));
    expect(refreshed).toBe(0);

    await module.handleSettingsInput(ctx as any, session, "AAA");
    expect(tokenManager.getChatDefaultToken()?.token_ticker).toBe("AAA");
    expect(refreshed).toBe(1);

    await module.handleDefaultCommand(ctx as any, ["/default", "CLEAR"]);
    expect(tokenManager.getChatDefaultToken()).toBeNull();
    expect(refreshed).toBe(2);
  });
});

describe("chat defaults menus and inputs", () => {
  let chatDb: ChatDatabase;
  let gameDb: GameDatabase;
  const promptSession = () =>
    findInputSession((_key, session) => session.type === "chat_defaults")?.session;

  beforeEach(() => {
    clearAllInputSessions();
    resetTestDatabase("chat-settings.sqlite");
    resetTestDatabase("games.sqlite");
    ChatDatabase.resetForTesting();
    GameDatabase.resetForTesting();
    chatDb = ChatDatabase.getInstance();
    gameDb = GameDatabase.getInstance();
  });

  const setup = (
    options: {
      admin?: boolean;
      tokenManager?: any;
      network?: Parameters<typeof createChatDefaultsModule>[0]["network"];
    } = {},
  ) => {
    const mockBot = createMockBot();
    const tokenManager = options.tokenManager ?? baseTokenManager();
    const replies: string[] = [];
    type MenuOptions = { reply_markup?: InlineKeyboard; parse_mode?: string };
    const menus: Array<{ text: string; options?: MenuOptions }> = [];
    const answers: Array<string | undefined> = [];
    let refreshes = 0;
    const module = createChatDefaultsModule({
      bot: mockBot as any,
      chatDb,
      gameDb,
      network: options.network,
      getTokenManager: () => tokenManager,
      getGameManager: () => ({ getUsernameFromTelegramId: async () => null }) as any,
      wrapCallbackHandler: (handler) => async (ctx) => await handler(ctx, async () => {}),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => options.admin !== false,
      replyToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      buyAlerts: {
        refresh: () => {
          refreshes += 1;
        },
      } as any,
    });
    const ctxFor = (data?: string, message: Record<string, unknown> = {}) => {
      const ctx: any = {
        chat: { id: 99, type: "supergroup" },
        from: { id: 123 },
        message: { message_id: 11, ...message },
        get msgId() {
          return ctx.callbackQuery?.message?.message_id ?? ctx.message?.message_id;
        },
        answerCallbackQuery: async (text?: string) => {
          answers.push(text);
        },
        reply: async (text: string, replyOptions: MenuOptions) => {
          menus.push({ text, options: replyOptions });
          return { message_id: 50, chat: { id: 99 } };
        },
        replyWithVideo: async (fileId: string) => ({
          video: { file_id: fileId, file_unique_id: "AgAD7hcAApiwGUo" },
        }),
        api: {
          editMessageText: async (
            _chat: number,
            messageId: number,
            text: string,
            editOptions: MenuOptions,
          ) => {
            menus.push({ text, options: editOptions });
            return { message_id: messageId, chat: { id: 99 } };
          },
        },
      };
      if (data) {
        ctx.callbackQuery = { id: "cb", data, message: { message_id: 11, chat: { id: 99 } } };
        ctx.editMessageText = (text: string, options: MenuOptions) =>
          ctx.api.editMessageText(99, ctx.callbackQuery.message.message_id, text, options);
      }
      return ctx;
    };
    const press = (data: string) => mockBot.dispatch(data, ctxFor(data));
    const lastMenu = () => {
      const menu = menus.at(-1);
      if (!menu) throw new Error("Expected a Telegram menu");
      return menu;
    };
    const lastCallbacks = () =>
      (lastMenu().options?.reply_markup?.inline_keyboard ?? [])
        .flat()
        .flatMap((button) => ("callback_data" in button ? [button.callback_data] : []));
    const expectMenu = (
      text: readonly string[],
      buttons: readonly (readonly [string, string][])[],
    ) => {
      const menu = lastMenu();
      expect(menu.text).toBe(text.join("\n"));
      expect(menu.options?.parse_mode).toBe("HTML");
      expect(menu.options?.reply_markup?.inline_keyboard).toEqual(
        buttons.map((row) => row.map(([label, callback_data]) => ({ text: label, callback_data }))),
      );
    };
    return {
      module,
      mockBot,
      tokenManager,
      replies,
      menus,
      answers,
      press,
      ctxFor,
      lastMenu,
      lastCallbacks,
      expectMenu,
      refreshes: () => refreshes,
    };
  };

  test("Back closes the custom buy minimum prompt without changing the minimum", async () => {
    const h = setup();
    const prompt = "chat_defaults_set_buy_alerts_min_custom";
    const ctx = h.ctxFor(prompt);
    chatDb.upsertChatBuyAlerts(99, { min_sol_lamports: 500_000_000 });

    await h.mockBot.dispatch(prompt, ctx);
    expect(getInputSession("99_11")).toMatchObject({ target: "buy_alerts_min_custom" });
    expect(h.lastCallbacks()).toEqual(["chat_defaults_buy_alerts"]);

    await h.mockBot.dispatch("chat_defaults_buy_alerts", ctx);

    expect(h.lastMenu().text).toContain("Min buy: 0.5 SOL");
    expect(getInputSession("99_11")).toBeUndefined();
    expect(chatDb.getChatBuyAlerts(99)?.min_sol_lamports).toBe(500_000_000);
    expect(h.refreshes()).toBe(0);
  });

  const mainBack: [string, string] = ["← Back", "chat_defaults_cancel"];
  const buyAlertsBack: [string, string] = ["← Back", "chat_defaults_buy_alerts"];

  test("the main menu shows how to edit each setting and keeps sections on separate lines", async () => {
    const h = setup({ network: () => ({ chain: "evm", name: "Base <test>", token: undefined }) });
    chatDb.upsertChatGameSettings(99, {
      coinflip_default_privacy: "private",
      giveaway_default_privacy: "public",
      coinflip_max_players: 4,
      giveaway_max_players: 8,
      coinflip_video_id: "coinflip-gif",
      giveaway_video_id: "__DISABLED__",
      timeout_seconds: 1_800,
      join_notifications_external: true,
      join_notifications_per_minute: 5,
      global_public_game_feed: true,
    });
    chatDb.upsertChatBuyAlerts(99, {
      enabled: true,
      token_ticker: "A&B",
      token_mint: "alert-mint",
      min_sol_lamports: 100_000_000,
      media_file_id: "__DISABLED__",
    });
    const config = process.env["EVM_BOT_CONFIG_FILE"];
    process.env["EVM_BOT_CONFIG_FILE"] = "test-evm-settings";
    try {
      await h.module.handleDefaultCommand(h.ctxFor());
    } finally {
      if (config === undefined) delete process.env["EVM_BOT_CONFIG_FILE"];
      else process.env["EVM_BOT_CONFIG_FILE"] = config;
    }
    h.expectMenu(
      [
        "<b>⚙️ Chat settings</b>",
        "<i>Admins can tap a button below to change a setting.</i>",
        "",
        "<b>General</b>",
        "Network: Base &lt;test&gt;",
        "🪙 Token: Network default",
        "⏱️ Game timeout: 30m",
        "",
        "<b>Games</b>",
        "👥 Coinflip: 4 players, Private 🔒, Custom media",
        "🎁 Giveaway: 8 players, Public 🌍, Text only",
        "",
        "<b>Alerts</b>",
        "📢 Join notifications: up to 5/min, other groups On",
        "🌐 Public game feed: On",
        "🚨 Buy alerts: On, A&amp;B, min 0.1 SOL, media None",
      ],
      [
        [
          ["🪙 Default token", "game_network_token"],
          ["⏱️ Game timeout", "chat_defaults_timeout"],
        ],
        [
          ["👥 Coinflip", "chat_defaults_game_coinflip"],
          ["🎁 Giveaway", "chat_defaults_game_giveaway"],
        ],
        [
          ["📢 Join notifications", "chat_defaults_join_notifications"],
          ["🌐 Public game feed", "chat_defaults_public_game_feed"],
        ],
        [["🚨 Buy alerts", "chat_defaults_buy_alerts"]],
        [["⛓️ Network", "game_network"]],
      ],
    );
  });

  test.each([
    ["coinflip", "Coinflip", 2, "Public 🌍"],
    ["giveaway", "Giveaway", 10, "Private 🔒"],
  ] as const)(
    "the %s menu opens the correct settings and edit actions",
    async (game, title, players, privacy) => {
      const h = setup();
      await h.press(`chat_defaults_game_${game}`);
      h.expectMenu(
        [
          `<b>${title} defaults</b>`,
          "",
          `👥 Players: ${players}`,
          `👁️ Privacy: ${privacy}`,
          "🎬 Media: Default media",
        ],
        [
          [["👥 Max players", `chat_defaults_${game}`]],
          [["👁️ Privacy", `chat_defaults_privacy_${game}`]],
          [["🎬 Media", `chat_defaults_video_${game}`]],
          [mainBack],
        ],
      );
      await h.press(`chat_defaults_privacy_${game}`);
      h.expectMenu(
        [`Choose the default privacy setting for new ${title} games.`],
        [
          [
            ["🌍 Public", `chat_defaults_set_privacy_${game}_public`],
            ["🔒 Private", `chat_defaults_set_privacy_${game}_private`],
          ],
          [["↩️ Restore defaults", `chat_defaults_set_privacy_${game}_clear`]],
          [mainBack],
        ],
      );
      await h.press(`chat_defaults_video_${game}`);
      h.expectMenu(
        [`Choose an option for the ${game} game media.`],
        [
          [["📤 Set custom media", `chat_defaults_set_video_${game}`]],
          [["🚫 Disable (no media)", `chat_defaults_disable_video_${game}`]],
          [["↩️ Restore defaults", `chat_defaults_clear_video_${game}`]],
          [mainBack],
        ],
      );
      expect(h.answers).toEqual([undefined, undefined, undefined]);
    },
  );

  test.each([false, true])(
    "the join notice menu states the current limits and offers the opposite toggle (%s)",
    async (external) => {
      const h = setup();
      if (external)
        chatDb.upsertChatGameSettings(99, {
          join_notifications_external: true,
          join_notifications_per_minute: 10,
        });
      await h.press("chat_defaults_join_notifications");
      h.expectMenu(
        [
          "<b>📢 Join notifications</b>",
          "Post a message here when someone joins a game.",
          "",
          `<b>Limit:</b> ${external ? "up to 10/min" : "Off"}`,
          "<i>Choose how many per minute (0 turns them off, max 30).</i>",
          "",
          `<b>Games from other groups:</b> ${external ? "On" : "Off"}`,
          "<i>Also announce joins for games created in other groups.</i>",
        ],
        [
          [
            [
              external ? "🔕 Hide other groups" : "🔔 Show other groups",
              `chat_defaults_set_join_external_${external ? "off" : "on"}`,
            ],
          ],
          [
            ["0", "chat_defaults_set_join_rate_0"],
            ["1", "chat_defaults_set_join_rate_1"],
            ["5", "chat_defaults_set_join_rate_5"],
            ["10", "chat_defaults_set_join_rate_10"],
          ],
          [["✏️ Custom", "chat_defaults_set_join_rate_custom"]],
          [["↩️ Restore defaults", "chat_defaults_clear_join_notifications"]],
          [mainBack],
        ],
      );
    },
  );

  test.each([false, true])(
    "the public feed menu explains what its toggle does (%s)",
    async (enabled) => {
      const h = setup();
      if (enabled) chatDb.upsertChatGameSettings(99, { global_public_game_feed: true });
      await h.press("chat_defaults_public_game_feed");
      h.expectMenu(
        [
          "<b>Global Public Game Feed</b>",
          "",
          "Automatically post new public games created through the bot, web, or external wallets in this group.",
          "",
          `Current: ${enabled ? "✅ Enabled" : "❌ Disabled"}`,
        ],
        [
          [
            [
              enabled ? "🔕 Disable" : "🔔 Enable",
              `chat_defaults_set_public_game_feed_${enabled ? "off" : "on"}`,
            ],
          ],
          [mainBack],
        ],
      );
    },
  );

  test.each([false, true])(
    "the buy alert menu shows the current token, minimum and media (%s)",
    async (enabled) => {
      const h = setup();
      h.tokenManager.setChatDefaultToken(99, "token-mint", "A&B", "123");
      if (enabled)
        chatDb.upsertChatBuyAlerts(99, {
          enabled: true,
          min_sol_lamports: 500_000_000,
          media_file_id: "alert-gif",
        });
      await h.press("chat_defaults_buy_alerts");
      h.expectMenu(
        [
          "<b>🚨 Buy alerts</b>",
          "",
          `Current: ${enabled ? "✅ Enabled" : "❌ Disabled"}`,
          "Token: A&amp;B (chat default)",
          `Min buy: ${enabled ? "0.5 SOL" : "Off"}`,
          `Media: ${enabled ? "Custom" : "None"}`,
        ],
        [
          [
            [
              enabled ? "Disable" : "Enable",
              `chat_defaults_set_buy_alerts_${enabled ? "off" : "on"}`,
            ],
            ["Media", "chat_defaults_buy_alerts_media"],
          ],
          [
            ["Off", "chat_defaults_set_buy_alerts_min_off"],
            ["0.1", "chat_defaults_set_buy_alerts_min_01"],
            ["0.5", "chat_defaults_set_buy_alerts_min_05"],
            ["1", "chat_defaults_set_buy_alerts_min_1"],
          ],
          [["✏️ Custom min", "chat_defaults_set_buy_alerts_min_custom"]],
          [mainBack],
        ],
      );
    },
  );

  test("the buy alert media menu lets admins set custom media, disable it, or restore its default", async () => {
    const h = setup();
    await h.press("chat_defaults_buy_alerts_media");
    h.expectMenu(
      ["Choose an option for buy alert media."],
      [
        [["📤 Set custom media", "chat_defaults_set_video_buy_alerts"]],
        [["🚫 Disable (no media)", "chat_defaults_disable_video_buy_alerts"]],
        [["↩️ Restore defaults", "chat_defaults_clear_video_buy_alerts"]],
        [buyAlertsBack],
      ],
    );
    await h.press("chat_defaults_set_buy_alerts_min_custom");
    h.expectMenu(
      [
        "Send the minimum buy in SOL.",
        "Examples: <code>0.05</code>, <code>0.25</code>, <code>2</code>.",
        "Send <code>0</code> or <code>off</code> to post every buy.",
        "Must be between 0.001 and 10000 SOL.",
        "",
        INPUT_TIMEOUT_HINT,
      ],
      [[buyAlertsBack]],
    );
    expect(getInputSession("99_11")).toMatchObject({
      type: "chat_defaults",
      target: "buy_alerts_min_custom",
      chatId: 99,
      messageId: 11,
      initiatorId: "123",
    });
  });

  const mediaInstructions = [
    "",
    "Send the media directly (video, photo, or GIF).",
    "If you paste a video file ID from this bot, a quiet preview appears here before saving.",
  ];
  test.each([
    [
      "chat_defaults_token",
      "token",
      ["Send the SPL token ticker or mint you want to set as the chat default."],
    ],
    [
      "chat_defaults_timeout",
      "timeout",
      ["Send the default game timeout in seconds.", "Must be between 300-86400 seconds."],
    ],
    [
      "chat_defaults_coinflip",
      "coinflip",
      ["Send the default maximum players for new games.", "Must be between 2-50 players."],
    ],
    [
      "chat_defaults_giveaway",
      "giveaway",
      ["Send the default maximum players for new games.", "Must be between 1-50 players."],
    ],
    [
      "chat_defaults_set_video_coinflip",
      "video_coinflip",
      ["Send a video, image, or GIF for the coinflip game.", ...mediaInstructions],
    ],
    [
      "chat_defaults_set_video_giveaway",
      "video_giveaway",
      ["Send a video, image, or GIF for the giveaway game.", ...mediaInstructions],
    ],
    [
      "chat_defaults_set_video_buy_alerts",
      "video_buy_alerts",
      ["Send a video, image, or GIF for buy alerts.", ...mediaInstructions],
    ],
  ] as const)(
    "%s tells the user how to reply to the %s prompt",
    async (callback, setting, text) => {
      const h = setup();
      await h.press(callback);
      h.expectMenu(
        [...text, "", INPUT_TIMEOUT_HINT],
        [[["↩️ Restore defaults", `chat_defaults_clear_${setting}`]], [mainBack]],
      );
      expect(getInputSession("99_11")).toMatchObject({
        type: "chat_defaults",
        setting,
        chatId: 99,
        messageId: 11,
        initiatorId: "123",
      });
      expect(h.answers).toEqual([undefined]);
    },
  );

  test("game submenus summarise players, privacy and media", async () => {
    const h = setup();
    chatDb.upsertChatGameSettings(99, {
      coinflip_max_players: 6,
      coinflip_default_privacy: "private",
      giveaway_default_privacy: "public",
      giveaway_video_id: "__DISABLED__",
    });

    await h.press("chat_defaults_game_coinflip");
    expect(h.lastMenu().text).toContain("<b>Coinflip defaults</b>");
    expect(h.lastMenu().text).toContain("👥 Players: 6");
    expect(h.lastMenu().text).toContain("Private 🔒");

    await h.press("chat_defaults_game_giveaway");
    expect(h.lastMenu().text).toContain("<b>Giveaway defaults</b>");
    expect(h.lastMenu().text).toContain("👥 Players: 10");
    expect(h.lastMenu().text).toContain("🎬 Media: Text only");
    expect(h.lastCallbacks()).toContain("chat_defaults_video_giveaway");
  });

  test("restoring each default clears only that setting", async () => {
    const h = setup();
    h.tokenManager.setChatDefaultToken(99, "mint", "AAA", "1");
    chatDb.upsertChatGameSettings(99, {
      coinflip_max_players: 6,
      giveaway_max_players: 12,
      timeout_seconds: 900,
      coinflip_video_id: "coinflip-video",
      giveaway_video_id: "giveaway-video",
      coinflip_media_type: "video",
      giveaway_media_type: "animation",
      set_by_telegram_id: "456",
    });
    chatDb.upsertChatBuyAlerts(99, {
      enabled: true,
      media_file_id: "alert-media",
      media_type: "photo",
      set_by_telegram_id: "456",
    });

    await h.press("chat_defaults_token");
    expect(getInputSession("99_11")).toMatchObject({ setting: "token" });

    await h.press("chat_defaults_clear_token");
    expect(h.tokenManager.getChatDefaultToken(99)).toBeNull();
    expect(getInputSession("99_11")).toBeUndefined();
    expect(h.refreshes()).toBe(1);
    expect(chatDb.getChatBuyAlerts(99)?.media_file_id).toBe("alert-media");
    await h.press("chat_defaults_clear_timeout");
    await h.press("chat_defaults_clear_coinflip");
    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      timeout_seconds: null,
      set_by_telegram_id: "123",
      coinflip_max_players: null,
      giveaway_max_players: 12,
    });
    await h.press("chat_defaults_clear_giveaway");
    await h.press("chat_defaults_clear_video_coinflip");
    await h.press("chat_defaults_clear_video_giveaway");
    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      giveaway_max_players: null,
      coinflip_video_id: "",
      giveaway_video_id: "",
      coinflip_media_type: null,
      giveaway_media_type: null,
    });
    expect(h.lastMenu().text).toContain("⚙️ Chat settings");

    await h.press("chat_defaults_clear_video_buy_alerts");
    expect(chatDb.getChatBuyAlerts(99)).toMatchObject({
      enabled: true,
      media_file_id: "",
      media_type: null,
      set_by_telegram_id: "123",
    });
    expect(h.lastCallbacks()).toContain("chat_defaults_buy_alerts_media");
    expect(h.answers.at(-1)).toBe("Setting reset to default");
    expect(h.refreshes()).toBe(2);
  });

  test("disabling media stores the sentinel for each target", async () => {
    const h = setup();

    chatDb.upsertChatGameSettings(99, {
      coinflip_video_id: "old-video",
      coinflip_media_type: "video",
      giveaway_video_id: "old-gif",
      giveaway_media_type: "animation",
      set_by_telegram_id: "456",
    });
    chatDb.upsertChatBuyAlerts(99, {
      enabled: true,
      media_file_id: "old-image",
      media_type: "photo",
    });
    await h.press("chat_defaults_disable_video_coinflip");
    expect(h.answers.at(-1)).toBe("coinflip media disabled - games will send text only");
    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      coinflip_media_type: null,
      giveaway_video_id: "old-gif",
      giveaway_media_type: "animation",
      set_by_telegram_id: "123",
    });
    expect(h.refreshes()).toBe(0);
    await h.press("chat_defaults_disable_video_giveaway");
    expect(h.answers.at(-1)).toBe("giveaway media disabled - games will send text only");
    await h.press("chat_defaults_disable_video_buy_alerts");

    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      coinflip_video_id: "__DISABLED__",
      giveaway_video_id: "__DISABLED__",
      giveaway_media_type: null,
    });
    expect(chatDb.getChatBuyAlerts(99)).toMatchObject({
      enabled: true,
      media_file_id: "__DISABLED__",
      media_type: null,
      set_by_telegram_id: "123",
    });
    expect(h.refreshes()).toBe(1);
    expect(h.answers.at(-1)).toBe("Buy alert media disabled");
  });

  test("non-admins cannot disable media", async () => {
    const h = setup({ admin: false });

    await h.press("chat_defaults_disable_video_coinflip");

    expect(h.answers).toEqual(["Only admins can change chat defaults"]);
    expect(chatDb.getChatGameSettings(99)).toBeNull();
  });

  test("a command without a chat does not attempt to clear a default token", async () => {
    const h = setup();
    h.tokenManager.setChatDefaultToken(99, "mint", "AAA", "1");
    const ctx = h.ctxFor();
    delete ctx.chat;

    await h.module.handleDefaultCommand(ctx, ["/default", "CLEAR"]);

    expect(h.tokenManager.getChatDefaultToken(99)?.token_ticker).toBe("AAA");
    expect(h.refreshes()).toBe(0);
    expect(h.replies).toEqual([]);
  });

  test.each(["cLeAr", "rEmOvE"])(
    "the group command %s resets the token and refreshes feeds once",
    async (alias) => {
      const h = setup();
      h.tokenManager.setChatDefaultToken(99, "mint", "AAA", "1");

      await h.module.handleDefaultCommand(h.ctxFor(), ["/default", alias]);

      expect(h.tokenManager.getChatDefaultToken(99)).toBeNull();
      expect(h.refreshes()).toBe(1);
      expect(h.replies).toEqual([
        "✅ Default token cleared for this chat. Using bot default token now.",
      ]);
      expect(h.menus).toEqual([]);
    },
  );

  test("resets each game privacy to its own default and acknowledges only the affected setting", async () => {
    const h = setup();
    await h.press("chat_defaults_game_coinflip");
    expect(h.lastMenu().text).toContain("👁️ Privacy: Public 🌍");
    await h.press("chat_defaults_game_giveaway");
    expect(h.lastMenu().text).toContain("👁️ Privacy: Private 🔒");

    chatDb.upsertChatGameSettings(99, { set_by_telegram_id: "456" });
    await h.press("chat_defaults_set_privacy_coinflip_private");
    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      coinflip_default_privacy: "private",
      set_by_telegram_id: "123",
    });
    await h.press("chat_defaults_set_privacy_giveaway_public");
    await h.press("chat_defaults_set_privacy_coinflip_clear");
    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      coinflip_default_privacy: null,
      giveaway_default_privacy: "public",
    });
    await h.press("chat_defaults_set_privacy_giveaway_clear");
    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      coinflip_default_privacy: null,
      giveaway_default_privacy: null,
    });
    expect(h.answers).toEqual([
      undefined,
      undefined,
      "Privacy setting updated",
      "Privacy setting updated",
      "Privacy setting reset",
      "Privacy setting reset",
    ]);
  });

  test.each([
    "chat_defaults_set_privacy_giveaway_private_stale",
    "old_chat_defaults_set_privacy_coinflip_clear",
    "old_chat_defaults_set_join_external_off",
    "chat_defaults_set_join_external_off_stale",
  ])("does not apply a partially matching settings callback %s", async (data) => {
    const h = setup();
    chatDb.upsertChatGameSettings(99, {
      coinflip_default_privacy: "private",
      giveaway_default_privacy: "public",
      join_notifications_external: true,
      set_by_telegram_id: "456",
    });
    const prior = chatDb.getChatGameSettings(99);

    expect(await h.press(data)).toBe(false);
    expect(chatDb.getChatGameSettings(99)).toEqual(prior);
    expect(h.answers).toEqual([]);
    expect(h.menus).toEqual([]);
  });

  test("without a usable actor the group command leaves settings intact", async () => {
    const h = setup();
    h.tokenManager.setChatDefaultToken(99, "mint", "AAA", "1");
    const ctx = h.ctxFor();
    delete ctx.from;

    await h.module.handleDefaultCommand(ctx, ["/default", "CLEAR"]);

    expect(h.tokenManager.getChatDefaultToken(99)?.token_ticker).toBe("AAA");
    expect(h.refreshes()).toBe(0);
    expect(h.replies).toEqual([]);
  });

  test("does not consume a reply to a different kind of prompt", async () => {
    const h = setup();
    expect(
      await h.module.handleSettingsInput(h.ctxFor(), { type: "withdraw", chatId: 99 }, "5"),
    ).toBe(false);
    expect(h.replies).toEqual([]);
    expect(h.menus).toEqual([]);
    expect(chatDb.getChatGameSettings(99)).toBeNull();
  });

  const actions = [
    "chat_defaults_game_coinflip",
    "chat_defaults_clear_token",
    "chat_defaults_token",
    "chat_defaults_set_public_game_feed_on",
    "chat_defaults_set_buy_alerts_on",
    "chat_defaults_set_buy_alerts_min_05",
    "chat_defaults_set_buy_alerts_min_custom",
    "chat_defaults_buy_alerts_media",
    "chat_defaults_set_video_coinflip",
    "chat_defaults_disable_video_coinflip",
    "chat_defaults_set_privacy_giveaway_public",
    "chat_defaults_set_join_external_on",
    "chat_defaults_set_join_rate_5",
    "chat_defaults_set_join_rate_custom",
    "chat_defaults_clear_join_notifications",
    "chat_defaults_cancel",
  ];

  test.each(["missing chat", "non-admin"] as const)(
    "every settings callback protects menus, prompts and writes from %s",
    async (rejected) => {
      const h = setup({ admin: rejected !== "non-admin" });
      for (const action of actions) {
        const ctx = h.ctxFor(action);
        if (rejected === "missing chat") delete ctx.chat;
        expect(await h.mockBot.dispatch(action, ctx)).toBe(true);
      }
      expect(h.menus).toEqual([]);
      expect(h.replies).toEqual([]);
      if (rejected === "missing chat") {
        expect(h.answers).toHaveLength(0);
      } else {
        expect(h.answers).toEqual(actions.map(() => "Only admins can change chat defaults"));
      }
      expect(promptSession()).toBeUndefined();
      expect(chatDb.getChatGameSettings(99)).toBeNull();
      expect(chatDb.getChatBuyAlerts(99)).toBeNull();
      expect(h.refreshes()).toBe(0);
    },
  );

  test.each([
    "chat_defaults_game_coinflip",
    "chat_defaults_clear_timeout",
    "chat_defaults_privacy_coinflip",
    "chat_defaults_set_public_game_feed_on",
    "chat_defaults_set_buy_alerts_on",
    "chat_defaults_set_buy_alerts_min_05",
    "chat_defaults_set_video_coinflip",
    "chat_defaults_disable_video_giveaway",
    "chat_defaults_set_join_rate_5",
  ])("only routes complete settings callback data for %s", async (key) => {
    const h = setup();
    for (const data of [`old_${key}`, `${key}_stale`]) {
      expect(await h.press(data)).toBe(false);
    }
    expect(h.menus).toEqual([]);
    expect(h.answers).toEqual([]);
    expect(promptSession()).toBeUndefined();
    expect(chatDb.getChatGameSettings(99)).toBeNull();
    expect(chatDb.getChatBuyAlerts(99)).toBeNull();
  });

  test("routes the token and network buttons to their enabled settings", () => {
    const original = process.env["EVM_BOT_CONFIG_FILE"];
    const callbacks = (isEvm: boolean) =>
      __test_buildMenuKeyboard(isEvm)
        .inline_keyboard.flat()
        .flatMap((button) => ("callback_data" in button ? [button.callback_data] : []));
    try {
      delete process.env["EVM_BOT_CONFIG_FILE"];
      expect(callbacks(false)).toContain("chat_defaults_token");
      expect(callbacks(false)).not.toContain("game_network");
      process.env["EVM_BOT_CONFIG_FILE"] = "test-only-evm-settings";
      expect(callbacks(false)).toContain("game_network");
      expect(callbacks(true)).toContain("game_network_token");
      expect(callbacks(true)).not.toContain("chat_defaults_token");
    } finally {
      if (original === undefined) delete process.env["EVM_BOT_CONFIG_FILE"];
      else process.env["EVM_BOT_CONFIG_FILE"] = original;
    }
  });

  test.each([
    ["evm", "game_network_token", "Network: Base &amp; Test\n🪙 Token: T&lt;ST&gt;"],
    ["solana", "chat_defaults_token", "🪙 Token: DEF\n🏷️ Mint: <code>mint</code>"],
  ] as const)(
    "routes the live /default menu to the chat's %s token settings",
    async (chain, callback, tokenLine) => {
      const configKey = "EVM_BOT_CONFIG_FILE";
      const original = process.env[configKey];
      const chats: number[] = [];
      const h = setup({
        network: (chatId) => {
          chats.push(chatId);
          return { chain, name: "Base & Test", token: "T<ST>" };
        },
      });
      process.env[configKey] = "test-only-evm-settings";
      try {
        await h.module.handleDefaultCommand(h.ctxFor(), ["/default"]);

        expect(new Set(chats)).toEqual(new Set([99]));
        expect(h.lastMenu().text).toContain(tokenLine);
        expect(h.lastMenu().options).toMatchObject({ parse_mode: "HTML" });
        const keyboard = h.lastMenu().options?.reply_markup?.inline_keyboard;
        expect(keyboard?.[0]?.[0]).toEqual({ text: "🪙 Default token", callback_data: callback });
        expect(keyboard?.at(-1)).toEqual([{ text: "⛓️ Network", callback_data: "game_network" }]);
      } finally {
        if (original === undefined) delete process.env[configKey];
        else process.env[configKey] = original;
      }
    },
  );

  test("the join notification menu shows the current cap and the opposite action", async () => {
    const h = setup();
    chatDb.upsertChatGameSettings(99, {
      join_notifications_per_minute: 5,
      join_notifications_external: true,
    });

    await h.press("chat_defaults_join_notifications");
    expect(h.lastMenu().text).toContain("<b>Limit:</b> up to 5/min");
    expect(h.lastMenu().text).toContain("<b>Games from other groups:</b> On");
    expect(h.lastCallbacks()).toContain("chat_defaults_set_join_external_off");
    expect(h.lastCallbacks()).not.toContain("chat_defaults_set_join_external_on");
    await h.press("chat_defaults_set_join_external_off");
    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      join_notifications_per_minute: 5,
      join_notifications_external: 0,
    });
  });

  test("the public game feed can be toggled", async () => {
    const h = setup();

    await h.press("chat_defaults_public_game_feed");
    expect(h.lastMenu().text).toContain("Current: ❌ Disabled");
    expect(h.lastCallbacks()[0]).toBe("chat_defaults_set_public_game_feed_on");

    await h.press("chat_defaults_set_public_game_feed_on");
    expect(chatDb.getChatGameSettings(99)?.global_public_game_feed).toBe(1 as any);
    expect(h.answers.at(-1)).toBe("Global public game feed enabled");

    await h.press("chat_defaults_public_game_feed");
    expect(h.lastMenu().text).toContain("Current: ✅ Enabled");

    await h.press("chat_defaults_set_public_game_feed_off");
    expect(h.answers.at(-1)).toBe("Global public game feed disabled");
    expect(h.lastMenu().text).toContain("🌐 Public game feed: Off");
  });

  test("buy alerts can be enabled and given a minimum", async () => {
    const h = setup();

    await h.press("chat_defaults_buy_alerts");
    expect(h.lastCallbacks()[0]).toBe("chat_defaults_set_buy_alerts_on");
    await h.press("chat_defaults_set_buy_alerts_on");
    expect(chatDb.getChatBuyAlerts(99)?.enabled).toBe(true);
    expect(h.answers.at(-1)).toBe("Buy alerts enabled");

    for (const [key, lamports, label] of [
      ["01", 100_000_000, "0.1 SOL"],
      ["05", 500_000_000, "0.5 SOL"],
      ["1", 1_000_000_000, "1 SOL"],
      ["off", null, "Off"],
    ] as const) {
      await h.press(`chat_defaults_set_buy_alerts_min_${key}`);
      expect(chatDb.getChatBuyAlerts(99)?.min_sol_lamports).toBe(lamports);
      expect(h.answers.at(-1)).toBe(`Min buy set to ${label}`);
      expect(h.lastMenu().text).toContain(`Min buy: ${label}`);
    }

    await h.press("chat_defaults_set_buy_alerts_off");
    expect(chatDb.getChatBuyAlerts(99)?.enabled).toBe(false);
    expect(h.answers.at(-1)).toBe("Buy alerts disabled");
    expect(h.refreshes()).toBe(6);
  });

  test("a custom minimum buy is entered as a reply", async () => {
    const h = setup();
    await h.press("chat_defaults_set_buy_alerts_min_custom");
    expect(h.lastMenu().text).toContain("Send the minimum buy in SOL.");
    const session = promptSession()!;
    expect(session).toMatchObject({ target: "buy_alerts_min_custom", chatId: 99 });

    expect(await refusalOf(h.module.handleSettingsInput(h.ctxFor(), session, "lots"))).toBe(
      `❌ Invalid amount. Enter a number between 0.001 and 10000 SOL, or 0 / off.${RETRY_HINT}`,
    );
    expect(h.refreshes()).toBe(0);

    expect(await h.module.handleSettingsInput(h.ctxFor(), session, "0.25")).toBe(true);
    expect(h.refreshes()).toBe(1);
    expect(chatDb.getChatBuyAlerts(99)?.min_sol_lamports).toBe(250_000_000);
    expect(h.replies.at(-1)).toBe("✅ Min buy set to 0.25 SOL");

    const withoutChat = { ...session };
    delete withoutChat.chatId;
    expect(await h.module.handleSettingsInput(h.ctxFor(), withoutChat, "1")).toBe(true);
    expect(h.refreshes()).toBe(1);
    expect(h.replies.at(-1)).toBe("❌ Session expired. Please try again.");
  });

  test("join notification settings", async () => {
    const h = setup();

    await h.press("chat_defaults_set_join_external_on");
    expect(h.answers.at(-1)).toBe("External notifications enabled");
    await h.press("chat_defaults_set_join_external_off");
    expect(h.answers.at(-1)).toBe("External notifications disabled");
    await h.press("chat_defaults_set_join_rate_0");
    expect(h.answers.at(-1)).toBe("Rate limit set to disabled");
    await h.press("chat_defaults_set_join_rate_5");
    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      join_notifications_external: 0 as any,
      join_notifications_per_minute: 5,
    });

    await h.press("chat_defaults_set_join_rate_custom");
    expect(h.lastMenu().text).toBe("Enter a custom rate limit (0-30 per minute):");
    const session = promptSession()!;
    expect(await refusalOf(h.module.handleSettingsInput(h.ctxFor(), session, "31"))).toBe(
      `❌ Invalid rate. Please enter a number between 0 and 30.${RETRY_HINT}`,
    );
    await h.module.handleSettingsInput(h.ctxFor(), session, "0");
    expect(h.replies.at(-1)).toBe("✅ Rate limit set to disabled");
    await h.module.handleSettingsInput(h.ctxFor(), session, "12");
    expect(h.replies.at(-1)).toBe("✅ Rate limit set to 12/min");
    const withoutChat = { ...session };
    delete withoutChat.chatId;
    expect(await h.module.handleSettingsInput(h.ctxFor(), withoutChat, "3")).toBe(true);
    expect(h.replies.at(-1)).toBe("❌ Session expired. Please try again.");

    await h.press("chat_defaults_clear_join_notifications");
    expect(h.answers.at(-1)).toBe("Join notifications reset to defaults");
    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      join_notifications_external: null,
      join_notifications_per_minute: null,
    });
  });

  test("a join-rate prompt without a known chat opens no input session", async () => {
    const h = setup();
    const callback = "chat_defaults_set_join_rate_custom";
    const ctx = h.ctxFor(callback);
    // Neither the update nor the sent reply carries a chat id.
    ctx.chat = { type: "supergroup" };
    ctx.callbackQuery.message = { message_id: 11 };
    ctx.editMessageText = async () => {
      throw new Error("message cannot be edited");
    };
    ctx.reply = async (text: string) => {
      h.menus.push({ text, options: undefined });
      return { message_id: 50 };
    };

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await h.mockBot.dispatch(callback, ctx)).toBe(true);
    } finally {
      warn.mockRestore();
    }

    expect(h.lastMenu().text).toBe("Enter a custom rate limit (0-30 per minute):");
    expect(getInputSession("null_50")).toBeUndefined();
    expect(getInputSession("99_50")).toBeUndefined();
  });

  test.each([
    { label: "an editable menu", edited: true, delivered: true, id: 11 },
    { label: "a fallback reply", edited: false, delivered: true, id: 50 },
    { label: "a missing reply receipt", edited: false, delivered: false, id: null },
  ])("routes the join-rate input after $label", async ({ edited, delivered, id }) => {
    const h = setup();
    const callback = "chat_defaults_set_join_rate_custom";
    const ctx = h.ctxFor(callback);
    if (edited) {
      ctx.editMessageText = (text: string, options: unknown) =>
        ctx.api.editMessageText(99, 11, text, options);
    } else {
      ctx.api.editMessageText = async () => {
        throw new Error("message cannot be edited");
      };
      ctx.editMessageText = ctx.api.editMessageText;
    }
    if (!delivered) ctx.reply = async () => ({});

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await h.mockBot.dispatch(callback, ctx)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(edited ? 0 : 1);
    } finally {
      warn.mockRestore();
    }

    expect(h.answers).toEqual([undefined]);
    if (id !== 11) expect(getInputSession("99_11")).toBeUndefined();
    if (id === null) {
      expect(promptSession()).toBeUndefined();
      expect(chatDb.getChatGameSettings(99)).toBeNull();
      return;
    }

    h.expectMenu(["Enter a custom rate limit (0-30 per minute):"], [[mainBack]]);
    const input = getInputSession(`99_${id}`);
    expect(input).toMatchObject({
      type: "chat_defaults",
      target: "join_rate_custom",
      chatId: 99,
      messageId: id,
      initiatorId: "123",
    });
    if (!input) throw new Error("Expected the confirmed prompt to have an input session");
    await h.module.handleSettingsInput(h.ctxFor(), input, "12");
    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      join_notifications_per_minute: 12,
      set_by_telegram_id: "123",
    });
  });

  test("cancel closes the prompt and returns to the menu", async () => {
    const h = setup();
    await h.press("chat_defaults_timeout");
    const promptId = promptSession()!.messageId as number;
    const ctx = h.ctxFor("chat_defaults_cancel");
    ctx.callbackQuery.message.message_id = promptId;

    // The Back button lives on the prompt message itself.
    await h.mockBot.dispatch("chat_defaults_cancel", ctx);

    expect(promptSession()).toBeUndefined();
    expect(h.lastMenu().text).toContain("⚙️ Chat settings");
  });

  const session = (setting: string): InputSessionState => ({
    type: "chat_defaults",
    chatId: 99,
    messageId: 11,
    setting,
    initiatorId: "123",
  });

  test("media replies with an expired lock or missing chat are consumed without confirmation", async () => {
    const h = setup();
    const target = session("video_coinflip");
    const ctx = h.ctxFor();
    expect(
      await h.module.handleSettingsInput(ctx, target, "clear", {
        key: "99_11",
        lockerId: "expired",
      }),
    ).toBe(true);
    delete ctx.chat;
    expect(await h.module.handleSettingsInput(ctx, target, "clear")).toBe(true);
    expect(h.replies).toEqual([]);
    expect(h.menus).toEqual([]);
    expect(chatDb.getChatGameSettings(99)).toBeNull();
  });

  test("media replies store the file id and media type for each target", async () => {
    const h = setup();

    await h.module.handleSettingsInput(
      h.ctxFor(undefined, { video: { file_id: "video-file-1" } }),
      session("video_coinflip"),
      "",
    );
    expect(h.replies.at(-1)).toBe("✅ Default coinflip video set. New games will use this video.");
    await h.module.handleSettingsInput(
      h.ctxFor(undefined, { animation: { file_id: "gif-file-1" } }),
      session("video_giveaway"),
      "",
    );
    expect(h.replies.at(-1)).toBe("✅ Default giveaway GIF set. New games will use this GIF.");
    await h.module.handleSettingsInput(
      h.ctxFor(undefined, { photo: [{ file_id: "small" }, { file_id: "large-photo" }] }),
      session("video_buy_alerts"),
      "",
    );
    expect(h.replies.at(-1)).toBe("✅ Buy alert image set.");

    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      coinflip_video_id: "video-file-1",
      coinflip_media_type: "video",
      giveaway_video_id: "gif-file-1",
      giveaway_media_type: "animation",
    });
    expect(chatDb.getChatBuyAlerts(99)).toMatchObject({
      media_file_id: "large-photo",
      media_type: "photo",
    });
  });

  test("a GIF attachment supplies its own media type", async () => {
    const h = setup();
    const ctx = h.ctxFor(undefined, { animation: { file_id: "file-id-123" } });

    await h.module.handleSettingsInput(ctx, session("video_buy_alerts"), "");
    expect(chatDb.getChatBuyAlerts(99)).toMatchObject({
      media_file_id: "file-id-123",
      media_type: "animation",
    });
    expect(h.replies.at(-1)).toBe("✅ Buy alert GIF set.");

    expect(
      await refusalOf(h.module.handleSettingsInput(h.ctxFor(), session("video_giveaway"), "  ")),
    ).toBe(`❌ Invalid file ID. Please send a valid Telegram file ID.${RETRY_HINT}`);
  });

  test("replying clear resets media settings", async () => {
    const h = setup();
    chatDb.upsertChatGameSettings(99, {
      coinflip_video_id: "a",
      coinflip_media_type: "photo",
      giveaway_video_id: "b",
      giveaway_media_type: "animation",
      set_by_telegram_id: "456",
    });
    chatDb.upsertChatBuyAlerts(99, { media_file_id: "c", media_type: "video" });

    await h.module.handleSettingsInput(h.ctxFor(), session("video_coinflip"), "clear");
    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      coinflip_video_id: "",
      coinflip_media_type: null,
      giveaway_video_id: "b",
      giveaway_media_type: "animation",
      set_by_telegram_id: "123",
    });
    await h.module.handleSettingsInput(h.ctxFor(), session("video_giveaway"), "remove");
    expect(h.refreshes()).toBe(0);
    await h.module.handleSettingsInput(h.ctxFor(), session("video_buy_alerts"), "CLEAR");

    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      coinflip_video_id: "",
      giveaway_video_id: "",
      giveaway_media_type: null,
    });
    expect(chatDb.getChatBuyAlerts(99)).toMatchObject({
      media_file_id: "",
      media_type: null,
      set_by_telegram_id: "123",
    });
    expect(h.refreshes()).toBe(1);
    expect(h.replies).toEqual([
      "✅ Reset to bot default.",
      "✅ Reset to bot default.",
      "✅ Buy alert media cleared.",
    ]);
  });

  test("player and timeout replies validate and can be reset", async () => {
    const h = setup();
    chatDb.upsertChatGameSettings(99, { giveaway_max_players: 7, timeout_seconds: 900 });

    expect(
      await refusalOf(h.module.handleSettingsInput(h.ctxFor(), session("giveaway"), "many")),
    ).toBe(`❌ Invalid number. Please enter a value between 1-50.${RETRY_HINT}`);
    await h.module.handleSettingsInput(h.ctxFor(), session("giveaway"), "15");
    expect(h.replies.at(-1)).toBe("✅ Default giveaway players set to 15.");
    await h.module.handleSettingsInput(h.ctxFor(), session("coinflip"), "5");
    expect(h.replies.at(-1)).toBe("✅ Default coinflip players set to 5.");
    chatDb.upsertChatGameSettings(99, { set_by_telegram_id: "456" });
    await h.module.handleSettingsInput(h.ctxFor(), session("coinflip"), "clear");
    expect(h.replies.at(-1)).toBe("✅ Reset to bot default.");
    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      coinflip_max_players: null,
      giveaway_max_players: 15,
      set_by_telegram_id: "123",
    });
    await h.module.handleSettingsInput(h.ctxFor(), session("giveaway"), "clear");
    expect(chatDb.getChatGameSettings(99)?.giveaway_max_players).toBeNull();

    expect(
      await refusalOf(h.module.handleSettingsInput(h.ctxFor(), session("timeout"), "soon")),
    ).toBe(`❌ Please enter a valid number of seconds.${RETRY_HINT}`);
    await h.module.handleSettingsInput(h.ctxFor(), session("timeout"), "remove");
    expect(h.replies.at(-1)).toBe("✅ Reset timeout to bot default.");
    expect(chatDb.getChatGameSettings(99)?.timeout_seconds).toBeNull();
  });

  test.each([
    ["coinflip", "1", { coinflip_max_players: 2 }],
    ["coinflip", "49", { coinflip_max_players: 49 }],
    ["coinflip", "51", { coinflip_max_players: 50 }],
    ["giveaway", "0", { giveaway_max_players: 1 }],
    ["giveaway", " 50 ", { giveaway_max_players: 50 }],
    ["timeout", "299", { timeout_seconds: 300 }],
    ["timeout", "301", { timeout_seconds: 301 }],
    ["timeout", "86401", { timeout_seconds: 86_400 }],
  ] as const)("stores only the %s setting when given %s", async (setting, input, changed) => {
    const h = setup();
    const previous = { coinflip_max_players: 3, giveaway_max_players: 7, timeout_seconds: 900 };
    chatDb.upsertChatGameSettings(99, previous);

    expect(await h.module.handleSettingsInput(h.ctxFor(), session(setting), input)).toBe(true);

    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      ...previous,
      ...changed,
      set_by_telegram_id: "123",
    });
  });

  test.each(["coinflip", "timeout"] as const)(
    "does not clear %s on a partial reset command",
    async (setting) => {
      const h = setup();
      chatDb.upsertChatGameSettings(99, { coinflip_max_players: 4, timeout_seconds: 900 });

      for (const rejected of ["please clear", "remove this"]) {
        expect(
          await refusalOf(h.module.handleSettingsInput(h.ctxFor(), session(setting), rejected)),
        ).toStartWith("❌");
        expect(chatDb.getChatGameSettings(99)).toMatchObject({
          coinflip_max_players: 4,
          timeout_seconds: 900,
        });
      }
      expect(h.replies).toEqual([]);

      await h.module.handleSettingsInput(h.ctxFor(), session(setting), "  ReMoVe  ");
      expect(chatDb.getChatGameSettings(99)).toMatchObject({
        coinflip_max_players: setting === "coinflip" ? null : 4,
        timeout_seconds: setting === "timeout" ? null : 900,
      });
    },
  );

  test("persists exactly 30 join notices per minute but rejects negative and higher rates", async () => {
    const h = setup();
    const input = { ...session(""), target: "join_rate_custom" };
    expect(await h.module.handleSettingsInput(h.ctxFor(), input, "30")).toBe(true);
    expect(chatDb.getChatGameSettings(99)?.join_notifications_per_minute).toBe(30);
    for (const rejected of ["-1", "31"]) {
      expect(await refusalOf(h.module.handleSettingsInput(h.ctxFor(), input, rejected))).toContain(
        "Invalid rate",
      );
      expect(chatDb.getChatGameSettings(99)?.join_notifications_per_minute).toBe(30);
    }
    await h.module.handleSettingsInput(h.ctxFor(), input, "0");
    expect(chatDb.getChatGameSettings(99)?.join_notifications_per_minute).toBe(0);
  });

  test.each([
    ["chat_defaults_timeout", "99_11"],
    ["chat_defaults_set_buy_alerts_min_custom", "99_11"],
  ])("%s does not register an input for an unaddressable menu", async (callback, expectedKey) => {
    const h = setup();
    for (const missing of ["message", "chat"] as const) {
      const ctx = h.ctxFor(callback);
      if (missing === "message") delete ctx.callbackQuery.message.message_id;
      else {
        delete ctx.chat.id;
        delete ctx.callbackQuery.message.chat;
      }
      await h.mockBot.dispatch(callback, ctx);
      expect(getInputSession(expectedKey)).toBeUndefined();
      expect(promptSession()).toBeUndefined();
    }
    expect(h.menus).toHaveLength(2);
    expect(h.answers).toEqual([undefined, undefined]);
  });

  test.each(["1", "10"])("sets the visible join rate preset %s in the same chat", async (rate) => {
    const h = setup();
    await h.press(`chat_defaults_set_join_rate_${rate}`);
    expect(h.lastMenu().text).toContain(
      `📢 Join notifications: up to ${rate}/min, other groups Off`,
    );
    expect(h.answers).toEqual([`Rate limit set to ${rate}/min`]);
    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      join_notifications_per_minute: Number(rate),
      set_by_telegram_id: "123",
    });
  });

  test("non-decimal join rates leave the previous value and menu intact", async () => {
    const h = setup();
    chatDb.upsertChatGameSettings(99, { join_notifications_per_minute: 5 });
    const input = { ...session(""), target: "join_rate_custom" };
    for (const invalid of ["", "1.5", "12/min"]) {
      expect(await refusalOf(h.module.handleSettingsInput(h.ctxFor(), input, invalid))).toBe(
        `❌ Invalid rate. Please enter a number between 0 and 30.${RETRY_HINT}`,
      );
    }
    expect(h.menus).toEqual([]);
    expect(h.replies).toEqual([]);
    expect(chatDb.getChatGameSettings(99)?.join_notifications_per_minute).toBe(5);
  });

  test("uses the coinflip minimum in the reply when the player count is not an integer", async () => {
    const h = setup();
    expect(
      await refusalOf(h.module.handleSettingsInput(h.ctxFor(), session("coinflip"), "2.5")),
    ).toBe(`❌ Invalid number. Please enter a value between 2-50.${RETRY_HINT}`);
    expect(chatDb.getChatGameSettings(99)).toBeNull();
    expect(h.menus).toEqual([]);
  });

  test("accepts a previewed video ID and refuses rejected or blank text", async () => {
    const h = setup();
    const input = session("video_buy_alerts");
    const ctx = h.ctxFor(undefined, { photo: [] });
    const confirmedId = "BAACAgIAAxkBAAIDGWY7yGVkSzTtU14RsOHppY_NEyyTAALuFwACmLAZSh2VOEsT-kkNNQQ";
    const previewed: string[] = [];
    ctx.replyWithVideo = async (fileId: string) => {
      previewed.push(fileId);
      if (fileId !== confirmedId) {
        throw new GrammyError(
          "sendVideo failed",
          { ok: false, error_code: 400, description: "Bad Request: invalid file_id" },
          "sendVideo",
          { video: fileId },
        );
      }
      return { video: { file_id: fileId } };
    };
    await h.module.handleSettingsInput(ctx, input, `  ${confirmedId}  `);
    expect(h.replies).toEqual(["✅ Buy alert video set."]);
    expect(h.refreshes()).toBe(1);
    for (const [invalid, message] of [
      ["", "❌ Invalid file ID. Please send a valid Telegram file ID."],
      ["    ", "❌ Invalid file ID. Please send a valid Telegram file ID."],
      [
        "not-a-file",
        "❌ Telegram could not preview this video. Check that the file ID is for a video from this bot, or send the media directly. Your current media was not changed.",
      ],
    ] as const) {
      expect(await refusalOf(h.module.handleSettingsInput(ctx, input, invalid))).toBe(
        message + RETRY_HINT,
      );
      expect(chatDb.getChatBuyAlerts(99)).toMatchObject({
        media_file_id: confirmedId,
        media_type: "video",
        set_by_telegram_id: "123",
      });
    }
    expect(h.refreshes()).toBe(1);
    expect(previewed).toEqual([confirmedId, "not-a-file"]);
  });

  test("only an exact, case-insensitive reset clears a saved media ID", async () => {
    const h = setup();
    const input = session("video_coinflip");
    for (const fileId of ["before-clear", "remove-suffix"]) {
      await h.module.handleSettingsInput(h.ctxFor(), input, fileId);
      expect(chatDb.getChatGameSettings(99)?.coinflip_video_id).toBe(fileId);
    }
    await h.module.handleSettingsInput(h.ctxFor(), input, "  rEmOvE  ");
    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      coinflip_video_id: "",
      coinflip_media_type: null,
      set_by_telegram_id: "123",
    });
    expect(h.replies.at(-1)).toBe("✅ Reset to bot default.");
  });

  test("game photo replies use the image label and do not change the other media setting", async () => {
    const h = setup();
    chatDb.upsertChatGameSettings(99, {
      giveaway_video_id: "giveaway",
      giveaway_media_type: "animation",
    });
    const ctx = h.ctxFor(undefined, { photo: [{ file_id: "small" }, { file_id: "large" }] });
    expect(await h.module.handleSettingsInput(ctx, session("video_coinflip"), "")).toBe(true);
    expect(h.replies).toEqual(["✅ Default coinflip image set. New games will use this image."]);
    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      coinflip_video_id: "large",
      coinflip_media_type: "photo",
      giveaway_video_id: "giveaway",
      giveaway_media_type: "animation",
      set_by_telegram_id: "123",
    });
  });

  test.each([0, 10])(
    "escapes an unknown token and lists exactly %i supported tokens",
    async (count) => {
      const tokens = Array.from({ length: count }, (_, i) => ({ ticker: `T<${i}>` }));
      const h = setup({
        tokenManager: { ...baseTokenManager(), getSupportedGameTokens: () => tokens },
      });
      const value = "x&<y>";
      const missing = '❌ Token "X&amp;&lt;Y&gt;" not found.\n\n';
      const expected =
        count === 0
          ? missing + "💡 Contact the bot administrator to add new tokens."
          : missing + "📋 Supported tokens:\n" + tokens.map((_, i) => `• T&lt;${i}&gt;\n`).join("");
      expect(
        await refusalOf(h.module.handleSettingsInput(h.ctxFor(), session("token"), value)),
      ).toBe(expected + RETRY_HINT);
      expect(h.tokenManager.getChatDefaultToken(99)).toBeNull();
      expect(h.menus).toEqual([]);
      expect(h.refreshes()).toBe(0);
    },
  );

  test("the token prompt trims an exact reset and does not reset on a partial match", async () => {
    const h = setup({ tokenManager: { ...baseTokenManager(), getSupportedGameTokens: () => [] } });
    h.tokenManager.setChatDefaultToken(99, "mint", "AAA", "456");
    for (const value of ["not-clear", "remove-next"]) {
      expect(
        await refusalOf(h.module.handleSettingsInput(h.ctxFor(), session("token"), value)),
      ).toContain("not found");
      expect(h.tokenManager.getChatDefaultToken(99)?.token_ticker).toBe("AAA");
    }
    expect(h.refreshes()).toBe(0);
    expect(await h.module.handleSettingsInput(h.ctxFor(), session("token"), "  cLeAr  ")).toBe(
      true,
    );
    expect(h.tokenManager.getChatDefaultToken(99)).toBeNull();
    expect(h.refreshes()).toBe(1);
  });

  test("an unsupported saved setting returns to the main menu without updating settings", async () => {
    const h = setup();
    expect(await h.module.handleSettingsInput(h.ctxFor(), session("retired_setting"), "10")).toBe(
      true,
    );
    expect(h.lastMenu().text).toContain("⚙️ Chat settings");
    expect(h.replies).toEqual([]);
    expect(chatDb.getChatGameSettings(99)).toBeNull();
    expect(chatDb.getChatBuyAlerts(99)).toBeNull();
  });

  test("unknown tokens list at most ten supported tokens", async () => {
    const tokenManager = {
      ...baseTokenManager(),
      getSupportedGameTokens: () =>
        Array.from({ length: 12 }, (_, index) => ({ ticker: `T${index}` })),
    };
    const h = setup({ tokenManager });

    const reply = await refusalOf(
      h.module.handleSettingsInput(h.ctxFor(), session("token"), "nope"),
    );
    expect(reply).toContain('❌ Token "NOPE" not found.');
    expect(reply).toContain("• T9\n");
    expect(reply).not.toContain("T10");
    expect(reply).toContain("... and 2 more.");
  });
});

describe("/default command", () => {
  beforeEach(() => {
    resetTestDatabase("chat-settings.sqlite");
    ChatDatabase.resetForTesting();
  });

  const run = async (args: string[], options: { chatType?: string; admin?: boolean } = {}) => {
    const replies: string[] = [];
    const senderOnly: string[] = [];
    const tokenManager = { ...baseTokenManager(), getSupportedGameTokens: () => [] };
    const module = createChatDefaultsModule({
      bot: createMockBot() as any,
      chatDb: ChatDatabase.getInstance(),
      gameDb: GameDatabase.getInstance(),
      getTokenManager: () => tokenManager,
      getGameManager: () => ({ getUsernameFromTelegramId: async () => null }) as any,
      wrapCallbackHandler: (handler) => async (ctx) => await handler(ctx, async () => {}),
      getOracleMaxPlayers: () => 50,
      isUserGroupAdmin: async () => options.admin !== false,
      replyToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        replies.push(text);
        senderOnly.push(text);
      },
    });
    const ctx: any = {
      chat: { id: 77, type: options.chatType ?? "group" },
      from: { id: 5 },
      message: { message_id: 1 },
      reply: async (text: string) => {
        replies.push(text);
        return { message_id: 2, chat: { id: 77 } };
      },
      api: { editMessageText: async () => ({}) },
    };
    await module.handleDefaultCommand(ctx, args);
    return { replies, senderOnly, tokenManager };
  };

  test("is refused in private chats", async () => {
    expect((await run(["/default", "AAA"], { chatType: "private" })).replies).toEqual([
      "🚫 Default tokens can only be set in groups or channels.",
    ]);
  });

  test("shows the settings menu without a token", async () => {
    const { replies } = await run(["/default"]);
    expect(replies[0]).toContain("⚙️ Chat settings");
  });

  test("does nothing for non-admins", async () => {
    const { replies, tokenManager } = await run(["/default", "AAA"], { admin: false });
    expect(replies).toEqual([]);
    expect(tokenManager.getChatDefaultToken(77)).toBeNull();
  });

  test("asks only the sender for a ticker when the argument is empty", async () => {
    const { replies, senderOnly } = await run(["/default", ""]);
    expect(replies).toEqual(["Please provide a token ticker."]);
    expect(senderOnly).toEqual(["Please provide a token ticker."]);
  });

  test("clears the chat token for everyone to see", async () => {
    const { replies, senderOnly } = await run(["/default", "remove"]);
    expect(replies).toEqual([
      "✅ Default token cleared for this chat. Using bot default token now.",
    ]);
    expect(senderOnly).toEqual([]);
  });

  test("sets a known token", async () => {
    const { replies, senderOnly, tokenManager } = await run(["/default", "aaa"]);
    expect(tokenManager.getChatDefaultToken(77)).toMatchObject({ token_ticker: "AAA" });
    expect(replies[0]).toContain("AAA");
    // toEqual would accept [undefined], so check the length.
    expect(senderOnly).toHaveLength(0);
  });

  test("refuses an unknown token only to the sender", async () => {
    const { replies, senderOnly, tokenManager } = await run(["/default", "NOPE"]);
    expect(senderOnly).toHaveLength(1);
    expect(senderOnly[0]).toContain('❌ Token "NOPE" not found.');
    expect(replies).toEqual(senderOnly);
    expect(tokenManager.getChatDefaultToken(77)).toBeNull();
  });
});

describe("a typed setting on a context that lacks a chat or a message", () => {
  const setup = () => {
    resetTestDatabase("chat-settings.sqlite");
    resetTestDatabase("games.sqlite");
    ChatDatabase.resetForTesting();
    GameDatabase.resetForTesting();
    const chatDb = ChatDatabase.getInstance();
    const replies: string[] = [];
    const menus: string[] = [];
    const module = createChatDefaultsModule({
      bot,
      chatDb,
      gameDb: GameDatabase.getInstance(),
      getTokenManager: () => baseTokenManager(),
      getGameManager: () => fake<GameManager>({ getUsernameFromTelegramId: async () => null }),
      wrapCallbackHandler: (handler) => async (ctx, next) => await handler(ctx, next),
      getOracleMaxPlayers: () => 25,
      isUserGroupAdmin: async () => true,
      replyToMessage: async (_ctx, text) => {
        replies.push(text);
      },
      replyErrorToMessage: async (_ctx, text) => {
        replies.push(text);
      },
    });
    const reply = async (text: string) => {
      menus.push(text);
      return { message_id: 12, chat: { id: 99 } };
    };
    return { chatDb, module, replies, menus, reply };
  };
  const session = (setting: string) =>
    fake<InputSessionState>({ type: "chat_defaults", chatId: 99, messageId: 11, setting });

  test.each([
    ["coinflip", "8"],
    ["coinflip", "clear"],
    ["timeout", "7200"],
    ["timeout", "clear"],
  ])("a %s input of %s without a chat saves nothing and shows no menu", async (setting, input) => {
    const { chatDb, module, replies, menus, reply } = setup();
    const upsert = spyOn(chatDb, "upsertChatGameSettings");
    const ctx = fake<Context>({ from: fake<Context["from"]>({ id: 123 }), reply: fake(reply) });

    expect(await module.handleSettingsInput(ctx, session(setting), input)).toBe(true);

    expect(upsert).not.toHaveBeenCalled();
    expect(replies).toEqual([]);
    expect(menus).toEqual([]);
  });

  test("a typed reset of the giveaway media needs no message on the context", async () => {
    const { chatDb, module, replies, menus, reply } = setup();
    chatDb.upsertChatGameSettings(99, {
      giveaway_video_id: "previous",
      giveaway_media_type: "video",
      set_by_telegram_id: "1",
    });
    const ctx = fake<Context>({
      chat: fake<Context["chat"]>({ id: 99, type: "supergroup" }),
      from: fake<Context["from"]>({ id: 123 }),
      reply: fake(reply),
    });

    expect(await module.handleSettingsInput(ctx, session("video_giveaway"), "clear")).toBe(true);

    expect(chatDb.getChatGameSettings(99)).toMatchObject({
      giveaway_video_id: "",
      giveaway_media_type: null,
    });
    expect(replies).toEqual(["✅ Reset to bot default."]);
    expect(menus).toHaveLength(1);
  });
});
