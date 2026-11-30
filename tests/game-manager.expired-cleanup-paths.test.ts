import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { PublicKey } from "#solana";
import { GameManager } from "../src/utils/game";
import type { GameDatabase } from "../src/utils/game-database";
import { fake, makeTestGameManager, type FakeMembers } from "./helpers/fakes";

const GAME = new PublicKey("BPFLoader1111111111111111111111111111111111");
const ADDRESS = GAME.toBase58();
const CREATOR = new PublicKey("Vote111111111111111111111111111111111111111");

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  GameManager.resetForTest();
  warn = spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  GameManager.resetForTest();
});

// These tests stub private steps of the expired-game cleanup to reach each branch.
// GameManager has no public way to inject those steps, so typed bracket access sets them.
const manager = (db: FakeMembers<GameDatabase> = {}) =>
  makeTestGameManager({ program: { account: { game: {} } }, db });

describe("display amount and game type", () => {
  test.each([
    ["a giveaway prize", { giveaway: {} }, 7, 3, 7],
    ["a giveaway without a prize total", { giveaway: {} }, 0, 3, 3],
    ["a giveaway with a negative total", { giveaway: {} }, -1, 3, 3],
    ["a giveaway with a broken total", { giveaway: {} }, "x", 3, 3],
    ["a coinflip ticket", { coinflip: {} }, 7, 3, 3],
    ["a broken ticket amount", { coinflip: {} }, 7, "x", 0],
  ])("%s", (_name, gameType, totalAmount, ticketAmount, expected) => {
    expect(manager()["getDisplayAmountFromAccount"]({ gameType, totalAmount, ticketAmount })).toBe(
      expected,
    );
  });

  test.each([
    ["a missing account", undefined, "game"],
    ["a text game type", { gameType: "coinflip" }, "game"],
    ["an empty game type", { gameType: {} }, "unknown"],
    ["an unnamed game type", { gameType: { "": {} } }, "game"],
    ["a named game type", { gameType: { giveaway: {} } }, "giveaway"],
  ])("the game type of %s", (_name, account, expected) => {
    expect(manager()["getGameType"](account)).toBe(expected);
  });
});

describe("expired giveaway timing", () => {
  const giveaway = async (account: Record<string, unknown>, bufferElapsed: boolean) => {
    const gm = manager();
    const cancels: unknown[][] = [];
    gm.cancelGameWithPlayerKeys = async (...args: unknown[]) => {
      cancels.push(args);
      return { success: true };
    };
    gm["isGameExpiredWithBuffer"] = () => bufferElapsed;
    const handled = await gm["handleExpiredGiveaway"](
      GAME,
      { gameType: { giveaway: {} }, ...account },
      ADDRESS,
    );
    return { handled, cancels };
  };

  test.each([
    ["no tickets", { ticketsCount: 0, minTickets: 2 }],
    ["fewer tickets than the minimum", { ticketsCount: 1, minTickets: 2 }],
    ["no ticket count", { minTickets: 2 }],
  ])("%s closes before the oracle buffer", async (_name, account) => {
    expect(await giveaway(account, false)).toEqual({
      handled: true,
      cancels: [[GAME, "giveaway"]],
    });
  });

  test.each([
    ["exactly the minimum", { ticketsCount: 2, minTickets: 2 }],
    ["a negative count without a minimum", { ticketsCount: -1, minTickets: 0 }],
    ["tickets without a minimum", { ticketsCount: 1 }],
  ])("%s waits for the oracle buffer", async (_name, account) => {
    expect(await giveaway(account, false)).toEqual({ handled: false, cancels: [] });
    expect(await giveaway(account, true)).toEqual({
      handled: true,
      cancels: [[GAME, "giveaway"]],
    });
  });
});

