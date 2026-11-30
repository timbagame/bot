import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { InlineKeyboard, type Bot, type Context } from "grammy";
import { createGameCallbacksModule } from "../src/handlers/game-callbacks";
import { GAME_SETUP_COPY, createGameSetupModule } from "../src/handlers/game-setup";
import { encodeCustomPlayersPayload } from "../src/utils/callback-data";
import { DEFAULT_GAME_TIMEOUT } from "../src/utils/constants";
import {
  getTelegramId,
  getTelegramIdString,
  safeAnswerCallbackQuery,
} from "../src/utils/context-helpers";
import {
  createAmountSelectionKeyboard,
  createPlayerSelectionKeyboard,
  getSuggestedStakeAmounts,
} from "../src/utils/keyboards";
import {
  clearAllGameSetupSessions,
  clearGameSetupSession,
  getGameSetupSession,
  upsertGameSetupSession,
} from "../src/utils/user-state";

const CHAT = -100;
const OLD = 5;
const SENT = 99;
const CREATOR = "7";
const oldKey = `${CHAT}_${OLD}`;
const sentKey = `${CHAT}_${SENT}`;

let spies: Array<{ mockRestore(): void }>;
beforeEach(() => {
  clearAllGameSetupSessions();
  spies = [
    spyOn(console, "warn").mockImplementation(() => {}),
    spyOn(console, "log").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  clearAllGameSetupSessions();
});

type HandlerOptions = {
  tokenBalance?: () => Promise<number>;
  policyMinimum?: number;
  // A sender id that the setup module reads, whatever ctx.from holds.
  setupSenderId?: string;
};

type InvokeOptions = {
  // Leave out ctx.chat, as for a callback that Telegram sends without a chat.
  withoutChat?: boolean;
  // Leave out the callback message, as for a callback on an inline message.
  withoutMessage?: boolean;
  // Leave out ctx.from.
  withoutSender?: boolean;
  // Runs while the edit of the callback message is in flight.
  onEdit?: () => void;
  replyResult?: () => Promise<unknown>;
};

function makeHandlers(options: HandlerOptions = {}) {
  type Dependencies = Parameters<typeof createGameCallbacksModule>[0];
  const registered: Array<{ pattern: RegExp | string; handle: (ctx: Context) => Promise<void> }> =
    [];
  const bot = {
    on: () => {},
    callbackQuery: (pattern: RegExp | string, handle: (ctx: Context) => Promise<void>) => {
      registered.push({ pattern, handle });
    },
  } as unknown as Bot;
  const wallet = {
    getTokenBalance: options.tokenBalance ?? (async () => 3_000_000),
  } as unknown as Dependencies["wallet"];
  const getDefaultTokenMetadata = async () => ({ decimals: 6 });
  const policyMinimum = options.policyMinimum ?? 1;
  const getTokenPolicyMinimumAmount = async () => ({
    formatted: policyMinimum,
    raw: policyMinimum * 1_000_000,
    decimals: 6,
  });
  const fetchTokenPriceUSD = async () => null;
  const setup = createGameSetupModule({
    wallet,
    getTokenManager: () => undefined,
    getDefaultTokenMetadata,
    getTokenPolicyMinimumAmount,
    fetchTokenPriceUSD,
    createAmountSelectionKeyboard,
    getSuggestedStakeAmounts,
    getGameSetupSession,
    upsertGameSetupSession,
    clearGameSetupSession,
    safeAnswerCallbackQuery,
    getTelegramId:
      options.setupSenderId === undefined
        ? getTelegramId
        : () => BigInt(options.setupSenderId ?? "0"),
    getTelegramIdString:
      options.setupSenderId === undefined ? getTelegramIdString : () => options.setupSenderId,
  });
  const callbacks = createGameCallbacksModule({
    bot,
    wallet,
    getGameManager: () => {
      throw new Error("Unexpected game access");
    },
    gameDb: {} as unknown as Dependencies["gameDb"],
    wrapCallbackHandler: (handler) => async (ctx, next) => {
      await handler(ctx, next);
    },
    withCreatorContext: setup.withCreatorContext,
    withCreatorSessionContext: setup.withCreatorSessionContext,
    pendingGameCreations: new Set(),
    getOracleMaxPlayers: () => 20,
    getDefaultTokenMetadata,
    getTokenPolicyMinimumAmount,
    fetchTokenPriceUSD,
    getProgram: () => {
      throw new Error("Unexpected program access");
    },
    validateGameTokenData: () => ({ isValid: true }),
    gameSetupCopy: GAME_SETUP_COPY,
  });
  callbacks.registerHandlers();
  const invoke = async (data: string, useReply: boolean, extra: InvokeOptions = {}) => {
    const answerCallbackQuery = mock(async (_text?: string) => {});
    const reply = mock(async (_text: string, _options?: unknown): Promise<unknown> =>
      extra.replyResult ? extra.replyResult() : { message_id: SENT, chat: { id: CHAT } },
    );
    const editMessageText = mock(async (_text: string, _options?: unknown) => {
      extra.onEdit?.();
      if (useReply) throw new Error("fixture edit unavailable");
      return true;
    });
    for (const { pattern, handle } of registered) {
      const match =
        typeof pattern === "string" ? (pattern === data ? [data] : null) : data.match(pattern);
      if (!match) continue;
      const ctx = {
        ...(extra.withoutSender ? {} : { from: { id: Number(CREATOR) } }),
        ...(extra.withoutChat ? {} : { chat: { id: CHAT, type: "supergroup" } }),
        match,
        callbackQuery: {
          id: "fixture-callback",
          data,
          ...(extra.withoutMessage ? {} : { message: { message_id: OLD, chat: { id: CHAT } } }),
        },
        answerCallbackQuery,
        reply,
        editMessageText,
      } as unknown as Context;
      await handle(ctx);
      return { answerCallbackQuery, reply, editMessageText };
    }
    throw new Error("No callback handler accepted the fixture");
  };
  return { callbacks, invoke };
}

function seedSession() {
  upsertGameSetupSession(oldKey, {
    waitingFor: "setup",
    userBalance: 10,
    creatorId: CREATOR,
    gameType: "coinflip",
    amount: "2",
    chatId: CHAT,
    messageId: OLD,
    tokenMint: "mint-fixture",
    tokenTicker: "TKN",
    tokenDecimals: 6,
    contractMinimum: 1,
    timeoutSeconds: 4_500,
  });
}

const compactPlayers = (): string => {
  const data = encodeCustomPlayersPayload({
    gameType: "coinflip",
    amount: "2",
    creatorId: CREATOR,
  });
  if (!data) throw new Error("Invalid compact fixture");
  return data;
};

test.each([
  [
    "amount",
    (): string => `custom_amount_coinflip_${CREATOR}`,
    "amount_input",
    "Type your amount...",
  ],
  [
    "legacy players",
    (): string => `custom_players_coinflip_2_${CREATOR}`,
    "players_input",
    "Type the number of players...",
  ],
  ["compact players", compactPlayers, "players_input", "Type the number of players..."],
] as const)(
  "stores the %s prompt under the reply that was actually sent",
  async (_label, data, waitingFor, toast) => {
    seedSession();
    const { callbacks, invoke } = makeHandlers();
    const { answerCallbackQuery, reply, editMessageText } = await invoke(data(), true);
    expect(editMessageText).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(answerCallbackQuery.mock.calls).toEqual([[toast]]);
    expect(getGameSetupSession(oldKey)).toBeUndefined();
    expect(getGameSetupSession(sentKey)).toMatchObject({
      waitingFor,
      chatId: CHAT,
      messageId: SENT,
      creatorId: CREATOR,
      amount: "2",
      tokenMint: "mint-fixture",
      tokenTicker: "TKN",
      tokenDecimals: 6,
      contractMinimum: 1,
      timeoutSeconds: 4_500,
    });
    const next = mock(async () => {});
    const editReply = mock(
      async (_chat: number, _id: number, _text: string, _options: unknown) => true,
    );
    const message = {
      from: { id: Number(CREATOR) },
      chat: { id: CHAT, type: "supergroup" },
      message: {
        text: waitingFor === "amount_input" ? "3" : "4",
        reply_to_message: { message_id: SENT },
      },
      api: { editMessageText: editReply },
    } as unknown as Context;
    await callbacks.__test_handleGameSetupTextInput(message, next);
    expect(next).not.toHaveBeenCalled();
    expect(editReply.mock.calls).toEqual([[CHAT, SENT, expect.any(String), expect.any(Object)]]);
    expect(getGameSetupSession(sentKey)).toMatchObject({
      waitingFor: "setup",
      tokenMint: "mint-fixture",
      amount: waitingFor === "amount_input" ? "3" : "2",
    });
  },
);

test("keeps the existing custom players card and its precise text when it can be edited", async () => {
  seedSession();
  const { invoke } = makeHandlers();
  const { reply, editMessageText } = await invoke(compactPlayers(), false);
  expect(reply).not.toHaveBeenCalled();
  expect(editMessageText.mock.calls).toEqual([
    [
      "👥 <b>Type Custom Players - Coinflip</b>\n\nAmount: <b>2 TKN</b>\n\nPlease type the number of players for this game.\n\nRange: 2-20 players",
      expect.objectContaining({
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().text("❌ Cancel", `cancel_game_setup_${CREATOR}`).row(),
      }),
    ],
  ]);
  expect(getGameSetupSession(oldKey)).toMatchObject({
    waitingFor: "players_input",
    chatId: CHAT,
    messageId: OLD,
    creatorId: CREATOR,
    amount: "2",
    tokenMint: "mint-fixture",
    timeoutSeconds: 4_500,
  });
  expect(getGameSetupSession(sentKey)).toBeUndefined();
});

test("a compact player prompt keeps the setup fields it read when the stored setup is cleared during the edit", async () => {
  seedSession();
  const { invoke } = makeHandlers();
  // Another update clears the setup while the prompt edit is in flight. The prompt still
  // stores every field it read before the edit.
  await invoke(compactPlayers(), false, { onEdit: () => clearGameSetupSession(oldKey) });
  expect(getGameSetupSession(oldKey)).toMatchObject({
    waitingFor: "players_input",
    chatId: CHAT,
    messageId: OLD,
    userBalance: 10,
    timeoutSeconds: 4_500,
    minPlayers: 2,
    maxPlayersLimit: 20,
  });
});

test("updates a compact player prompt on the original message without a stored session", async () => {
  const { invoke } = makeHandlers();
  const { reply, editMessageText } = await invoke(compactPlayers(), false);
  expect(reply).not.toHaveBeenCalled();
  expect(editMessageText).toHaveBeenCalledTimes(1);
  expect(getGameSetupSession(oldKey)).toMatchObject({
    waitingFor: "players_input",
    chatId: CHAT,
    messageId: OLD,
    creatorId: CREATOR,
    amount: "2",
    minPlayers: 2,
    maxPlayersLimit: 20,
  });
});

test.each([
  [
    "players_input",
    "outside range",
    "❌ Invalid number of players. Please enter a number between 2 and 20.",
  ],
  ["amount_input", "$0", "❌ Invalid USD amount. Try something like <code>$10</code>."],
  ["amount_input", "$2", "❌ USD pricing unavailable for TKN. Please enter the amount in TKN."],
  ["amount_input", "0", "❌ Invalid amount. Please use /coinflip or /giveaway to try again."],
  ["amount_input", "100", "❌ Amount too high. Please try a lower amount."],
  ["amount_input", "0.25", "❌ Amount below current minimum of 1 TKN."],
] as const)(
  "keeps the replacement %s prompt active after input %j",
  async (waitingFor, text, error) => {
    seedSession();
    upsertGameSetupSession(oldKey, { waitingFor, maxPlayersLimit: 20 });
    const { callbacks } = makeHandlers();
    const editMessageText = mock(
      async (_chat: number, _id: number, _text: string, _options: unknown) => {
        throw new Error("fixture edit failed");
      },
    );
    const reply = mock(async (_text: string, _options: unknown) => ({
      message_id: SENT,
      chat: { id: CHAT },
    }));
    const next = mock(async () => {});
    const ctx = {
      from: { id: Number(CREATOR) },
      chat: { id: CHAT, type: "supergroup" },
      message: { text, reply_to_message: { message_id: OLD } },
      api: { editMessageText },
      reply,
    } as unknown as Context;
    await callbacks.__test_handleGameSetupTextInput(ctx, next);
    expect(editMessageText.mock.calls).toEqual([[CHAT, OLD, error, { parse_mode: "HTML" }]]);
    expect(reply.mock.calls).toEqual([[error, { parse_mode: "HTML" }]]);
    expect(next).not.toHaveBeenCalled();
    expect(getGameSetupSession(oldKey)).toBeUndefined();
    expect(getGameSetupSession(sentKey)).toMatchObject({
      waitingFor,
      creatorId: CREATOR,
      chatId: CHAT,
      messageId: SENT,
      amount: "2",
      tokenMint: "mint-fixture",
      timeoutSeconds: 4_500,
    });
  },
);

test.each([
  ["players_input", "4", "2", "Confirm Coinflip", { players: 4 }],
  ["amount_input", "3", "3", "Choose Maximum Players", {}],
] as const)(
  "binds successful %s output to a fallback reply",
  async (waitingFor, text, amount, label, extra) => {
    seedSession();
    upsertGameSetupSession(oldKey, { waitingFor, maxPlayersLimit: 20 });
    const { callbacks } = makeHandlers();
    const editMessageText = mock(
      async (_chat: number, _id: number, _text: string, _options: unknown) => {
        throw new Error("fixture edit failed");
      },
    );
    const reply = mock(async (_text: string, _options: unknown) => ({
      message_id: SENT,
      chat: { id: CHAT },
    }));
    const next = mock(async () => {});
    const ctx = {
      from: { id: Number(CREATOR) },
      chat: { id: CHAT, type: "supergroup" },
      message: { text, reply_to_message: { message_id: OLD } },
      api: { editMessageText },
      reply,
    } as unknown as Context;
    await callbacks.__test_handleGameSetupTextInput(ctx, next);
    expect(editMessageText.mock.calls).toEqual([
      [CHAT, OLD, expect.stringContaining(label), expect.any(Object)],
    ]);
    expect(reply.mock.calls).toEqual([[expect.stringContaining(label), expect.any(Object)]]);
    expect(next).not.toHaveBeenCalled();
    expect(getGameSetupSession(oldKey)).toBeUndefined();
    expect(getGameSetupSession(sentKey)).toMatchObject({
      waitingFor: "setup",
      creatorId: CREATOR,
      chatId: CHAT,
      messageId: SENT,
      amount,
      tokenMint: "mint-fixture",
      ...extra,
    });
  },
);

describe("custom amount prompt", () => {
  const amountData = `custom_amount_coinflip_${CREATOR}`;

  test("keeps a stored positive balance without a wallet read", async () => {
    seedSession();
    let reads = 0;
    const { invoke } = makeHandlers({
      tokenBalance: async () => {
        reads += 1;
        return 3_000_000;
      },
    });
    const { editMessageText } = await invoke(amountData, false);
    expect(reads).toBe(0);
    expect(editMessageText.mock.calls).toEqual([
      [
        "✏️ <b>Type Custom Amount - Coinflip</b>\n\nPlease type the amount you want to use.\n\nMin: 1 TKN",
        {
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          reply_markup: new InlineKeyboard()
            .text("❌ Cancel", `cancel_game_setup_${CREATOR}`)
            .row(),
        },
      ],
    ]);
    expect(getGameSetupSession(oldKey)).toMatchObject({
      waitingFor: "amount_input",
      userBalance: 10,
    });
  });

  test.each([
    ["no stored balance", undefined],
    ["a zero balance", 0],
    ["a negative balance", -5],
  ])("reads the wallet balance in token units for %s", async (_label, userBalance) => {
    seedSession();
    upsertGameSetupSession(oldKey, { userBalance });
    const { invoke } = makeHandlers();
    await invoke(amountData, false);
    // 3_000_000 raw units with 6 decimals.
    expect(getGameSetupSession(oldKey)).toMatchObject({
      waitingFor: "amount_input",
      userBalance: 3,
    });
  });

  test("logs a failed wallet read and keeps a zero balance", async () => {
    seedSession();
    upsertGameSetupSession(oldKey, { userBalance: 0 });
    const failure = new Error("balance unavailable");
    const error = spyOn(console, "error").mockImplementation(() => {});
    spies.push(error);
    const { invoke } = makeHandlers({
      tokenBalance: async () => {
        throw failure;
      },
    });
    const { answerCallbackQuery } = await invoke(amountData, false);
    expect(error.mock.calls).toEqual([["Error getting balance:", failure]]);
    expect(answerCallbackQuery.mock.calls).toEqual([["Type your amount..."]]);
    expect(getGameSetupSession(oldKey)).toMatchObject({
      waitingFor: "amount_input",
      userBalance: 0,
    });
  });

  test("uses the stored contract minimum before the token policy", async () => {
    seedSession();
    const { invoke } = makeHandlers({ policyMinimum: 5 });
    await invoke(amountData, false);
    expect(getGameSetupSession(oldKey)).toMatchObject({ contractMinimum: 1 });
  });

  test("reads the token policy minimum when no minimum is stored", async () => {
    const { invoke } = makeHandlers({ policyMinimum: 5 });
    await invoke(amountData, false);
    expect(getGameSetupSession(oldKey)).toMatchObject({
      waitingFor: "amount_input",
      contractMinimum: 5,
    });
  });

  test("a callback without a chat keeps the prompt on the callback message", async () => {
    seedSession();
    const { invoke } = makeHandlers();
    // The edit fails and the reply returns no message, so the prompt target is the callback.
    const { answerCallbackQuery } = await invoke(amountData, true, {
      withoutChat: true,
      replyResult: async () => ({}),
    });
    expect(answerCallbackQuery.mock.calls).toEqual([["Type your amount..."]]);
    expect(getGameSetupSession(`0_${OLD}`)).toMatchObject({
      waitingFor: "amount_input",
      chatId: 0,
      messageId: OLD,
    });
  });

  test("a callback without a message stores the prompt under the sent reply", async () => {
    const { invoke } = makeHandlers();
    const { answerCallbackQuery, editMessageText } = await invoke(amountData, false, {
      withoutMessage: true,
    });
    expect(editMessageText).not.toHaveBeenCalled();
    expect(answerCallbackQuery.mock.calls).toEqual([["Type your amount..."]]);
    expect(getGameSetupSession(sentKey)).toMatchObject({
      waitingFor: "amount_input",
      chatId: CHAT,
      messageId: SENT,
    });
  });

  test("a callback without a chat stores an edited prompt under the message chat", async () => {
    const { invoke } = makeHandlers();
    await invoke(amountData, false, { withoutChat: true });
    expect(getGameSetupSession(`0_${OLD}`)).toBeUndefined();
    expect(getGameSetupSession(oldKey)).toMatchObject({
      waitingFor: "amount_input",
      chatId: CHAT,
      messageId: OLD,
    });
  });

  test("a prompt whose sender id is missing names the prompt in the logged error", async () => {
    seedSession();
    const error = spyOn(console, "error").mockImplementation(() => {});
    spies.push(error);
    const { invoke } = makeHandlers({ setupSenderId: CREATOR });
    const { answerCallbackQuery } = await invoke(amountData, false, { withoutSender: true });
    expect(error.mock.calls).toEqual([
      [
        "Error in creator-protected custom_amount callback:",
        expect.objectContaining({
          message: "Missing Telegram user id for type amount prompt",
        }),
      ],
    ]);
    expect(answerCallbackQuery.mock.calls).toEqual([["❌ Error setting up text input"]]);
  });

  test("a reply in another chat stores the prompt under that chat", async () => {
    seedSession();
    const { invoke } = makeHandlers();
    await invoke(amountData, true, {
      replyResult: async () => ({ message_id: SENT, chat: { id: -200 } }),
    });
    expect(getGameSetupSession(oldKey)).toBeUndefined();
    expect(getGameSetupSession(sentKey)).toBeUndefined();
    expect(getGameSetupSession(`-200_${SENT}`)).toMatchObject({
      waitingFor: "amount_input",
      chatId: -200,
      messageId: SENT,
    });
  });

  test("a failed prompt is logged and answered with an error", async () => {
    seedSession();
    const failure = new Error("reply refused");
    const error = spyOn(console, "error").mockImplementation(() => {});
    spies.push(error);
    const { invoke } = makeHandlers();
    const { answerCallbackQuery } = await invoke(amountData, true, {
      replyResult: async () => {
        throw failure;
      },
    });
    expect(error.mock.calls).toEqual([
      ["Error in creator-protected custom_amount callback:", failure],
    ]);
    expect(answerCallbackQuery.mock.calls).toEqual([["❌ Error setting up text input"]]);
  });
});

describe("back to amounts", () => {
  test("uses the stored balance and minimum for the amount keyboard", async () => {
    seedSession();
    const error = spyOn(console, "error").mockImplementation(() => {});
    spies.push(error);
    const { invoke } = makeHandlers();
    const { editMessageText } = await invoke(`back_to_amounts_coinflip_${CREATOR}`, false);
    expect(error.mock.calls).toEqual([]);
    expect(editMessageText.mock.calls[0]?.[1]).toMatchObject({
      reply_markup: createAmountSelectionKeyboard("coinflip", 10, CREATOR, 1, {
        decimals: 6,
        tokenPriceUSD: undefined,
      }),
    });
    expect(getGameSetupSession(oldKey)).toBeUndefined();
  });
});

describe("legacy custom players prompt", () => {
  test("a giveaway without a stored setup shows its range, keyboard and defaults", async () => {
    const { invoke } = makeHandlers();
    const { answerCallbackQuery, editMessageText } = await invoke(
      `custom_players_giveaway_1.23456_${CREATOR}`,
      false,
    );
    expect(answerCallbackQuery.mock.calls).toEqual([["Type the number of players..."]]);
    expect(editMessageText.mock.calls).toEqual([
      [
        "👥 <b>Type Custom Players - Giveaway</b>\n\nAmount: <b>1.23456 " +
          `${getGameSetupSession(oldKey)?.tokenTicker}</b>\n\n` +
          "Please type the number of players for this game.\n\nRange: 1-20 players",
        {
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          reply_markup: new InlineKeyboard()
            .text("❌ Cancel", `cancel_game_setup_${CREATOR}`)
            .row(),
        },
      ],
    ]);
    expect(getGameSetupSession(oldKey)).toMatchObject({
      waitingFor: "players_input",
      gameType: "giveaway",
      userBalance: 0,
      amount: "1.23456",
      maxPlayersLimit: 20,
      timeoutSeconds: DEFAULT_GAME_TIMEOUT,
      isPrivate: false,
    });
  });

  test("a coinflip keeps the stored private flag and starts at two players", async () => {
    seedSession();
    upsertGameSetupSession(oldKey, { isPrivate: true });
    const { invoke } = makeHandlers();
    const { editMessageText } = await invoke(`custom_players_coinflip_2_${CREATOR}`, false);
    expect(editMessageText.mock.calls[0]?.[0]).toContain("Range: 2-20 players");
    expect(getGameSetupSession(oldKey)).toMatchObject({ isPrivate: true, timeoutSeconds: 4_500 });
  });

  test("a failed prompt is logged and answered with an error", async () => {
    seedSession();
    const failure = new Error("reply refused");
    const error = spyOn(console, "error").mockImplementation(() => {});
    spies.push(error);
    const { invoke } = makeHandlers();
    const { answerCallbackQuery } = await invoke(`custom_players_coinflip_2_${CREATOR}`, true, {
      replyResult: async () => {
        throw failure;
      },
    });
    expect(error.mock.calls).toEqual([
      ["Error in creator-protected custom_players callback:", failure],
    ]);
    expect(answerCallbackQuery.mock.calls).toEqual([["❌ Error setting up players input"]]);
  });
});

describe("typed setup input", () => {
  const typeInto = async (
    text: string,
    replyResult: () => Promise<unknown> = async () => ({ message_id: SENT, chat: { id: CHAT } }),
    editFails = true,
  ) => {
    const { callbacks } = makeHandlers();
    const editMessageText = mock(
      async (_chat: number, _id: number, _text: string, _options: unknown) => {
        if (editFails) throw new Error("fixture edit failed");
        return true;
      },
    );
    const reply = mock(async (_text: string, _options: unknown) => replyResult());
    const next = mock(async () => {});
    const ctx = {
      from: { id: Number(CREATOR) },
      chat: { id: CHAT, type: "supergroup" },
      message: { text, reply_to_message: { message_id: OLD } },
      api: { editMessageText },
      reply,
    } as unknown as Context;
    await callbacks.__test_handleGameSetupTextInput(ctx, next);
    return { editMessageText, reply, next };
  };

  test("an accepted amount shows the player choice with its keyboard", async () => {
    seedSession();
    upsertGameSetupSession(oldKey, { waitingFor: "amount_input", maxPlayersLimit: 20 });
    const { editMessageText } = await typeInto("3", undefined, false);
    expect(editMessageText.mock.calls).toEqual([
      [
        CHAT,
        OLD,
        expect.stringContaining("Choose Maximum Players"),
        {
          parse_mode: "HTML",
          reply_markup: createPlayerSelectionKeyboard("coinflip", "3", CREATOR),
        },
      ],
    ]);
  });

  test("the largest allowed player count is accepted", async () => {
    seedSession();
    upsertGameSetupSession(oldKey, { waitingFor: "players_input", maxPlayersLimit: 20 });
    const { editMessageText } = await typeInto("20", undefined, false);
    expect(editMessageText.mock.calls[0]?.[2]).toContain("Confirm Coinflip");
    expect(getGameSetupSession(oldKey)).toMatchObject({ waitingFor: "setup", players: 20 });
  });

  test.each([
    ["1", null],
    ["2", 2],
  ] as const)(
    "a coinflip checks the typed player count %p against two players",
    async (text, players) => {
      seedSession();
      upsertGameSetupSession(oldKey, { waitingFor: "players_input", maxPlayersLimit: 20 });
      const { editMessageText } = await typeInto(text, undefined, false);
      if (players === null) {
        expect(editMessageText.mock.calls[0]?.[2]).toBe(
          "❌ Invalid number of players. Please enter a number between 2 and 20.",
        );
        expect(getGameSetupSession(oldKey)).toMatchObject({ waitingFor: "players_input" });
      } else {
        expect(editMessageText.mock.calls[0]?.[2]).toContain("Confirm Coinflip");
        expect(getGameSetupSession(oldKey)).toMatchObject({ waitingFor: "setup", players });
      }
    },
  );

  test("a message without a chat uses chat 0 for the stored setup", async () => {
    upsertGameSetupSession(`0_${OLD}`, {
      waitingFor: "players_input",
      creatorId: CREATOR,
      gameType: "coinflip",
      amount: "2",
      maxPlayersLimit: 20,
    });
    const { callbacks } = makeHandlers();
    const editMessageText = mock(
      async (_chat: number, _id: number, _text: string, _options: unknown) => true,
    );
    const ctx = {
      from: { id: Number(CREATOR) },
      message: { text: "21", reply_to_message: { message_id: OLD } },
      api: { editMessageText },
    } as unknown as Context;
    await callbacks.__test_handleGameSetupTextInput(
      ctx,
      mock(async () => {}),
    );
    expect(editMessageText.mock.calls).toEqual([
      [
        0,
        OLD,
        "❌ Invalid number of players. Please enter a number between 2 and 20.",
        { parse_mode: "HTML" },
      ],
    ]);
  });

  test("a setup without a stored target uses the reply target and keeps it after an empty reply", async () => {
    seedSession();
    upsertGameSetupSession(oldKey, {
      waitingFor: "players_input",
      maxPlayersLimit: 20,
      chatId: undefined,
      messageId: undefined,
    });
    const error = "❌ Invalid number of players. Please enter a number between 2 and 20.";
    const { editMessageText, reply } = await typeInto("21", async () => undefined);
    expect(editMessageText.mock.calls).toEqual([[CHAT, OLD, error, { parse_mode: "HTML" }]]);
    expect(reply.mock.calls).toEqual([[error, { parse_mode: "HTML" }]]);
    expect(getGameSetupSession(oldKey)).toMatchObject({
      waitingFor: "players_input",
      chatId: CHAT,
      messageId: OLD,
    });
  });
});
