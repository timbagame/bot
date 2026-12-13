import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { fake } from "./helpers/fakes";
import type { GameManager } from "../src/utils/game";
import type { Context } from "grammy";
import { BotError } from "grammy";
import {
  bot,
  botModule,
  overrideApiMethod,
  press,
  resetCalls,
  restoreStubs,
  sendText,
  stub,
  texts,
  useBotHarness,
  wallet,
} from "./helpers/bot-harness";
import type { TokenManager } from "../src/utils/token-manager";
import type { TimbaProgram } from "../src/utils/timba-program";
import { FaucetDatabase } from "../src/utils/faucet-database";
import { ChatDatabase } from "../src/utils/chat-database";
import { GameDatabase } from "../src/utils/game-database";
import { TELEGRAM_API_ROOT } from "../src/utils/constants";
import { outboundErrorGuard } from "../src/utils/outbound-error-guard";
import { telegramRetry } from "../src/utils/telegram-retry";

useBotHarness();

let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
let originalGameManager: typeof botModule.gameManager;
beforeEach(() => {
  resetCalls();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  originalGameManager = botModule.gameManager;
});
afterEach(() => {
  botModule.__test_setGameManager(originalGameManager);
  restoreStubs();
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

describe("global error boundary", () => {
  const report = (update: Record<string, unknown> | undefined) =>
    bot.errorHandler(new BotError(new Error("handler exploded"), { update } as any));

  test.each([
    ["callback query", { callback_query: {} }, "callback_query"],
    ["message", { message: {} }, "message"],
    ["edited message", { edited_message: {} }, "update"],
    ["missing update", undefined, "update"],
  ])("names the kind of update that failed: %s", async (_label, update, path) => {
    await report(update);
    expect(errorSpy).toHaveBeenCalledWith(`Bot error while handling ${path}:`, expect.any(Error));
  });

  test("a report without a context is logged as an update", async () => {
    const report: BotError = Reflect.construct(BotError, [
      new Error("handler exploded"),
      undefined,
    ]);

    await bot.errorHandler(report);

    expect(errorSpy.mock.calls).toEqual([["Bot error while handling update:", report.error]]);
  });

  test("logs the error the handler threw, or the whole report when it threw nothing", async () => {
    const thrown = new Error("handler exploded");
    const withError = new BotError(thrown, fake<Context>({ update: { message: {} } }));
    const withoutError = new BotError(undefined, fake<Context>({ update: { message: {} } }));

    await bot.errorHandler(withError);
    await bot.errorHandler(withoutError);

    expect(errorSpy.mock.calls).toEqual([
      ["Bot error while handling message:", thrown],
      ["Bot error while handling message:", withoutError],
    ]);
  });
});

describe("bot wiring", () => {
  test("the bot talks to the configured Bot API server", () => {
    expect(bot.api.options?.apiRoot).toBe(TELEGRAM_API_ROOT);
  });

  test("every outbound call passes the error guard and then the retry", () => {
    const installed = bot.api.config.installedTransformers();

    expect(installed.indexOf(outboundErrorGuard)).toBeGreaterThanOrEqual(0);
    expect(installed.indexOf(telegramRetry)).toBeGreaterThan(installed.indexOf(outboundErrorGuard));
  });

  test("a message older than one minute gets no answer", async () => {
    const help = (messageId: number, ageSeconds: number) =>
      bot.handleUpdate({
        update_id: 900_000 + messageId,
        message: {
          message_id: messageId,
          date: Math.floor(Date.now() / 1000) - ageSeconds,
          chat: { id: 1001, type: "private", first_name: "Old" },
          from: { id: 1001, is_bot: false, first_name: "Old" },
          text: "/help",
          entities: [{ type: "bot_command", offset: 0, length: 5 }],
        },
      });

    await help(1, 120);
    expect(texts()).toHaveLength(0);

    await help(2, 0);
    expect(texts()).toHaveLength(1);
  });

  test("the wallet reads the balances of the tokens that the token manager knows", async () => {
    const known = [{ token_mint: "KnownMint", token_ticker: "KNOWN", decimals: 6 }];
    const savedTokenManager = botModule.__test_getTokenManager();
    botModule.__test_setTokenManager(
      fake<TokenManager>({ getAllKnownTokensWithMetadata: () => known }),
    );
    const readTokens = mock(async (..._args: unknown[]) => []);
    stub(wallet, "getBalance", async () => 0);
    stub(wallet, "getAllWalletTokenBalances", readTokens);

    try {
      const snapshot = await botModule.__test_getCachedWalletData(880_001n);

      expect(snapshot.knownTokens).toBe(known);
      expect(readTokens.mock.calls[0]?.slice(0, 2)).toEqual([880_001n, known]);
    } finally {
      botModule.__test_setTokenManager(savedTokenManager);
    }
  });

  test("a failing button without an action name is logged under its callback data", async () => {
    overrideApiMethod("getChatMember", (payload: { user_id: number }) => ({
      status: "administrator",
      user: { id: payload.user_id },
    }));
    stub(botModule.__test_getChatDatabase(), "upsertChatBuyAlerts", () => {
      throw new Error("db locked");
    });

    await press("chat_defaults_set_buy_alerts_on", { userId: 71_001, chatId: -71_000 });

    expect(errorSpy.mock.calls).toEqual([
      ["Error in callback chat_defaults_set_buy_alerts_on:", new Error("db locked")],
    ]);
  });

  test("the program reset hook removes the program", () => {
    botModule.__test_setProgram(fake<TimbaProgram>({}));

    botModule.__test_resetProgram();

    expect(botModule.program).toBeUndefined();
  });

  test("the reset hooks give back the shared databases", () => {
    botModule.__test_setChatDatabase(fake<ChatDatabase>({}));
    botModule.__test_setGameDatabase(fake<GameDatabase>({}));

    botModule.__test_resetChatDatabase();
    botModule.__test_resetGameDatabase();

    expect(botModule.__test_getChatDatabase()).toBe(ChatDatabase.getInstance());
    expect(botModule.__test_getGameDatabase()).toBe(GameDatabase.getInstance());
  });

  test("reading a user state through the test hook keeps the state", () => {
    botModule.__test_setUserState("wiring-user", { step: "amount" });

    expect(botModule.__test_getUserState("wiring-user")).toMatchObject({ step: "amount" });
    expect(botModule.__test_getUserState("wiring-user")).toMatchObject({ step: "amount" });
    botModule.__test_clearUserState("wiring-user");
    expect(botModule.__test_getUserState("wiring-user")).toBeUndefined();
  });
});

describe("group to supergroup migration", () => {
  const migrate = (oldChatId: number, migrateTo: unknown) =>
    bot.handleUpdate({
      update_id: 77_000_000 + Math.floor(Math.random() * 1_000_000),
      message: {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: oldChatId, type: "group", title: "Old" },
        from: { id: 5, is_bot: false, first_name: "Admin" },
        migrate_to_chat_id: migrateTo,
      },
    } as any);

  test("moves chat, game and faucet state to the new chat id", async () => {
    const chatDb = botModule.__test_getChatDatabase();
    const gameDb = botModule.__test_getGameDatabase();
    const faucets = FaucetDatabase.getInstance();
    const moved: string[] = [];
    const spies = [
      spyOn(chatDb, "migrateChatId").mockImplementation(() => moved.push("chat") as any),
      spyOn(gameDb, "migrateChatId").mockImplementation(() => moved.push("game") as any),
      spyOn(faucets, "migrateChatId").mockImplementation(() => moved.push("faucet") as any),
    ];
    try {
      await migrate(-10, -1_000_000_010);

      expect(moved).toEqual(["chat", "game", "faucet"]);
      expect(logSpy.mock.calls).toContainEqual([
        "🔁 Migrated Telegram chat state -10 → -1000000010",
      ]);
      expect((spies[0]!.mock.calls[0] as unknown[]).slice(0, 2)).toEqual([-10, -1_000_000_010]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  test("ignores a missing target and logs failures", async () => {
    const chatDb = botModule.__test_getChatDatabase();
    const spy = spyOn(chatDb, "migrateChatId").mockImplementation(() => {
      throw new Error("db locked");
    });
    try {
      await migrate(-11, 0);
      await migrate(-11, "not a chat");
      expect(spy).not.toHaveBeenCalled();

      await migrate(-11, -1_000_000_011);
      expect(
        errorSpy.mock.calls.some((call: unknown[]) =>
          String(call[0]).includes("Failed to migrate Telegram chat state -11"),
        ),
      ).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("username priming", () => {
  test("an update without a username removes previously known handles", async () => {
    const clearTelegramUsernames = mock(() => {});
    botModule.__test_setGameManager(fake<GameManager>({ clearTelegramUsernames }));
    await sendText("hello", { userId: 4242 });
    expect(clearTelegramUsernames).toHaveBeenCalledWith("4242");
  });

  test("a username of only spaces counts as no username", async () => {
    const clearTelegramUsernames = mock((_telegramId: string) => {});
    const primeUsernameCache = mock(() => {});
    botModule.__test_setGameManager(
      fake<GameManager>({ clearTelegramUsernames, primeUsernameCache }),
    );

    await sendText("hello", { userId: 4244, username: "  " });

    expect(clearTelegramUsernames.mock.calls).toEqual([["4244"]]);
    expect(primeUsernameCache).not.toHaveBeenCalled();
  });

  test("a failed removal is logged and does not block the update", async () => {
    botModule.__test_setGameManager({
      clearTelegramUsernames: () => {
        throw new Error("synthetic-db-down");
      },
    } as any);
    await sendText("hello", { userId: 4242 });
    expect(warnSpy).toHaveBeenCalledWith("Failed to clear old usernames:", expect.any(Error));
  });

  test("primes the cache with the sender's handle and survives failures", async () => {
    const primeUsernameCache = mock((): void => {
      throw new Error("cache full");
    });
    botModule.__test_setGameManager({ primeUsernameCache } as any);

    await sendText("hello", { userId: 4242, username: "@@alice" });

    expect((primeUsernameCache.mock.calls[0] as unknown[]).slice(1)).toEqual([
      "4242",
      "@alice",
      true,
    ]);
    expect(
      warnSpy.mock.calls.some((call: unknown[]) => call[0] === "Failed to prime username cache:"),
    ).toBe(true);
  });

  test.each([
    ["  bob  ", "@bob"],
    ["bob@x", "@bob@x"],
    ["@ bob", "@ bob"],
  ])("primes the handle of the username %p as %p", async (username, handle) => {
    const clearTelegramUsernames = mock((_telegramId: string) => {});
    const primeUsernameCache = mock(() => {});
    botModule.__test_setGameManager(
      fake<GameManager>({ clearTelegramUsernames, primeUsernameCache }),
    );

    await sendText("hello", { userId: 4245, username });

    const calls: unknown[][] = primeUsernameCache.mock.calls;
    expect(calls.map((call) => call.slice(1))).toEqual([["4245", handle, true]]);
    expect(clearTelegramUsernames).not.toHaveBeenCalled();
  });

  test("before the game manager exists, a sender with a username is no warning", async () => {
    expect(botModule.gameManager).toBeUndefined();

    await sendText("hello", { userId: 4246, username: "carol" });
    await sendText("hello", { userId: 4247 });

    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("an update without a sender changes no username", async () => {
    const clearTelegramUsernames = mock((_telegramId: string) => {});
    const primeUsernameCache = mock(() => {});
    botModule.__test_setGameManager(
      fake<GameManager>({ clearTelegramUsernames, primeUsernameCache }),
    );

    await bot.handleUpdate({
      update_id: 900_100,
      channel_post: {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: -100_900, type: "channel", title: "News" },
        text: "hello",
      },
    });

    expect(clearTelegramUsernames).not.toHaveBeenCalled();
    expect(primeUsernameCache).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("skips handles that are only @ signs", async () => {
    const primeUsernameCache = mock(() => {});
    botModule.__test_setGameManager({ primeUsernameCache } as any);

    await sendText("hello", { userId: 4243, username: "@@" });

    expect(primeUsernameCache).not.toHaveBeenCalled();
  });
});
