import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { encodeGameConfirmPayload } from "../src/utils/callback-data";
import { DEFAULT_TOKEN_MINT, DEFAULT_TOKEN_TICKER } from "../src/utils/constants";
import { clearAllGameSetupSessions, getGameSetupSession } from "../src/utils/user-state";
import {
  HARNESS_CHAT as CHAT,
  HARNESS_CREATOR as CREATOR,
  HARNESS_MESSAGE as MESSAGE,
  makeGameCallbacksHarness,
  seedHarnessSession,
} from "./helpers/game-callbacks-harness";

const key = `${CHAT}_${MESSAGE}`;
const COMMAND = 40;
const CARD_TEXT = "Confirm Coinflip";
const CARD_KEYBOARD = { inline_keyboard: [[{ text: "✅ Confirm", callback_data: "cg|x" }]] };
const missing = (method = "edit") => new Error(`Bad Request: message to ${method} not found`);

const confirm = (overrides: Partial<Parameters<typeof encodeGameConfirmPayload>[0]> = {}) => {
  const data = encodeGameConfirmPayload({
    gameType: "coinflip",
    amount: "2.5",
    players: 3,
    timeoutSeconds: 900,
    minPlayers: 2,
    isPrivate: true,
    creatorId: CREATOR,
    ...overrides,
  });
  if (!data) throw new Error("Invalid confirm fixture");
  return data;
};

/** The confirm card as Telegram sends it with the callback: it replies to the command. */
const card = (overrides: Record<string, unknown> = {}) => ({
  message: {
    text: CARD_TEXT,
    reply_markup: CARD_KEYBOARD,
    reply_to_message: { message_id: COMMAND },
    date: 1_700_000_000,
    ...overrides,
  },
});

let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  clearAllGameSetupSessions();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
  clearAllGameSetupSessions();
});

