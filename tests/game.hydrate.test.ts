import { afterEach, beforeEach, describe, expect, mock, spyOn, test, vi } from "bun:test";
import { GameManager } from "../src/utils/game";
import { DEFAULT_TOKEN_TICKER } from "../src/utils/constants";
import type { GameData } from "../src/types";
import { fake } from "./helpers/fakes";

const GAME = "BPFLoader1111111111111111111111111111111111";
const CREATOR = "11111111111111111111111111111112";
const MINT = "So11111111111111111111111111111111111111112";

let warnSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  GameManager.resetForTest();
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
  GameManager.resetForTest();
});

function makeManager(options: {
  account?: any;
  db?: Record<string, unknown>;
  wallet?: Record<string, unknown>;
}) {
  const now = Math.floor(Date.now() / 1000);
  const account =
    options.account === undefined
      ? {
          tokenMint: MINT,
          creator: CREATOR,
          createdAt: now,
          timeout: 3600,
          ticketAmount: 250,
          maxTickets: 4,
          minTickets: 2,
          gameType: { coinflip: {} },
        }
      : options.account;
  const gm = GameManager.getInstance(
    { account: { game: { fetch: async () => account } } } as any,
    { getTokenMetadata: async () => ({ symbol: "SOL" }), ...options.wallet } as any,
    options.db as any,
  );
  (gm as any).fetchGameAccountForRecovery = async () => account;
  return { gm, account, now };
}

