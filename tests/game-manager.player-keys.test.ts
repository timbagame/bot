import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { PublicKey } from "#solana";
import { GameManager } from "../src/utils/game";
import type { GameDatabase } from "../src/utils/game-database";
import { fake, makeTestGameManager, type FakeMembers } from "./helpers/fakes";

const GAME = new PublicKey("BPFLoader1111111111111111111111111111111111");
const ADDRESS = GAME.toBase58();
const CREATOR = new PublicKey("Vote111111111111111111111111111111111111111");
const PLAYER = new PublicKey("Stake11111111111111111111111111111111111111");

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  GameManager.resetForTest();
  warn = spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  GameManager.resetForTest();
});

type Setup = {
  players?: string[];
  keys?: Record<string, string | null>;
  creatorId?: () => string | null;
  unmatched?: string[];
  db?: FakeMembers<GameDatabase>;
};

// These tests stub private steps of the key check and the cleanup to reach each branch.
// GameManager has no public way to inject those steps, so typed bracket access sets them.

function analyze(account: Record<string, unknown>, options: Setup = {}) {
  const db: FakeMembers<GameDatabase> = {
    getPlayerTelegramId: options.creatorId ?? (() => null),
    getPlayerPublicKey: (id: string) => options.keys?.[id] ?? null,
    ...options.db,
  };
  const gm = makeTestGameManager({ program: { account: { game: {} } }, db });
  gm["getGamePlayers"] = () => options.players ?? [];
  gm["recoverParticipantsFromChain"] = () => ({
    recovered: [],
    unmatchedParticipants: options.unmatched ?? [],
  });
  const info = gm["analyzePlayerKeys"](GAME, account, ADDRESS);
  return { info, warnings: warn.mock.calls.map((call: unknown[]) => call) };
}