describe("confirming a setup", () => {
  test("creates the game, replaces the card and posts the game", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => ({ success: true, gameAddress: "GAME" }));
    const { ctx, api, answerCallbackQuery, reply } = await h.invoke(confirm(), {
      ...card(),
      from: { id: Number(CREATOR), username: "alice" },
    });
    expect(h.manager.hasGameCreationRequest.mock.calls).toEqual([[7n, CHAT, COMMAND]]);
    expect(api.editMessageReplyMarkup.mock.calls).toEqual([[CHAT, MESSAGE]]);
    expect(api.editMessageText.mock.calls).toEqual([
      [CHAT, MESSAGE, "⏳ Creating game…", { parse_mode: "HTML" }],
    ]);
    expect(answerCallbackQuery.mock.calls).toEqual([[]]);
    expect(h.manager.createGame.mock.calls).toEqual([
      [
        "coinflip",
        {
          amount: 2_500_000,
          isSol: false,
          formattedAmount: "2.5",
          tokenMint: "mint-fixture",
          tokenTicker: "TKN",
          tokenWasSpecified: true,
        },
        3,
        2,
        900,
        7n,
        { isPrivate: true, replyToMessageId: COMMAND, creationMessageId: MESSAGE },
        CHAT,
        1_700_000_000_000,
      ],
    ]);
    expect(api.deleteMessage.mock.calls).toEqual([[CHAT, MESSAGE]]);
    expect(h.manager.createGameMessage.mock.calls).toEqual([
      [
        ctx,
        "GAME",
        "Coinflip",
        2_500_000,
        "@alice",
        "TKN",
        "Active",
        COMMAND,
        { reserveDelivery: true },
      ],
    ]);
    expect(h.manager.clearPendingGameCreation.mock.calls).toEqual([["GAME"]]);
    expect(getGameSetupSession(key)).toBeUndefined();
    expect(h.manager.updateGameMessageFromData).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    expect(h.pendingGameCreations.size).toBe(0);
  });

  test("a giveaway on the default token in a private chat is public", async () => {
    const h = makeGameCallbacksHarness();
    const { ctx } = await h.invoke(confirm({ gameType: "giveaway", players: 2, minPlayers: 1 }), {
      chat: { id: CHAT, type: "private" },
      from: { id: Number(CREATOR) },
      message: { date: undefined },
    });
    const call = h.manager.createGame.mock.calls[0] ?? [];
    expect(call[1]).toMatchObject({
      tokenMint: DEFAULT_TOKEN_MINT,
      tokenTicker: DEFAULT_TOKEN_TICKER,
      tokenWasSpecified: false,
    });
    expect(call[6]).toEqual({
      isPrivate: false,
      replyToMessageId: MESSAGE,
      creationMessageId: MESSAGE,
    });
    expect(call[8]).toBeUndefined();
    expect(h.manager.createGameMessage.mock.calls[0]).toEqual([
      ctx,
      "GAME",
      "Giveaway",
      2_500_000,
      "Unknown",
      DEFAULT_TOKEN_TICKER,
      "Active",
      undefined,
      { reserveDelivery: true },
    ]);
    expect(h.manager.hasGameCreationRequest.mock.calls).toEqual([[7n, CHAT, MESSAGE]]);
  });

  test("the timeout and minimum players are clamped", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness({ oracleMaxPlayers: 4 });
    await h.invoke(confirm({ timeoutSeconds: 10, minPlayers: 9, players: 4 }));
    const call = h.manager.createGame.mock.calls[0] ?? [];
    expect(call.slice(2, 5)).toEqual([4, 4, 300]);
  });

  test("a delivery that is only reserved keeps the pending creation", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGameMessage.mockImplementation(async () => 0);
    await h.invoke(confirm());
    expect(h.manager.clearPendingGameCreation).not.toHaveBeenCalled();
  });

  test("a duplicate request is only acknowledged", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness({
      manager: { hasGameCreationRequest: mock(() => true) },
    });
    const { answerCallbackQuery, api } = await h.invoke(confirm());
    expect(answerCallbackQuery.mock.calls).toEqual([[]]);
    expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(h.manager.createGame).not.toHaveBeenCalled();
  });

  test("a creation already running for the creator and game type waits", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.pendingGameCreations.add(`${CREATOR}_coinflip`);
    const { answerCallbackQuery } = await h.invoke(confirm());
    expect(answerCallbackQuery.mock.calls).toEqual([["Please wait..."]]);
    expect(h.manager.createGame).not.toHaveBeenCalled();
    expect(h.pendingGameCreations.has(`${CREATOR}_coinflip`)).toBe(true);
    h.pendingGameCreations.clear();
    h.pendingGameCreations.add(`${CREATOR}_giveaway`);
    await h.invoke(confirm());
    expect(h.manager.createGame).toHaveBeenCalledTimes(1);
  });

  test("the creation is marked as running while it runs", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    let running = false;
    h.manager.createGame.mockImplementation(async () => {
      running = h.pendingGameCreations.has(`${CREATOR}_coinflip`);
      return { success: true, gameAddress: "GAME" };
    });
    await h.invoke(confirm());
    expect(running).toBe(true);
    expect(h.pendingGameCreations.size).toBe(0);
  });

  test("a forged player count is refused", async () => {
    seedHarnessSession({ maxPlayersLimit: 3 });
    const h = makeGameCallbacksHarness();
    const { answerCallbackQuery } = await h.invoke(confirm({ players: 4 }));
    expect(answerCallbackQuery.mock.calls).toEqual([
      ["❌ Invalid number of players. Choose between 2 and 3."],
    ]);
    expect(h.manager.createGame).not.toHaveBeenCalled();
  });

  test.each(["1" + "0".repeat(21), String(Number.MAX_SAFE_INTEGER + 1)])(
    "an amount of %p is too large",
    async (amount) => {
      seedHarnessSession({ tokenDecimals: 0 });
      const h = makeGameCallbacksHarness();
      const { answerCallbackQuery, api } = await h.invoke(confirm({ amount }));
      expect(answerCallbackQuery.mock.calls).toEqual([
        ["Amount is too large; please enter a smaller value."],
      ]);
      expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
    },
  );

  test("the largest safe raw amount is accepted", async () => {
    seedHarnessSession({ tokenDecimals: 0 });
    const h = makeGameCallbacksHarness();
    await h.invoke(confirm({ amount: String(Number.MAX_SAFE_INTEGER) }));
    expect(h.manager.createGame.mock.calls[0]?.[1]).toMatchObject({
      amount: Number.MAX_SAFE_INTEGER,
    });
  });

  test("the raw amount keeps every token decimal", async () => {
    seedHarnessSession({ tokenDecimals: 9 });
    const h = makeGameCallbacksHarness();
    await h.invoke(confirm({ amount: "1.000000001" }));
    expect(h.manager.createGame.mock.calls[0]?.[1]).toMatchObject({ amount: 1_000_000_001 });
  });
});

