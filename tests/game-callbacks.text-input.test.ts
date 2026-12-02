import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import {
  buildGameConfirmMenuConfig,
  buildGameConfirmationMessage,
  buildPlayerSelectionMessage,
} from "../src/handlers/game-callbacks/ui-builders";
import { DEFAULT_TOKEN_MINT, DEFAULT_TOKEN_TICKER } from "../src/utils/constants";
import { createPlayerSelectionKeyboard } from "../src/utils/keyboards";
import {
  clearAllGameSetupSessions,
  getGameSetupSession,
  type GameSetupSessionState,
} from "../src/utils/user-state";
import { fake } from "./helpers/fakes";
import {
  HARNESS_CHAT as CHAT,
  HARNESS_CREATOR as CREATOR,
  HARNESS_MESSAGE as PROMPT,
  HARNESS_SENT as SENT,
  makeGameCallbacksHarness,
  seedHarnessSession,
} from "./helpers/game-callbacks-harness";

const promptKey = `${CHAT}_${PROMPT}`;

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

const amountSession = (overrides: Partial<GameSetupSessionState> = {}, key?: string) =>
  seedHarnessSession({ waitingFor: "amount_input", userBalance: 10, ...overrides }, key);

const playersSession = (overrides: Partial<GameSetupSessionState> = {}, key?: string) =>
  seedHarnessSession({ waitingFor: "players_input", amount: "2", ...overrides }, key);

