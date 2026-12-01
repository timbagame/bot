import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { PublicKey } from "#solana";
import { GameManager } from "../src/utils/game";
import { makeTestGameManager, type GameManagerFakes } from "./helpers/fakes";

const GAME = new PublicKey("BPFLoader1111111111111111111111111111111111");
const GAME_ADDRESS = GAME.toBase58();
const P1 = "BPFLoader2111111111111111111111111111111111";
const P2 = "SysvarRent111111111111111111111111111111111";
const P3 = "Vote111111111111111111111111111111111111111";
const P4 = "Stake11111111111111111111111111111111111111";
const PLAYER = new PublicKey(P1);

let warnSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  GameManager.resetForTest();
  warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warnSpy.mockRestore();
  GameManager.resetForTest();
});

const withChain = (account: unknown, db: GameManagerFakes["db"] = {}) =>
  makeTestGameManager({
    program: { account: { game: { fetchNullable: async () => account } } },
    db,
  });

describe("isPlayerInGame", () => {
  test("a database without a player lookup still reads the chain, quietly", async () => {
    const gm = withChain({ participants: [P1] });

    expect(await gm["isPlayerInGame"](GAME, PLAYER)).toBe(true);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("a player without a Telegram ID is not looked up in the local records", async () => {
    const isGameParticipant = mock(() => true);
    const gm = withChain(
      { participants: [] },
      { getPlayerTelegramId: () => null, isGameParticipant },
    );

    expect(await gm["isPlayerInGame"](GAME, PLAYER)).toBe(false);
    expect(isGameParticipant).not.toHaveBeenCalled();
  });

  test("the participant list fallback needs the player's own Telegram ID", async () => {
    const gm = withChain(
      { participants: [] },
      { getPlayerTelegramId: () => "5", getGameParticipants: () => ["6"] },
    );

    expect(await gm["isPlayerInGame"](GAME, PLAYER)).toBe(false);
  });

  test.each([
    ["a missing account", null],
    ["an account without a participant list", {}],
  ])("%s means not joined, without a warning", async (_name, account) => {
    const gm = withChain(account);

    expect(await gm["isPlayerInGame"](GAME, PLAYER)).toBe(false);
    expect(
      await gm["isPlayerInGame"](GAME, PLAYER, undefined, { throwOnChainReadError: true }),
    ).toBe(false);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("a program without fetchNullable reads the account with fetch", async () => {
    const gm = makeTestGameManager({
      program: { account: { game: { fetch: async () => ({ participants: [P1] }) } } },
    });

    expect(await gm["isPlayerInGame"](GAME, PLAYER)).toBe(true);
  });
});

describe("isConfirmedParticipant", () => {
  test("a failed local lookup answers false and logs a warning", () => {
    const error = new Error("database locked");
    const gm = makeTestGameManager({
      db: {
        isGameParticipant: () => {
          throw error;
        },
      },
    });

    expect(gm["isConfirmedParticipant"](GAME_ADDRESS, 7n)).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      `⚠️ Failed to check local participant records for ${GAME_ADDRESS}:`,
      error,
    );
  });
});

describe("reconcilePendingParticipants", () => {
  test("a join signature in either field confirms a join that closed the game", async () => {
    const saveGameParticipant = mock(
      (_game: string, _id: string, _key: string, _record: unknown) => undefined,
    );
    const gm = withChain(null, {
      getPendingParticipants: () => [
        // No key and no key lookup: skipped.
        { telegram_id: "1", join_signature: "sig-1" },
        { telegramId: "2", publicKey: P2, joinSignature: "sig-2" },
        { telegram_id: "3", public_key: P3, join_signature: "sig-3" },
      ],
      getPlayerTelegramId: () => null,
      saveGameParticipant,
    });

    await gm["reconcilePendingParticipants"](GAME);

    expect(saveGameParticipant.mock.calls.map((call) => [call[1], call[2], call[3]])).toEqual([
      [
        "2",
        P2,
        { status: "confirmed", joinSignature: "sig-2", lastVerifiedAt: expect.any(Number) },
      ],
      [
        "3",
        P3,
        { status: "confirmed", joinSignature: "sig-3", lastVerifiedAt: expect.any(Number) },
      ],
    ]);
  });

  test("only an unverified participant older than five minutes is removed", async () => {
    const now = 1_700_000_000_000;
    const nowSpy = spyOn(Date, "now").mockReturnValue(now);
    try {
      const removeGameParticipant = mock((_game: string, _id: string) => undefined);
      const gm = withChain(
        { participants: [P1] },
        {
          getPendingParticipants: () => [
            { telegram_id: "1", public_key: P1, joined_at: now - 400_000 },
            { telegram_id: "2", public_key: P2, joined_at: now - 300_000 },
            { telegram_id: "3", public_key: P3, joined_at: now - 301_000 },
          ],
          getPlayerTelegramId: () => null,
          saveGameParticipant: () => undefined,
          removeGameParticipant,
        },
      );

      await gm["reconcilePendingParticipants"](GAME);

      expect(removeGameParticipant.mock.calls).toEqual([[GAME_ADDRESS, "3"]]);
      expect(warnSpy).toHaveBeenCalledWith(
        `⚠️ Removing stale pending participant 3 from ${GAME_ADDRESS}; no on-chain record after 301s`,
      );
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("recoverParticipantsFromChain", () => {
  const recover = (db: GameManagerFakes["db"], participants: unknown[], known: string[] = []) => {
    const gm = makeTestGameManager({ db });
    const knownIds = new Set(known);
    const result = gm["recoverParticipantsFromChain"](GAME, { participants }, knownIds);
    return { result, knownIds };
  };

  test("matches every unknown key once and saves it as confirmed", () => {
    const saveGameParticipant = mock(
      (_game: string, _id: string, _key: string, _record: unknown) => undefined,
    );
    const { result, knownIds } = recover(
      {
        getPlayerPublicKey: (id: string) => (id === "k" ? P1 : null),
        getAllPlayerMappings: () => [
          null,
          { telegram_id: "x", public_key: P4 },
          { telegramId: "a", publicKey: P2 },
          { telegram_id: "b", public_key: P3 },
        ],
        saveGameParticipant,
      },
      ["not a key", P1, P2, P3],
      ["k"],
    );

    expect(result).toEqual({
      recovered: [
        { telegramId: "a", publicKey: P2 },
        { telegramId: "b", publicKey: P3 },
      ],
      unmatchedParticipants: [],
    });
    expect(saveGameParticipant).toHaveBeenCalledWith(GAME_ADDRESS, "a", P2, {
      status: "confirmed",
      joinSignature: null,
      lastVerifiedAt: expect.any(Number),
    });
    expect([...knownIds]).toEqual(["k", "a", "b"]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("a database without saveGameParticipant still marks the player known", () => {
    const { result, knownIds } = recover(
      {
        getPlayerPublicKey: () => null,
        getAllPlayerMappings: () => [{ telegram_id: "a", public_key: P2 }],
      },
      [P2],
    );

    expect(result.recovered).toEqual([{ telegramId: "a", publicKey: P2 }]);
    expect([...knownIds]).toEqual(["a"]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("names how many keys are still unmatched", () => {
    const { result } = recover(
      {
        getPlayerPublicKey: () => null,
        getAllPlayerMappings: () => [{ telegram_id: "a", public_key: P2 }],
        saveGameParticipant: () => undefined,
      },
      [P2, P3],
    );

    expect(result.unmatchedParticipants).toEqual([P3]);
    expect(warnSpy.mock.calls).toEqual([[`⚠️ Unable to map 1 participant(s) for ${GAME_ADDRESS}`]]);
  });

  test("says so when no key could be matched", () => {
    const { result } = recover({ getPlayerPublicKey: () => null, getAllPlayerMappings: () => [] }, [
      P2,
    ]);

    expect(result).toEqual({ recovered: [], unmatchedParticipants: [P2] });
    expect(warnSpy.mock.calls).toEqual([
      [`⚠️ Unable to match any on-chain participants for ${GAME_ADDRESS}`],
    ]);
  });

  test.each([
    ["no participant list", undefined],
    ["an empty participant list", []],
  ])("%s recovers nothing", (_name, participants) => {
    const gm = makeTestGameManager({ db: { getAllPlayerMappings: () => [] } });
    expect(gm["recoverParticipantsFromChain"](GAME, { participants }, new Set())).toEqual({
      recovered: [],
      unmatchedParticipants: [],
    });
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