describe("the confirm card while the game is created", () => {
  test("a card that is gone when its keyboard is cleared is not edited again", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    const { api, reply } = await h.invoke(confirm(), {
      ...card(),
      api: {
        editMessageReplyMarkup: mock(async () => {
          throw missing();
        }),
      },
    });
    expect(api.editMessageText).not.toHaveBeenCalled();
    expect(api.deleteMessage).not.toHaveBeenCalled();
    expect(h.manager.createGame).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
  });

  test("a keyboard that cannot be cleared for another reason still shows progress", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    const { api } = await h.invoke(confirm(), {
      api: {
        editMessageReplyMarkup: mock(async () => {
          throw new Error("Too Many Requests");
        }),
      },
    });
    expect(api.editMessageText.mock.calls[0]?.[2]).toBe("⏳ Creating game…");
    expect(api.deleteMessage).toHaveBeenCalledTimes(1);
  });

  test("a card that is gone when progress is shown is not deleted", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    const { api } = await h.invoke(confirm(), {
      api: {
        editMessageText: mock(async () => {
          throw missing();
        }),
      },
    });
    expect(api.deleteMessage).not.toHaveBeenCalled();
  });

  test("a progress edit that fails for another reason still deletes the card", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    const { api } = await h.invoke(confirm(), {
      api: {
        editMessageText: mock(async () => {
          throw new Error("Too Many Requests");
        }),
      },
    });
    expect(api.deleteMessage).toHaveBeenCalledTimes(1);
  });

  test("an inline callback without a message edits nothing", async () => {
    const h = makeGameCallbacksHarness();
    const { api } = await h.invoke(confirm(), { message: null });
    expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(api.editMessageText).not.toHaveBeenCalled();
    expect(api.deleteMessage).not.toHaveBeenCalled();
    expect(h.manager.createGame.mock.calls[0]?.[6]).toEqual({
      isPrivate: true,
      replyToMessageId: undefined,
      creationMessageId: undefined,
    });
  });

  test("a callback without a chat edits nothing", async () => {
    const h = makeGameCallbacksHarness();
    const { api } = await h.invoke(confirm(), { chat: null });
    expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(api.deleteMessage).not.toHaveBeenCalled();
    expect(h.manager.createGame.mock.calls[0]?.[7]).toBeUndefined();
  });

  test("a card that cannot be deleted is marked as created", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    const { api } = await h.invoke(confirm(), {
      api: {
        deleteMessage: mock(async () => {
          throw new Error("Bad Request: message can't be deleted");
        }),
      },
    });
    expect(api.editMessageText.mock.calls.at(-1)).toEqual([
      CHAT,
      MESSAGE,
      "✅ Game created!\n\n<code>GAME</code>",
      { parse_mode: "HTML" },
    ]);
    expect(h.manager.createGameMessage).toHaveBeenCalledTimes(1);
  });

  test("a card that is already gone is not marked", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    const { api } = await h.invoke(confirm(), {
      api: {
        deleteMessage: mock(async () => {
          throw missing("delete");
        }),
      },
    });
    expect(api.editMessageText).toHaveBeenCalledTimes(1);
  });

  test("a failed mark is only logged", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    let edits = 0;
    await h.invoke(confirm(), {
      api: {
        deleteMessage: mock(async () => {
          throw new Error("Bad Request: message can't be deleted");
        }),
        editMessageText: mock(async () => {
          edits += 1;
          if (edits > 1) throw new Error("edit refused");
          return true;
        }),
      },
    });
    expect(warnSpy.mock.calls.map((call: unknown[]) => call[0])).toContain(
      "Failed to mark confirmation message as processed:",
    );
    expect(h.manager.createGameMessage).toHaveBeenCalledTimes(1);
  });
});