describe("player key analysis", () => {
  test("a creator with a key and a mapped player can be cleaned up completely", () => {
    const { info, warnings } = analyze(
      { creator: CREATOR, ticketsCount: 2 },
      {
        players: ["2"],
        keys: { "1": CREATOR.toBase58(), "2": PLAYER.toBase58() },
        creatorId: () => "1",
      },
    );
    expect(info.available).toEqual([
      { pubkey: PLAYER, telegramId: "2", isCreator: false },
      { pubkey: CREATOR, telegramId: "1", isCreator: true },
    ]);
    expect(info.creator).toEqual({ pubkey: CREATOR, telegramId: "1", isCreator: true });
    expect(info.nonCreators).toEqual([{ pubkey: PLAYER, telegramId: "2", isCreator: false }]);
    expect(info.unavailable).toEqual([]);
    expect(info.canCompleteCleanup).toBe(true);
    expect(info).toMatchObject({ total: 2, onChainTickets: 2, dbParticipantCount: 1 });
    expect(warnings).toEqual([]);
  });

  test("a creator without a stored key is added with the account key but blocks a complete cleanup", () => {
    const { info } = analyze(
      { creator: CREATOR.toBase58(), ticketsCount: 1 },
      { creatorId: () => "1" },
    );
    expect(info.available).toEqual([{ pubkey: CREATOR, telegramId: "1", isCreator: true }]);
    expect(info.unavailable).toEqual(["1"]);
    expect(info.canCompleteCleanup).toBe(false);
  });

  test("an unknown creator is unavailable and blocks a complete cleanup", () => {
    const { info, warnings } = analyze(
      { creator: CREATOR, ticketsCount: 3 },
      { players: ["2"], keys: { "2": PLAYER.toBase58() } },
    );
    expect(info.available).toEqual([{ pubkey: PLAYER, telegramId: "2", isCreator: false }]);
    expect(info.creator).toBeUndefined();
    expect(info.unavailable).toEqual([CREATOR.toBase58()]);
    expect(info.canCompleteCleanup).toBe(false);
    expect(info.total).toBe(3);
    expect(warnings).toEqual([
      ["⚠️ Unable to resolve creator Telegram ID for orphaned game " + ADDRESS],
    ]);
  });

  test("a database without the wallet reader leaves the creator unknown", () => {
    const { info, warnings } = analyze(
      { creator: CREATOR },
      { db: { getPlayerTelegramId: undefined } },
    );
    expect(info.unavailable).toEqual([CREATOR.toBase58()]);
    expect(warnings).toEqual([
      ["⚠️ Unable to resolve creator Telegram ID for orphaned game " + ADDRESS],
    ]);
  });

  test("a failed creator lookup is logged with its error", () => {
    const failure = new Error("synthetic lookup failure");
    const { info, warnings } = analyze(
      { creator: CREATOR },
      {
        creatorId: () => {
          throw failure;
        },
      },
    );
    expect(info.unavailable).toEqual([CREATOR.toBase58()]);
    expect(warnings).toEqual([
      ["⚠️ Failed to look up creator Telegram ID for " + ADDRESS + ":", failure],
    ]);
  });

  test("a broken creator key has no creator, and players are not marked as creator", () => {
    const reads: string[] = [];
    const { info, warnings } = analyze(
      { creator: "not a key", ticketsCount: 0 },
      {
        players: ["2"],
        keys: { "2": PLAYER.toBase58() },
        creatorId: () => {
          reads.push("read");
          return "1";
        },
      },
    );
    expect(reads).toEqual([]);
    expect(info.available).toEqual([{ pubkey: PLAYER, telegramId: "2", isCreator: false }]);
    expect(info.unavailable).toEqual([]);
    expect(info.canCompleteCleanup).toBe(false);
    expect(info.total).toBe(1);
    expect(warnings).toEqual([]);
  });

  test("players without a valid key and unmatched wallets are unavailable", () => {
    const { info, warnings } = analyze(
      { creator: CREATOR, participants: ["a", "b", "c", "d"], ticketsCount: 2 },
      {
        players: ["2", "3", "4"],
        keys: { "1": CREATOR.toBase58(), "3": "not a key", "4": "" },
        creatorId: () => "1",
        unmatched: ["walletA", "walletB"],
      },
    );
    expect(info.unavailable).toEqual(["2", "3", "4", "walletA", "walletB"]);
    // Only the stored key that does not parse is reported. A missing or empty key is normal.
    expect(warnings).toEqual([
      ["⚠️ Could not read a valid wallet key for player 3:", expect.any(Error)],
    ]);
    expect(info.unmatchedParticipants).toEqual(["walletA", "walletB"]);
    expect(info.canCompleteCleanup).toBe(false);
    expect(info).toMatchObject({ total: 4, onChainParticipants: 4, onChainTickets: 2 });
  });

  test("a missing ticket count is zero", () => {
    expect(analyze({ creator: CREATOR }, { creatorId: () => "1" }).info.onChainTickets).toBe(0);
  });
});

describe("complete cleanup", () => {
  const cleanup = async (unjoined: number) => {
    const gm = makeTestGameManager({ program: { account: { game: {} } } });
    const unjoinCalls: unknown[][] = [];
    const cancels: unknown[][] = [];
    gm["unjoinPlayers"] = async (...args: unknown[]) => {
      unjoinCalls.push(args);
      return unjoined;
    };
    gm["cancelGameWithCreator"] = async (...args: unknown[]) => {
      cancels.push(args);
      return true;
    };
    const account = { creator: CREATOR };
    const info = fake<ReturnType<GameManager["analyzePlayerKeys"]>>({
      available: ["p1", "p2"],
      creator: { telegramId: "777" },
    });
    const ok = await gm["executeCompleteCleanup"](GAME, account, info, ADDRESS);
    return { ok, unjoinCalls, cancels, account };
  };

  test("cancels with the creator after every player left", async () => {
    const { ok, unjoinCalls, cancels, account } = await cleanup(2);
    expect(ok).toBe(true);
    expect(unjoinCalls).toEqual([[GAME, account, ["p1", "p2"], "777"]]);
    expect(cancels).toEqual([[GAME, account, "777", ADDRESS, "coinflip"]]);
  });

  test("does not cancel while a player is still in the game", async () => {
    const { ok, cancels } = await cleanup(1);
    expect(ok).toBe(false);
    expect(cancels).toEqual([]);
  });
});
