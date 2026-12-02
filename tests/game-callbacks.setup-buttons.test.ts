import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { InlineKeyboard } from "grammy";
import { GAME_SETUP_COPY } from "../src/handlers/game-setup";
import {
  buildGameConfirmMenuConfig,
  buildGameConfirmationMessage,
  buildPlayerSelectionMessage,
} from "../src/handlers/game-callbacks/ui-builders";
import {
  encodeAmountSelectionPayload,
  encodeCustomPlayersPayload,
  encodeMinPlayersChangePayload,
  encodePlayersSelectionPayload,
  encodeTimeoutChangePayload,
  encodeVisibilityPayload,
} from "../src/utils/callback-data";
import { DEFAULT_TOKEN_MINT, DEFAULT_TOKEN_TICKER } from "../src/utils/constants";
import { formatTokenDisplay, formatUsdValue } from "../src/utils/format-amount";
import {
  createAmountSelectionKeyboard,
  createPlayerSelectionKeyboard,
  getFeeWarningMessage,
  getSuggestedStakeAmounts,
} from "../src/utils/keyboards";
import {
  clearAllGameSetupSessions,
  getGameSetupSession,
  type GameSetupSessionState,
} from "../src/utils/user-state";
import {
  HARNESS_CHAT as CHAT,
  HARNESS_CREATOR as CREATOR,
  HARNESS_MESSAGE as MESSAGE,
  HARNESS_SENT as SENT,
  makeGameCallbacksHarness,
  seedHarnessSession,
} from "./helpers/game-callbacks-harness";

const key = `${CHAT}_${MESSAGE}`;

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

const must = (data: string | null): string => {
  if (!data) throw new Error("Invalid callback fixture");
  return data;
};

type Advanced = { timeoutSeconds: number; minPlayers: number; isPrivate: boolean };

const confirmCard = (input: {
  gameType?: "coinflip" | "giveaway";
  amount?: string;
  players: number;
  advanced: Advanced;
  usd?: string | null;
  ticker?: string;
  decimals?: number;
  lock?: boolean;
}) => {
  const gameType = input.gameType ?? "coinflip";
  const amount = input.amount ?? "2";
  const text = buildGameConfirmationMessage({
    gameType,
    amount,
    players: input.players,
    tokenTicker: input.ticker ?? "TKN",
    tokenDecimals: input.decimals ?? 6,
    advanced: input.advanced,
    usdApproximation: input.usd ?? null,
  });
  const menu = buildGameConfirmMenuConfig({
    gameType,
    amount,
    players: input.players,
    creatorId: CREATOR,
    advanced: input.advanced,
    ui: input.lock ? { lockVisibilityToPublic: true } : undefined,
  });
  return [
    text,
    {
      parse_mode: "HTML",
      reply_markup: menu.menu.keyboard,
      link_preview_options: { is_disabled: true },
    },
  ] as [string, unknown];
};

const base = { timeoutSeconds: 3_600, minPlayers: 2, isPrivate: false };

const tokenFields = {
  creatorId: CREATOR,
  tokenMint: "mint-fixture",
  tokenTicker: "TKN",
  tokenDecimals: 6,
  contractMinimum: 1,
};