describe("after the game is created", () => {
  test("a successful auto-join redraws the card", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => ({
      success: true,
      gameAddress: "GAME",
      autoJoinResult: { success: true },
    }));
    const { ctx, reply } = await h.invoke(confirm());
    expect(h.manager.updateGameMessageFromData.mock.calls).toEqual([[ctx, "GAME", "Active"]]);
    expect(reply).not.toHaveBeenCalled();
  });

  test("a failed redraw after auto-join is only logged", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => ({
      success: true,
      gameAddress: "GAME",
      autoJoinResult: { success: true },
    }));
    h.manager.updateGameMessageFromData.mockImplementation(async () => {
      throw new Error("edit refused");
    });
    const { answerCallbackQuery } = await h.invoke(confirm());
    expect(errorSpy.mock.calls.map((call: unknown[]) => call[0])).toContain(
      "Failed to update game message after auto-join:",
    );
    expect(answerCallbackQuery.mock.calls).toEqual([[]]);
  });

  test("a failed auto-join asks the creator to join", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => ({
      success: true,
      gameAddress: "GAME",
      autoJoinResult: { success: false },
    }));
    const { reply } = await h.invoke(confirm());
    expect(reply.mock.calls).toEqual([
      [
        "Failed to auto-join game. Please use the Join button to try again.",
        { parse_mode: "HTML" },
      ],
    ]);
    expect(h.manager.updateGameMessageFromData).not.toHaveBeenCalled();
  });

  test("a game without an address is reported on the card", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => ({ success: true }));
    const { editMessageText, reply } = await h.invoke(confirm());
    expect(editMessageText.mock.calls).toEqual([
      [
        "❌ Game created but address not returned",
        {
          parse_mode: "HTML",
          reply_markup: undefined,
          link_preview_options: { is_disabled: true },
        },
      ],
    ]);
    expect(reply).not.toHaveBeenCalled();
    expect(h.manager.createGameMessage).not.toHaveBeenCalled();
  });

  test("a game without an address and without a card is reported as a reply to the command", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => ({ success: true }));
    const { editMessageText, reply } = await h.invoke(confirm(), {
      ...card(),
      api: {
        editMessageReplyMarkup: mock(async () => {
          throw missing();
        }),
      },
    });
    expect(editMessageText).not.toHaveBeenCalled();
    expect(reply.mock.calls).toEqual([
      [
        "❌ Game created but address not returned",
        {
          parse_mode: "HTML",
          reply_markup: undefined,
          link_preview_options: { is_disabled: true },
          reply_to_message_id: COMMAND,
        },
      ],
    ]);
  });

  test("a failed delivery hands the game to recovery", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGameMessage.mockImplementation(async () => {
      throw new Error("send refused");
    });
    const { ctx, answerCallbackQuery } = await h.invoke(confirm());
    expect(h.manager.recoverPendingGameCreationByAddress.mock.calls).toEqual([[ctx, "GAME"]]);
    expect(answerCallbackQuery.mock.calls).toEqual([[], []]);
    expect(h.pendingGameCreations.size).toBe(0);
  });

  test("a failed recovery after a failed delivery is only logged", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGameMessage.mockImplementation(async () => {
      throw new Error("send refused");
    });
    h.manager.recoverPendingGameCreationByAddress.mockImplementation(async () => {
      throw new Error("recovery failed");
    });
    const { answerCallbackQuery } = await h.invoke(confirm());
    expect(warnSpy.mock.calls.map((call: unknown[]) => call[0])).toContain(
      "Confirmed game delivery will be retried in the background:",
    );
    expect(answerCallbackQuery.mock.calls).toEqual([[], []]);
  });

  test("a manager without recovery still answers after a failed delivery", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness({
      manager: { recoverPendingGameCreationByAddress: undefined },
    });
    h.manager.createGameMessage.mockImplementation(async () => {
      throw new Error("send refused");
    });
    const { answerCallbackQuery } = await h.invoke(confirm());
    expect(answerCallbackQuery.mock.calls).toEqual([[], []]);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe("a failed creation", () => {
  const restoredCard = (notice: string) => [
    CHAT,
    MESSAGE,
    `${notice}\n\n${CARD_TEXT}`,
    {
      entities: [{ type: "bold", offset: 0, length: notice.length }],
      link_preview_options: { is_disabled: true },
      reply_markup: CARD_KEYBOARD,
    },
  ];

  test.each([
    [
      "Your balance: 1 TKN",
      "❌ Game creation failed (insufficient funds). Please add more funds and try again.",
    ],
    [
      "Game creation rate limit reached",
      "❌ Too many games are being created. Please try again shortly.",
    ],
    [
      "Active game limit reached",
      "❌ You have too many active games. Finish or cancel one and try again.",
    ],
    ["internal", "❌ Failed to create game. Please try again."],
    [undefined, "❌ Failed to create game. Please try again."],
  ])("an error %p puts the card back with %p", async (error, notice) => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => ({ success: false, error }));
    const { api, editMessageText, reply } = await h.invoke(confirm(), card());
    expect(api.editMessageText.mock.calls.at(-1)).toEqual(restoredCard(notice));
    expect(editMessageText).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    expect(getGameSetupSession(key)).toBeDefined();
    expect(h.pendingGameCreations.size).toBe(0);
  });

  test("a card that cannot be put back gets the notice in its place", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => ({ success: false, error: "internal" }));
    let edits = 0;
    const { editMessageText } = await h.invoke(confirm(), {
      ...card(),
      api: {
        editMessageText: mock(async () => {
          edits += 1;
          if (edits > 1) throw new Error("edit refused");
          return true;
        }),
      },
    });
    expect(editMessageText.mock.calls).toEqual([
      [
        "❌ Failed to create game. Please try again.",
        {
          parse_mode: "HTML",
          reply_markup: undefined,
          link_preview_options: { is_disabled: true },
        },
      ],
    ]);
  });

  test("a card that is gone gets the notice as a reply to the command", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => ({ success: false, error: "internal" }));
    const { editMessageText, reply } = await h.invoke(confirm(), {
      ...card(),
      api: {
        editMessageReplyMarkup: mock(async () => {
          throw missing();
        }),
      },
    });
    expect(editMessageText).not.toHaveBeenCalled();
    expect(reply.mock.calls).toEqual([
      [
        "❌ Failed to create game. Please try again.",
        {
          parse_mode: "HTML",
          reply_markup: undefined,
          link_preview_options: { is_disabled: true },
          reply_to_message_id: COMMAND,
        },
      ],
    ]);
  });

  test("an inline callback without a card gets the notice and a retry button is not needed", async () => {
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => ({ success: false, error: "internal" }));
    const { api, reply } = await h.invoke(confirm(), { message: null });
    expect(api.editMessageText).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
  });

  test("a confirmed transaction is recovered and the card removed", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => ({
      success: false,
      confirmedSignature: "SIG",
      gameAddress: "GAME",
    }));
    const { ctx, api, reply } = await h.invoke(confirm(), card());
    expect(h.manager.recoverPendingGameCreationByAddress.mock.calls).toEqual([[ctx, "GAME"]]);
    expect(api.deleteMessage.mock.calls).toEqual([[CHAT, MESSAGE]]);
    expect(api.editMessageText).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
  });

  test("a confirmed transaction with a failed recovery and cleanup is only logged", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => ({
      success: false,
      confirmedSignature: "SIG",
      gameAddress: "GAME",
    }));
    h.manager.recoverPendingGameCreationByAddress.mockImplementation(async () => {
      throw new Error("recovery failed");
    });
    const deleteError = new Error("Bad Request: message can't be deleted");
    await h.invoke(confirm(), {
      api: {
        deleteMessage: mock(async () => {
          throw deleteError;
        }),
      },
    });
    expect(warnSpy.mock.calls).toContainEqual([
      "Could not delete failed game confirmation:",
      deleteError,
    ]);
    expect(warnSpy.mock.calls.map((call: unknown[]) => call[0])).toContain(
      "Confirmed game delivery will be retried in the background:",
    );
  });

  test("a confirmed transaction whose card is already gone logs nothing about it", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => ({
      success: false,
      confirmedSignature: "SIG",
      gameAddress: "GAME",
    }));
    await h.invoke(confirm(), {
      api: {
        deleteMessage: mock(async () => {
          throw missing("delete");
        }),
      },
    });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("a confirmed transaction with a missing card is not deleted", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness({
      manager: { recoverPendingGameCreationByAddress: undefined },
    });
    h.manager.createGame.mockImplementation(async () => ({
      success: false,
      confirmedSignature: "SIG",
      gameAddress: "GAME",
    }));
    const { api } = await h.invoke(confirm(), {
      api: {
        editMessageReplyMarkup: mock(async () => {
          throw missing();
        }),
      },
    });
    expect(api.deleteMessage).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalledWith(
      "Confirmed game delivery will be retried in the background:",
      expect.anything(),
    );
  });

  test.each([
    ["a confirmed signature", { confirmedSignature: "SIG" }],
    ["a game address", { gameAddress: "GAME" }],
  ])("a failure with only %s is a normal failure", async (_name, fields) => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => ({ success: false, ...fields }));
    const { api } = await h.invoke(confirm(), card());
    expect(h.manager.recoverPendingGameCreationByAddress).not.toHaveBeenCalled();
    expect(api.editMessageText.mock.calls.at(-1)).toEqual(
      restoredCard("❌ Failed to create game. Please try again."),
    );
  });
});