describe("typed setup replies that are not for this handler", () => {
  test("a sender without an id passes on", async () => {
    amountSession();
    const h = makeGameCallbacksHarness();
    const { next, api } = await h.text("3", { from: null });
    expect(next).toHaveBeenCalledTimes(1);
    expect(api.editMessageText).not.toHaveBeenCalled();
    expect(getGameSetupSession(promptKey)?.waitingFor).toBe("amount_input");
  });

  test("a message without text passes on, through the middleware and the handler", async () => {
    amountSession();
    const h = makeGameCallbacksHarness();
    expect((await h.text(undefined)).next).toHaveBeenCalledTimes(1);
    const next = mock(async () => {});
    await h.module.__test_handleGameSetupTextInput(
      fake<Context>({ from: { id: 7 }, chat: { id: CHAT }, message: { message_id: 1 } }),
      next,
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(getGameSetupSession(promptKey)?.waitingFor).toBe("amount_input");
  });

  test("a message that replies to nothing passes on", async () => {
    amountSession();
    const h = makeGameCallbacksHarness();
    expect((await h.text("3", { replyTo: null })).next).toHaveBeenCalledTimes(1);
    expect(getGameSetupSession(promptKey)?.waitingFor).toBe("amount_input");
  });

  test.each([undefined, "setup"])("a session waiting for %p passes on", async (waitingFor) => {
    if (waitingFor) seedHarnessSession({ waitingFor });
    const h = makeGameCallbacksHarness();
    const { next, api } = await h.text("3");
    expect(next).toHaveBeenCalledTimes(1);
    expect(api.editMessageText).not.toHaveBeenCalled();
  });

  test("a reply in a chat without an id looks up the setup under chat 0", async () => {
    amountSession({}, `0_${PROMPT}`);
    const h = makeGameCallbacksHarness();
    const { next } = await h.text("3", { chat: null });
    expect(next).not.toHaveBeenCalled();
    expect(getGameSetupSession(`0_${PROMPT}`)).toBeUndefined();
  });
});

describe("a typed reply from someone else", () => {
  const NOTICE = "Only the game creator can update this setup";

  test("edits the setup message with a notice and keeps the setup", async () => {
    amountSession();
    const h = makeGameCallbacksHarness();
    const { api, reply, next } = await h.text("3", { from: { id: 8 } });
    expect(api.editMessageText.mock.calls).toEqual([[CHAT, PROMPT, NOTICE]]);
    expect(reply).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expect(getGameSetupSession(promptKey)?.waitingFor).toBe("amount_input");
  });

  test("replies when the setup has no message to edit", async () => {
    amountSession({ chatId: undefined });
    const h = makeGameCallbacksHarness();
    const first = await h.text("3", { from: { id: 8 } });
    expect(first.api.editMessageText).not.toHaveBeenCalled();
    expect(first.reply.mock.calls).toEqual([[NOTICE]]);
    amountSession({ messageId: undefined });
    const second = await h.text("3", { from: { id: 8 } });
    expect(second.api.editMessageText).not.toHaveBeenCalled();
    expect(second.reply.mock.calls).toEqual([[NOTICE]]);
  });

  test("replies when the edit fails", async () => {
    amountSession();
    const h = makeGameCallbacksHarness();
    const { reply } = await h.text("3", {
      from: { id: 8 },
      api: {
        editMessageText: mock(async () => {
          throw new Error("edit refused");
        }),
      },
    });
    expect(reply.mock.calls).toEqual([[NOTICE]]);
  });

  test("a setup without a creator accepts anyone", async () => {
    amountSession({ creatorId: undefined });
    const h = makeGameCallbacksHarness();
    await h.text("3", { from: { id: 8 } });
    expect(getGameSetupSession(promptKey)).toMatchObject({ waitingFor: "setup", amount: "3" });
  });
});

describe("a typed player count", () => {
  test("shows the confirm card and stores the setup under it", async () => {
    playersSession({ maxPlayersLimit: 6, tokenPriceUSD: 2, userBalance: 9 });
    const h = makeGameCallbacksHarness();
    const { api, next } = await h.text(" 4 ");
    expect(next).not.toHaveBeenCalled();
    const advanced = { timeoutSeconds: 3_600, minPlayers: 2, isPrivate: false };
    const text = buildGameConfirmationMessage({
      gameType: "coinflip",
      amount: "2",
      players: 4,
      tokenTicker: "TKN",
      tokenDecimals: 6,
      advanced,
      usdApproximation: "$4",
    });
    const menu = buildGameConfirmMenuConfig({
      gameType: "coinflip",
      amount: "2",
      players: 4,
      creatorId: CREATOR,
      advanced,
    });
    expect(api.editMessageText.mock.calls).toEqual([[CHAT, PROMPT, text, menu.replyMarkup]]);
    expect(h.fetchTokenPriceUSD).not.toHaveBeenCalled();
    expect(h.getTokenPolicyMinimumAmount).not.toHaveBeenCalled();
    expect(getGameSetupSession(promptKey)).toEqual({
      waitingFor: "setup",
      gameType: "coinflip",
      userBalance: 9,
      amount: "2",
      players: 4,
      creatorId: CREATOR,
      tokenMint: "mint-fixture",
      tokenTicker: "TKN",
      tokenDecimals: 6,
      contractMinimum: 1,
      tokenPriceUSD: 2,
      timeoutSeconds: 3_600,
      minPlayers: 2,
      isPrivate: false,
      chatId: CHAT,
      messageId: PROMPT,
    });
  });

  test("a private chat locks the confirm card to public", async () => {
    playersSession();
    const h = makeGameCallbacksHarness();
    const { api } = await h.text("2", { chat: { id: CHAT, type: "private" } });
    const advanced = { timeoutSeconds: 3_600, minPlayers: 2, isPrivate: false };
    const menu = buildGameConfirmMenuConfig({
      gameType: "coinflip",
      amount: "2",
      players: 2,
      creatorId: CREATOR,
      advanced,
      ui: { lockVisibilityToPublic: true },
    });
    expect(api.editMessageText.mock.calls[0]?.[3]).toEqual(menu.replyMarkup);
    expect(getGameSetupSession(promptKey)?.isPrivate).toBe(false);
  });

  test("a session without token details uses the default token and the policy minimum", async () => {
    playersSession({
      tokenMint: undefined,
      tokenTicker: undefined,
      tokenDecimals: undefined,
      contractMinimum: undefined,
      amount: undefined,
    });
    const h = makeGameCallbacksHarness({ policyMinimum: 3, price: async () => 0.5 });
    const { api } = await h.text("3");
    expect(h.getTokenPolicyMinimumAmount.mock.calls).toEqual([[DEFAULT_TOKEN_MINT, 6]]);
    expect(h.fetchTokenPriceUSD.mock.calls).toEqual([[{ tokenMint: DEFAULT_TOKEN_MINT }]]);
    // No amount: the card shows 0, which has no USD value.
    expect(String(api.editMessageText.mock.calls[0]?.[2])).toContain(
      `Amount: <b>0 ${DEFAULT_TOKEN_TICKER}</b>\n`,
    );
    expect(getGameSetupSession(promptKey)).toMatchObject({
      tokenTicker: DEFAULT_TOKEN_TICKER,
      tokenDecimals: 6,
      contractMinimum: 3,
      tokenPriceUSD: 0.5,
    });
  });

  test("a failed price lookup leaves out the USD value", async () => {
    playersSession();
    const h = makeGameCallbacksHarness({
      price: async () => {
        throw new Error("prices down");
      },
    });
    const { api } = await h.text("2");
    expect(String(api.editMessageText.mock.calls[0]?.[2])).toContain("Amount: <b>2 TKN</b>\n");
    expect(getGameSetupSession(promptKey)?.tokenPriceUSD).toBeUndefined();
  });

  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "a stored price of %p is fetched again",
    async (tokenPriceUSD) => {
      playersSession({ tokenPriceUSD });
      const h = makeGameCallbacksHarness({ price: async () => 3 });
      const { api } = await h.text("2");
      expect(h.fetchTokenPriceUSD).toHaveBeenCalledTimes(1);
      expect(String(api.editMessageText.mock.calls[0]?.[2])).toContain("($6)");
    },
  );

  test.each(["abc", "1", "7", "2.5", ""])(
    "%p is refused with the range of the setup",
    async (input) => {
      playersSession({ maxPlayersLimit: 6 });
      const h = makeGameCallbacksHarness();
      const { api } = await h.text(input);
      expect(api.editMessageText.mock.calls).toEqual([
        [
          CHAT,
          PROMPT,
          "❌ Invalid number of players. Please enter a number between 2 and 6.",
          { parse_mode: "HTML" },
        ],
      ]);
      // The prompt stays open for another try.
      expect(getGameSetupSession(promptKey)).toMatchObject({
        waitingFor: "players_input",
        maxPlayersLimit: 6,
        chatId: CHAT,
        messageId: PROMPT,
      });
    },
  );

  test("the edges of the range are accepted", async () => {
    const h = makeGameCallbacksHarness({ oracleMaxPlayers: 6 });
    playersSession({ gameType: "giveaway" });
    await h.text("1");
    expect(getGameSetupSession(promptKey)).toMatchObject({ waitingFor: "setup", players: 1 });
    playersSession({ gameType: "giveaway" });
    await h.text("6");
    expect(getGameSetupSession(promptKey)).toMatchObject({ waitingFor: "setup", players: 6 });
  });

  test("the oracle limit applies when the session has none", async () => {
    playersSession();
    const h = makeGameCallbacksHarness({ oracleMaxPlayers: 3 });
    const { api } = await h.text("4");
    expect(api.editMessageText.mock.calls[0]?.[2]).toBe(
      "❌ Invalid number of players. Please enter a number between 2 and 3.",
    );
  });

  test("the chat settings choose the defaults of the confirm card", async () => {
    playersSession({ chatId: undefined });
    const h = makeGameCallbacksHarness({
      chatSettings: {
        chat_id: CHAT,
        updated_at: 0,
        coinflip_default_privacy: "private",
        timeout_seconds: 600,
      },
    });
    await h.text("3");
    expect(h.getChatGameSettings.mock.calls).toEqual([[CHAT]]);
    expect(getGameSetupSession(promptKey)).toMatchObject({
      timeoutSeconds: 600,
      isPrivate: true,
    });
  });

  test("the session chat wins over the message chat for the chat settings", async () => {
    playersSession({ chatId: -555 });
    const h = makeGameCallbacksHarness();
    await h.text("3");
    expect(h.getChatGameSettings.mock.calls).toEqual([[-555]]);
  });

  test("a confirm card that cannot be edited is sent and stored under the new message", async () => {
    playersSession();
    const h = makeGameCallbacksHarness();
    const { reply } = await h.text("3", {
      api: {
        editMessageText: mock(async () => {
          throw new Error("edit refused");
        }),
      },
    });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(getGameSetupSession(promptKey)).toBeUndefined();
    expect(getGameSetupSession(`${CHAT}_${SENT}`)).toMatchObject({
      waitingFor: "setup",
      chatId: CHAT,
      messageId: SENT,
      players: 3,
    });
  });

  test("a sent card without ids keeps the prompt target", async () => {
    playersSession();
    const h = makeGameCallbacksHarness();
    await h.text("3", {
      api: {
        editMessageText: mock(async () => {
          throw new Error("edit refused");
        }),
      },
      reply: async () => undefined,
    });
    expect(getGameSetupSession(promptKey)).toMatchObject({ waitingFor: "setup", players: 3 });
  });

  test("a session without a target edits the replied message in the current chat", async () => {
    playersSession({ chatId: undefined, messageId: undefined });
    const h = makeGameCallbacksHarness();
    const { api } = await h.text("3");
    expect(api.editMessageText.mock.calls[0]?.slice(0, 2)).toEqual([CHAT, PROMPT]);
  });

  test("a session without a target in a chat without an id edits chat 0", async () => {
    playersSession({ chatId: undefined, messageId: undefined }, `0_${PROMPT}`);
    const h = makeGameCallbacksHarness();
    const { api } = await h.text("3", { chat: null });
    expect(api.editMessageText.mock.calls[0]?.slice(0, 2)).toEqual([0, PROMPT]);
    expect(getGameSetupSession(`0_${PROMPT}`)).toMatchObject({ chatId: 0, players: 3 });
  });
});

