import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Keypair, PublicKey } from "#solana";
import { GameManager } from "../src/utils/game";
import { fake, makeTestGameManager } from "./helpers/fakes";

type Module = typeof import("../src/utils/game");
type GameRow = { game_address: string; message_id: number | null; chat_id: number | null };
type MessageRow = { chatId: number; messageId: number };

let errorSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  GameManager.resetForTest();
  errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  errorSpy.mockRestore();
  GameManager.resetForTest();
});

const reloadDb = (games: GameRow[], messages: Record<string, MessageRow[]> = {}) => ({
  getAllGames: () => games,
  getGameMessages: (address: string) => messages[address] ?? [],
});

/** Runs `body` with a fresh game module that prints its debug trace, and returns the trace. */
const withDebugModule = async (
  key: string,
  body: (module: Module) => Promise<void>,
): Promise<string[]> => {
  const previousDebug = process.env["TIMBA_DEBUG"];
  const debug = spyOn(console, "debug").mockImplementation(() => undefined);
  try {
    process.env["TIMBA_DEBUG"] = "true";
    const module: Module = await import(`../src/utils/game?${key}`);
    try {
      await body(module);
    } finally {
      module.GameManager.resetForTest();
    }
    return debug.mock.calls.map((args) => args.map(String).join(" "));
  } finally {
    if (previousDebug === undefined) delete process.env["TIMBA_DEBUG"];
    else process.env["TIMBA_DEBUG"] = previousDebug;
    debug.mockRestore();
  }
};

const debugManager = (
  module: Module,
  db: Record<string, unknown>,
  wallet: Record<string, unknown> = {},
) => {
  type Args = Parameters<typeof module.GameManager.getInstance>;
  return module.GameManager.getInstance(fake<Args[0]>(), fake<Args[1]>(wallet), fake<Args[2]>(db));
};

describe("reloadGameMessages", () => {
  test("a legacy row keeps its message as a media card", async () => {
    const gm = makeTestGameManager({
      db: reloadDb([{ game_address: "A", message_id: 10, chat_id: 100 }]),
    });

    await gm.reloadGameMessages();

    expect([...(gm.getActiveGameMessages("A")?.values() ?? [])]).toEqual([
      { messageId: 10, chatId: 100, usesVideo: true },
    ]);
  });

  test.each([
    ["no message", null, null],
    ["a message without a chat", 10, null],
    ["a chat without a message", null, 100],
  ])("a game with %s is not tracked", async (_name, messageId, chatId) => {
    const gm = makeTestGameManager({
      db: reloadDb([{ game_address: "A", message_id: messageId, chat_id: chatId }]),
    });

    await gm.reloadGameMessages();

    expect(gm.getActiveGameMessages("A")).toBeUndefined();
  });

  test("the debug trace counts the reloaded messages", async () => {
    const trace = await withDebugModule("reload-debug-trace", async (module) => {
      const gm = debugManager(
        module,
        reloadDb(
          [
            { game_address: "A", message_id: null, chat_id: null },
            { game_address: "B", message_id: 10, chat_id: 100 },
            { game_address: "C", message_id: null, chat_id: null },
          ],
          {
            C: [
              { chatId: 1, messageId: 2 },
              { chatId: 3, messageId: 4 },
            ],
          },
        ),
      );

      await gm.reloadGameMessages();
    });

    expect(trace).toContain("Reloaded 3 game messages for 3 games");
  });
});

describe("scanBlockchainForOrphanedGames", () => {
  test("the debug trace counts only the cancelled games", async () => {
    const trace = await withDebugModule("scan-debug-trace", async (module) => {
      const gm = debugManager(module, {});
      gm["findOrphanedGames"] = async () => [
        { address: "A", account: {} },
        { address: "B", account: {} },
        { address: "C", account: {} },
      ];
      const results = [true, false, true];
      gm["cancelOrphanedGame"] = async () => results.shift() ?? false;

      await gm.scanBlockchainForOrphanedGames();
    });

    expect(trace).toContain("🏁 Blockchain scan completed. Cancelled 2/3 orphaned games");
  });
});

describe("unjoinPlayers", () => {
  const GAME = "BPFLoader9999999999999999999999999999999999";
  const CREATOR = new PublicKey("BPFLoader1111111111111111111111111111111111");
  const PLAYER = new PublicKey("BPFLoader2111111111111111111111111111111111");

  test("the debug trace says whether a creator or a player was unjoined", async () => {
    const trace = await withDebugModule("unjoin-debug-trace", async (module) => {
      const gm = debugManager(
        module,
        { getGame: () => null },
        { getKeyPair: async () => Keypair.generate() },
      );
      gm["unjoinPlayerFromGame"] = async () => undefined;

      await gm["unjoinPlayers"](new PublicKey(GAME), {}, [
        { pubkey: CREATOR, telegramId: "1", isCreator: true },
        { pubkey: PLAYER, telegramId: "2", isCreator: false },
      ]);
    });

    expect(trace).toContain(`➡️ Unjoined creator ${CREATOR.toBase58()}`);
    expect(trace).toContain(`➡️ Unjoined player ${PLAYER.toBase58()}`);
  });
});
