import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
  vi,
} from "bun:test";
import BN from "bn.js";
import { Keypair, PublicKey } from "#solana";
import {
  botModule,
  callsTo,
  failApiMethod,
  resetCalls,
  useBotHarness,
} from "./helpers/bot-harness";
import { MAX_TIMER_DELAY_MS } from "../src/utils/retry-delay";
import { GAME_MESSAGE_UPDATE_DEBOUNCE_MS } from "../src/utils/constants";
import type { PlayerJoinedEvent } from "../src/types";
import type { ChatDatabase } from "../src/utils/chat-database";
import type { GameManager } from "../src/utils/game";
import type { GameDatabase } from "../src/utils/game-database";
import { fake, itemAt } from "./helpers/fakes";

useBotHarness();

const CHAT = -7_700;
let gameAddress: string;
let game: Record<string, unknown> | null;
let chatSettings: Record<string, unknown> | null;
let creatorPublicKey: string | null;
let updates: ReturnType<typeof mock<GameManager["updateGameMessageFromData"]>>;
let savedManager: GameManager;
let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
let debugSpy: ReturnType<typeof spyOn>;

const target = { chatId: CHAT, messageId: 42 };

beforeEach(async () => {
  resetCalls();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  debugSpy = spyOn(console, "debug").mockImplementation(() => {});
  gameAddress = (await Keypair.generate()).publicKey.toBase58();
  game = { status: "active", game_type: "coinflip", chat_id: CHAT, amount: 1_000 };
  chatSettings = null;
  creatorPublicKey = null;
  botModule.__test_clearJoinNotificationBuckets();
  botModule.__test_setGameMessageUpdateDebounceMs(1);
  botModule.__test_setGameDatabase(
    fake<GameDatabase>({
      getGame: () => game,
      getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
      getCreatorInfo: () => ({ telegramId: null, publicKey: creatorPublicKey }),
      getGameMessages: () => [],
    }),
  );
  botModule.__test_setChatDatabase(fake<ChatDatabase>({ getChatGameSettings: () => chatSettings }));
  savedManager = botModule.__test_getGameManager();
  updates = mock<GameManager["updateGameMessageFromData"]>(async () => undefined);
  botModule.__test_setGameManager(
    fake<GameManager>({
      updateGameMessageFromData: updates,
      getPlayerUsername: async () => "<Alice>",
      getActiveGameMessages: () => new Map(),
    }),
  );
});

afterEach(() => {
  botModule.__test_clearPendingGameMessageUpdates();
  botModule.__test_clearPendingPlayerEvents();
  botModule.__test_resetGameMessageUpdateDebounceMs();
  botModule.__test_resetGameDatabase();
  botModule.__test_resetChatDatabase();
  botModule.__test_setGameManager(savedManager);
  botModule.__test_clearJoinNotificationBuckets();
  for (const spy of [logSpy, warnSpy, errorSpy, debugSpy]) spy.mockRestore();
});

const joinEvent = async (totalAmount: unknown = new BN(2_500)) =>
  fake<PlayerJoinedEvent>({
    gameKey: new PublicKey(gameAddress),
    player: (await Keypair.generate()).publicKey,
    totalAmount,
    ticketsCount: 1,
    ticketIndex: 0,
    lastSlot: new BN(1),
    timestamp: new BN(1),
  });

const settle = () => Bun.sleep(15);