describe("a typed amount", () => {
  const playerCard = (amount: string, usd: string | null, gameType = "coinflip") => [
    CHAT,
    PROMPT,
    buildPlayerSelectionMessage(gameType as "coinflip", amount, "TKN", usd),
    {
      parse_mode: "HTML",
      reply_markup: createPlayerSelectionKeyboard(gameType, amount.replace(/,/g, ""), CREATOR),
    },
  ];

  test("shows the player choice and stores the amount", async () => {
    amountSession({ tokenPriceUSD: 2 });
    const h = makeGameCallbacksHarness();
    const { api } = await h.text("2.5");
    expect(api.editMessageText.mock.calls).toEqual([playerCard("2.5", "$5")]);
    expect(getGameSetupSession(promptKey)).toEqual({
      waitingFor: "setup",
      gameType: "coinflip",
      userBalance: 10,
      amount: "2.5",
      creatorId: CREATOR,
      tokenMint: "mint-fixture",
      tokenTicker: "TKN",
      tokenDecimals: 6,
      contractMinimum: 1,
      tokenPriceUSD: 2,
      chatId: CHAT,
      messageId: PROMPT,
    });
  });

  test("the balance and the minimum themselves are accepted", async () => {
    amountSession({ userBalance: 10, contractMinimum: 10 });
    const h = makeGameCallbacksHarness();
    await h.text("10");
    expect(getGameSetupSession(promptKey)).toMatchObject({ waitingFor: "setup", amount: "10" });
  });

  test.each([
    ["abc", "❌ Invalid amount. Please use /coinflip or /giveaway to try again."],
    ["0", "❌ Invalid amount. Please use /coinflip or /giveaway to try again."],
    ["-1", "❌ Invalid amount. Please use /coinflip or /giveaway to try again."],
    ["10.5", "❌ Amount too high. Please try a lower amount."],
    ["0.5", "❌ Amount below current minimum of 1 TKN."],
  ])("%p is refused and the prompt stays open", async (input, notice) => {
    amountSession();
    const h = makeGameCallbacksHarness();
    const { api } = await h.text(input);
    expect(api.editMessageText.mock.calls).toEqual([
      [CHAT, PROMPT, notice, { parse_mode: "HTML" }],
    ]);
    expect(getGameSetupSession(promptKey)).toMatchObject({
      waitingFor: "amount_input",
      chatId: CHAT,
      messageId: PROMPT,
      userBalance: 10,
    });
  });

  test.each(["$4", "$ 4", "4 USD", "4usd", "4 usd"])(
    "%p is converted with the token price",
    async (input) => {
      amountSession();
      const h = makeGameCallbacksHarness({ price: async () => 2 });
      const { api } = await h.text(input);
      expect(h.fetchTokenPriceUSD.mock.calls).toEqual([[{ tokenMint: "mint-fixture" }]]);
      expect(api.editMessageText.mock.calls).toEqual([playerCard("2", "$4")]);
      expect(getGameSetupSession(promptKey)).toMatchObject({ amount: "2", tokenPriceUSD: 2 });
    },
  );

  test("a USD amount keeps at most six token decimals", async () => {
    amountSession({ tokenDecimals: 9 });
    const h = makeGameCallbacksHarness({ price: async () => 3 });
    await h.text("$10");
    expect(getGameSetupSession(promptKey)?.amount).toBe("3.333333");
  });

  test("a USD amount keeps the token decimals when they are fewer", async () => {
    amountSession({ tokenDecimals: 2 });
    const h = makeGameCallbacksHarness({ price: async () => 3 });
    const { api } = await h.text("$10");
    expect(getGameSetupSession(promptKey)?.amount).toBe("3.33");
    expect(String(api.editMessageText.mock.calls[0]?.[2])).toContain("Amount: <b>3.33 TKN</b>");
  });

  test("a USD amount without a session token uses the default token price", async () => {
    amountSession({ tokenMint: undefined });
    const h = makeGameCallbacksHarness({ price: async () => 2 });
    await h.text("$4");
    expect(h.fetchTokenPriceUSD.mock.calls).toEqual([[{ tokenMint: DEFAULT_TOKEN_MINT }]]);
  });

  test.each(["$0", "0 USD", `$${"9".repeat(19)}`, `$1.${"0".repeat(18)}`])(
    "%p is not a USD amount it can use",
    async (input) => {
      amountSession();
      const h = makeGameCallbacksHarness({ price: async () => 2 });
      const { api } = await h.text(input);
      expect(api.editMessageText.mock.calls[0]?.[2]).toBe(
        "❌ Invalid USD amount. Try something like <code>$10</code>.",
      );
      expect(h.fetchTokenPriceUSD).not.toHaveBeenCalled();
    },
  );

  test("eighteen USD digits are still accepted", async () => {
    amountSession({ userBalance: 1e20 });
    const h = makeGameCallbacksHarness({ price: async () => 1 });
    await h.text(`$${"1".repeat(18)}`);
    expect(getGameSetupSession(promptKey)?.waitingFor).toBe("setup");
  });

  test.each([null, 0, -2, Number.NaN, Number.POSITIVE_INFINITY])(
    "a USD amount with a token price of %p asks for the token amount",
    async (price) => {
      amountSession();
      const h = makeGameCallbacksHarness({ price: async () => price });
      const { api } = await h.text("$4");
      expect(api.editMessageText.mock.calls[0]?.[2]).toBe(
        "❌ USD pricing unavailable for TKN. Please enter the amount in TKN.",
      );
      expect(getGameSetupSession(promptKey)?.waitingFor).toBe("amount_input");
    },
  );

  test("a token amount uses the stored price before fetching one", async () => {
    amountSession({ tokenPriceUSD: 4 });
    const h = makeGameCallbacksHarness({ price: async () => 9 });
    await h.text("2");
    expect(h.fetchTokenPriceUSD).not.toHaveBeenCalled();
    expect(getGameSetupSession(promptKey)?.tokenPriceUSD).toBe(4);
  });

  test("a token amount without a stored price fetches one for the default token", async () => {
    amountSession({ tokenMint: undefined });
    const h = makeGameCallbacksHarness({ price: async () => 2 });
    const { api } = await h.text("3");
    expect(h.fetchTokenPriceUSD.mock.calls).toEqual([[{ tokenMint: DEFAULT_TOKEN_MINT }]]);
    expect(String(api.editMessageText.mock.calls[0]?.[2])).toContain("($6)");
  });

  test("a token amount without any price stores none", async () => {
    amountSession();
    const h = makeGameCallbacksHarness();
    const { api } = await h.text("3");
    expect(String(api.editMessageText.mock.calls[0]?.[2])).toContain("Amount: <b>3 TKN</b>\n");
    expect(getGameSetupSession(promptKey)?.tokenPriceUSD).toBeUndefined();
  });

  test("the shown amount keeps the typed decimals up to the token decimals", async () => {
    amountSession({ tokenDecimals: 2, userBalance: 5_000 });
    const h = makeGameCallbacksHarness();
    const { api } = await h.text("1234.5");
    expect(String(api.editMessageText.mock.calls[0]?.[2])).toContain("Amount: <b>1,234.5 TKN</b>");
    amountSession({ tokenDecimals: 2, userBalance: 5_000 });
    const again = await h.text("1.239");
    expect(String(again.api.editMessageText.mock.calls[0]?.[2])).toContain(
      "Amount: <b>1.24 TKN</b>",
    );
  });

  test("a giveaway amount shows the giveaway player choice", async () => {
    amountSession({ gameType: "giveaway" });
    const h = makeGameCallbacksHarness();
    const { api } = await h.text("2");
    expect(api.editMessageText.mock.calls).toEqual([playerCard("2", null, "giveaway")]);
  });

  test("an error while handling the reply passes it on", async () => {
    amountSession();
    const h = makeGameCallbacksHarness();
    const { next } = await h.text("2", {
      api: {
        editMessageText: mock(async () => {
          throw new Error("edit refused");
        }),
      },
      reply: async () => {
        throw new Error("reply refused");
      },
    });
    expect(next).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toBe("Error in text input handler:");
  });
});