describe("an interrupted creation", () => {
  test("puts the card back with a notice", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => {
      throw new Error("boom");
    });
    const { api, answerCallbackQuery, editMessageText } = await h.invoke(confirm(), card());
    expect(answerCallbackQuery.mock.calls).toEqual([[], ["❌ Error creating game"]]);
    const notice = "❌ Game creation was interrupted. Please try again.";
    expect(api.editMessageText.mock.calls.at(-1)).toEqual([
      CHAT,
      MESSAGE,
      `${notice}\n\n${CARD_TEXT}`,
      {
        entities: [{ type: "bold", offset: 0, length: notice.length }],
        link_preview_options: { is_disabled: true },
        reply_markup: CARD_KEYBOARD,
      },
    ]);
    expect(editMessageText).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls[0]?.[0]).toBe("Error in confirm_game callback:");
    expect(h.pendingGameCreations.size).toBe(0);
  });

  test("without a card to restore it sends a failure notice", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => {
      throw new Error("boom");
    });
    const { reply, editMessageText } = await h.invoke(confirm(), {
      api: {
        editMessageReplyMarkup: mock(async () => {
          throw missing();
        }),
      },
    });
    expect(editMessageText).not.toHaveBeenCalled();
    expect(reply.mock.calls).toEqual([
      [
        "❌ Failed to create game. Please try again.",
        {
          parse_mode: "HTML",
          reply_markup: undefined,
          link_preview_options: { is_disabled: true },
          reply_to_message_id: MESSAGE,
        },
      ],
    ]);
  });

  test("a failure before the card is touched sends a failure notice", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness({
      deps: {
        getOracleMaxPlayers: () => {
          throw new Error("oracle down");
        },
      },
    });
    const { answerCallbackQuery, reply } = await h.invoke(confirm({ players: 2 }), {
      ...card(),
    });
    expect(answerCallbackQuery.mock.calls).toEqual([["❌ Error creating game"]]);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(h.pendingGameCreations.size).toBe(0);
  });

  test("a failure notice that cannot be sent is only logged", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    h.manager.createGame.mockImplementation(async () => {
      throw new Error("boom");
    });
    await h.invoke(confirm(), {
      message: null,
      reply: async () => {
        throw new Error("send refused");
      },
    });
    expect(errorSpy.mock.calls.map((call: unknown[]) => call[0])).toContain(
      "Failed to update confirmation message after error:",
    );
  });
});
