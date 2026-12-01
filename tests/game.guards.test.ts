import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { Context } from "grammy";
import { Keypair, TransactionInstruction } from "#solana";
import { GameManager } from "../src/utils/game";
import { fake, makeTestGameManager } from "./helpers/fakes";

const GAME_ADDRESS = "BPFLoader1111111111111111111111111111111111";

beforeEach(() => {
  GameManager.resetForTest();
});
afterEach(() => {
  GameManager.resetForTest();
});

describe("getWinnerInfo", () => {
  test("a game that is not completed shows no winner, even with a winner address", async () => {
    const gm = makeTestGameManager();
    expect(await gm["getWinnerInfo"](fake<Context>(), "Active", "WinnerAddress", "SIG")).toBe("");
  });
});

describe("createChatBoundContext", () => {
  test("a context without a chat is bound to the given chat", async () => {
    const sendMessage = mock(async (..._args: unknown[]) => true);
    const ctx = fake<Context>({ api: { sendMessage } });

    const bound = makeTestGameManager()["createChatBoundContext"](ctx, 7);

    expect(bound).not.toBe(ctx);
    expect(bound.chat?.id).toBe(7);
    await bound.reply("hi");
    expect(sendMessage.mock.calls).toEqual([[7, "hi", undefined]]);
  });
});

describe("sendInstructionsWithFallback without resubmits", () => {
  const send = async (options?: { skipConfirmation?: boolean }) => {
    const sendTransaction = mock(async () => "SIG");
    const confirmTransaction = mock(async (_signature: string) => true);
    const gm = makeTestGameManager({ wallet: { sendTransaction, confirmTransaction } });
    const instruction = new TransactionInstruction({
      programId: (await Keypair.generate()).publicKey,
      keys: [],
      data: Buffer.alloc(0),
    });
    const signature = await gm["sendInstructionsWithFallback"](
      [instruction],
      [],
      "test send",
      options,
    );
    return { signature, sendTransaction, confirmTransaction };
  };

  test("confirms the sent transaction", async () => {
    const { signature, sendTransaction, confirmTransaction } = await send();
    expect(signature).toBe("SIG");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(confirmTransaction.mock.calls).toEqual([["SIG"]]);
  });

  test("skips the confirmation when asked", async () => {
    const { confirmTransaction } = await send({ skipConfirmation: true });
    expect(confirmTransaction).not.toHaveBeenCalled();
  });
});

describe("recoverPendingGameCreationByAddress", () => {
  test("an address without a pending creation has nothing to recover", async () => {
    const getPendingGameCreation = mock(() => null);
    const gm = makeTestGameManager({ db: { getPendingGameCreation } });
    const recover = mock<GameManager["recoverPendingGameCreation"]>(async () => true);
    gm.recoverPendingGameCreation = recover;

    expect(await gm.recoverPendingGameCreationByAddress(fake<Context>(), GAME_ADDRESS)).toBe(false);
    expect(getPendingGameCreation).toHaveBeenCalledWith(GAME_ADDRESS);
    expect(recover).not.toHaveBeenCalled();
  });
});

describe("updateGameMessage completion signature", () => {
  test("an update that is not a completion records no completion signature", async () => {
    const recordGameCompletionFinance = mock(() => undefined);
    const gm = makeTestGameManager({
      db: { recordGameCompletionFinance, getGame: () => null },
    });
    gm["updateGameMessageInternal"] = mock(async () => undefined);

    await gm.updateGameMessage(
      fake<Context>(),
      GAME_ADDRESS,
      "coinflip",
      5,
      "creator",
      "Active",
      "TOK",
      "WinnerAddress",
      10,
      "SIG",
    );

    expect(recordGameCompletionFinance).not.toHaveBeenCalled();
  });
});
