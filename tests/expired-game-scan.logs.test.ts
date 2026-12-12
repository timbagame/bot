import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Keypair, type PublicKey } from "#solana";
import { createExpiredGameScanner, type ExpiredGameScanDeps } from "../src/bot/expired-game-scan";
import type { GameData } from "../src/types";
import { DEFAULT_NULL_ADDRESS } from "../src/utils/constants";
import { fake } from "./helpers/fakes";

const address = async () => (await Keypair.generate()).publicKey.toBase58();
const game = (gameAddress: string | null) => fake<GameData>({ game_address: gameAddress });
const expiredAccount = { ticketsCount: 1, maxTickets: 2 };

type Deps = ExpiredGameScanDeps & { pages: string[][]; orphans: string[] };

/** One page of stored games. The account reads and the cancellation come from `overrides`. */
const depsFor = (games: GameData[], overrides: Partial<ExpiredGameScanDeps> = {}): Deps => {
  const pages: string[][] = [];
  const orphans: string[] = [];
  return {
    pages,
    orphans,
    getGamesExpiringBefore: (_cutoff, _limit, exclude) => {
      pages.push([...exclude]);
      return pages.length === 1 ? games : [];
    },
    gameAccounts: () => ({
      fetch: async () => expiredAccount,
      fetchMultiple: async (keys: PublicKey[]) => keys.map(() => expiredAccount),
    }),
    getBlockchainTime: async () => 1_000,
    isExpired: () => true,
    handleExpiredGame: async () => true,
    completeGame: () => undefined,
    updateGameMessage: async () => undefined,
    cleanupOrphanedGame: async (gameAddress) => {
      orphans.push(gameAddress);
    },
    lookaheadMs: 60_000,
    now: () => 5_000,
    batchSize: games.length,
    ...overrides,
  };
};

let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

describe("the operator log of the expired-game scan", () => {
  test("names each expired game, its tickets and the result of its cancellation", async () => {
    const [done, pending] = [await address(), await address()];
    const deps = depsFor([game(done), game(pending)], {
      handleExpiredGame: async (gamePda) => gamePda.toBase58() === done,
    });

    await createExpiredGameScanner(deps).scan();

    expect(logSpy.mock.calls).toEqual([
      [`Processing expired game ${done} (1/2)`],
      [`✅ Successfully processed expired game ${done}`],
      [`Processing expired game ${pending} (1/2)`],
      [`ℹ️ No cancellation yet for expired game ${pending}; will retry`],
    ]);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("names each stored game that it skips, and does not exclude a game without an address", async () => {
    const deps = depsFor([game(null), game(DEFAULT_NULL_ADDRESS), game("not-a-key")]);

    await createExpiredGameScanner(deps).scan();

    expect(logSpy.mock.calls).toEqual([
      ["🗑️ Skipping game with null address"],
      [`🗑️ Skipping placeholder game address ${DEFAULT_NULL_ADDRESS}`],
      ["🗑️ Skipping game with invalid address format: not-a-key"],
    ]);
    expect(deps.orphans).toEqual([DEFAULT_NULL_ADDRESS]);
    // The second page excludes only the games that have an address.
    expect(deps.pages).toEqual([[], [DEFAULT_NULL_ADDRESS, "not-a-key"]]);
  });

  test("warns when the batch read fails and then reads each game alone", async () => {
    const target = await address();
    const failure = new Error("batch read failed");
    const singleReads: string[] = [];
    const deps = depsFor([game(target)], {
      gameAccounts: () => ({
        fetch: async (key: PublicKey) => {
          singleReads.push(key.toBase58());
          return expiredAccount;
        },
        fetchMultiple: async () => {
          throw failure;
        },
      }),
    });

    await createExpiredGameScanner(deps).scan();

    expect(warnSpy.mock.calls).toEqual([
      ["Batch expired-game lookup failed; checking games individually:", failure],
    ]);
    expect(singleReads).toEqual([target]);
  });

  test("a client without a batch read gives no warning", async () => {
    const target = await address();
    const singleReads: string[] = [];
    const deps = depsFor([game(target)], {
      gameAccounts: () => ({
        fetch: async (key: PublicKey) => {
          singleReads.push(key.toBase58());
          return expiredAccount;
        },
      }),
    });

    await createExpiredGameScanner(deps).scan();

    expect(singleReads).toEqual([target]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("reports a game whose cancellation fails and goes on with the next game", async () => {
    const [broken, healthy] = [await address(), await address()];
    const failure = new Error("rpc down");
    const completed: string[] = [];
    const deps = depsFor([game(broken), game(healthy)], {
      handleExpiredGame: async (gamePda) => {
        if (gamePda.toBase58() === broken) throw failure;
        return true;
      },
      completeGame: (gameAddress) => {
        completed.push(gameAddress);
      },
    });

    await createExpiredGameScanner(deps).scan();

    expect(errorSpy.mock.calls).toEqual([[`Error processing game ${broken}:`, failure]]);
    expect(completed).toEqual([healthy]);
    expect(deps.orphans).toEqual([]);
  });
});