describe("the players buttons", () => {
  const compact = (players: number, gameType: "coinflip" | "giveaway" = "coinflip") =>
    must(encodePlayersSelectionPayload({ gameType, amount: "2", players, creatorId: CREATOR }));
  const legacy = (players: number, gameType = "coinflip") =>
    `players_${gameType}_2_${players}_${CREATOR}`;

  test.each([
    ["compact", compact],
    ["legacy", legacy],
  ] as const)("the %s button shows the confirm card and stores the choice", async (_l, data) => {
    seedHarnessSession({ tokenPriceUSD: 3, userBalance: 9 });
    const h = makeGameCallbacksHarness();
    const { editMessageText, answerCallbackQuery } = await h.invoke(data(3));
    expect(editMessageText.mock.calls).toEqual([
      confirmCard({ players: 3, advanced: base, usd: "$6" }),
    ]);
    expect(answerCallbackQuery.mock.calls).toEqual([[]]);
    expect(getGameSetupSession(key)).toEqual({
      waitingFor: "setup",
      gameType: "coinflip",
      userBalance: 9,
      messageId: MESSAGE,
      chatId: CHAT,
      amount: "2",
      players: 3,
      tokenPriceUSD: 3,
      timeoutSeconds: 3_600,
      minPlayers: 2,
      isPrivate: false,
      ...tokenFields,
    });
  });

  test.each([
    ["compact", compact],
    ["legacy", legacy],
  ] as const)("the %s button without a session uses the chat token", async (_l, data) => {
    const h = makeGameCallbacksHarness({ price: async () => null });
    const { editMessageText } = await h.invoke(data(2));
    expect(editMessageText.mock.calls).toEqual([
      confirmCard({ players: 2, advanced: base, ticker: DEFAULT_TOKEN_TICKER }),
    ]);
    expect(h.fetchTokenPriceUSD.mock.calls).toEqual([[{ tokenMint: DEFAULT_TOKEN_MINT }]]);
    expect(getGameSetupSession(key)).toEqual({
      waitingFor: "setup",
      gameType: "coinflip",
      userBalance: 0,
      messageId: MESSAGE,
      chatId: CHAT,
      amount: "2",
      players: 2,
      tokenPriceUSD: undefined,
      timeoutSeconds: 3_600,
      minPlayers: 2,
      isPrivate: false,
      creatorId: CREATOR,
      tokenMint: DEFAULT_TOKEN_MINT,
      tokenTicker: DEFAULT_TOKEN_TICKER,
      tokenDecimals: 6,
      contractMinimum: undefined,
    });
  });

  test.each([
    ["compact", compact],
    ["legacy", legacy],
  ] as const)("the %s button refuses counts outside the setup range", async (_l, data) => {
    for (const [players, gameType, limit] of [
      [1, "coinflip", 6],
      [7, "coinflip", 6],
      [0, "giveaway", 6],
      [21, "giveaway", undefined],
    ] as const) {
      seedHarnessSession({ gameType, maxPlayersLimit: limit });
      const h = makeGameCallbacksHarness();
      const { editMessageText, answerCallbackQuery } = await h.invoke(data(players, gameType));
      const min = gameType === "coinflip" ? 2 : 1;
      expect(answerCallbackQuery.mock.calls).toEqual([
        [`❌ Invalid number of players. Choose between ${min} and ${limit ?? 20}.`],
      ]);
      expect(editMessageText).not.toHaveBeenCalled();
    }
  });

  test.each([
    ["compact", compact],
    ["legacy", legacy],
  ] as const)("the %s button accepts the edges of the range", async (_l, data) => {
    for (const [players, gameType] of [
      [1, "giveaway"],
      [6, "giveaway"],
      [2, "coinflip"],
    ] as const) {
      seedHarnessSession({ gameType, maxPlayersLimit: 6 });
      const h = makeGameCallbacksHarness();
      const { answerCallbackQuery } = await h.invoke(data(players, gameType));
      expect(answerCallbackQuery.mock.calls).toEqual([[]]);
      expect(getGameSetupSession(key)?.players).toBe(players);
    }
  });

  test.each([
    ["compact", compact],
    ["legacy", legacy],
  ] as const)("the %s button uses the session limit for the minimum", async (_l, data) => {
    seedHarnessSession({ gameType: "giveaway", maxPlayersLimit: 4, minPlayers: 9 });
    const h = makeGameCallbacksHarness({ oracleMaxPlayers: 50 });
    await h.invoke(data(4, "giveaway"));
    expect(getGameSetupSession(key)?.minPlayers).toBe(4);
  });

  test.each([
    ["compact", compact],
    ["legacy", legacy],
  ] as const)("the %s button uses the oracle limit without a session limit", async (_l, data) => {
    seedHarnessSession({ gameType: "giveaway", minPlayers: 9 });
    const h = makeGameCallbacksHarness({ oracleMaxPlayers: 5 });
    const { answerCallbackQuery } = await h.invoke(data(6, "giveaway"));
    expect(answerCallbackQuery.mock.calls).toEqual([
      ["❌ Invalid number of players. Choose between 1 and 5."],
    ]);
    seedHarnessSession({ gameType: "giveaway", minPlayers: 9 });
    await h.invoke(data(5, "giveaway"));
    expect(getGameSetupSession(key)?.minPlayers).toBe(5);
  });

  test.each([
    ["compact", compact],
    ["legacy", legacy],
  ] as const)("the %s button in a private chat is public and locked", async (_l, data) => {
    seedHarnessSession({ isPrivate: true });
    const h = makeGameCallbacksHarness();
    const { editMessageText } = await h.invoke(data(2), {
      chat: { id: CHAT, type: "private" },
    });
    expect(editMessageText.mock.calls).toEqual([
      confirmCard({ players: 2, advanced: base, lock: true }),
    ]);
    expect(getGameSetupSession(key)?.isPrivate).toBe(false);
  });

  test.each([
    ["compact", compact],
    ["legacy", legacy],
  ] as const)("the %s button reads the settings of the session chat", async (_l, data) => {
    seedHarnessSession({ chatId: -555 });
    const h = makeGameCallbacksHarness({
      chatSettings: { chat_id: -555, updated_at: 0, timeout_seconds: 900 },
    });
    await h.invoke(data(2));
    expect(h.getChatGameSettings.mock.calls).toEqual([[-555]]);
    expect(getGameSetupSession(key)?.timeoutSeconds).toBe(900);
  });

  test.each([
    ["compact", compact],
    ["legacy", legacy],
  ] as const)("the %s button on an inline message keeps the session target", async (_l, data) => {
    seedHarnessSession({ messageId: 42, chatId: -9 }, `${CHAT}_0`);
    const h = makeGameCallbacksHarness();
    await h.invoke(data(2), { message: null });
    expect(getGameSetupSession(`${CHAT}_0`)).toMatchObject({ messageId: 42, chatId: CHAT });
  });

  test.each([
    ["compact", compact],
    ["legacy", legacy],
  ] as const)("the %s button without a chat keeps the session chat", async (_l, data) => {
    seedHarnessSession({ chatId: -9 }, `0_${MESSAGE}`);
    const h = makeGameCallbacksHarness();
    await h.invoke(data(2), { chat: null });
    expect(getGameSetupSession(`0_${MESSAGE}`)).toMatchObject({ chatId: -9 });
    expect(h.getChatGameSettings.mock.calls).toEqual([[-9]]);
  });

  test.each([
    ["compact", compact],
    ["legacy", legacy],
  ] as const)("the %s button without a chat or session chat stores chat 0", async (_l, data) => {
    const h = makeGameCallbacksHarness();
    await h.invoke(data(2), { chat: null });
    expect(getGameSetupSession(`0_${MESSAGE}`)).toMatchObject({ chatId: 0 });
    expect(h.getChatGameSettings).not.toHaveBeenCalled();
  });
});

