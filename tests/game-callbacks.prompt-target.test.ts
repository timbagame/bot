import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { Bot, Context } from "grammy";
import { createGameCallbacksModule } from "../src/handlers/game-callbacks";
import { GAME_SETUP_COPY, createGameSetupModule } from "../src/handlers/game-setup";
import { encodeCustomPlayersPayload } from "../src/utils/callback-data";
import {
  getTelegramId,
  getTelegramIdString,
  safeAnswerCallbackQuery,
} from "../src/utils/context-helpers";
import { createAmountSelectionKeyboard, getSuggestedStakeAmounts } from "../src/utils/keyboards";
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

function makeHandlers() {
  type Dependencies = Parameters<typeof createGameCallbacksModule>[0];
  const registered: Array<{ pattern: RegExp | string; handle: (ctx: Context) => Promise<void> }> =
    [];
  const bot = {
    on: () => {},
    callbackQuery: (pattern: RegExp | string, handle: (ctx: Context) => Promise<void>) => {
      registered.push({ pattern, handle });
    },
  } as unknown as Bot;
  const wallet = { getTokenBalance: async () => 3_000_000 } as unknown as Dependencies["wallet"];
  const getDefaultTokenMetadata = async () => ({ decimals: 6 });
  const getTokenPolicyMinimumAmount = async () => ({ formatted: 1, raw: 1_000_000, decimals: 6 });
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
    getTelegramId,
    getTelegramIdString,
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
  const invoke = async (data: string, useReply: boolean) => {
    const answerCallbackQuery = mock(async (_text?: string) => {});
    const reply = mock(async (_text: string, _options?: unknown) => ({
      message_id: SENT,
      chat: { id: CHAT },
    }));
    const editMessageText = mock(async (_text: string, _options?: unknown) => {
      if (useReply) throw new Error("fixture edit unavailable");
      return true;
    });
    for (const { pattern, handle } of registered) {
      const match =
        typeof pattern === "string" ? (pattern === data ? [data] : null) : data.match(pattern);
      if (!match) continue;
      const ctx = {
        from: { id: Number(CREATOR) },
        chat: { id: CHAT, type: "supergroup" },
        match,
        callbackQuery: {
          id: "fixture-callback",
          data,
          message: { message_id: OLD, chat: { id: CHAT } },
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
      expect.objectContaining({ parse_mode: "HTML" }),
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