describe("debounced game message updates", () => {
  test.each([
    [1.5, 1_500],
    [2_147_483.648, 2_147_483_648],
  ] as const)(
    "does not rerender before the full %p second Telegram cooldown",
    async (retryAfter, delayMs) => {
      const event = { ...(await joinEvent()), totalAmount: new BN(2_500) };
      const latest = { ...event, totalAmount: new BN(4_500) };
      const failure = Object.assign(new Error("Too Many Requests"), {
        error_code: 429,
        parameters: { retry_after: retryAfter },
      });
      vi.useFakeTimers();
      const flush = async () => {
        for (let step = 0; step < 8; step += 1) await Promise.resolve();
      };
      try {
        updates.mockRejectedValueOnce(failure);
        await botModule.__test_processPlayerEvent(event, "PlayerRefunded", [target]);
        vi.advanceTimersByTime(1);
        await flush();
        expect(updates).toHaveBeenCalledTimes(1);

        await botModule.__test_processPlayerEvent(latest, "PlayerRefunded", [target]);
        vi.advanceTimersByTime(delayMs - 1);
        await flush();
        expect(updates).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(1);
        await flush();

        expect(updates).toHaveBeenCalledTimes(2);
        expect(updates.mock.calls[1]?.slice(1)).toEqual([gameAddress, "Active", undefined, 4_500]);
      } finally {
        botModule.__test_clearPendingGameMessageUpdates();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  test("a debounce of exactly the largest timer delay renders after one timer", async () => {
    botModule.__test_setGameMessageUpdateDebounceMs(MAX_TIMER_DELAY_MS);
    vi.useFakeTimers();
    try {
      await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerRefunded", [target]);
      expect(updates).not.toHaveBeenCalled();

      // Run only the timer that is pending now. A second, chained timer would not run.
      vi.runOnlyPendingTimers();
      for (let step = 0; step < 8; step += 1) await Promise.resolve();

      expect(updates).toHaveBeenCalledTimes(1);
    } finally {
      botModule.__test_clearPendingGameMessageUpdates();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  test("an active game refreshes with the latest pot", async () => {
    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerRefunded", [target]);
    await settle();

    expect(updates).toHaveBeenCalledTimes(1);
    expect(itemAt(updates.mock.calls, 0).slice(1)).toEqual([
      gameAddress,
      "Active",
      undefined,
      2_500,
    ]);
  });

  test("a game without a stored row refreshes as active", async () => {
    game = null;

    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerRefunded", [target]);
    await settle();

    expect(itemAt(updates.mock.calls, 0).slice(1)).toEqual([
      gameAddress,
      "Active",
      undefined,
      2_500,
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("a game completed meanwhile is rendered as completed with its winner", async () => {
    game = { status: "Completed", winner_address: "WinnerKey", total_amount: 9_000 };

    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerRefunded", [target]);
    await settle();

    expect(itemAt(updates.mock.calls, 0).slice(1)).toEqual([
      gameAddress,
      "Completed",
      "WinnerKey",
      2_500,
    ]);
  });

  test("completed games without a known pot fall back to the stored total, then the amount", async () => {
    const unknownPot = { toString: () => "n/a" };

    game = { status: "active", winner_address: "WinnerKey", total_amount: 9_000 };
    await botModule.__test_processPlayerEvent(await joinEvent(unknownPot), "PlayerRefunded", [
      target,
    ]);
    await settle();

    game = { status: "completed", amount: 3_000 };
    await botModule.__test_processPlayerEvent(await joinEvent(unknownPot), "PlayerRefunded", [
      target,
    ]);
    await settle();

    expect(updates.mock.calls.map((call) => [call[2], call[3], call[4]])).toEqual([
      ["Completed", "WinnerKey", 9_000],
      ["Completed", undefined, 3_000],
    ]);
  });

  test("nothing is rendered when the game manager goes away before the debounce fires", async () => {
    botModule.__test_setGameMessageUpdateDebounceMs(10);
    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerRefunded", [target]);
    botModule.__test_setGameManager(undefined as any);
    await Bun.sleep(25);

    expect(updates).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("the debounce hook rejects negative or non-finite values", () => {
    expect(() => botModule.__test_setGameMessageUpdateDebounceMs(-1)).toThrow(
      "Debounce ms must be a finite non-negative number",
    );
    expect(() => botModule.__test_setGameMessageUpdateDebounceMs(Number.NaN)).toThrow();
    expect(() => botModule.__test_setGameMessageUpdateDebounceMs(0)).not.toThrow();
  });
});

describe("game message update timing", () => {
  const flush = async () => {
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
  };
  const unknownPot = { toString: () => "n/a" };
  const event = (pot: unknown) => joinEvent(pot);
  const refund = async (pot: unknown) =>
    botModule.__test_processPlayerEvent(await event(pot), "PlayerRefunded", [target]);
  const pots = () => updates.mock.calls.map((call) => call[4]);
  /** Makes the next render wait until the returned function is called. */
  const holdNextRender = () => {
    let finish = () => {};
    updates.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          finish = () => resolve(undefined);
        }),
    );
    return () => finish();
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    botModule.__test_clearPendingGameMessageUpdates();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  test("an update waits for the full default debounce", async () => {
    botModule.__test_resetGameMessageUpdateDebounceMs();

    await refund(new BN(2_500));
    vi.advanceTimersByTime(GAME_MESSAGE_UPDATE_DEBOUNCE_MS - 1);
    await flush();
    expect(updates).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    await flush();
    expect(pots()).toEqual([2_500]);
  });

  test("a pot that is not a number keeps the last known pot", async () => {
    await refund(new BN(2_500));
    await refund(unknownPot);
    vi.advanceTimersByTime(1);
    await flush();

    expect(pots()).toEqual([2_500]);
  });

  test("an event during a render renders again with its pot after the render ends", async () => {
    const finish = holdNextRender();
    await refund(new BN(2_500));
    vi.advanceTimersByTime(1);
    await flush();

    await refund(new BN(4_500));
    vi.advanceTimersByTime(10);
    await flush();
    expect(pots()).toEqual([2_500]);

    finish();
    await flush();
    vi.advanceTimersByTime(1);
    await flush();
    expect(pots()).toEqual([2_500, 4_500]);
  });

  test("a cancel during a render drops the update that waits for it", async () => {
    const finish = holdNextRender();
    await refund(new BN(2_500));
    vi.advanceTimersByTime(1);
    await flush();
    await refund(new BN(4_500));

    botModule.__test_clearPendingGameMessageUpdates();
    finish();
    await flush();
    vi.advanceTimersByTime(10);
    await flush();

    expect(pots()).toEqual([2_500]);
  });

  test("an update started after a cancel stays cancellable when the old render ends", async () => {
    botModule.__test_setGameMessageUpdateDebounceMs(10);
    const finish = holdNextRender();
    await refund(new BN(2_500));
    vi.advanceTimersByTime(10);
    await flush();

    botModule.__test_clearPendingGameMessageUpdates();
    await refund(new BN(4_500));
    finish();
    await flush();
    botModule.__test_clearPendingGameMessageUpdates();
    vi.advanceTimersByTime(20);
    await flush();

    expect(pots()).toEqual([2_500]);
  });

  test("a finished update forgets its pot", async () => {
    await refund(new BN(2_500));
    vi.advanceTimersByTime(1);
    await flush();
    await refund(unknownPot);
    vi.advanceTimersByTime(1);
    await flush();

    expect(pots()).toEqual([2_500, undefined]);
  });

  test("a cancelled update forgets its pot and its timer", async () => {
    botModule.__test_setGameMessageUpdateDebounceMs(10);
    await refund(new BN(2_500));
    botModule.__test_clearPendingGameMessageUpdates();
    vi.advanceTimersByTime(5);
    await refund(unknownPot);
    vi.advanceTimersByTime(20);
    await flush();

    expect(pots()).toEqual([undefined]);
  });

  test("a rate limit without a cooldown is not retried", async () => {
    updates.mockRejectedValueOnce(
      Object.assign(new Error("Too Many Requests"), { error_code: 429 }),
    );
    await refund(new BN(2_500));
    vi.advanceTimersByTime(1);
    await flush();
    vi.advanceTimersByTime(100);
    await flush();

    expect(updates).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      `Error updating game message for ${gameAddress}:`,
    ]);
  });

  test("an error that is not a rate limit is not retried, even with a cooldown", async () => {
    updates.mockRejectedValueOnce(
      Object.assign(new Error("Bad Request: chat not found"), {
        error_code: 400,
        parameters: { retry_after: 0.01 },
      }),
    );
    await refund(new BN(2_500));
    vi.advanceTimersByTime(1);
    await flush();
    vi.advanceTimersByTime(100);
    await flush();

    expect(updates).toHaveBeenCalledTimes(1);
  });
});

describe("processPlayerEvent guards", () => {
  test("events are dropped while the game manager is not ready", async () => {
    botModule.__test_setGameManager(undefined as any);

    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [target]);

    expect(warnSpy.mock.calls[0]?.[0]).toBe(
      `Game manager not ready to process PlayerJoined event for ${gameAddress}`,
    );
  });

  test("events without message targets are dropped", async () => {
    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", []);

    expect(warnSpy).toHaveBeenCalledWith("No message targets for PlayerJoined event");
    await settle();
    expect(updates).not.toHaveBeenCalled();
  });
});

describe("join announcements", () => {
  const announcements = () =>
    callsTo("sendMessage").filter((call) => String(call.payload.text).includes("joined"));

  test("announcements are off unless the chat enables them", async () => {
    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [target]);
    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [
      { chatId: CHAT - 1, messageId: 7 },
    ]);
    expect(announcements()).toHaveLength(0);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("a chat allows its per-minute number of announcements, then again a minute later", async () => {
    chatSettings = { join_notifications_per_minute: 2 };
    const join = async () =>
      botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [target]);
    const start = Date.now();
    try {
      setSystemTime(start);
      await join();
      await join();
      await join();
      expect(announcements()).toHaveLength(2);

      setSystemTime(start + 60_000);
      await join();
      expect(announcements()).toHaveLength(3);
    } finally {
      setSystemTime();
    }
  });

  test("the origin chat gets an escaped announcement replying to the game card", async () => {
    chatSettings = { join_notifications_per_minute: 5 };
    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [target]);

    expect(announcements()[0]?.payload).toEqual({
      chat_id: CHAT,
      text: "👤 <b>&lt;Alice&gt;</b> joined the coinflip!",
      parse_mode: "HTML",
      reply_to_message_id: 42,
      link_preview_options: { is_disabled: true },
    });
  });

  test("a refund is not announced", async () => {
    chatSettings = { join_notifications_per_minute: 5 };
    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerRefunded", [target]);
    expect(announcements()).toHaveLength(0);
  });

  test("another player's join is announced when the creator is known", async () => {
    chatSettings = { join_notifications_per_minute: 5 };
    creatorPublicKey = (await Keypair.generate()).publicKey.toBase58();

    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [target]);

    expect(announcements()).toHaveLength(1);
  });

  test("a game without stored rows is announced as a game where chats opt in", async () => {
    chatSettings = { join_notifications_per_minute: 5, join_notifications_external: true };
    botModule.__test_setGameDatabase(
      fake<GameDatabase>({
        getGame: () => null,
        getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
        getCreatorInfo: () => null,
        getGameMessages: () => [],
      }),
    );

    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [target]);

    expect(announcements().map((call) => call.payload.text)).toEqual([
      "👤 <b>&lt;Alice&gt;</b> joined the game!",
    ]);
  });

  test("the creator's own join is not announced", async () => {
    chatSettings = { join_notifications_per_minute: 5 };
    const event = await joinEvent();
    creatorPublicKey = event.player.toBase58();

    await botModule.__test_processPlayerEvent(event, "PlayerJoined", [target]);

    expect(announcements()).toHaveLength(0);
  });

  test("announcements stop once a chat's per-minute limit is reached", async () => {
    chatSettings = { join_notifications_per_minute: 1 };

    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [target]);
    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [target]);

    expect(announcements()).toHaveLength(1);
    expect(botModule.__test_getJoinNotificationBucket(CHAT)?.count).toBe(1);
  });

  test("a failed announcement is logged", async () => {
    chatSettings = { join_notifications_per_minute: 5 };
    failApiMethod("sendMessage", "Bad Request: message to reply not found");

    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [target]);

    expect(errorSpy).toHaveBeenCalledWith(
      "Error sending reply to game message:",
      expect.anything(),
    );
  });
});