describe("the visibility, timeout and minimum players buttons", () => {
  const visibility = (isPrivate: boolean, players = 3) =>
    must(
      encodeVisibilityPayload({
        gameType: "coinflip",
        amount: "2",
        players,
        creatorId: CREATOR,
        isPrivate,
      }),
    );
  const timeout = (deltaMinutes: number, players = 3) =>
    must(
      encodeTimeoutChangePayload({
        gameType: "coinflip",
        amount: "2",
        players,
        creatorId: CREATOR,
        deltaMinutes,
      }),
    );
  const minimum = (
    deltaPlayers: number,
    players = 3,
    gameType: "coinflip" | "giveaway" = "coinflip",
  ) =>
    must(
      encodeMinPlayersChangePayload({
        gameType,
        amount: "2",
        players,
        creatorId: CREATOR,
        deltaPlayers,
      }),
    );

  const stored = (overrides: Partial<GameSetupSessionState>) => ({
    waitingFor: "setup",
    gameType: "coinflip",
    userBalance: 10,
    messageId: MESSAGE,
    chatId: CHAT,
    amount: "2",
    players: 3,
    tokenPriceUSD: 3,
    timeoutSeconds: 3_600,
    minPlayers: 2,
    isPrivate: false,
    maxPlayersLimit: 8,
    ...tokenFields,
    ...overrides,
  });

  test("visibility turns the game private and keeps the rest of the setup", async () => {
    seedHarnessSession({ tokenPriceUSD: 3, maxPlayersLimit: 8 });
    const h = makeGameCallbacksHarness();
    const { editMessageText, answerCallbackQuery } = await h.invoke(visibility(true));
    const advanced = { ...base, isPrivate: true };
    expect(editMessageText.mock.calls).toEqual([confirmCard({ players: 3, advanced, usd: "$6" })]);
    expect(answerCallbackQuery.mock.calls).toEqual([[]]);
    expect(getGameSetupSession(key)).toEqual(stored({ isPrivate: true }));
  });

  test("visibility in a private chat stays public", async () => {
    seedHarnessSession({ tokenPriceUSD: 3, maxPlayersLimit: 8 });
    const h = makeGameCallbacksHarness();
    const { editMessageText } = await h.invoke(visibility(true), {
      chat: { id: CHAT, type: "private" },
    });
    expect(editMessageText.mock.calls).toEqual([
      confirmCard({ players: 3, advanced: base, usd: "$6", lock: true }),
    ]);
    expect(getGameSetupSession(key)?.isPrivate).toBe(false);
  });

  test("timeout adds the change in minutes to the stored timeout", async () => {
    seedHarnessSession({ tokenPriceUSD: 3, maxPlayersLimit: 8, timeoutSeconds: 1_200 });
    const h = makeGameCallbacksHarness();
    const { editMessageText } = await h.invoke(timeout(10));
    const advanced = { ...base, timeoutSeconds: 1_800 };
    expect(editMessageText.mock.calls).toEqual([confirmCard({ players: 3, advanced, usd: "$6" })]);
    expect(getGameSetupSession(key)).toEqual(stored({ timeoutSeconds: 1_800 }));
  });

  test("timeout starts from the default and stays within its limits", async () => {
    seedHarnessSession({ maxPlayersLimit: 8 });
    const h = makeGameCallbacksHarness();
    await h.invoke(timeout(-30));
    expect(getGameSetupSession(key)?.timeoutSeconds).toBe(1_800);
    await h.invoke(timeout(-60));
    expect(getGameSetupSession(key)?.timeoutSeconds).toBe(300);
    seedHarnessSession({ timeoutSeconds: 86_000 });
    await h.invoke(timeout(30));
    expect(getGameSetupSession(key)?.timeoutSeconds).toBe(86_400);
  });

  test("minimum players moves by the change within the player count", async () => {
    seedHarnessSession({ tokenPriceUSD: 3, maxPlayersLimit: 8, minPlayers: 2 });
    const h = makeGameCallbacksHarness();
    const { editMessageText } = await h.invoke(minimum(1));
    expect(editMessageText.mock.calls).toEqual([
      confirmCard({ players: 3, advanced: { ...base, minPlayers: 3 }, usd: "$6" }),
    ]);
    expect(getGameSetupSession(key)).toEqual(stored({ minPlayers: 3 }));
    await h.invoke(minimum(1));
    expect(getGameSetupSession(key)?.minPlayers).toBe(3);
    await h.invoke(minimum(-5));
    expect(getGameSetupSession(key)?.minPlayers).toBe(2);
  });

  test("minimum players starts from the floor of the game", async () => {
    seedHarnessSession({ gameType: "giveaway" });
    const h = makeGameCallbacksHarness();
    await h.invoke(minimum(1, 5, "giveaway"));
    expect(getGameSetupSession(key)?.minPlayers).toBe(2);
  });

  test("minimum players is capped by the session limit, then the oracle limit", async () => {
    seedHarnessSession({ gameType: "giveaway", minPlayers: 3, maxPlayersLimit: 4 });
    const h = makeGameCallbacksHarness({ oracleMaxPlayers: 10 });
    await h.invoke(minimum(3, 4, "giveaway"));
    expect(getGameSetupSession(key)?.minPlayers).toBe(4);
    seedHarnessSession({ gameType: "giveaway", minPlayers: 9 });
    const capped = makeGameCallbacksHarness({ oracleMaxPlayers: 3 });
    await capped.invoke(minimum(0, 3, "giveaway"));
    expect(getGameSetupSession(key)?.minPlayers).toBe(3);
  });

  test.each([
    ["visibility", () => visibility(true, 9)],
    ["timeout", () => timeout(5, 9)],
    ["minimum players", () => minimum(1, 9)],
  ])("%s refuses a forged player count", async (_label, data) => {
    seedHarnessSession({ maxPlayersLimit: 8 });
    const h = makeGameCallbacksHarness();
    const { editMessageText, answerCallbackQuery } = await h.invoke(data());
    expect(answerCallbackQuery.mock.calls).toEqual([
      ["❌ Invalid number of players. Choose between 2 and 8."],
    ]);
    expect(editMessageText).not.toHaveBeenCalled();
  });

  test.each([
    ["visibility", () => visibility(false)],
    ["timeout", () => timeout(0)],
    ["minimum players", () => minimum(0)],
  ])("%s without a session uses the chat token and the defaults", async (_label, data) => {
    const h = makeGameCallbacksHarness({ oracleMaxPlayers: 6 });
    const { editMessageText } = await h.invoke(data());
    expect(editMessageText.mock.calls).toEqual([
      confirmCard({ players: 3, advanced: base, ticker: DEFAULT_TOKEN_TICKER }),
    ]);
    expect(getGameSetupSession(key)).toEqual({
      waitingFor: "setup",
      gameType: "coinflip",
      userBalance: 0,
      messageId: MESSAGE,
      chatId: CHAT,
      amount: "2",
      players: 3,
      tokenPriceUSD: undefined,
      timeoutSeconds: 3_600,
      minPlayers: 2,
      isPrivate: false,
      creatorId: CREATOR,
      tokenMint: DEFAULT_TOKEN_MINT,
      tokenTicker: DEFAULT_TOKEN_TICKER,
      tokenDecimals: 6,
      contractMinimum: undefined,
    });
  });

  test.each([
    ["visibility", () => visibility(false)],
    ["timeout", () => timeout(0)],
    ["minimum players", () => minimum(0)],
  ])("%s reads the settings of the session chat", async (_label, data) => {
    seedHarnessSession({ chatId: -555 });
    const h = makeGameCallbacksHarness({
      chatSettings: { chat_id: -555, updated_at: 0, coinflip_default_privacy: "private" },
    });
    await h.invoke(data());
    expect(h.getChatGameSettings.mock.calls).toEqual([[-555]]);
  });

  test.each([
    ["visibility", () => visibility(false)],
    ["timeout", () => timeout(0)],
    ["minimum players", () => minimum(0)],
  ])("%s keeps the session target on an inline message without a chat", async (_l, data) => {
    seedHarnessSession({ chatId: -9, messageId: 42 }, "0_0");
    const h = makeGameCallbacksHarness();
    await h.invoke(data(), { chat: null, message: null });
    expect(getGameSetupSession("0_0")).toMatchObject({ chatId: -9, messageId: 42 });
    const empty = makeGameCallbacksHarness();
    clearAllGameSetupSessions();
    await empty.invoke(data(), { chat: null, message: null });
    expect(getGameSetupSession("0_0")).toMatchObject({ chatId: 0 });
  });
});

