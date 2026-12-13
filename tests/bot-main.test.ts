import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Context } from "grammy";
import { LAMPORTS_PER_SOL } from "../src/utils/constants";

let botModule: typeof import("../src/bot");
const originalNodeEnv = process.env.NODE_ENV;
const originalToken = process.env.TELEGRAM_TOKEN;
const originalMnemonic = process.env.MNEMONIC;
const originalSolanaNetwork = process.env.SOLANA_NETWORK;

describe("Bot Main Entry Point Tests", () => {
  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    process.env.TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN || "test-token";
    process.env.MNEMONIC =
      process.env.MNEMONIC || "test test test test test test test test test test test junk";
    process.env.SOLANA_NETWORK = process.env.SOLANA_NETWORK || "http://localhost:8899";

    botModule = await import("../src/bot");

    // Provide cached botInfo so tests touching bot.api do not trigger network calls
    (botModule.bot as any).botInfo = {
      id: 0,
      is_bot: true,
      first_name: "test-bot",
      username: "test_bot",
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
    };
  });

  afterAll(() => {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalToken === undefined) {
      Reflect.deleteProperty(process.env, "TELEGRAM_TOKEN");
    } else {
      process.env.TELEGRAM_TOKEN = originalToken;
    }

    if (originalMnemonic === undefined) {
      Reflect.deleteProperty(process.env, "MNEMONIC");
    } else {
      process.env.MNEMONIC = originalMnemonic;
    }

    if (originalSolanaNetwork === undefined) {
      Reflect.deleteProperty(process.env, "SOLANA_NETWORK");
    } else {
      process.env.SOLANA_NETWORK = originalSolanaNetwork;
    }
  });

  describe("Bot Initialization", () => {
    test("exports bot instance with expected interface", () => {
      expect(botModule).toHaveProperty("bot");
      expect(typeof botModule.bot).toBe("object");
      expect(typeof botModule.bot.command).toBe("function");
      expect(typeof botModule.bot.callbackQuery).toBe("function");
      expect(typeof botModule.bot.on).toBe("function");
      expect(typeof botModule.bot.use).toBe("function");
      expect(typeof botModule.bot.catch).toBe("function");
    });

    test("exports wallet manager singleton", () => {
      expect(botModule).toHaveProperty("wallet");
      expect(typeof botModule.wallet).toBe("object");
      expect(typeof botModule.wallet.getKeyPair).toBe("function");
      expect(typeof botModule.wallet.getBalance).toBe("function");
      expect(typeof botModule.wallet.getTokenBalance).toBe("function");
    });

    test("registers public commands with Telegram menu metadata", () => {
      const commands = botModule.__test_getRegisteredBotCommands();
      expect(commands).toEqual(
        expect.arrayContaining([
          {
            command: "faucet",
            description: "Drop tokens to the first people who claim",
          },
          {
            command: "settings",
            description: "Chat settings (token, games, alerts)",
          },
        ]),
      );
      expect(commands.every(({ description }) => description.length > 0)).toBe(true);
      expect(commands.some(({ command }) => command === "finance")).toBe(false);
      expect(commands.some(({ command }) => command === "oracle")).toBe(false);
      for (const scope of [undefined, "private", "group"] as const) {
        expect(
          botModule
            .__test_getRegisteredBotCommands(scope)
            .some(({ command }) => command === "status"),
        ).toBe(false);
      }
    });

    test("/status is registered for admins only", () => {
      const command = botModule.__test_adminStatusCommand;
      expect(command.isAuthorized({ chat: { type: "private" }, from: { id: 1 } } as any)).toBe(
        false,
      );
      expect(
        command.isAuthorized({ chat: { type: "private" }, from: { id: 5162530 } } as any),
      ).toBe(true);
    });

    test("lists only primary command names in a stable order", () => {
      const names = botModule.__test_getRegisteredBotCommands().map(({ command }) => command);
      for (const alias of ["start", "cf", "ga", "rain", "wh", "lb", "gb", "default", "config"]) {
        expect(names).not.toContain(alias);
      }
      expect(names).toEqual([
        "balance",
        "wallet",
        "deposit",
        "withdraw",
        "tip",
        "coinflip",
        "giveaway",
        "faucet",
        "active",
        "public",
        "games",
        "leaderboard",
        "globalboard",
        "settings",
        "help",
      ]);
    });

    test("scopes chat-type specific commands", () => {
      const privateNames = botModule
        .__test_getRegisteredBotCommands("private")
        .map(({ command }) => command);
      const groupNames = botModule
        .__test_getRegisteredBotCommands("group")
        .map(({ command }) => command);
      expect(privateNames).toContain("deposit");
      expect(privateNames).not.toContain("leaderboard");
      expect(groupNames).toContain("leaderboard");
      expect(groupNames).not.toContain("deposit");
    });
  });

  describe("Middleware Setup", () => {
    test("supports registering middleware", () => {
      const result = botModule.bot.use(async (_ctx, next) => {
        await next();
      });

      expect(typeof result.use).toBe("function");
    });

    test("allows replacing error handler via catch", () => {
      const original = (botModule.bot as any).errorHandler;
      const handler = () => {};
      try {
        botModule.bot.catch(handler);

        expect((botModule.bot as any).errorHandler).toBe(handler);
      } finally {
        botModule.bot.catch(original);
      }
    });

    test("uses the default user queue for finance and normal commands", () => {
      expect(
        botModule.__test_getSequentializationKey({
          from: { id: 42 },
          message: { text: "/finance" },
        } as any),
      ).toBe("42");
      expect(
        botModule.__test_getSequentializationKey({
          from: { id: 42 },
          message: { text: "/start" },
        } as any),
      ).toBe("42");
    });

    test.each([
      ["join_GameAddress", ["42", "game_GameAddress"]],
      ["refresh_GameAddress", ["42", "game_GameAddress"]],
      ["wallet_page_2", "42"],
      ["unrelated_join_", "42"],
      ["unrelated_refresh_", "42"],
      ["", "42"],
    ] as const)("selects the exact queue for callback %p", (data, expected) => {
      const context = new Context(
        {
          update_id: 10,
          callback_query: {
            id: "test-callback",
            chat_instance: "test-chat",
            from: { id: 42, is_bot: false, first_name: "Player" },
            data,
          },
        },
        botModule.bot.api,
        botModule.bot.botInfo,
      );

      expect(botModule.__test_getSequentializationKey(context)).toEqual(
        typeof expected === "string" ? expected : [...expected],
      );
    });

    test("an update without a Telegram user id has no queue, even for a game button", () => {
      const context = new Context(
        {
          update_id: 11,
          callback_query: {
            id: "test-callback",
            chat_instance: "test-chat",
            from: { id: 0, is_bot: false, first_name: "Player" },
            data: "join_GameAddress",
          },
        },
        botModule.bot.api,
        botModule.bot.botInfo,
      );

      expect(botModule.__test_getSequentializationKey(context)).toBeUndefined();
    });
  });

  describe("Global State Management", () => {
    test("exposes test helpers for user state", () => {
      expect(typeof botModule.__test_setUserState).toBe("function");
      expect(typeof botModule.__test_getUserState).toBe("function");
      expect(typeof botModule.__test_clearUserState).toBe("function");

      botModule.__test_setUserState("42", { foo: "bar" });
      expect(botModule.__test_getUserState("42")).toMatchObject({ foo: "bar" });
      botModule.__test_clearUserState("42");
      expect(botModule.__test_getUserState("42")).toBeUndefined();
    });

    test("exposes presentSpendAmount helper", () => {
      expect(typeof botModule.__test_presentSpendAmount).toBe("function");
      const result = botModule.__test_presentSpendAmount({
        amount: "1",
        assetTicker: "SOL",
        decimals: 9,
        solBalance: 10 * LAMPORTS_PER_SOL,
        tokenBalance: undefined,
        formatSol: (lamports: number) => botModule.wallet.formatSolBalance(lamports),
        formatToken: (value: number, decimals: number) =>
          botModule.wallet.formatTokenBalance(value, decimals),
      });

      expect(result.displayAmount).toBe(botModule.wallet.formatSolBalance(LAMPORTS_PER_SOL));
    });
  });

  describe("Event Listener Setup", () => {
    test("provides access to wallet cache helpers", () => {
      expect(typeof botModule.__test_setWalletCache).toBe("function");
      const cacheData = {
        solBalance: 1,
        tokenBalances: [],
        knownTokens: [],
      };
      botModule.__test_setWalletCache("1", cacheData);
      // cache is internal, but calling again should not throw
      botModule.__test_setWalletCache("1", cacheData, Date.now() - 1);
    });

    test("bot exposes start helper without auto starting", () => {
      expect(typeof botModule.bot.start).toBe("function");
      expect(process.env.NODE_ENV).toBe("test");
    });
  });
});
