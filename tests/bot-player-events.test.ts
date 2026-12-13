import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { fake } from "./helpers/fakes";
import type { GameManager } from "../src/utils/game";
import type { PlayerRefundedEvent } from "../src/types";
import BN from "bn.js";
import { Keypair } from "#solana";
import { botModule, callsTo, resetCalls, useBotHarness } from "./helpers/bot-harness";

useBotHarness();

let gameDb: any;
let targets: Map<number, { chatId: number; messageId: number }>;
let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
let updates: string[];
let originalManager: any;

beforeEach(() => {
  resetCalls();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  botModule.__test_clearPendingPlayerEvents();
  botModule.__test_clearPendingGameMessageUpdates();
  botModule.__test_setGameMessageUpdateDebounceMs(0);
  updates = [];
  targets = new Map();
  gameDb = {
    updateGameLastSlotWithTimestamp: mock(() => true),
    recordGameParticipantJoined: mock(() => {}),
    recordGameParticipantUnjoined: mock(() => {}),
    getGameMessages: () => [],
    getGameLastSlotWithTimestamp: () => ({ lastSlot: null, timestamp: null }),
    getCreatorInfo: () => ({ telegramId: null, publicKey: null }),
    getGame: () => ({ game_type: "coinflip", chat_id: 1 }),
  };
  botModule.__test_setGameDatabase(gameDb);
  originalManager = botModule.__test_getGameManager();
  botModule.__test_setGameManager(
    fake<GameManager>({
      getActiveGameMessages: () => targets,
      updateGameMessageFromData: async (_ctx: unknown, address: string) => {
        updates.push(address);
      },
      getPlayerUsername: async () => "@player",
    }),
  );
});