describe("the amount buttons", () => {
  const compact = (gameType: "coinflip" | "giveaway" = "coinflip", amount = "2.5") =>
    must(encodeAmountSelectionPayload({ gameType, amount, creatorId: CREATOR }));
  const legacy = (gameType = "coinflip", amount = "2.5") =>
    `amount_${gameType}_${amount}_${CREATOR}`;

  test.each([
    ["compact", compact],
    ["legacy", legacy],
  ] as const)("the %s button shows the player choice", async (_l, data) => {
    seedHarnessSession({ tokenPriceUSD: 2, userBalance: 9, gameType: "giveaway" });
    const h = makeGameCallbacksHarness();
    const { editMessageText, answerCallbackQuery } = await h.invoke(data("giveaway"));
    expect(editMessageText.mock.calls).toEqual([
      [
        buildPlayerSelectionMessage("giveaway", "2.5", "TKN", "$5"),
        {
          parse_mode: "HTML",
          reply_markup: createPlayerSelectionKeyboard("giveaway", "2.5", CREATOR),
          link_preview_options: { is_disabled: true },
        },
      ],
    ]);
    expect(answerCallbackQuery.mock.calls).toEqual([[]]);
    expect(getGameSetupSession(key)).toEqual({
      waitingFor: "setup",
      gameType: "giveaway",
      userBalance: 9,
      messageId: MESSAGE,
      chatId: CHAT,
      amount: "2.5",
      tokenPriceUSD: 2,
      ...tokenFields,
    });
  });

  test.each([
    ["compact", compact],
    ["legacy", legacy],
  ] as const)("the %s button rounds the shown amount to the token decimals", async (_l, data) => {
    seedHarnessSession({ tokenDecimals: 1 });
    const h = makeGameCallbacksHarness();
    const { editMessageText } = await h.invoke(data("coinflip", "1234.25"));
    expect(editMessageText.mock.calls[0]?.[0]).toBe(
      buildPlayerSelectionMessage("coinflip", "1,234.3", "TKN", null),
    );
  });

  test.each([
    ["compact", compact],
    ["legacy", legacy],
  ] as const)("the %s button without a session fetches the price", async (_l, data) => {
    const h = makeGameCallbacksHarness({ price: async () => 4 });
    const { editMessageText } = await h.invoke(data());
    expect(h.fetchTokenPriceUSD.mock.calls).toEqual([[{ tokenMint: DEFAULT_TOKEN_MINT }]]);
    expect(editMessageText.mock.calls[0]?.[0]).toBe(
      buildPlayerSelectionMessage("coinflip", "2.5", DEFAULT_TOKEN_TICKER, "$10"),
    );
    expect(getGameSetupSession(key)).toMatchObject({ userBalance: 0, tokenPriceUSD: 4 });
  });

  test.each([
    ["compact", compact],
    ["legacy", legacy],
  ] as const)("the %s button on an inline message keeps the session target", async (_l, data) => {
    seedHarnessSession({ chatId: -9, messageId: 42 }, "0_0");
    const h = makeGameCallbacksHarness();
    await h.invoke(data(), { chat: null, message: null });
    expect(getGameSetupSession("0_0")).toMatchObject({ chatId: -9, messageId: 42 });
    clearAllGameSetupSessions();
    await h.invoke(data(), { chat: null, message: null });
    expect(getGameSetupSession("0_0")).toMatchObject({ chatId: 0 });
    expect(getGameSetupSession("0_0")?.messageId).toBeUndefined();
  });
});