describe("hydrateGameDataFromChain fallbacks", () => {
  test("accepts a string token mint, tolerates metadata failure and string creators", async () => {
    const saved: any[][] = [];
    const { gm, now } = makeManager({
      wallet: {
        getTokenMetadata: async () => {
          throw new Error("metadata offline");
        },
      },
      db: { saveGame: (...args: any[]) => saved.push(args) },
    });

    const result = await gm.ensureGameDataFromChain(GAME);

    expect(result).toMatchObject({
      game_address: GAME,
      creator_telegram_id: CREATOR,
      token_mint: MINT,
      amount: 250,
      game_type: "coinflip",
      status: "active",
      max_players: 4,
      min_players: 2,
      timeout_seconds: 3600,
      created_at: now * 1000,
      expires_at: (now + 3600) * 1000,
    });
    // Falls back to the default ticker because the metadata lookup failed.
    expect(result!.token_ticker).not.toBe("SOL");
    expect(saved).toHaveLength(1);
    expect(saved[0]![0]).toBe(GAME);
    expect(saved[0]![1]).toBe(CREATOR);
    expect(saved[0]![4]).toBe(MINT);
  });

  test("stringifies a missing creator and still hydrates", async () => {
    const { gm } = makeManager({
      account: { tokenMint: MINT, creator: undefined, ticketAmount: 5 },
      db: {},
    });

    const result = await gm.ensureGameDataFromChain(GAME);

    expect(result!.creator_telegram_id).toBe("unknown");
    expect(result!.amount).toBe(5);
    expect(result!.timeout_seconds).toBeUndefined();
    expect(result!.expires_at).toBeUndefined();
  });

  test("warns but continues when persisting the creator mapping fails", async () => {
    const failure = new Error("mapping write failed");
    const { gm } = makeManager({
      db: {
        savePlayerMapping: () => {
          throw failure;
        },
      },
    });

    const result = await gm.ensureGameDataFromChain(GAME);

    expect(result!.creator_telegram_id).toBe(CREATOR);
    expect(warnSpy).toHaveBeenCalledWith(
      `Failed to persist creator mapping for hydrated game ${GAME}:`,
      failure,
    );
  });

  test("warns but returns the hydrated data when saving the game fails", async () => {
    const failure = new Error("db readonly");
    const { gm } = makeManager({
      db: {
        saveGame: () => {
          throw failure;
        },
      },
    });

    const result = await gm.ensureGameDataFromChain(GAME);

    expect(result!.game_address).toBe(GAME);
    expect(warnSpy).toHaveBeenCalledWith(`Failed to hydrate game ${GAME} into local DB:`, failure);
  });

  test("prefers the stored row but falls back to hydrated data when reading it back throws", async () => {
    let reads = 0;
    const { gm } = makeManager({
      db: {
        getGame: () => {
          reads += 1;
          if (reads === 1) return null;
          throw new Error("read failed");
        },
        saveGame: () => {},
      },
    });

    const result = await gm.ensureGameDataFromChain(GAME);

    expect(reads).toBe(2);
    expect(result!.game_address).toBe(GAME);
    expect(result!.status).toBe("active");
  });

  test("returns the stored row after hydration when one exists", async () => {
    const stored = { game_address: GAME, status: "active", marker: "stored" };
    let reads = 0;
    const { gm } = makeManager({
      db: {
        getGame: () => {
          reads += 1;
          return reads === 1 ? null : stored;
        },
        saveGame: () => {},
      },
    });

    expect(await gm.ensureGameDataFromChain(GAME)).toBe(stored as any);
  });

  test("returns null when the token mint cannot be resolved", async () => {
    const { gm } = makeManager({ account: { tokenMint: 42, creator: CREATOR }, db: {} });
    expect(await gm.ensureGameDataFromChain(GAME)).toBeNull();
  });

  test("returns null when the game account no longer exists", async () => {
    const { gm } = makeManager({ account: null, db: {} });
    expect(await gm.ensureGameDataFromChain(GAME)).toBeNull();
  });

  test("returns null for an expired account", async () => {
    const now = Math.floor(Date.now() / 1000);
    const { gm } = makeManager({
      account: { tokenMint: MINT, creator: CREATOR, createdAt: now - 7200, timeout: 60 },
      db: {},
    });
    expect(await gm.ensureGameDataFromChain(GAME)).toBeNull();
  });

  test("stores the chain timing when the account has a start time and a timeout", async () => {
    const timings: unknown[][] = [];
    const { gm, now } = makeManager({
      db: {
        saveGame: () => {},
        setGameChainTiming: (...args: unknown[]) => timings.push(args),
      },
    });

    await gm.ensureGameDataFromChain(GAME);

    expect(timings).toEqual([[GAME, now * 1000, (now + 3600) * 1000]]);
  });

  test("skips the chain timing quietly when the database cannot store it", async () => {
    const saved: unknown[][] = [];
    const { gm } = makeManager({ db: { saveGame: (...args: unknown[]) => saved.push(args) } });

    const result = await gm.ensureGameDataFromChain(GAME);

    expect(result?.game_address).toBe(GAME);
    expect(saved).toHaveLength(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test.each([
    ["no start time", { createdAt: 0, timeout: 3600 }],
    ["no timeout", { createdAt: 1_700_000_000, timeout: 0 }],
  ])("does not store chain timing for an account with %s", async (_label, timing) => {
    const timings: unknown[][] = [];
    const { gm } = makeManager({
      account: { tokenMint: MINT, creator: CREATOR, ticketAmount: 250, ...timing },
      db: {
        saveGame: () => {},
        setGameChainTiming: (...args: unknown[]) => timings.push(args),
      },
    });

    await gm.ensureGameDataFromChain(GAME);

    expect(timings).toEqual([]);
  });
});

describe("hydrateGameDataFromChain inputs", () => {
  const account = (overrides: Record<string, unknown> = {}) => ({
    tokenMint: MINT,
    creator: CREATOR,
    createdAt: Math.floor(Date.now() / 1000),
    timeout: 3600,
    ticketAmount: 250,
    gameType: { coinflip: {} },
    ...overrides,
  });

  test("a stored game is returned without a chain read or a save", async () => {
    const stored = fake<GameData>({ game_address: GAME, status: "active" });
    const saveGame = vi.fn();
    const { gm } = makeManager({ db: { getGame: () => stored, saveGame } });
    const fetchSpy = mock<GameManager["fetchGameAccountForRecovery"]>(async () => null);
    gm["fetchGameAccountForRecovery"] = fetchSpy;

    expect(await gm.ensureGameDataFromChain(GAME)).toBe(stored);
    expect(saveGame).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("allowing an expired game skips the stored row and keeps the expired account", async () => {
    const stored = fake<GameData>({ game_address: GAME, status: "active" });
    const saveGame = vi.fn();
    const { gm } = makeManager({
      account: account({ createdAt: 1_000, timeout: 60 }),
      db: { getGame: () => stored, saveGame },
    });

    expect(await gm["hydrateGameDataFromChain"](GAME, { allowExpired: true })).toBe(stored);
    expect(saveGame).toHaveBeenCalledTimes(1);
    expect(saveGame.mock.calls[0]?.slice(9, 11)).toEqual([60, 1_060_000]);
  });

  test.each([
    ["a start time that is not finite", { createdAt: Number.POSITIVE_INFINITY }],
    ["a zero start time", { createdAt: 0 }],
    ["a timeout that is not finite", { timeout: Number.POSITIVE_INFINITY }],
    ["a zero timeout", { timeout: 0, createdAt: 1_000 }],
  ])("%s gives a game without chain timing", async (_name, timing) => {
    const nowMs = 1_700_000_000_000;
    const nowSpy = spyOn(Date, "now").mockReturnValue(nowMs);
    try {
      const { gm } = makeManager({ account: account(timing), db: {} });

      const result = await gm.ensureGameDataFromChain(GAME);

      expect(result).toMatchObject({ created_at: nowMs, game_address: GAME });
      expect(result?.timeout_seconds).toBeUndefined();
      expect(result?.expires_at).toBeUndefined();
    } finally {
      nowSpy.mockRestore();
    }
  });

  test.each([
    ["a symbol", { symbol: "TIMBA" }, "TIMBA"],
    ["no symbol", { decimals: 6 }, DEFAULT_TOKEN_TICKER],
    ["no metadata", null, DEFAULT_TOKEN_TICKER],
  ])("metadata with %s gives the ticker %s", async (_name, metadata, ticker) => {
    const { gm } = makeManager({ db: {}, wallet: { getTokenMetadata: async () => metadata } });

    expect((await gm.ensureGameDataFromChain(GAME))?.token_ticker).toBe(ticker);
  });

  test("a creator key object and a known creator give the creator's Telegram ID", async () => {
    const savePlayerMapping = vi.fn();
    const getPlayerTelegramId = vi.fn((_key: string) => "777");
    const { gm } = makeManager({
      account: account({ creator: { toBase58: () => "CreatorKey" } }),
      db: { savePlayerMapping, getPlayerTelegramId },
    });

    expect((await gm.ensureGameDataFromChain(GAME))?.creator_telegram_id).toBe("777");
    expect(getPlayerTelegramId).toHaveBeenCalledWith("CreatorKey");
    expect(savePlayerMapping).toHaveBeenCalledWith("CreatorKey", "777");
  });

  test("an empty Telegram ID saves no creator mapping and stores an unknown creator", async () => {
    const savePlayerMapping = vi.fn();
    const saveGame = vi.fn();
    const { gm } = makeManager({
      db: { savePlayerMapping, saveGame, getPlayerTelegramId: () => "" },
    });

    expect((await gm.ensureGameDataFromChain(GAME))?.creator_telegram_id).toBe("unknown");
    expect(savePlayerMapping).not.toHaveBeenCalled();
    expect(saveGame.mock.calls[0]?.[1]).toBe("unknown");
  });

  test("a game without a creator saves no creator mapping", async () => {
    const savePlayerMapping = vi.fn();
    const saveGame = vi.fn();
    const { gm } = makeManager({
      account: account({ creator: undefined }),
      db: { savePlayerMapping, saveGame },
    });

    await gm.ensureGameDataFromChain(GAME);

    expect(savePlayerMapping).not.toHaveBeenCalled();
    expect(saveGame.mock.calls[0]?.[1]).toBe("unknown");
  });

  test.each([
    ["a negative amount", -5, 0],
    ["an amount that is not finite", Number.POSITIVE_INFINITY, 0],
    ["a positive amount", 7, 7],
  ])("%s is stored as %d", async (_name, ticketAmount, expected) => {
    const { gm } = makeManager({ account: account({ ticketAmount }), db: {} });

    expect((await gm.ensureGameDataFromChain(GAME))?.amount).toBe(expected);
  });

  test("a database that cannot save games hydrates without a warning", async () => {
    const { gm } = makeManager({ db: {} });

    expect((await gm.ensureGameDataFromChain(GAME))?.game_address).toBe(GAME);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe("getPendingGameCreationMessages", () => {
  test("returns an empty list when the database cannot list game messages", () => {
    const { gm } = makeManager({ db: {} });
    expect((gm as any).getPendingGameCreationMessages(GAME)).toEqual([]);
  });

  test("returns an empty list when the database answers with a non-array", () => {
    const { gm } = makeManager({ db: { getGameMessages: () => null } });
    expect((gm as any).getPendingGameCreationMessages(GAME)).toEqual([]);
  });

  test("returns the stored messages", () => {
    const messages = [{ chatId: 1, messageId: 2 }];
    const { gm } = makeManager({ db: { getGameMessages: () => messages } });
    expect((gm as any).getPendingGameCreationMessages(GAME)).toBe(messages);
  });
});
