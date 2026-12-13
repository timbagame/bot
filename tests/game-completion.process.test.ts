import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  botModule,
  callsTo,
  resetCalls,
  restoreStubs,
  stub,
  useBotHarness,
  wallet,
} from "./helpers/bot-harness";
import { fake } from "./helpers/fakes";
import type { GameData } from "../src/types";
import type { GameDatabase } from "../src/utils/game-database";
import type { GameManager } from "../src/utils/game";

useBotHarness();

const GAME = "Game111111111111111111111111111111111111111";
const WINNER = "Winner11111111111111111111111111111111111111";
const EARLIER_WINNER = "Earlier1111111111111111111111111111111111111";
const CHAT = -1_007_700;
const MESSAGE = 77;
const STALE_MS = 2 * 60 * 1000;

/** SQLite gives null for an empty column. */
type Row =
  | (Omit<Partial<GameData>, "winner_address" | "token_mint"> & {
      winner_address?: string | null;
      token_mint?: string | null;
    })
  | undefined;

let savedGameDb: GameDatabase;
let savedGameManager: GameManager;
let errorSpy: ReturnType<typeof spyOn>;
let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;

/** A game database whose row changes from `before` to `after` when the game completes. */
const useGameDb = (options: {
  before: Row;
  after?: Row;
  participants?: number;
  messages?: Array<{ chatId: number; messageId: number }>;
}) => {
  let row = options.before;
  const db = {
    getGame: mock(() => row),
    completeGame: mock((_game: string, _winner: string, _completedAt?: number, _pot?: number) => {
      row = options.after;
    }),
    getGameParticipantsCount: mock(() => options.participants ?? 2),
    getGameMessages: mock(() => options.messages ?? [{ chatId: CHAT, messageId: MESSAGE }]),
    recordGameCompletionFinance: mock((_game: string, _finance: unknown) => {}),
  };
  botModule.__test_setGameDatabase(fake<GameDatabase>(db));
  return db;
};

const useGameManager = (options: { winnerName?: () => Promise<string> } = {}) => {
  const manager = {
    getActiveGameMessages: mock(() => undefined),
    updateGameMessageFromData: mock(async (..._args: unknown[]) => {}),
    getPlayerUsername: mock(options.winnerName ?? (async () => "Winner")),
    getPrizeDisplay: mock(async (_game: string, pot: number, _ticker?: string, _mint?: string) => ({
      formattedAmount: String(pot),
      tokenTicker: "TKN",
      usdApproximation: null,
    })),
  };
  botModule.__test_setGameManager(fake<GameManager>(manager));
  return manager;
};

const announcements = () =>
  callsTo("sendMessage").map((call) => ({
    chatId: call.payload.chat_id,
    text: call.payload.text,
    replyTo: call.payload.reply_to_message_id,
  }));

beforeEach(() => {
  resetCalls();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  savedGameDb = botModule.__test_getGameDatabase();
  savedGameManager = botModule.__test_getGameManager();
  stub(wallet, "getBlockchainTime", async () => 123);
  botModule.__test_resetCompletionJobs();
});

afterEach(() => {
  mock.restore();
  restoreStubs();
  botModule.__test_setGameDatabase(savedGameDb);
  botModule.__test_setGameManager(savedGameManager);
  botModule.__test_resetProcessGameCompletionHandler();
  botModule.__test_resetCompletionJobs();
});