describe("the custom amount prompt", () => {
  test.each(["custom", "type"])("the %s button asks for the amount", async (prefix) => {
    seedHarnessSession({ userBalance: 4, amount: "3" });
    const h = makeGameCallbacksHarness();
    const { editMessageText, answerCallbackQuery } = await h.invoke(
      `${prefix}_amount_giveaway_${CREATOR}`,
    );
    expect(editMessageText.mock.calls[0]?.[0]).toBe(
      [
        "✏️ <b>Type Custom Amount - Giveaway</b>",
        "",
        "Please type the amount you want to use.",
        "",
        "Min: 1 TKN",
      ].join("\n"),
    );
    expect(answerCallbackQuery.mock.calls).toEqual([["Type your amount..."]]);
    expect(h.wallet.getTokenBalance).not.toHaveBeenCalled();
    expect(h.getTokenPolicyMinimumAmount).not.toHaveBeenCalled();
    expect(getGameSetupSession(key)).toEqual({
      waitingFor: "amount_input",
      gameType: "giveaway",
      userBalance: 4,
      contractMinimum: 1,
      amount: "3",
      chatId: CHAT,
      messageId: MESSAGE,
      creatorId: CREATOR,
      tokenMint: "mint-fixture",
      tokenTicker: "TKN",
      tokenDecimals: 6,
    });
  });

  test("without a stored balance or minimum it reads the wallet and the policy", async () => {
    seedHarnessSession({ userBalance: 0, contractMinimum: undefined, tokenDecimals: 3 });
    const h = makeGameCallbacksHarness({ tokenBalance: async () => 2_500, policyMinimum: 2 });
    await h.invoke(`custom_amount_coinflip_${CREATOR}`);
    expect(h.wallet.getTokenBalance).toHaveBeenCalledTimes(1);
    expect(h.getTokenPolicyMinimumAmount.mock.calls).toEqual([["mint-fixture", 3]]);
    expect(getGameSetupSession(key)).toMatchObject({ userBalance: 2.5, contractMinimum: 2 });
  });

  test("a failed balance read counts as 0", async () => {
    seedHarnessSession({ userBalance: 0 });
    const h = makeGameCallbacksHarness({
      tokenBalance: async () => {
        throw new Error("rpc down");
      },
    });
    await h.invoke(`custom_amount_coinflip_${CREATOR}`);
    expect(getGameSetupSession(key)?.userBalance).toBe(0);
    expect(errorSpy.mock.calls[0]?.[0]).toBe("Error getting balance:");
  });

  test("a prompt sent as a new message moves the setup there", async () => {
    seedHarnessSession({ userBalance: 4, maxPlayersLimit: 5 });
    const h = makeGameCallbacksHarness();
    await h.invoke(`custom_amount_coinflip_${CREATOR}`, {
      editError: new Error("Bad Request: message can't be edited"),
    });
    expect(getGameSetupSession(key)).toBeUndefined();
    expect(getGameSetupSession(`${CHAT}_${SENT}`)).toMatchObject({
      waitingFor: "amount_input",
      chatId: CHAT,
      messageId: SENT,
      maxPlayersLimit: 5,
      userBalance: 4,
    });
  });

  test("a prompt that fails is answered with an error", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    const { answerCallbackQuery } = await h.invoke(`custom_amount_coinflip_${CREATOR}`, {
      editError: new Error("Bad Request: message can't be edited"),
      reply: async () => {
        throw new Error("send refused");
      },
    });
    expect(answerCallbackQuery.mock.calls).toEqual([["❌ Error setting up text input"]]);
    expect(errorSpy.mock.calls.at(-1)?.[0]).toBe(
      "Error in creator-protected custom_amount callback:",
    );
  });

  test("a prompt without a chat moves to the chat of the edited message", async () => {
    seedHarnessSession({ userBalance: 4 }, `0_${MESSAGE}`);
    const h = makeGameCallbacksHarness();
    await h.invoke(`custom_amount_coinflip_${CREATOR}`, { chat: null });
    expect(getGameSetupSession(`0_${MESSAGE}`)).toBeUndefined();
    expect(getGameSetupSession(key)).toMatchObject({
      waitingFor: "amount_input",
      chatId: CHAT,
      messageId: MESSAGE,
    });
  });
});