afterEach(() => {
  botModule.__test_clearPendingPlayerEvents();
  botModule.__test_clearPendingGameMessageUpdates();
  botModule.__test_resetGameMessageUpdateDebounceMs();
  botModule.__test_resetGameDatabase();
  botModule.__test_setGameManager(originalManager);
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

const event = async (
  overrides: Partial<PlayerRefundedEvent> = {},
): Promise<PlayerRefundedEvent> => ({
  gameKey: (await Keypair.generate()).publicKey,
  player: (await Keypair.generate()).publicKey,
  totalAmount: new BN(1000),
  ticketsCount: 2,
  ticketIndex: 1,
  lastSlot: new BN(55),
  timestamp: new BN(1_700_000_000),
  ...overrides,
});

describe("player program events", () => {
  test("a join records the participant and refreshes visible game cards", async () => {
    const joined = await event();
    targets.set(-5, { chatId: -5, messageId: 9 });

    await botModule.__test_handlePlayerJoinedProgramEvent(joined);

    const address = joined.gameKey.toString();
    expect(gameDb.updateGameLastSlotWithTimestamp).toHaveBeenCalledWith(
      address,
      "55",
      1_700_000_000,
    );
    expect(gameDb.recordGameParticipantJoined).toHaveBeenCalledWith(
      address,
      joined.player.toString(),
      1,
      2,
    );
    await Bun.sleep(5);
    expect(botModule.__test_getPendingPlayerEventsState(address)).toBeUndefined();
  });

  test("a leave records the moved participant", async () => {
    const moved = (await Keypair.generate()).publicKey;
    const left = await event({ movedParticipant: moved });

    await botModule.__test_handlePlayerRefundedProgramEvent(left);

    expect(gameDb.recordGameParticipantUnjoined).toHaveBeenCalledWith(
      left.gameKey.toString(),
      left.player.toString(),
      1,
      2,
      moved.toString(),
    );
  });

  test("a leave without a moved participant records none", async () => {
    const left = await event();

    await botModule.__test_handlePlayerRefundedProgramEvent(left);

    expect(gameDb.recordGameParticipantUnjoined).toHaveBeenCalledWith(
      left.gameKey.toString(),
      left.player.toString(),
      1,
      2,
      undefined,
    );
    expect(gameDb.recordGameParticipantJoined).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("events for games without a visible card are queued until one appears", async () => {
    const joined = await event();
    const address = joined.gameKey.toString();
    const before = Date.now();

    await botModule.__test_handlePlayerJoinedProgramEvent(joined);
    const queued = botModule.__test_getPendingPlayerEventsState(address);
    expect(queued?.events).toEqual([
      { event: joined, eventName: "PlayerJoined", receivedAt: expect.any(Number) },
    ]);
    expect(queued?.events[0]?.receivedAt).toBeGreaterThanOrEqual(before);
    expect(queued?.events[0]?.receivedAt).toBeLessThanOrEqual(Date.now());

    targets.set(-5, { chatId: -5, messageId: 9 });
    await botModule.__test_handlePlayerJoinedProgramEvent(
      await event({ gameKey: joined.gameKey, lastSlot: new BN(56) }),
    );
    expect(botModule.__test_getPendingPlayerEventsState(address)).toBeUndefined();
  });

  test("each event is logged with the player, the action and the game state", async () => {
    const joined = await event();
    const left = await event();

    await botModule.__test_handlePlayerJoinedProgramEvent(joined);
    await botModule.__test_handlePlayerRefundedProgramEvent(left);

    const state = "(lastSlot: 55, totalPot: 1000, timestamp: 1700000000)";
    expect(logSpy.mock.calls).toEqual([
      [`👤 PlayerJoined event: ${joined.player} joined game ${joined.gameKey} ${state}`],
      [`⌛ Queued PlayerJoined event for ${joined.gameKey} until message target is available`],
      [`👤 PlayerRefunded event: ${left.player} left game ${left.gameKey} ${state}`],
      [`⌛ Queued PlayerRefunded event for ${left.gameKey} until message target is available`],
    ]);
  });

  test("an event older than the recorded game state does not refresh the card", async () => {
    const joined = await event();
    const address = joined.gameKey.toString();
    targets.set(-5, { chatId: -5, messageId: 9 });
    gameDb.getGameLastSlotWithTimestamp = () => ({ lastSlot: "60", timestamp: 1_700_000_001 });

    await botModule.__test_handlePlayerJoinedProgramEvent(joined);

    await Bun.sleep(5);
    expect(logSpy.mock.calls.at(-1)).toEqual([
      `⏭️ Skipping stale PlayerJoined event for ${address} (event 1700000000, recorded 1700000001)`,
    ]);
    expect(updates).toEqual([]);
  });

  test("an event as old as the recorded game state, or with no recorded state, refreshes the card", async () => {
    const same = await event();
    const first = await event();
    targets.set(-5, { chatId: -5, messageId: 9 });

    gameDb.getGameLastSlotWithTimestamp = () => ({ lastSlot: "55", timestamp: 1_700_000_000 });
    await botModule.__test_handlePlayerRefundedProgramEvent(same);
    gameDb.getGameLastSlotWithTimestamp = () => ({ lastSlot: null, timestamp: null });
    await botModule.__test_handlePlayerRefundedProgramEvent(first);

    await Bun.sleep(5);
    expect(updates).toEqual([same.gameKey.toString(), first.gameKey.toString()]);
    const logged: unknown[][] = logSpy.mock.calls;
    expect(logged.filter((call) => String(call[0]).startsWith("⏭️"))).toEqual([]);
  });

  test("a second join announcement in the same chat is held back and noted", async () => {
    const debugSpy = spyOn(console, "debug").mockImplementation(() => {});
    try {
      const chatId = -5_000_000 - Math.trunc(Math.random() * 1_000_000);
      targets.set(chatId, { chatId, messageId: 9 });
      gameDb.getGame = () => ({ game_type: "coinflip", chat_id: chatId });
      botModule.__test_getChatDatabase().upsertChatGameSettings(chatId, {
        join_notifications_per_minute: 1,
      });
      const first = await event();

      await botModule.__test_handlePlayerJoinedProgramEvent(first);
      await botModule.__test_handlePlayerJoinedProgramEvent(
        await event({ gameKey: first.gameKey, lastSlot: new BN(56) }),
      );

      expect(callsTo("sendMessage").map((call) => call.payload.text)).toEqual([
        "👤 <b>@player</b> joined the coinflip!",
      ]);
      expect(debugSpy.mock.calls).toEqual([
        [`Rate limited join notification for chat ${chatId} in game ${first.gameKey}`],
      ]);
    } finally {
      debugSpy.mockRestore();
    }
  });

  test("stale events that do not advance the slot are ignored", async () => {
    gameDb.updateGameLastSlotWithTimestamp.mockImplementation(() => false);

    await botModule.__test_handlePlayerJoinedProgramEvent(await event());

    expect(gameDb.recordGameParticipantJoined).not.toHaveBeenCalled();
  });

  test("failures are logged instead of breaking the listener", async () => {
    gameDb.updateGameLastSlotWithTimestamp.mockImplementation(() => {
      throw new Error("db locked");
    });

    await botModule.__test_handlePlayerRefundedProgramEvent(await event());

    expect(errorSpy.mock.calls[0]?.[0]).toBe("Error processing PlayerRefunded event:");
  });
});
