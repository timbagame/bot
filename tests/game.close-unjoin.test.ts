import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { type Keypair, PublicKey } from "#solana";
import type { GameCancellationResult } from "../src/types";
import { GameManager } from "../src/utils/game";
import { fake, makeTestGameManager, type GameManagerFakes } from "./helpers/fakes";

const GAME = new PublicKey("BPFLoader1111111111111111111111111111111111");
const GAME_ADDRESS = GAME.toBase58();
const PLAYER = new PublicKey("BPFLoader2111111111111111111111111111111111");
const CREATOR = new PublicKey("SysvarRent111111111111111111111111111111111");
const ADMIN = new PublicKey("Vote111111111111111111111111111111111111111");
const OTHER = "Stake11111111111111111111111111111111111111";

let errorSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  GameManager.resetForTest();
  errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  errorSpy.mockRestore();
  warnSpy.mockRestore();
  GameManager.resetForTest();
});

const keypair = (publicKey: PublicKey) => fake<Keypair>({ publicKey });

/** Replaces the transaction steps with fakes and records what each one gets. */
const withTransactions = (
  gm: GameManager,
  send: (...args: unknown[]) => Promise<string> = async () => "tx1",
) => {
  const sendInstructions = mock(send);
  const confirm = mock(
    async (
      _tx: string,
      _game: PublicKey,
      _label: string,
      _payer: PublicKey,
      resend: () => Promise<string>,
    ) => {
      await resend();
      return "tx2";
    },
  );
  gm["sendInstructionsWithFallback"] = sendInstructions;
  gm["confirmTransactionWithRecovery"] = confirm;
  return { sendInstructions, confirm };
};

const instructionProgram = (method: string) => ({
  methods: { [method]: () => ({ accounts: () => ({ instruction: async () => "IX" }) }) },
});

describe("closeGameWithCreatorAuthority", () => {
  const creatorKp = keypair(CREATOR);
  const build = () => {
    const getKeyPair = mock(async (_id: bigint) => creatorKp);
    const gm = makeTestGameManager({
      program: instructionProgram("closeGame"),
      wallet: { getKeyPair },
    });
    gm["buildCloseGameAccounts"] = async () => ({});
    return { gm, getKeyPair };
  };
  const close = (gm: GameManager, prefixes: { failurePrefix?: string } = {}) =>
    gm["closeGameWithCreatorAuthority"]({
      gamePda: GAME,
      gameAccount: {},
      creatorTelegramId: "77",
      gameType: "coinflip",
      ...prefixes,
    });

  test("sends the close with the creator key, then confirms it with a resend", async () => {
    const { gm, getKeyPair } = build();
    const { sendInstructions, confirm } = withTransactions(gm);

    expect(await close(gm)).toEqual({ success: true, tx: "tx2" });
    expect(getKeyPair).toHaveBeenCalledWith(77n);
    expect(sendInstructions.mock.calls).toEqual([
      [["IX"], [creatorKp], "coinflip close transaction", { skipConfirmation: true }],
      [["IX"], [creatorKp], "coinflip close transaction"],
    ]);
    expect(confirm.mock.calls[0]?.slice(0, 4)).toEqual(["tx1", GAME, "Game close", CREATOR]);
  });

  test.each([
    ["the default failure text", {}, `❌ Failed to close coinflip game ${GAME_ADDRESS}:`],
    [
      "a failure prefix",
      { failurePrefix: "Cleanup failed for" },
      `Cleanup failed for ${GAME_ADDRESS}:`,
    ],
  ])("a failed send logs %s and the operation", async (_name, prefixes, text) => {
    const { gm } = build();
    const error = new Error("boom");
    withTransactions(gm, async () => {
      throw error;
    });

    const result = await close(gm, prefixes);

    expect(result.success).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(text, "boom");
    expect(errorSpy).toHaveBeenCalledWith(`Error in closing coinflip game ${GAME_ADDRESS}:`, error);
  });

  test("a failure without an error value still returns a failed result", async () => {
    const { gm } = build();
    withTransactions(gm, () => Promise.reject(undefined));

    const result = await close(gm);

    expect(result.success).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(
      `❌ Failed to close coinflip game ${GAME_ADDRESS}:`,
      undefined,
    );
  });
});