describe("the custom players prompts", () => {
  const prompt = (ticker: string, range: string, amount = "2") =>
    [
      "👥 <b>Type Custom Players - Coinflip</b>",
      "",
      `Amount: <b>${amount} ${ticker}</b>`,
      "",
      "Please type the number of players for this game.",
      "",
      `Range: ${range} players`,
    ].join("\n");
  const cancel = new InlineKeyboard().text("❌ Cancel", `cancel_game_setup_${CREATOR}`).row();

  test("the legacy button asks for a count and keeps the setup choices", async () => {
    seedHarnessSession({ timeoutSeconds: 900, isPrivate: true, minPlayers: 3 });
    const h = makeGameCallbacksHarness({ oracleMaxPlayers: 9 });
    const { editMessageText, answerCallbackQuery } = await h.invoke(
      `custom_players_coinflip_1234.5_${CREATOR}`,
    );
    expect(editMessageText.mock.calls).toEqual([
      [
        prompt("TKN", "2-9", "1,234.5"),
        { parse_mode: "HTML", reply_markup: cancel, link_preview_options: { is_disabled: true } },
      ],
    ]);
    expect(answerCallbackQuery.mock.calls).toEqual([["Type the number of players..."]]);
    expect(getGameSetupSession(key)).toEqual({
      waitingFor: "players_input",
      gameType: "coinflip",
      userBalance: 0,
      amount: "1234.5",
      contractMinimum: 1,
      tokenMint: "mint-fixture",
      tokenTicker: "TKN",
      tokenDecimals: 6,
      maxPlayersLimit: 9,
      timeoutSeconds: 900,
      isPrivate: true,
      minPlayers: 3,
      chatId: CHAT,
      messageId: MESSAGE,
      creatorId: CREATOR,
    });
  });

  test("the legacy button without a session uses the defaults", async () => {
    const h = makeGameCallbacksHarness();
    await h.invoke(`custom_players_coinflip_2_${CREATOR}`);
    expect(getGameSetupSession(key)).toEqual({
      waitingFor: "players_input",
      gameType: "coinflip",
      userBalance: 0,
      amount: "2",
      contractMinimum: undefined,
      tokenMint: DEFAULT_TOKEN_MINT,
      tokenTicker: DEFAULT_TOKEN_TICKER,
      tokenDecimals: 6,
      maxPlayersLimit: 20,
      timeoutSeconds: 3_600,
      isPrivate: false,
      chatId: CHAT,
      messageId: MESSAGE,
      creatorId: CREATOR,
    });
  });

  test("the legacy button answers a failed prompt with an error", async () => {
    const h = makeGameCallbacksHarness();
    const { answerCallbackQuery } = await h.invoke(`custom_players_coinflip_2_${CREATOR}`, {
      editError: new Error("Bad Request: message can't be edited"),
      reply: async () => {
        throw new Error("send refused");
      },
    });
    expect(answerCallbackQuery.mock.calls).toEqual([["❌ Error setting up players input"]]);
    expect(errorSpy.mock.calls.at(-1)?.[0]).toBe(
      "Error in creator-protected custom_players callback:",
    );
  });

  test("the compact button asks for a count and keeps the whole setup", async () => {
    seedHarnessSession({ timeoutSeconds: 900, isPrivate: true, tokenDecimals: 1 });
    const h = makeGameCallbacksHarness({ oracleMaxPlayers: 9 });
    const { editMessageText, answerCallbackQuery } = await h.invoke(
      must(
        encodeCustomPlayersPayload({ gameType: "coinflip", amount: "1.25", creatorId: CREATOR }),
      ),
    );
    expect(editMessageText.mock.calls).toEqual([
      [
        prompt("TKN", "2-9", "1.3"),
        { parse_mode: "HTML", reply_markup: cancel, link_preview_options: { is_disabled: true } },
      ],
    ]);
    expect(answerCallbackQuery.mock.calls).toEqual([["Type the number of players..."]]);
    expect(getGameSetupSession(key)).toEqual({
      waitingFor: "players_input",
      gameType: "coinflip",
      userBalance: 10,
      amount: "1.25",
      minPlayers: 2,
      maxPlayersLimit: 9,
      timeoutSeconds: 900,
      isPrivate: true,
      chatId: CHAT,
      messageId: MESSAGE,
      ...tokenFields,
      tokenDecimals: 1,
    });
  });

  test("the compact button without a session starts from the defaults", async () => {
    const h = makeGameCallbacksHarness();
    await h.invoke(
      must(encodeCustomPlayersPayload({ gameType: "giveaway", amount: "2", creatorId: CREATOR })),
    );
    expect(getGameSetupSession(key)).toEqual({
      waitingFor: "players_input",
      gameType: "giveaway",
      userBalance: 0,
      amount: "2",
      minPlayers: 1,
      maxPlayersLimit: 20,
      chatId: CHAT,
      messageId: MESSAGE,
      creatorId: CREATOR,
      tokenMint: DEFAULT_TOKEN_MINT,
      tokenTicker: DEFAULT_TOKEN_TICKER,
      tokenDecimals: 6,
      contractMinimum: undefined,
    });
  });
});