describe("join announcement edge cases", () => {
  const announcements = () =>
    callsTo("sendMessage").filter((call) => String(call.payload.text).includes("joined"));

  beforeEach(() => {
    chatSettings = { join_notifications_per_minute: 5 };
  });

  test("other chats showing the game are only told when they opt in", async () => {
    const other = { chatId: CHAT - 1, messageId: 7 };

    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [other]);
    expect(announcements()).toHaveLength(0);

    chatSettings = { join_notifications_per_minute: 5, join_notifications_external: true };
    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [other]);
    expect(announcements().map((call) => call.payload.chat_id)).toEqual([CHAT - 1]);
  });

  test("events older than the recorded slot time are skipped", async () => {
    botModule.__test_setGameDatabase(
      fake<GameDatabase>({
        getGame: () => game,
        getGameLastSlotWithTimestamp: () => ({ lastSlot: "9", timestamp: 100 }),
        getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
      }),
    );

    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [target]);
    await settle();

    expect(updates).not.toHaveBeenCalled();
    expect(announcements()).toHaveLength(0);
  });

  test("an event from the same time as the recorded one is still processed", async () => {
    botModule.__test_setGameDatabase(
      fake<GameDatabase>({
        getGame: () => game,
        getGameLastSlotWithTimestamp: () => ({ lastSlot: "1", timestamp: 1 }),
        getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
      }),
    );

    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [target]);
    await settle();

    expect(updates).toHaveBeenCalledTimes(1);
    expect(announcements()).toHaveLength(1);
  });

  test("a failing name lookup only skips the announcement", async () => {
    botModule.__test_setGameManager(
      fake<GameManager>({
        updateGameMessageFromData: updates,
        getPlayerUsername: async () => {
          throw new Error("rpc down");
        },
      }),
    );

    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [target]);
    await settle();

    expect(errorSpy.mock.calls[0]?.[0]).toBe(
      `Error announcing player join for game ${gameAddress}:`,
    );
    expect(updates).toHaveBeenCalledTimes(1);
  });

  test("a failing creator lookup is logged", async () => {
    botModule.__test_setGameDatabase(
      fake<GameDatabase>({
        getGame: () => game,
        getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
        getCreatorInfo: () => {
          throw new Error("db locked");
        },
      }),
    );

    await botModule.__test_processPlayerEvent(await joinEvent(), "PlayerJoined", [target]);

    expect(errorSpy.mock.calls[0]?.[0]).toBe(
      `Error processing PlayerJoined for game ${gameAddress}:`,
    );
  });
});