describe("unjoinPlayerFromGame", () => {
  const build = (
    db: GameManagerFakes["db"],
    fetch: () => Promise<unknown> = async () => ({ creator: CREATOR }),
  ) => {
    const gm = makeTestGameManager({
      program: { ...instructionProgram("refundPlayer"), account: { game: { fetch } } },
      db: {
        getGameParticipants: () => ["1", "2"],
        getPlayerPublicKey: (id: string) => (id === "2" ? PLAYER.toBase58() : OTHER),
        getPlayerTelegramId: () => null,
        removeGameParticipant: () => undefined,
        ...db,
      },
    });
    const known: string[][] = [];
    gm["recoverParticipantsFromChain"] = (_game, _account, knownIds) => {
      known.push([...knownIds]);
      return { recovered: [], unmatchedParticipants: [] };
    };
    gm["buildUnjoinAccounts"] = async () => ({});
    const transactions = withTransactions(gm);
    return { gm, known, ...transactions };
  };

  test("a tracked player in any position is refunded and removed from the local records", async () => {
    const removeGameParticipant = mock((_game: string, _id: string) => undefined);
    const savePlayerMapping = mock((_key: string, _id: string) => undefined);
    const { gm, known, sendInstructions } = build({ removeGameParticipant, savePlayerMapping });
    const authority = keypair(ADMIN);

    await gm["unjoinPlayerFromGame"](GAME, authority, PLAYER, "9");

    expect(known).toEqual([["1", "2", "9"]]);
    expect(sendInstructions.mock.calls[0]).toEqual([
      ["IX"],
      [authority],
      "Player unjoin transaction",
      { skipConfirmation: true },
    ]);
    expect(removeGameParticipant.mock.calls).toEqual([[GAME_ADDRESS, "9"]]);
    expect(savePlayerMapping).not.toHaveBeenCalled();
  });

  test("without any Telegram ID the local records stay as they are", async () => {
    const removeGameParticipant = mock((_game: string, _id: string) => undefined);
    const { gm, known } = build({ removeGameParticipant });

    await gm["unjoinPlayerFromGame"](GAME, keypair(PLAYER), PLAYER);

    // The strict check also fails for an extra undefined ID.
    expect(known).toStrictEqual([["1", "2"]]);
    expect(removeGameParticipant).not.toHaveBeenCalled();
  });

  test("a failed account read without an error value names the game", async () => {
    const { gm } = build({}, () => Promise.reject(undefined));

    await expect(gm["unjoinPlayerFromGame"](GAME, keypair(PLAYER), PLAYER)).rejects.toThrow(
      `Failed to fetch game account for ${GAME_ADDRESS}: undefined`,
    );
  });

  test("a cleanup by the creator saves a changed key mapping", async () => {
    const savePlayerMapping = mock((_key: string, _id: string) => undefined);
    const { gm } = build({ getGameParticipants: () => [], savePlayerMapping });

    await gm["unjoinPlayerFromGame"](GAME, keypair(CREATOR), PLAYER, "1", { skipDbCheck: true });

    expect(savePlayerMapping.mock.calls).toEqual([[PLAYER.toBase58(), "1"]]);
  });

  test("a cleanup with a database that cannot save mappings goes on quietly", async () => {
    const { gm, sendInstructions } = build({ getGameParticipants: () => [] });

    await gm["unjoinPlayerFromGame"](GAME, keypair(PLAYER), PLAYER, "1", { skipDbCheck: true });

    expect(sendInstructions).toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("a cleanup by another key is refused", async () => {
    const { gm, sendInstructions } = build({ getGameParticipants: () => [] });

    await expect(
      gm["unjoinPlayerFromGame"](GAME, keypair(ADMIN), PLAYER, "1", { skipDbCheck: true }),
    ).rejects.toThrow("Unauthorized unjoin attempt during cleanup");
    expect(sendInstructions).not.toHaveBeenCalled();
  });
});

describe("handleExpiredGame", () => {
  const expired = (account: Record<string, unknown>) => ({
    createdAt: 0,
    timeout: 1,
    ticketAmount: "5",
    creator: CREATOR,
    ...account,
  });

  const build = (options: {
    type: string;
    bufferElapsed?: boolean;
    cleanup?: boolean;
    cancel?: { success: boolean; tx?: string };
    refreshed?: unknown;
  }) => {
    const gm = makeTestGameManager({
      program: { account: { game: { fetch: async () => options.refreshed ?? {} } } },
    });
    gm["getGameType"] = () => options.type;
    gm["isGameExpiredWithBuffer"] = () => options.bufferElapsed ?? false;
    const cleanup = mock(async () => options.cleanup ?? true);
    gm["handleExpiredCoinflip"] = cleanup;
    const cancel = spyOn(gm, "cancelGameWithPlayerKeys").mockResolvedValue(
      options.cancel ?? { success: true, tx: "sig" },
    );
    return { gm, cancel, cleanup };
  };
  const cancelled: GameCancellationResult = {
    cancelled: true,
    amount: 5,
    creator: CREATOR.toBase58(),
    tx: "sig",
  };
  const outcomes: Array<[string, Record<string, unknown>, GameCancellationResult | false]> = [
    ["below its minimum", { ticketsCount: 1, minTickets: 2 }, cancelled],
    ["without a minimum but with tickets", { ticketsCount: 1, minTickets: 0 }, false],
  ];

  test.each(outcomes)("a giveaway %s", async (_name, account, outcome) => {
    const { gm, cancel } = build({ type: "giveaway" });

    expect(await gm.handleExpiredGame(GAME, expired(account))).toEqual(outcome);
    expect(cancel).toHaveBeenCalledTimes(outcome ? 1 : 0);
  });

  test("a giveaway that fails to cancel is not reported as cancelled", async () => {
    const { gm } = build({ type: "giveaway", cancel: { success: false } });

    expect(await gm.handleExpiredGame(GAME, expired({ ticketsCount: 0 }))).toBe(false);
  });

  test.each([
    [
      "a refreshed account without a ticket count is closed",
      { ticketAmount: "5", creator: CREATOR },
      true,
    ],
    ["a refreshed account with a ticket left stays open", { ticketsCount: 1 }, false],
  ])("after unjoining a short coinflip, %s", async (_name, refreshed, closes) => {
    const { gm, cancel } = build({ type: "coinflip", refreshed });

    const result = await gm.handleExpiredGame(GAME, expired({ ticketsCount: 1, minTickets: 2 }));

    expect(result).toEqual(closes ? cancelled : false);
    expect(cancel).toHaveBeenCalledTimes(closes ? 1 : 0);
  });

  test.each([
    ["a short coinflip", false],
    ["a full coinflip after the buffer", true],
  ])("%s whose unjoin fails stays open", async (_name, bufferElapsed) => {
    const { gm, cancel } = build({ type: "coinflip", bufferElapsed, cleanup: false });
    const account = bufferElapsed
      ? expired({ ticketsCount: 2, minTickets: 2 })
      : expired({ ticketsCount: 1, minTickets: 2 });

    expect(await gm.handleExpiredGame(GAME, account)).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
  });

  test.each([
    ["a short coinflip", false],
    ["a full coinflip after the buffer", true],
  ])("%s whose close fails is not reported as cancelled", async (_name, bufferElapsed) => {
    const { gm } = build({
      type: "coinflip",
      bufferElapsed,
      cancel: { success: false },
      refreshed: { ticketsCount: 0 },
    });
    const account = bufferElapsed
      ? expired({ ticketsCount: 2, minTickets: 2 })
      : expired({ ticketsCount: 1, minTickets: 2 });

    expect(await gm.handleExpiredGame(GAME, account)).toBe(false);
  });
});