describe("cancel and back", () => {
  test("cancel clears the setup and says so", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    const { editMessageText, answerCallbackQuery } = await h.invoke(`cancel_game_setup_${CREATOR}`);
    expect(getGameSetupSession(key)).toBeUndefined();
    expect(editMessageText.mock.calls).toEqual([
      [
        "❌ Game creation cancelled.",
        {
          parse_mode: "HTML",
          reply_markup: undefined,
          link_preview_options: { is_disabled: true },
        },
      ],
    ]);
    expect(answerCallbackQuery.mock.calls).toEqual([["Cancelled"]]);
  });

  test("a failed cancel notice is answered with an error", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    const { answerCallbackQuery } = await h.invoke(`cancel_game_setup_${CREATOR}`, {
      editError: new Error("Bad Request: message can't be edited"),
      reply: async () => {
        throw new Error("send refused");
      },
    });
    expect(answerCallbackQuery.mock.calls).toEqual([["❌ Error cancelling"]]);
    expect(getGameSetupSession(key)).toBeUndefined();
  });

  test("someone else cannot cancel", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    const { answerCallbackQuery } = await h.invoke(`cancel_game_setup_${CREATOR}`, {
      from: { id: 8 },
    });
    expect(answerCallbackQuery.mock.calls).toEqual([
      ["❌ Only the game creator can cancel this setup!"],
    ]);
    expect(getGameSetupSession(key)).toBeDefined();
  });

  test("back shows the amounts again and clears the typed input", async () => {
    seedHarnessSession({ waitingFor: "amount_input", userBalance: 0.5, contractMinimum: 1 });
    const h = makeGameCallbacksHarness({ price: async () => 2 });
    const { editMessageText, answerCallbackQuery } = await h.invoke(
      `back_to_amounts_coinflip_${CREATOR}`,
    );
    expect(getGameSetupSession(key)).toBeUndefined();
    expect(h.wallet.getTokenBalance).not.toHaveBeenCalled();
    expect(editMessageText.mock.calls).toEqual([
      [
        getFeeWarningMessage("coinflip", 0.5, 1, "TKN"),
        {
          parse_mode: "HTML",
          reply_markup: createAmountSelectionKeyboard("coinflip", 0.5, CREATOR, 1, {
            decimals: 6,
            tokenPriceUSD: 2,
          }),
          link_preview_options: { is_disabled: true },
        },
      ],
    ]);
    expect(answerCallbackQuery.mock.calls).toEqual([[]]);
  });

  test("back without a price builds the keyboard without one", async () => {
    seedHarnessSession({ userBalance: 3 });
    const h = makeGameCallbacksHarness();
    const { editMessageText } = await h.invoke(`back_to_amounts_giveaway_${CREATOR}`);
    expect(editMessageText.mock.calls[0]?.[1]).toEqual({
      parse_mode: "HTML",
      reply_markup: createAmountSelectionKeyboard("giveaway", 3, CREATOR, 1, {
        decimals: 6,
        tokenPriceUSD: undefined,
      }),
      link_preview_options: { is_disabled: true },
    });
  });

  test("back lists suggested amounts when the copy asks for them", async () => {
    seedHarnessSession({ userBalance: 3 });
    const copy = {
      ...GAME_SETUP_COPY,
      coinflip: { ...GAME_SETUP_COPY.coinflip, suggestionLabel: "Try" },
    };
    const priced = makeGameCallbacksHarness({
      price: async () => 2,
      deps: { gameSetupCopy: copy },
    });
    const { editMessageText } = await priced.invoke(`back_to_amounts_coinflip_${CREATOR}`);
    const suggestions = getSuggestedStakeAmounts(1, 3, 2);
    expect(suggestions.length).toBeGreaterThan(0);
    const lines = suggestions
      .map(({ amount, usdTarget }) => {
        const usd =
          usdTarget === undefined
            ? ""
            : ` ($${formatUsdValue(usdTarget, { minimumFractionDigits: 0, maximumFractionDigits: 2 })})`;
        return `• ${formatTokenDisplay(amount, { decimals: 6 })} TKN${usd}\n`;
      })
      .join("");
    expect(editMessageText.mock.calls[0]?.[0]).toBe(
      `${getFeeWarningMessage("coinflip", 3, 1, "TKN")}\n\nTry:\n${lines}`,
    );

    seedHarnessSession({ userBalance: 3 });
    const unpriced = makeGameCallbacksHarness({ deps: { gameSetupCopy: copy } });
    const plain = await unpriced.invoke(`back_to_amounts_coinflip_${CREATOR}`);
    const plainLines = getSuggestedStakeAmounts(1, 3, undefined)
      .map(({ amount }) => `• ${formatTokenDisplay(amount, { decimals: 6 })} TKN\n`)
      .join("");
    expect(plain.editMessageText.mock.calls[0]?.[0]).toBe(
      `${getFeeWarningMessage("coinflip", 3, 1, "TKN")}\n\nTry:\n${plainLines}`,
    );
  });

  test("back without a stored balance reads the wallet", async () => {
    seedHarnessSession({ userBalance: 0, contractMinimum: undefined });
    const h = makeGameCallbacksHarness({ tokenBalance: async () => 7_000_000, policyMinimum: 2 });
    const { editMessageText } = await h.invoke(`back_to_amounts_coinflip_${CREATOR}`);
    expect(editMessageText.mock.calls[0]?.[0]).toBe(getFeeWarningMessage("coinflip", 7, 2, "TKN"));
  });

  test("a failed back is answered with an error", async () => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness({
      price: async () => {
        throw new Error("prices down");
      },
    });
    const { answerCallbackQuery } = await h.invoke(`back_to_amounts_coinflip_${CREATOR}`);
    expect(answerCallbackQuery.mock.calls).toEqual([["❌ Error going back"]]);
    expect(getGameSetupSession(key)).toBeUndefined();
    expect(errorSpy.mock.calls.at(-1)?.[0]).toBe(
      "Error in creator-protected back_to_amounts callback:",
    );
  });

  test.each([
    ["back_to_amounts_coinflip", "❌ Only the game creator can modify this setup!"],
    ["custom_amount_coinflip", "❌ Only the game creator can modify this setup!"],
    ["custom_players_coinflip_2", "❌ Only the game creator can modify this setup!"],
  ])("%s refuses someone else", async (prefix, toast) => {
    seedHarnessSession();
    const h = makeGameCallbacksHarness();
    const { answerCallbackQuery, editMessageText } = await h.invoke(`${prefix}_${CREATOR}`, {
      from: { id: 8 },
    });
    expect(answerCallbackQuery.mock.calls).toEqual([[toast]]);
    expect(editMessageText).not.toHaveBeenCalled();
  });
});