describe("expired coinflip checks", () => {
  type Keys = FakeMembers<ReturnType<GameManager["analyzePlayerKeys"]>>;
  const coinflip = async (
    keys: Keys,
    account: Record<string, unknown> = {},
    db: FakeMembers<GameDatabase> = {},
  ) => {
    const removed: unknown[][] = [];
    const gm = manager({
      getGameParticipants: () => [],
      removeGameParticipant: (...args: unknown[]) => removed.push(args),
      ...db,
    });
    const cancels: unknown[][] = [];
    const cleanups: string[] = [];
    gm["reconcilePendingParticipants"] = async () => undefined;
    gm["analyzePlayerKeys"] = () =>
      fake<ReturnType<GameManager["analyzePlayerKeys"]>>({ available: [], total: 0, ...keys });
    gm["cancelGameWithCreator"] = async (...args: unknown[]) => {
      cancels.push(args.slice(2));
      return true;
    };
    gm["executeCompleteCleanup"] = async () => {
      cleanups.push("complete");
      return true;
    };
    gm["executePartialCleanup"] = async () => {
      cleanups.push("partial");
      return true;
    };
    const handled = await gm["handleExpiredCoinflip"](
      GAME,
      { ticketsCount: 2, creator: CREATOR.toBase58(), ...account },
      ADDRESS,
    );
    return {
      handled,
      cancels,
      cleanups,
      removed,
      warnings: warn.mock.calls.map((call: unknown[]) => call[0]),
    };
  };

  test("matching counts give no warning and use the cleanup the keys allow", async () => {
    const full = await coinflip(
      {
        onChainTickets: 2,
        onChainParticipants: 2,
        dbParticipantCount: 2,
        canCompleteCleanup: true,
      },
      {},
    );
    expect(full.cleanups).toEqual(["complete"]);
    expect(full.warnings).toEqual([]);
    const partial = await coinflip(
      { unmatchedParticipants: [] },
      { participants: ["a", "b"] },
      {
        getGameParticipants: () => ["1", "2"],
      },
    );
    expect(partial.cleanups).toEqual(["partial"]);
    expect(partial.warnings).toEqual([]);
  });

  test("the analyzed participant count wins over the account list", async () => {
    const result = await coinflip(
      { onChainTickets: 3, onChainParticipants: 3, dbParticipantCount: 3 },
      { participants: ["a"] },
    );
    expect(result.warnings).toEqual([]);
  });

  test("each count mismatch and unmapped participant is reported", async () => {
    const result = await coinflip(
      {
        onChainTickets: 3,
        onChainParticipants: 2,
        dbParticipantCount: 1,
        unmatchedParticipants: ["x"],
      },
      {},
    );
    expect(result.warnings).toEqual([
      `⚠️ Participant mismatch for ${ADDRESS}: on-chain tickets 3, participant list length 2`,
      `⚠️ Database mismatch for ${ADDRESS}: on-chain tickets 3, local participants 1`,
      `⚠️ Unable to map 1 participant(s) for ${ADDRESS}`,
    ]);
  });

  const emptyGame = (db: FakeMembers<GameDatabase>, keys: Keys = {}) =>
    coinflip({ onChainTickets: 0, onChainParticipants: 0, dbParticipantCount: 0, ...keys }, {}, db);

  test("an empty game without stale rows cancels with the analyzed creator", async () => {
    const result = await emptyGame(
      { getCreatorInfo: () => ({ telegramId: "other" }) },
      { creator: { telegramId: "42" } },
    );
    expect(result.cancels).toEqual([["42", ADDRESS, "coinflip"]]);
    expect(result.removed).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  test("an empty game removes each stale local participant before the cancel", async () => {
    const result = await emptyGame({
      getGameParticipants: () => ["1", "2"],
      getCreatorTelegramId: () => "42",
    });
    expect(result.removed).toEqual([
      [ADDRESS, "1"],
      [ADDRESS, "2"],
    ]);
    expect(result.cancels).toEqual([["42", ADDRESS, "coinflip"]]);
  });

  test.each([
    ["the creator lookup", { getCreatorTelegramId: () => "41" }, "41"],
    [
      "the creator wallet",
      { getPlayerTelegramId: (key: string) => (key === CREATOR.toBase58() ? "43" : null) },
      "43",
    ],
    ["the stored creator row", { getCreatorInfo: () => ({ telegramId: "44" }) }, "44"],
    [
      "the first source that has an ID",
      { getCreatorTelegramId: () => "41", getCreatorInfo: () => ({ telegramId: "44" }) },
      "41",
    ],
  ] as Array<[string, Record<string, unknown>, string]>)(
    "an empty game finds the creator from %s",
    async (_name, db, expected) => {
      const result = await emptyGame(db);
      expect(result.cancels).toEqual([[expected, ADDRESS, "coinflip"]]);
    },
  );

  test.each([
    ["no creator source", {}],
    ["a missing creator row", { getCreatorInfo: () => null }],
    ["a creator row without an ID", { getCreatorInfo: () => ({ telegramId: null }) }],
    ["a creator row with an empty ID", { getCreatorInfo: () => ({ telegramId: "" }) }],
  ] as Array<[string, Record<string, unknown>]>)(
    "an empty game with %s is not cancelled",
    async (_name, db) => {
      const result = await emptyGame(db);
      expect(result.handled).toBe(false);
      expect(result.cancels).toEqual([]);
      expect(result.warnings).toEqual([
        `⚠️ Cannot cancel ${ADDRESS}: creator Telegram ID is missing from local data`,
      ]);
    },
  );

  test("an empty game with a broken creator key uses the stored creator row", async () => {
    const reads: string[] = [];
    const result = await coinflip(
      { onChainTickets: 0, onChainParticipants: 0, dbParticipantCount: 0 },
      { creator: "not a key" },
      {
        getPlayerTelegramId: (key: string) => reads.push(key),
        getCreatorInfo: () => ({ telegramId: "44" }),
      },
    );
    expect(reads).toEqual([]);
    expect(result.cancels).toEqual([["44", ADDRESS, "coinflip"]]);
  });
});
