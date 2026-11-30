import { beforeEach, afterEach, describe, expect, spyOn, test } from "bun:test";
import { Keypair, PublicKey } from "#solana";
import BN from "bn.js";
import { ChatDatabase } from "../src/utils/chat-database";
import { fake } from "./helpers/fakes";
import { stubInstantTimers } from "./helpers/timers";

process.env.TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN ?? "TEST_TELEGRAM_TOKEN";
process.env.MNEMONIC =
  process.env.MNEMONIC ??
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
process.env.SOLANA_NETWORK = process.env.SOLANA_NETWORK ?? "http://localhost:8899";

const botModulePromise = import("../src/bot");

describe("Pending player events", async () => {
  let botModule: Awaited<typeof botModulePromise>;
  let originalSendMessage: any;
  let sendCalls: Array<{ chatId: number; text: string; options: any }>;

  beforeEach(async () => {
    botModule = await botModulePromise;
    ChatDatabase.resetForTesting();
    botModule.__test_setChatDatabase(ChatDatabase.getInstance());
    sendCalls = [];

    originalSendMessage = botModule.bot.api.sendMessage.bind(botModule.bot.api);
    (botModule.bot.api as any).sendMessage = async (chatId: number, text: string, options: any) => {
      sendCalls.push({ chatId, text, options });
      return { ok: true, result: { message_id: 999 } } as any;
    };

    botModule.__test_clearPendingPlayerEvents();
    botModule.__test_clearPendingGameMessageUpdates();
    botModule.__test_clearJoinNotificationBuckets();
    botModule.__test_setGameManager({
      updateGameMessageFromData: async () => {},
      getPlayerUsername: async () => "<script>alert(1)</script>",
      getActiveGameMessages: () => {
        const m = new Map();
        m.set(77, { chatId: 77, messageId: 301 });
        return m;
      },
    } as any);
    botModule.__test_setGameDatabase({
      getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
      getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
      getGame: () => ({ game_type: "coinflip", chat_id: 77 }),
      getGameMessages: () => [],
    } as any);
  });

  afterEach(async () => {
    const module = await botModulePromise;
    (module.bot.api as any).sendMessage = originalSendMessage;
    module.__test_clearPendingPlayerEvents();
    module.__test_clearPendingGameMessageUpdates();
    module.__test_resetGameMessageUpdateDebounceMs?.();
    module.__test_resetChatDatabase?.();
    module.__test_resetGameDatabase?.();
  });

  const baseGameKey = (await Keypair.generate()).publicKey;

  const makePlayerEvent = (player: PublicKey, slot: number, timestamp: number) =>
    ({
      gameKey: baseGameKey,
      player,
      totalAmount: new BN(1000),
      ticketsCount: 1,
      ticketIndex: 0,
      lastSlot: new BN(slot),
      timestamp: new BN(timestamp),
    }) as any;

  const enableJoinAnnouncementsForTest = (chatId = 77): void => {
    ChatDatabase.getInstance().upsertChatGameSettings(chatId, {
      join_notifications_per_minute: 50,
    });
  };

  test("keeps the live message when a legacy database lookup fails", async () => {
    enableJoinAnnouncementsForTest();
    const gameAddress = baseGameKey.toBase58();
    const failure = new Error("legacy read unavailable");
    let lookups = 0;
    botModule.__test_setGameDatabase({
      getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
      getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
      getGame: () => {
        if (++lookups === 1) throw failure;
        return { game_type: "coinflip", chat_id: 77 };
      },
      getGameMessages: () => [{ chatId: 77, messageId: 302 }],
    } as unknown as ReturnType<typeof botModule.__test_getGameDatabase>);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      botModule.__test_enqueuePendingPlayerEvent(gameAddress, {
        event: makePlayerEvent(new PublicKey("So11111111111111111111111111111111111111112"), 3, 12),
        eventName: "PlayerJoined",
        receivedAt: Date.now(),
      });
      await botModule.__test_flushPendingPlayerEvents(gameAddress, "notify");
      expect(sendCalls).toHaveLength(1);
      expect(sendCalls[0]?.options?.reply_to_message_id).toBe(301);
      expect(botModule.__test_getPendingPlayerEventsState(gameAddress)).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        `Error getting legacy game message for ${gameAddress}`,
        failure,
      );
    } finally {
      warn.mockRestore();
    }
  });

  test("a game without a legacy record still notifies the live message", async () => {
    enableJoinAnnouncementsForTest();
    const gameAddress = baseGameKey.toBase58();
    let lookups = 0;
    botModule.__test_setGameDatabase(
      fake<ReturnType<typeof botModule.__test_getGameDatabase>>({
        getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
        getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
        // The target lookup runs first and finds no legacy record. The announcement reads the
        // game again later.
        getGame: () => (++lookups === 1 ? null : { game_type: "coinflip", chat_id: 77 }),
        getGameMessages: () => [],
      }),
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      botModule.__test_enqueuePendingPlayerEvent(gameAddress, {
        event: makePlayerEvent(new PublicKey("So11111111111111111111111111111111111111112"), 3, 12),
        eventName: "PlayerJoined",
        receivedAt: Date.now(),
      });
      await botModule.__test_flushPendingPlayerEvents(gameAddress, "notify");
      expect(warn.mock.calls).toEqual([]);
      expect(log).toHaveBeenCalledWith(`📬 Flushing 1 pending player event(s) for ${gameAddress}`);
      expect(sendCalls).toHaveLength(1);
      expect(sendCalls[0]?.chatId).toBe(77);
      expect(sendCalls[0]?.options?.reply_to_message_id).toBe(301);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  test.each([
    [
      "all sources",
      false,
      false,
      99,
      [
        [77, 301],
        [88, 401],
        [99, 501],
      ],
    ],
    [
      "legacy overlap",
      false,
      false,
      88,
      [
        [77, 301],
        [88, 401],
      ],
    ],
    [
      "live read failure",
      true,
      false,
      99,
      [
        [77, 302],
        [88, 401],
        [99, 501],
      ],
    ],
    [
      "persisted read failure",
      false,
      true,
      99,
      [
        [77, 301],
        [99, 501],
      ],
    ],
  ] as const)(
    "sends one notification per chat with %s",
    async (_label, failLive, failPersisted, legacyChatId, expected) => {
      const gameAddress = baseGameKey.toBase58();
      for (const chatId of [77, 88, 99]) {
        ChatDatabase.getInstance().upsertChatGameSettings(chatId, {
          join_notifications_per_minute: 50,
          join_notifications_external: true,
        });
      }
      const persistedError = new Error("persisted target unavailable");
      botModule.__test_setGameManager({
        updateGameMessageFromData: async () => {},
        getPlayerUsername: async () => "New Player",
        getActiveGameMessages: () => {
          if (failLive) throw new Error("live target unavailable");
          return new Map([[77, { chatId: 77, messageId: 301 }]]);
        },
      } as unknown as ReturnType<typeof botModule.__test_getGameManager>);
      botModule.__test_setGameDatabase({
        getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
        getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
        getGame: () => ({ game_type: "coinflip", chat_id: legacyChatId, message_id: 501 }),
        getGameMessages: () => {
          if (failPersisted) throw persistedError;
          return [
            { chatId: 77, messageId: 302 },
            { chatId: 88, messageId: 401 },
          ];
        },
      } as unknown as ReturnType<typeof botModule.__test_getGameDatabase>);
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        botModule.__test_enqueuePendingPlayerEvent(gameAddress, {
          event: makePlayerEvent(
            new PublicKey("So11111111111111111111111111111111111111112"),
            3,
            12,
          ),
          eventName: "PlayerJoined",
          receivedAt: Date.now(),
        });
        await botModule.__test_flushPendingPlayerEvents(gameAddress, "notify");
        expect(
          sendCalls.map(({ chatId, options }) => [chatId, options.reply_to_message_id]),
        ).toEqual(expected.map(([chatId, messageId]) => [chatId, messageId]));
        expect(
          sendCalls.every(({ text }) => text === "👤 <b>New Player</b> joined the coinflip!"),
        ).toBe(true);
        const warnings = failLive
          ? [[`Game manager not ready when resolving message targets for ${gameAddress}`]]
          : failPersisted
            ? [[`Error getting game messages from DB for ${gameAddress}`, persistedError]]
            : [];
        expect(warn.mock.calls).toEqual(warnings);
        expect(botModule.__test_getPendingPlayerEventsState(gameAddress)).toBeUndefined();
      } finally {
        warn.mockRestore();
      }
    },
  );

  test("drops expired events even when a message becomes available", async () => {
    enableJoinAnnouncementsForTest();
    const gameAddress = baseGameKey.toBase58();
    const expired = new PublicKey("So11111111111111111111111111111111111111112");
    const recent = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    const clock = spyOn(Date, "now").mockReturnValue(1_000_000);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    botModule.__test_setGameManager({
      updateGameMessageFromData: async () => {},
      getPlayerUsername: async (_ctx: unknown, mint: string) =>
        mint === recent.toBase58() ? "Recent" : "Expired",
      getActiveGameMessages: () => new Map([[77, { chatId: 77, messageId: 301 }]]),
    } as unknown as ReturnType<typeof botModule.__test_getGameManager>);
    try {
      for (const [player, age] of [
        [expired, 15_001],
        [recent, 15_000],
      ] as const) {
        botModule.__test_enqueuePendingPlayerEvent(gameAddress, {
          event: makePlayerEvent(player, 3, 12),
          eventName: "PlayerJoined",
          receivedAt: Date.now() - age,
        });
      }
      await botModule.__test_flushPendingPlayerEvents(gameAddress, "notify");
      expect(sendCalls.map(({ text }) => text)).toEqual(["👤 <b>Recent</b> joined the coinflip!"]);
      expect(warn).toHaveBeenCalledWith(
        "⚠️ Dropping stale PlayerJoined event after waiting 15001ms",
      );
      expect(botModule.__test_getPendingPlayerEventsState(gameAddress)).toBeUndefined();
    } finally {
      warn.mockRestore();
      clock.mockRestore();
    }
  });

  test("player join announcements escape display names", async () => {
    const target = { chatId: 77, messageId: 301 };
    const event = makePlayerEvent((await Keypair.generate()).publicKey, 5, 10);

    enableJoinAnnouncementsForTest();

    botModule.__test_setGameDatabase({
      getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
      getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
      getGame: () => ({ game_type: "coinflip", chat_id: 77 }),
    } as any);

    await botModule.__test_processPlayerEvent(event, "PlayerJoined", [target]);

    expect(sendCalls.length).toBe(1);
    expect(sendCalls[0]?.text).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(sendCalls[0]?.options?.parse_mode).toBe("HTML");
  });

  test("player join announcements show game type (coinflip)", async () => {
    const target = { chatId: 77, messageId: 301 };
    const event = makePlayerEvent((await Keypair.generate()).publicKey, 5, 10);

    enableJoinAnnouncementsForTest();

    botModule.__test_setGameManager({
      updateGameMessageFromData: async () => {},
      getPlayerUsername: async () => "TestPlayer",
      getActiveGameMessages: () => {
        const m = new Map();
        m.set(77, { chatId: 77, messageId: 301 });
        return m;
      },
    } as any);

    botModule.__test_setGameDatabase({
      getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
      getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
      getGame: () => ({ game_type: "coinflip", chat_id: 77 }),
      getGameMessages: () => [],
    } as any);

    await botModule.__test_processPlayerEvent(event, "PlayerJoined", [target]);

    expect(sendCalls.length).toBe(1);
    expect(sendCalls[0]?.text).toContain("joined the coinflip!");
  });

  test("player join announcements show game type (giveaway)", async () => {
    const target = { chatId: 77, messageId: 301 };
    const event = makePlayerEvent((await Keypair.generate()).publicKey, 5, 10);

    enableJoinAnnouncementsForTest();
    botModule.__test_setGameManager({
      updateGameMessageFromData: async () => {},
      getPlayerUsername: async () => "TestPlayer",
      getActiveGameMessages: () => {
        const m = new Map();
        m.set(77, { chatId: 77, messageId: 301 });
        return m;
      },
    } as any);

    botModule.__test_setGameDatabase({
      getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
      getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
      getGame: () => ({ game_type: "giveaway", chat_id: 77 }),
      getGameMessages: () => [],
    } as any);

    await botModule.__test_processPlayerEvent(event, "PlayerJoined", [target]);

    expect(sendCalls.length).toBe(1);
    expect(sendCalls[0]?.text).toContain("joined the giveaway!");
  });

  test("join announcements are disabled by default", async () => {
    const target = { chatId: 77, messageId: 301 };
    const event = makePlayerEvent((await Keypair.generate()).publicKey, 5, 10);

    await botModule.__test_processPlayerEvent(event, "PlayerJoined", [target]);

    expect(sendCalls).toHaveLength(0);
  });

  test("player join announcements are sent regardless of ticket count when enabled", async () => {
    const target = { chatId: 77, messageId: 301 };
    const player = (await Keypair.generate()).publicKey;

    enableJoinAnnouncementsForTest();

    botModule.__test_setGameManager({
      updateGameMessageFromData: async () => {},
      getPlayerUsername: async () => "TestPlayer",
      getActiveGameMessages: () => {
        const m = new Map();
        m.set(77, { chatId: 77, messageId: 301 });
        return m;
      },
    } as any);

    botModule.__test_setGameDatabase({
      getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
      getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
      getGame: () => ({ game_type: "coinflip", chat_id: 77 }),
      getGameMessages: () => [],
    } as any);

    await botModule.__test_processPlayerEvent(
      { ...makePlayerEvent(player, 5, 10), ticketsCount: 2 } as any,
      "PlayerJoined",
      [target],
    );

    expect(sendCalls.length).toBe(1);
  });

  test("player event message updates are coalesced per game", async () => {
    const isolatedModule = botModule;

    const target = { chatId: 77, messageId: 301 };
    const player = (await Keypair.generate()).publicKey;

    isolatedModule.__test_setGameMessageUpdateDebounceMs(10);

    const updateCalls: Array<{ gameAddress: string; totalPot?: number }> = [];
    isolatedModule.__test_setGameManager({
      updateGameMessageFromData: async (
        _ctx: any,
        gameAddress: string,
        _status: string,
        _winner?: any,
        totalPot?: number,
      ) => {
        updateCalls.push({ gameAddress, totalPot });
      },
      getPlayerUsername: async () => "TestPlayer",
      getActiveGameMessages: () => {
        const m = new Map();
        m.set(77, { chatId: 77, messageId: 301 });
        return m;
      },
    } as any);

    isolatedModule.__test_setGameDatabase({
      getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
      getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
      getGameMessages: () => [],
    } as any);

    const eventA = { ...makePlayerEvent(player, 5, 10), totalAmount: new BN(1000) };
    const eventB = { ...makePlayerEvent(player, 6, 11), totalAmount: new BN(2000) };
    const eventC = { ...makePlayerEvent(player, 7, 12), totalAmount: new BN(3000) };

    await isolatedModule.__test_processPlayerEvent(eventA as any, "PlayerRefunded", [target]);
    await isolatedModule.__test_processPlayerEvent(eventB as any, "PlayerRefunded", [target]);
    await isolatedModule.__test_processPlayerEvent(eventC as any, "PlayerRefunded", [target]);

    expect(updateCalls.length).toBe(0);

    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(updateCalls.length).toBe(1);
    expect(updateCalls[0]?.gameAddress).toBe(baseGameKey.toBase58());
    expect(updateCalls[0]?.totalPot).toBe(3000);
  });

  test("game message updates retry after Telegram rate limits", async () => {
    const isolatedModule = botModule;

    const target = { chatId: 77, messageId: 301 };
    const player = (await Keypair.generate()).publicKey;

    isolatedModule.__test_setGameMessageUpdateDebounceMs(1);

    let updateAttempts = 0;
    isolatedModule.__test_setGameManager({
      updateGameMessageFromData: async () => {
        updateAttempts += 1;
        if (updateAttempts === 1) {
          const err: any = new Error("Too Many Requests");
          err.error_code = 429;
          err.parameters = { retry_after: 0 };
          throw err;
        }
      },
      getPlayerUsername: async () => "TestPlayer",
      getActiveGameMessages: () => {
        const m = new Map();
        m.set(77, { chatId: 77, messageId: 301 });
        return m;
      },
    } as any);

    isolatedModule.__test_setGameDatabase({
      getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
      getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
      getGameMessages: () => [],
    } as any);

    await isolatedModule.__test_processPlayerEvent(
      { ...makePlayerEvent(player, 5, 10), totalAmount: new BN(1000) } as any,
      "PlayerRefunded",
      [target],
    );

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(updateAttempts).toBeGreaterThanOrEqual(2);
  });

  test("auto-join for game creator is not announced", async () => {
    const target = { chatId: 77, messageId: 301 };
    const creatorKeypair = await Keypair.generate();
    const event = makePlayerEvent(creatorKeypair.publicKey, 5, 10);

    botModule.__test_setGameDatabase({
      getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
      getCreatorInfo: () => ({
        telegramId: "creator-telegram",
        publicKey: creatorKeypair.publicKey.toBase58(),
      }),
    } as any);

    await botModule.__test_processPlayerEvent(event, "PlayerJoined", [target]);

    expect(sendCalls.length).toBe(0);
  });

  test("flushPendingPlayerEvents processes events enqueued mid-flush", async () => {
    const gameAddress = "GAME123";
    const firstPlayer = (await Keypair.generate()).publicKey;
    const secondPlayer = (await Keypair.generate()).publicKey;
    enableJoinAnnouncementsForTest();

    const names = new Map<string, string>([
      [firstPlayer.toBase58(), "First"],
      [secondPlayer.toBase58(), "Second"],
    ]);

    botModule.__test_setGameManager({
      updateGameMessageFromData: async () => {},
      getPlayerUsername: async (_ctx: any, pubkey: string) => names.get(pubkey) ?? "Unknown",
      getActiveGameMessages: () => {
        const m = new Map();
        m.set(77, { chatId: 77, messageId: 301 });
        return m;
      },
    } as any);

    botModule.__test_setGameDatabase({
      getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
      getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
      getGame: () => ({ game_type: "coinflip", chat_id: 77 }),
      getGameMessages: () => [],
    } as any);

    let enqueueTriggered = false;
    (botModule.bot.api as any).sendMessage = async (chatId: number, text: string, options: any) => {
      sendCalls.push({ chatId, text, options });
      if (!enqueueTriggered) {
        enqueueTriggered = true;
        botModule.__test_enqueuePendingPlayerEvent(gameAddress, {
          event: makePlayerEvent(secondPlayer, 6, 20),
          eventName: "PlayerJoined",
          receivedAt: Date.now(),
        });
      }
      return { ok: true, result: { message_id: 1000 + sendCalls.length } } as any;
    };

    botModule.__test_enqueuePendingPlayerEvent(gameAddress, {
      event: makePlayerEvent(firstPlayer, 5, 10),
      eventName: "PlayerJoined",
      receivedAt: Date.now(),
    });

    await botModule.__test_flushPendingPlayerEvents(gameAddress, "notify");

    // New event added during flush should remain queued.
    expect(sendCalls.length).toBe(1);
    expect(botModule.__test_getPendingPlayerEventsState(gameAddress)?.events.length).toBe(1);

    await botModule.__test_flushPendingPlayerEvents(gameAddress, "retry");

    expect(sendCalls.length).toBe(2);
    expect(sendCalls[0]?.text).toContain("First");
    expect(sendCalls[1]?.text).toContain("Second");
    expect(botModule.__test_getPendingPlayerEventsState(gameAddress)).toBeUndefined();
  });

  test("pending events at the exact age limit flush once a target becomes available", async () => {
    const gameAddress = "BOUNDARY_GAME";
    const player = (await Keypair.generate()).publicKey;
    enableJoinAnnouncementsForTest(88);
    const names = new Map<string, string>([[player.toBase58(), "Boundary"]]);

    let targetReady = false;
    let dbRecord: any = null;
    const target = { chatId: 88, messageId: 409 };

    botModule.__test_setGameManager({
      updateGameMessageFromData: async () => {},
      getPlayerUsername: async (_ctx: any, pubkey: string) => names.get(pubkey) ?? "Unknown",
      getActiveGameMessages: () => {
        if (!targetReady) return null;
        const m = new Map();
        m.set(target.chatId, target);
        return m;
      },
    } as any);

    botModule.__test_setGameDatabase({
      getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
      getGame: () => dbRecord,
      getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
      getGameMessages: () => [],
    } as any);

    const clock = spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      botModule.__test_enqueuePendingPlayerEvent(gameAddress, {
        event: makePlayerEvent(player, 7, 30),
        eventName: "PlayerJoined",
        receivedAt: Date.now() - 15_000,
      });

      await botModule.__test_flushPendingPlayerEvents(gameAddress, "notify");
      expect(botModule.__test_getPendingPlayerEventsState(gameAddress)?.events.length).toBe(1);

      targetReady = true;
      dbRecord = { chat_id: target.chatId, message_id: target.messageId };
      await botModule.__test_flushPendingPlayerEvents(gameAddress, "notify");

      expect(sendCalls.length).toBe(1);
      expect(sendCalls[0]?.text).toContain("Boundary");
      expect(botModule.__test_getPendingPlayerEventsState(gameAddress)).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  test("pending events retry on their own once the target becomes available", async () => {
    const gameAddress = "RETRY_TIMER_GAME";
    const player = (await Keypair.generate()).publicKey;
    enableJoinAnnouncementsForTest(89);
    let targetReady = false;
    const target = { chatId: 89, messageId: 410 };

    botModule.__test_setGameManager({
      updateGameMessageFromData: async () => {},
      getPlayerUsername: async () => "Retried",
      getActiveGameMessages: () => (targetReady ? new Map([[target.chatId, target]]) : null),
    } as any);
    botModule.__test_setGameDatabase({
      getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
      getGame: () =>
        targetReady ? { chat_id: target.chatId, message_id: target.messageId } : null,
      getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
      getGameMessages: () => [],
    } as any);

    const timers = stubInstantTimers();
    try {
      botModule.__test_enqueuePendingPlayerEvent(gameAddress, {
        event: makePlayerEvent(player, 8, 31),
        eventName: "PlayerJoined",
        receivedAt: Date.now(),
      });
      await botModule.__test_flushPendingPlayerEvents(gameAddress, "notify");
      expect(botModule.__test_getPendingPlayerEventsState(gameAddress)?.timer).toBeDefined();

      // No one flushes again by hand: the scheduled retry delivers the event.
      targetReady = true;
      for (let i = 0; i < 20 && sendCalls.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    } finally {
      timers.restore();
    }

    expect(sendCalls.map((call) => call.text).join(" ")).toContain("Retried");
    expect(botModule.__test_getPendingPlayerEventsState(gameAddress)).toBeUndefined();
  });

  test("stale pending events are dropped after exceeding max age", async () => {
    const gameAddress = "STALE_GAME";
    const warnings: string[] = [];
    const originalWarn = console.warn;

    try {
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map((item) => String(item)).join(" "));
      };

      botModule.__test_setGameManager({
        updateGameMessageFromData: async () => {},
        getPlayerUsername: async () => "Late", // unused
        getActiveGameMessages: () => null,
      } as any);

      botModule.__test_setGameDatabase({
        getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
        getGame: () => null,
        getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
        getGameMessages: () => [],
      } as any);

      botModule.__test_enqueuePendingPlayerEvent(gameAddress, {
        event: makePlayerEvent((await Keypair.generate()).publicKey, 3, 5),
        eventName: "PlayerJoined",
        receivedAt: Date.now() - 20_000,
      });

      await botModule.__test_flushPendingPlayerEvents(gameAddress, "retry");

      expect(sendCalls.length).toBe(0);
      expect(botModule.__test_getPendingPlayerEventsState(gameAddress)).toBeUndefined();
      expect(warnings.some((msg) => msg.includes("Dropping stale PlayerJoined event"))).toBe(true);
    } finally {
      console.warn = originalWarn;
    }
  });
});