describe("creator notices of the setup buttons", () => {
  test.each([
    [
      () =>
        must(
          encodeAmountSelectionPayload({ gameType: "coinflip", amount: "2", creatorId: CREATOR }),
        ),
      "🚫 Only the game creator can modify this game setup!",
    ],
    [() => `amount_coinflip_2_${CREATOR}`, "🚫 Only the game creator can modify this game setup!"],
    [
      () =>
        must(
          encodePlayersSelectionPayload({
            gameType: "coinflip",
            amount: "2",
            players: 2,
            creatorId: CREATOR,
          }),
        ),
      "🚫 Only the game creator can modify this game setup!",
    ],
    [
      () => `players_coinflip_2_2_${CREATOR}`,
      "🚫 Only the game creator can modify this game setup!",
    ],
    [
      () =>
        must(
          encodeVisibilityPayload({
            gameType: "coinflip",
            amount: "2",
            players: 2,
            creatorId: CREATOR,
            isPrivate: true,
          }),
        ),
      "🚫 Only the game creator can adjust visibility!",
    ],
    [
      () =>
        must(
          encodeTimeoutChangePayload({
            gameType: "coinflip",
            amount: "2",
            players: 2,
            creatorId: CREATOR,
            deltaMinutes: 5,
          }),
        ),
      "🚫 Only the game creator can set a custom timeout!",
    ],
    [
      () =>
        must(
          encodeMinPlayersChangePayload({
            gameType: "coinflip",
            amount: "2",
            players: 2,
            creatorId: CREATOR,
            deltaPlayers: 1,
          }),
        ),
      "🚫 Only the game creator can adjust minimum players!",
    ],
    [
      () =>
        must(encodeCustomPlayersPayload({ gameType: "coinflip", amount: "2", creatorId: CREATOR })),
      "❌ Only the game creator can modify this setup!",
    ],
  ])("button %# refuses someone else with %p", async (data, toast) => {
    const h = makeGameCallbacksHarness();
    const { answerCallbackQuery, editMessageText } = await h.invoke(data(), { from: { id: 8 } });
    expect(answerCallbackQuery.mock.calls).toEqual([[toast]]);
    expect(editMessageText).not.toHaveBeenCalled();
  });

  test.each(["ga|", "gp|", "cv|", "ct|", "cm|", "cg|", "gcp|"])(
    "an undecodable %s button cannot name its creator",
    async (prefix) => {
      const h = makeGameCallbacksHarness();
      const { answerCallbackQuery } = await h.invoke(`${prefix}broken`);
      expect(answerCallbackQuery.mock.calls).toEqual([["❌ Unable to process action"]]);
    },
  );
});
