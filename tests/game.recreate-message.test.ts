import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import { Keypair, PublicKey } from "#solana";
import { getAssociatedTokenAddress, TOKEN_PROGRAM_ID } from "#token";
import { ChatDatabase } from "../src/utils/chat-database";
import { GameManager } from "../src/utils/game";
import { PDAManager } from "../src/utils/pda";
import { resetTestDatabase } from "./helpers/database";
import { fake, makeTestGameManager } from "./helpers/fakes";

const GAME_ADDRESS = new PublicKey("BPFLoader1111111111111111111111111111111111").toBase58();
const PROGRAM_ID = new PublicKey("BPFLoader2111111111111111111111111111111111");
const CHAT = 4242;
const KEYBOARD = { inline_keyboard: [[{ text: "Join", callback_data: "join" }]] };

let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  resetTestDatabase("chat-settings.sqlite");
  ChatDatabase.resetForTesting();
  GameManager.resetForTest();
  warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  warnSpy.mockRestore();
  errorSpy.mockRestore();
  GameManager.resetForTest();
  ChatDatabase.resetForTesting();
  resetTestDatabase("chat-settings.sqlite");
});

const sent = (messageId: number) => ({ message_id: messageId, chat: { id: CHAT } });

describe("recreateMissingGameMessage", () => {
  test("sends a text card with HTML, no reply target and no link preview", async () => {
    const saveGameMessage = mock((..._args: unknown[]) => undefined);
    const gm = makeTestGameManager({ db: { saveGameMessage } });
    const sendMessage = mock(async (..._args: unknown[]) => sent(31));
    // A callback without a message has no message to reply to.
    const ctx = fake<Context>({ api: { sendMessage }, callbackQuery: {} });

    const recreated = await gm["recreateMissingGameMessage"](ctx, GAME_ADDRESS, {
      chatId: CHAT,
      messageText: "<b>card</b>",
      inlineKeyboard: KEYBOARD,
    });

    expect(recreated).toBe(true);
    expect(sendMessage.mock.calls).toEqual([
      [
        CHAT,
        "<b>card</b>",
        {
          parse_mode: "HTML",
          reply_markup: KEYBOARD,
          reply_to_message_id: undefined,
          link_preview_options: { is_disabled: true },
        },
      ],
    ]);
    expect(saveGameMessage.mock.calls).toEqual([[GAME_ADDRESS, 31, CHAT]]);
  });

  test("falls back to text when Telegram refuses the game video", async () => {
    const gm = makeTestGameManager({ db: { saveGameMessage: () => undefined } });
    const refusal = new Error("Bad Request: wrong file identifier/HTTP URL specified");
    const sendVideo = mock(async () => {
      throw refusal;
    });
    const sendMessage = mock(async () => sent(32));
    const ctx = fake<Context>({ api: { sendMessage, sendVideo } });

    const recreated = await gm["recreateMissingGameMessage"](ctx, GAME_ADDRESS, {
      chatId: CHAT,
      messageText: "card",
      gameType: "coinflip",
    });

    expect(recreated).toBe(true);
    expect(sendVideo).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "Falling back to text after recreate game message send failure:",
      refusal,
    );
    expect(gm.getActiveGameMessages(GAME_ADDRESS)?.get(CHAT)).toEqual({
      messageId: 32,
      chatId: CHAT,
      usesVideo: false,
    });
  });

  test("reports a failed send and stores nothing", async () => {
    const saveGameMessage = mock(() => undefined);
    const gm = makeTestGameManager({ db: { saveGameMessage } });
    const failure = new Error("synthetic send failure");
    const ctx = fake<Context>({
      api: {
        sendMessage: async () => {
          throw failure;
        },
      },
    });

    const recreated = await gm["recreateMissingGameMessage"](ctx, GAME_ADDRESS, {
      chatId: CHAT,
      messageText: "card",
    });

    expect(recreated).toBe(false);
    expect(saveGameMessage).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      `Failed to recreate Telegram message for game ${GAME_ADDRESS}:`,
      failure,
    );
  });

  test("a replacement that can be neither stored nor retired reports the store error", async () => {
    const persistError = new Error("synthetic persist failure");
    const deleteError = new Error("synthetic delete failure");
    const retireError = new Error("synthetic retire failure");
    const gm = makeTestGameManager({
      db: {
        saveGameMessage: () => {
          throw persistError;
        },
      },
    });
    const ctx = fake<Context>({
      api: {
        sendMessage: async () => sent(33),
        deleteMessage: async () => {
          throw deleteError;
        },
        editMessageReplyMarkup: async () => {
          throw retireError;
        },
      },
    });

    // No stranded-replacement callback is given, so nothing else is called.
    const recreated = await gm["recreateMissingGameMessage"](ctx, GAME_ADDRESS, {
      chatId: CHAT,
      messageText: "card",
    });

    expect(recreated).toBe(false);
    expect(errorSpy.mock.calls).toEqual([
      [`Failed to recreate Telegram message for game ${GAME_ADDRESS}:`, persistError],
    ]);
    expect(warnSpy.mock.calls).toEqual([
      [`Failed to delete unpersisted game message ${CHAT}:33:`, deleteError],
      [`Failed to retire unpersisted game message ${CHAT}:33:`, retireError],
    ]);
    expect(gm.getActiveGameMessages(GAME_ADDRESS)).toBeUndefined();
  });

  test("a replacement that is already gone needs no button removal", async () => {
    const onStrandedReplacement = mock(() => undefined);
    const editMessageReplyMarkup = mock(async () => true);
    const gm = makeTestGameManager({
      db: {
        saveGameMessage: () => {
          throw new Error("synthetic persist failure");
        },
      },
    });
    const ctx = fake<Context>({
      api: {
        sendMessage: async () => sent(34),
        deleteMessage: async () => {
          throw new Error("Bad Request: message to delete not found");
        },
        editMessageReplyMarkup,
      },
    });

    const recreated = await gm["recreateMissingGameMessage"](ctx, GAME_ADDRESS, {
      chatId: CHAT,
      messageText: "card",
      onStrandedReplacement,
    });

    expect(recreated).toBe(false);
    expect(editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(onStrandedReplacement).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe("join account helpers", () => {
  const mint = PublicKey.default;

  const build = () =>
    makeTestGameManager({
      program: { programId: PROGRAM_ID },
      // Every account exists and the mint belongs to the legacy token program.
      wallet: {
        getConnection: () => ({ getAccountInfo: async () => ({ owner: TOKEN_PROGRAM_ID }) }),
      },
    });

  test("the join accounts use the oracle PDA and name an operator only when there is one", async () => {
    const gm = build();
    const gamePda = (await Keypair.generate()).publicKey;
    const player = (await Keypair.generate()).publicKey;
    const operator = (await Keypair.generate()).publicKey;
    const oracle = await PDAManager.getOraclePDA(PROGRAM_ID);

    const withoutOperator = await gm["buildJoinAccounts"](gamePda, { tokenMint: mint }, player);
    expect(withoutOperator.accounts["oracle"]).toEqual(oracle);
    expect("oracleOperator" in withoutOperator.accounts).toBe(false);
    expect(withoutOperator.setupInstructions).toEqual([]);

    const withOperator = await gm["buildJoinAccounts"](
      gamePda,
      { tokenMint: mint },
      player,
      operator,
    );
    expect(withOperator.accounts["oracleOperator"]).toEqual(operator);
  });

  test("a token account is derived only for an owner on the curve unless asked", async () => {
    const gm = build();
    const offCurveOwner = await PDAManager.getOraclePDA(PROGRAM_ID);

    await expect(gm["deriveAta"](mint, offCurveOwner, TOKEN_PROGRAM_ID)).rejects.toThrow();
    expect(await gm["deriveAta"](mint, offCurveOwner, TOKEN_PROGRAM_ID, true)).toEqual(
      await getAssociatedTokenAddress(mint, offCurveOwner, true, TOKEN_PROGRAM_ID),
    );
  });
});