describe("pending player event flushing", () => {
  test("a notify with targets still missing keeps the events and retries later", async () => {
    const event = await joinEvent();
    botModule.__test_enqueuePendingPlayerEvent(gameAddress, {
      event,
      eventName: "PlayerJoined",
      receivedAt: Date.now(),
    });

    await botModule.__test_flushPendingPlayerEvents(gameAddress, "notify");

    expect(warnSpy).toHaveBeenCalledWith(
      `⚠️ Message targets still unavailable for ${gameAddress}; will retry pending events`,
    );
    const state = botModule.__test_getPendingPlayerEventsState(gameAddress);
    expect(state?.events).toHaveLength(1);
    expect(state?.timer).toBeDefined();

    // The retries that follow keep the events without a new warning.
    warnSpy.mockClear();
    await botModule.__test_flushPendingPlayerEvents(gameAddress, "retry");
    expect(warnSpy).not.toHaveBeenCalled();
    expect(botModule.__test_getPendingPlayerEventsState(gameAddress)?.events).toHaveLength(1);
  });

  test("a queued event schedules a retry, and a notify replaces that retry", async () => {
    const lookups = mock(() => []);
    botModule.__test_setGameDatabase(
      fake<GameDatabase>({
        getGame: () => game,
        getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
        getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
        getGameMessages: lookups,
      }),
    );
    vi.useFakeTimers();
    try {
      botModule.__test_enqueuePendingPlayerEvent(gameAddress, {
        event: await joinEvent(),
        eventName: "PlayerJoined",
        receivedAt: Date.now(),
      });
      expect(botModule.__test_getPendingPlayerEventsState(gameAddress)?.timer).toBeDefined();

      await botModule.__test_flushPendingPlayerEvents(gameAddress, "notify");
      vi.advanceTimersByTime(1_000);
      for (let step = 0; step < 8; step += 1) await Promise.resolve();

      // One lookup for the notify and one for the single retry.
      expect(lookups).toHaveBeenCalledTimes(2);
    } finally {
      botModule.__test_clearPendingPlayerEvents();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
    expect(botModule.__test_getPendingPlayerEventsState(gameAddress)).toBeUndefined();
  });

  test("flushing a game with nothing pending does nothing", async () => {
    await botModule.__test_flushPendingPlayerEvents("NothingPending", "retry");
    expect(botModule.__test_getPendingPlayerEventsState("NothingPending")).toBeUndefined();
  });
});