describe("completing a game", () => {
  test("the game is stored as completed at the chain time in milliseconds", async () => {
    const db = useGameDb({ before: { status: "active" }, after: { status: "completed" } });
    useGameManager();

    expect(await botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG")).toBe(true);

    expect(db.completeGame.mock.calls).toEqual([[GAME, WINNER, 123_000, 1_000]]);
    expect(logSpy.mock.calls.at(-1)).toEqual([
      `✅ Processed game completion: ${GAME} with prize: 1000`,
    ]);
  });

  test("a game with no message anywhere is completed without a warning", async () => {
    const db = useGameDb({ before: { status: "active" }, after: undefined, messages: [] });
    const manager = useGameManager();

    expect(await botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG")).toBe(true);

    expect(db.completeGame).toHaveBeenCalledTimes(1);
    expect(manager.updateGameMessageFromData).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("a game with no stored row is still announced, without a prize", async () => {
    useGameDb({ before: undefined, after: undefined, participants: 2 });
    const manager = useGameManager();

    expect(await botModule.__test_runProcessGameCompletion(GAME, WINNER)).toBe(true);

    expect(manager.getPrizeDisplay).not.toHaveBeenCalled();
    expect(announcements()).toEqual([
      { chatId: CHAT, text: "🏆 <b>Winner</b> won the game!", replyTo: MESSAGE },
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("a game with no stored row shows the prize without a stored token", async () => {
    useGameDb({ before: undefined, after: undefined });
    const manager = useGameManager();

    await botModule.__test_runProcessGameCompletion(
      GAME,
      WINNER,
      undefined,
      undefined,
      undefined,
      undefined,
      5,
    );

    expect(manager.getPrizeDisplay.mock.calls).toEqual([[GAME, 5, undefined, undefined]]);
    expect(announcements()).toHaveLength(1);
  });

  test("the prize lookup gets the stored token, and a missing mint is undefined", async () => {
    const manager = useGameManager();

    useGameDb({
      before: { status: "active" },
      after: { game_type: "coinflip", token_ticker: "BONK", token_mint: "MintAddress" },
    });
    await botModule.__test_runProcessGameCompletion(GAME, WINNER, 900);
    useGameDb({
      before: { status: "active" },
      after: { game_type: "coinflip", token_ticker: "SOL", token_mint: null },
    });
    await botModule.__test_runProcessGameCompletion(GAME, WINNER, 800);

    expect(manager.getPrizeDisplay.mock.calls).toEqual([
      [GAME, 900, "BONK", "MintAddress"],
      [GAME, 800, "SOL", undefined],
    ]);
    expect(announcements().map((entry) => entry.text)).toEqual([
      "🏆 <b>Winner</b> won the coinflip! Prize: <code>900</code> TKN",
      "🏆 <b>Winner</b> won the coinflip! Prize: <code>800</code> TKN",
    ]);
  });

  test("a zero prize, or a giveaway with no players, shows no prize", async () => {
    const manager = useGameManager();

    useGameDb({ before: { status: "active" }, after: { game_type: "coinflip" } });
    await botModule.__test_runProcessGameCompletion(
      GAME,
      WINNER,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
    );
    useGameDb({
      before: { status: "active" },
      after: { game_type: "giveaway", amount: 500 },
      participants: 0,
    });
    await botModule.__test_runProcessGameCompletion(GAME, WINNER);

    expect(manager.getPrizeDisplay).not.toHaveBeenCalled();
    expect(announcements().map((entry) => entry.text)).toEqual([
      "🏆 <b>Winner</b> won the coinflip!",
      "🏆 <b>Winner</b> won the giveaway!",
    ]);
  });

  test("a game with no message to reply to looks up no winner name", async () => {
    useGameDb({ before: { status: "active" }, after: { status: "completed" }, messages: [] });
    const manager = useGameManager();

    expect(await botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG")).toBe(true);

    expect(manager.getPlayerUsername).not.toHaveBeenCalled();
    expect(announcements()).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("a failed winner announcement is logged and the completion still counts", async () => {
    const failure = new Error("chat member lookup failed");
    useGameDb({ before: { status: "active" }, after: { status: "completed" } });
    useGameManager({
      winnerName: async () => {
        throw failure;
      },
    });

    expect(await botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG")).toBe(true);

    expect(announcements()).toEqual([]);
    expect(errorSpy.mock.calls).toEqual([[`Error announcing winner for game ${GAME}:`, failure]]);
  });
});

describe("a game that is already completed", () => {
  test("a repeat without a signature changes nothing", async () => {
    const db = useGameDb({ before: { status: "completed", winner_address: WINNER } });
    const manager = useGameManager();

    await botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000);

    expect(db.completeGame).not.toHaveBeenCalled();
    expect(manager.updateGameMessageFromData).not.toHaveBeenCalled();
    expect(announcements()).toEqual([]);
    expect(logSpy.mock.calls).toEqual([
      [`Game ${GAME} already completed; skipping duplicate processing`],
    ]);
  });

  test("a late signature updates the message with the stored winner", async () => {
    const manager = useGameManager();

    useGameDb({ before: { status: "completed", winner_address: EARLIER_WINNER } });
    await botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG_A");
    useGameDb({ before: { status: "completed", winner_address: null } });
    await botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG_B");

    expect(
      manager.updateGameMessageFromData.mock.calls.map((call: unknown[]) => call.slice(1)),
    ).toEqual([
      [GAME, "Completed", EARLIER_WINNER, 1_000, "SIG_A"],
      [GAME, "Completed", WINNER, 1_000, "SIG_B"],
    ]);
    expect(announcements()).toEqual([]);
    expect(logSpy.mock.calls.slice(0, 2)).toEqual([
      [`Enriched completed game ${GAME} with its completion signature`],
      [`Game ${GAME} already completed; skipping duplicate processing`],
    ]);
  });
});

describe("completion finance", () => {
  test("the given fees are stored without a network fee lookup", async () => {
    const db = useGameDb({ before: { status: "completed", winner_address: WINNER } });
    useGameManager();
    const getTransaction = mock(async (_signature: string) => ({ meta: { fee: 9_999 } }));
    stub(wallet, "getConnection", () => ({ getTransaction }));

    await botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "10", 5_000, 990);

    expect(db.recordGameCompletionFinance.mock.calls).toEqual([
      [GAME, { feeAmountRaw: "10", signature: "SIG", networkFeeLamports: 5_000 }],
    ]);
    expect(getTransaction).not.toHaveBeenCalled();
  });

  test("a missing network fee is read from the transaction, or left out", async () => {
    const db = useGameDb({ before: { status: "completed", winner_address: WINNER } });
    useGameManager();
    const fees = [7_000, undefined];
    const getTransaction = mock(async (_signature: string) => ({ meta: { fee: fees.shift() } }));
    stub(wallet, "getConnection", () => ({ getTransaction }));

    await botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG_A", "10");
    await botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG_B", "10");

    expect(getTransaction.mock.calls.map((call: unknown[]) => call[0])).toEqual(["SIG_A", "SIG_B"]);
    expect(db.recordGameCompletionFinance.mock.calls).toEqual([
      [GAME, { feeAmountRaw: "10", signature: "SIG_A", networkFeeLamports: 7_000 }],
      [GAME, { feeAmountRaw: "10", signature: "SIG_B", networkFeeLamports: undefined }],
    ]);
    const stored = db.recordGameCompletionFinance.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(stored["networkFeeLamports"]).toBeUndefined();
  });
});

describe("one completion job per game", () => {
  /** Holds each completion until the test lets it finish. */
  const holdCompletions = () => {
    const releases: Array<() => void> = [];
    const handler = mock(() => new Promise<void>((resolve) => releases.push(() => resolve())));
    botModule.__test_setProcessGameCompletionHandler(handler);
    return {
      handler,
      releaseAll: () => {
        for (const release of releases.splice(0)) release();
      },
      releaseFirst: () => releases.shift()?.(),
    };
  };

  test("a repeat while a job runs records finance only and keeps the job", async () => {
    const db = useGameDb({ before: { status: "active" } });
    const held = holdCompletions();
    // The repeat starts at the same time, so only ownership tells the two jobs apart.
    spyOn(Date, "now").mockReturnValue(1_000_000);

    const first = botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "1", 1);
    expect(
      await botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "1", 1),
    ).toBe(false);

    expect(held.handler).toHaveBeenCalledTimes(1);
    expect(db.recordGameCompletionFinance).toHaveBeenCalledTimes(2);
    expect(botModule.__test_isCompletionJobActive(GAME)).toBe(true);
    expect(
      await botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "1", 1),
    ).toBe(false);

    held.releaseAll();
    expect(await first).toBe(true);
    expect(botModule.__test_isCompletionJobActive(GAME)).toBe(false);
  });

  test("the test hooks give back the real completion and forget the jobs", async () => {
    const db = useGameDb({ before: { status: "active" }, after: { status: "completed" } });
    useGameManager();
    const held = holdCompletions();
    const stuck = botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "1", 1);
    expect(botModule.__test_isCompletionJobActive(GAME)).toBe(true);

    botModule.__test_resetCompletionJobs();
    botModule.__test_resetProcessGameCompletionHandler();

    expect(botModule.__test_isCompletionJobActive(GAME)).toBe(false);
    const next = botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "1", 1);
    try {
      await Bun.sleep(0);
      // The held fake got only the first job. A second call means that the reset did nothing.
      expect(held.handler).toHaveBeenCalledTimes(1);
      expect(await next).toBe(true);
      expect(db.completeGame).toHaveBeenCalledTimes(1);
    } finally {
      held.releaseAll();
    }
    await stuck;
  });

  test("a job is active for two minutes, and not after that", async () => {
    useGameDb({ before: { status: "active" } });
    const held = holdCompletions();
    const now = spyOn(Date, "now").mockReturnValue(1_000_000);
    const stuck = botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "1", 1);

    now.mockReturnValue(1_000_000 + STALE_MS);
    expect(botModule.__test_isCompletionJobActive(GAME)).toBe(true);
    now.mockReturnValue(1_000_000 + STALE_MS + 1);
    expect(botModule.__test_isCompletionJobActive(GAME)).toBe(false);

    held.releaseAll();
    await stuck;
  });

  test("a job stuck for over two minutes no longer blocks a new one", async () => {
    useGameDb({ before: { status: "active" } });
    const held = holdCompletions();
    const now = spyOn(Date, "now").mockReturnValue(1_000_000);

    const stuck = botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "1", 1);
    now.mockReturnValue(1_000_000 + STALE_MS + 1);
    const next = botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "1", 1);

    expect(held.handler).toHaveBeenCalledTimes(2);
    held.releaseAll();
    expect(await next).toBe(true);
    await stuck;
  });

  test("a stuck job that ends late leaves the newer job in place", async () => {
    useGameDb({ before: { status: "active" } });
    const held = holdCompletions();
    const now = spyOn(Date, "now").mockReturnValue(1_000_000);

    const stuck = botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "1", 1);
    now.mockReturnValue(1_000_000 + STALE_MS + 1);
    const next = botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "1", 1);
    held.releaseFirst();
    expect(await stuck).toBe(true);

    expect(botModule.__test_isCompletionJobActive(GAME)).toBe(true);
    expect(
      await botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "1", 1),
    ).toBe(false);
    expect(held.handler).toHaveBeenCalledTimes(2);

    held.releaseAll();
    expect(await next).toBe(true);
    expect(botModule.__test_isCompletionJobActive(GAME)).toBe(false);
  });

  test("a repeat does not restart the two-minute limit of the running job", async () => {
    useGameDb({ before: { status: "active" } });
    const held = holdCompletions();
    const now = spyOn(Date, "now").mockReturnValue(1_000_000);

    const stuck = botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "1", 1);
    // A job is stale only after more than two minutes.
    now.mockReturnValue(1_000_000 + STALE_MS);
    expect(
      await botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "1", 1),
    ).toBe(false);
    now.mockReturnValue(1_000_000 + STALE_MS - 30_000);
    expect(
      await botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "1", 1),
    ).toBe(false);
    now.mockReturnValue(1_000_000 + STALE_MS + 1);
    const next = botModule.__test_runProcessGameCompletion(GAME, WINNER, 1_000, "SIG", "1", 1);

    expect(held.handler).toHaveBeenCalledTimes(2);
    held.releaseAll();
    expect(await next).toBe(true);
    await stuck;
  });
});
