import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import { PublicKey } from "#solana";
import { GAME_SETUP_COPY } from "../src/handlers/game-setup";
import {
  decodeGameConfirmPayload,
  encodeGameConfirmPayload,
  encodeMinPlayersChangePayload,
  encodePlayersSelectionPayload,
  encodeTimeoutChangePayload,
  encodeVisibilityPayload,
} from "../src/utils/callback-data";
import { INPUT_TIMEOUT_MS } from "../src/utils/constants";
import { getGameOperationQueue } from "../src/utils/telegram-rate-limiter";
import {
  clearAllGameSetupSessions,
  getGameSetupSession,
  upsertGameSetupSession,
} from "../src/utils/user-state";
import { fake } from "./helpers/fakes";
import {
  HARNESS_CHAT,
  HARNESS_CREATOR,
  HARNESS_MESSAGE,
  makeGameCallbacksHarness,
  seedHarnessSession,
} from "./helpers/game-callbacks-harness";

const GAME_PDA = new PublicKey(new Uint8Array(32).fill(7));
const GAME_ADDR = GAME_PDA.toBase58();

const requirePayload = (value: string | null): string => {
  expect(value).not.toBeNull();
  return value ?? "";
};

const getConfirmAmount = (options: unknown) => {
  const markup = options as {
    reply_markup: { inline_keyboard: readonly (readonly { callback_data?: string }[])[] };
  };
  const confirm = markup.reply_markup.inline_keyboard
    .flat()
    .find((button) => button.callback_data?.startsWith("cg|"));
  return decodeGameConfirmPayload(confirm?.callback_data)?.amount;
};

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

describe("game-callbacks survivors", () => {
  test("generic callback logs missing data and skipped callbacks, and handles missing callbackQuery", async () => {
    const h = makeGameCallbacksHarness();
    const next = mock(async () => {});
    await h.module.__test_handleGenericGameCallback(fake<Context>({}), next);
    expect(logSpy).toHaveBeenCalledWith("📢 Generic callback handler received:", "");
    expect(next).toHaveBeenCalledTimes(1);

    logSpy.mockClear();
    const skipped = await h.generic("noop");
    expect(logSpy).toHaveBeenCalledWith("🔄 Calling next() for non-game callback:", "noop");
    expect(skipped.next).toHaveBeenCalledTimes(1);
  });

  test("logs completed-game update failures and handles refresh with undefined game row", async () => {
    const h = makeGameCallbacksHarness({
      db: {
        getGame: mock(() => ({
          game_address: GAME_ADDR,
          status: "completed",
          winner_address: "WINNER",
        })),
      },
      manager: {
        updateGameMessageFromData: mock(async () => {
          throw new Error("telegram failed");
        }),
      },
    });
    const call = await h.generic(`join_${GAME_ADDR}`);
    expect(errorSpy).toHaveBeenCalledWith(
      "Error updating completed game message:",
      expect.any(Error),
    );
    expect(call.answerCallbackQuery).toHaveBeenCalledWith("Failed to update game message");

    // Refresh when gameDb returns undefined on the second lookup (after hydration).
    let getCalls = 0;
    const refreshHarness = makeGameCallbacksHarness({
      db: {
        getGame: mock(() => {
          getCalls += 1;
          return getCalls === 1 ? { game_address: GAME_ADDR, status: "active" } : undefined;
        }),
      },
    });
    const refreshed = await refreshHarness.generic(`refresh_${GAME_ADDR}`);
    expect(refreshed.answerCallbackQuery).toHaveBeenCalledWith("Game status refreshed!");
  });

  test("handleJoinGame handles missing chat/from/callbackQuery, preserves inner @ in username, and passes lock label", async () => {
    const h = makeGameCallbacksHarness({
      manager: {
        getActiveGameMessages: mock(() => undefined),
      },
    });
    const queue = getGameOperationQueue();
    const lockSpy = spyOn(queue, "withLock");
    try {
      const pda = GAME_PDA;
      const game = {
        game_address: GAME_ADDR,
        status: "active",
        game_type: "coinflip",
        amount: 1_000_000,
        token_ticker: "TKN",
      };

      // Missing chat and from: no throw, passes undefined chat and null displayName, uses "player join" lock.
      await h.module.__test_handleJoinGame(
        fake<Context>({
          answerCallbackQuery: mock(async () => true),
        }),
        pda,
        7n,
        game,
      );
      expect(h.manager.joinGame).toHaveBeenCalledWith(GAME_ADDR, 7n, undefined, null);
      expect(lockSpy).toHaveBeenCalledWith(GAME_ADDR, "player join", expect.any(Function));

      // Cross-group join with missing callbackQuery and username containing internal @.
      await h.module.__test_handleJoinGame(
        fake<Context>({
          chat: { id: -200, type: "supergroup" },
          from: { id: 8, username: "@@alice@bob" },
          answerCallbackQuery: mock(async () => true),
        }),
        pda,
        8n,
        game,
      );
      expect(h.manager.createGameMessage).toHaveBeenCalledWith(
        expect.anything(),
        GAME_ADDR,
        "Coinflip",
        1_000_000,
        "@creator",
        "TKN",
        "Active",
        undefined,
      );
      expect(h.manager.joinGame).toHaveBeenCalledWith(GAME_ADDR, 8n, -200, "@alice@bob");
      expect(h.manager.primeUsernameCache).toHaveBeenCalledWith(
        expect.anything(),
        "8",
        "@alice@bob",
        true,
      );

      // Cross-group join with callbackQuery present but message missing.
      await h.module.__test_handleJoinGame(
        fake<Context>({
          chat: { id: -201, type: "supergroup" },
          from: { id: 9, first_name: "Bob" },
          callbackQuery: { id: "cb", data: `join_${GAME_ADDR}` },
          answerCallbackQuery: mock(async () => true),
        }),
        pda,
        9n,
        game,
      );
      expect(h.manager.primeUsernameCache).toHaveBeenCalledWith(
        expect.anything(),
        "9",
        "Bob",
        false,
      );

      // Normalization strips only leading at-signs, even for a noncanonical update.
      await h.module.__test_handleJoinGame(
        fake<Context>({
          from: { id: 10, username: "alice@bob" },
          answerCallbackQuery: mock(async () => true),
        }),
        pda,
        10n,
        game,
      );
      expect(h.manager.primeUsernameCache).toHaveBeenCalledWith(
        expect.anything(),
        "10",
        "@alice@bob",
        true,
      );
    } finally {
      lockSpy.mockRestore();
    }
  });

  test("text input guards missing message/text/reply_to, trims input, logs players, and defaults missing amount", async () => {
    const h = makeGameCallbacksHarness();
    const middleware = h.module.createTextInputMiddleware();

    // Missing message entirely -> calls next().
    const next1 = mock(async () => {});
    await middleware(fake<Context>({ from: { id: 7 } }), next1);
    expect(next1).toHaveBeenCalledTimes(1);

    // Message without text -> calls next().
    const next2 = mock(async () => {});
    await middleware(fake<Context>({ from: { id: 7 }, message: { message_id: 1 } }), next2);
    expect(next2).toHaveBeenCalledTimes(1);

    // Message with text but no reply_to_message even if a stale undefined-key session exists.
    upsertGameSetupSession(`${HARNESS_CHAT}_undefined`, {
      waitingFor: "amount_input",
      gameType: "coinflip",
      creatorId: HARNESS_CREATOR,
      userBalance: 10,
      chatId: HARNESS_CHAT,
    });
    const noReply = await h.text("5", { replyTo: null });
    expect(noReply.next).toHaveBeenCalledTimes(1);

    // next() throwing inside handleGameSetupTextInput triggers catch -> guardedNext logs label.
    const throwingNext = mock(async () => {
      throw new Error("downstream fail");
    });
    await middleware(fake<Context>({ from: { id: 7 } }), throwingNext);
    expect(
      warnSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes("game-setup-text-input")),
    ).toBe(true);

    // players_input with undefined amount defaults to "0" and logs parsed players.
    seedHarnessSession({
      waitingFor: "players_input",
      gameType: "coinflip",
      amount: undefined,
      maxPlayersLimit: 6,
      minPlayers: 6,
    });
    const playersCall = await h.text("  4  ");
    expect(logSpy).toHaveBeenCalledWith(
      '🔍 Custom players input: "4" -> 4 (gameType: coinflip, min: 2, max: 6)',
    );
    expect(String(playersCall.api.editMessageText.mock.calls[0]?.[2])).toContain("0 TKN");
    expect(getConfirmAmount(playersCall.api.editMessageText.mock.calls[0]?.[3])).toBe("0");
  });

  test("amount_input validates anchored USD formats, decimals, huge numbers, and non-finite prices", async () => {
    const h = makeGameCallbacksHarness({ price: async () => 2 });

    // Trims whitespace and accepts decimal USD ($10.5 -> 5.25 TKN).
    seedHarnessSession({ waitingFor: "amount_input", userBalance: 100 });
    const decUsd = await h.text("  $10.5  ");
    expect(String(decUsd.api.editMessageText.mock.calls[0]?.[2])).toContain("5.25 TKN");

    // Multi-digit decimal USD suffix ("10.25 USD" -> 5.125 TKN).
    seedHarnessSession({ waitingFor: "amount_input", userBalance: 100 });
    const suffixUsd = await h.text("10.25 USD");
    expect(String(suffixUsd.api.editMessageText.mock.calls[0]?.[2])).toContain("5.125 TKN");

    // Unanchored USD strings with non-numeric prefixes must NOT match USD regexes.
    for (const bad of ["foo $10", "$10 foo", "foo 10 USD"]) {
      seedHarnessSession({ waitingFor: "amount_input", userBalance: 100 });
      const res = await h.text(bad);
      const text = String(res.api.editMessageText.mock.calls[0]?.[2]);
      expect(text).not.toContain("Choose Maximum Players");
    }
    for (const nonUsd of ["10 USD foo", "10.ab USD"]) {
      seedHarnessSession({ waitingFor: "amount_input", userBalance: 100 });
      const res = await h.text(nonUsd);
      // Falls back to Number.parseFloat(...) === 10 tokens (not 5 tokens from USD conversion).
      expect(String(res.api.editMessageText.mock.calls[0]?.[2])).toContain("10 TKN");
    }

    // Overflowing USD string (Infinity) falls out of isUsdInput and hits amount-too-high.
    seedHarnessSession({ waitingFor: "amount_input", userBalance: 100 });
    const huge = await h.text(`${"9".repeat(310)} USD`);
    expect(String(huge.api.editMessageText.mock.calls[0]?.[2])).toBe(
      "❌ Amount too high. Please try a lower amount.",
    );

    // Non-finite price (Infinity) returns USD pricing unavailable.
    const infPrice = makeGameCallbacksHarness({ price: async () => Number.POSITIVE_INFINITY });
    seedHarnessSession({ waitingFor: "amount_input", userBalance: 100 });
    const infRes = await infPrice.text("$10");
    expect(String(infRes.api.editMessageText.mock.calls[0]?.[2])).toContain(
      "USD pricing unavailable",
    );
  });

  test("formatUsdApproximation and resolveTokenPriceUSDForSetup handle edge values and thrown price lookups", async () => {
    // Price lookup throws -> falls back to null (no USD approximation, undefined tokenPriceUSD).
    const throwingPrice = makeGameCallbacksHarness({
      price: async () => {
        throw new Error("price api down");
      },
    });
    seedHarnessSession({ tokenPriceUSD: undefined });
    const resThrow = await throwingPrice.invoke(`amount_coinflip_2_${HARNESS_CREATOR}`);
    expect(String(resThrow.editMessageText.mock.calls[0]?.[0])).not.toContain("($");
    expect(
      getGameSetupSession(`${HARNESS_CHAT}_${HARNESS_MESSAGE}`)?.tokenPriceUSD,
    ).toBeUndefined();

    // Negative amount with negative price must NOT produce a positive USD value.
    const negHarness = makeGameCallbacksHarness({ price: async () => -2 });
    seedHarnessSession({ waitingFor: "players_input", amount: "-5", tokenPriceUSD: undefined });
    const resNeg = await negHarness.text("4");
    expect(String(resNeg.api.editMessageText.mock.calls[0]?.[2])).not.toContain("($");

    // Overflowing amount * price (Infinity) must NOT produce USD text.
    const ovfHarness = makeGameCallbacksHarness({ price: async () => 10 });
    seedHarnessSession({ waitingFor: "players_input", amount: "1e308", tokenPriceUSD: undefined });
    const resOvf = await ovfHarness.text("4");
    expect(String(resOvf.api.editMessageText.mock.calls[0]?.[2])).not.toContain("($");

    // Underflowing amount * price (0) must NOT produce "$0".
    const udfHarness = makeGameCallbacksHarness({ price: async () => 0.1 });
    seedHarnessSession({
      waitingFor: "players_input",
      amount: String(Number.MIN_VALUE),
      tokenPriceUSD: undefined,
    });
    const resUdf = await udfHarness.text("4");
    expect(String(resUdf.api.editMessageText.mock.calls[0]?.[2])).not.toContain("($");
  });

  test("confirm-menu callbacks log exact logLabels on edit failure, clamp with maxPlayersLimit, handle missing message/session, and preserve session fields", async () => {
    const editError = new Error("Bad Request: message can't be edited");

    const cases = [
      {
        data: requirePayload(
          encodePlayersSelectionPayload({
            gameType: "coinflip",
            amount: "2",
            players: 4,
            creatorId: HARNESS_CREATOR,
          }),
        ),
        label: "players_confirm_menu",
      },
      {
        data: `players_coinflip_2_4_${HARNESS_CREATOR}`,
        label: "players_confirm_menu",
      },
      {
        data: requirePayload(
          encodeVisibilityPayload({
            gameType: "coinflip",
            amount: "2",
            players: 4,
            isPrivate: true,
            creatorId: HARNESS_CREATOR,
          }),
        ),
        label: "confirm_visibility_toggle",
      },
      {
        data: requirePayload(
          encodeTimeoutChangePayload({
            gameType: "coinflip",
            amount: "2",
            players: 4,
            deltaMinutes: 5,
            creatorId: HARNESS_CREATOR,
          }),
        ),
        label: "confirm_timeout_update",
      },
      {
        data: requirePayload(
          encodeMinPlayersChangePayload({
            gameType: "coinflip",
            amount: "2",
            players: 4,
            deltaPlayers: 1,
            creatorId: HARNESS_CREATOR,
          }),
        ),
        label: "confirm_min_players_update",
      },
    ];

    for (const c of cases) {
      warnSpy.mockClear();
      clearAllGameSetupSessions();
      const h = makeGameCallbacksHarness({ oracleMaxPlayers: 20 });
      seedHarnessSession({ contractMinimum: 0.25, maxPlayersLimit: 5, minPlayers: 2 });
      await h.invoke(c.data, { editError });
      expect(
        warnSpy.mock.calls.some((args: unknown[]) => String(args[0]).startsWith(`${c.label}: `)),
      ).toBe(true);
      expect(getGameSetupSession(`${HARNESS_CHAT}_${HARNESS_MESSAGE}`)?.contractMinimum).toBe(0.25);
    }

    // Missing session AND missing callbackQuery.message on gp| and players_.
    clearAllGameSetupSessions();
    const noSess = makeGameCallbacksHarness({ oracleMaxPlayers: 6 });
    const gp = requirePayload(
      encodePlayersSelectionPayload({
        gameType: "coinflip",
        amount: "2",
        players: 4,
        creatorId: HARNESS_CREATOR,
      }),
    );
    await noSess.invoke(gp, { message: null });
    clearAllGameSetupSessions();
    const withoutCard = await noSess.invoke(`players_coinflip_2_4_${HARNESS_CREATOR}`, {
      message: null,
    });
    expect(withoutCard.answerCallbackQuery.mock.calls).toEqual([[]]);
    expect(getGameSetupSession(`${HARNESS_CHAT}_0`)?.players).toBe(4);

    // A slow edit can cross the state expiry. The refreshed card keeps the
    // player limit that was loaded with the prior setup.
    const key = `${HARNESS_CHAT}_${HARNESS_MESSAGE}`;
    let now = 1_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      for (const c of cases.slice(2)) {
        seedHarnessSession({ maxPlayersLimit: 5 });
        await noSess.invoke(c.data, {
          editError,
          reply: async () => {
            now += INPUT_TIMEOUT_MS + 1;
            expect(getGameSetupSession(key)).toBeUndefined();
            return { chat: { id: HARNESS_CHAT }, message_id: HARNESS_MESSAGE };
          },
        });
        expect(getGameSetupSession(key)?.maxPlayersLimit).toBe(5);
      }
    } finally {
      clock.mockRestore();
    }
  });

  test("confirm_game covers 0-decimal amounts, missing chat/from/hooks, edit/delete warnings, and missing address logLabel", async () => {
    const cgData = requirePayload(
      encodeGameConfirmPayload({
        gameType: "coinflip",
        amount: "10",
        players: 2,
        minPlayers: 2,
        timeoutSeconds: 3_600,
        isPrivate: false,
        creatorId: HARNESS_CREATOR,
      }),
    );

    // 1. Zero-decimal token parses whole amount without fraction.
    const zeroDec = makeGameCallbacksHarness();
    seedHarnessSession({ tokenDecimals: 0, tokenTicker: "ZERO" });
    await zeroDec.invoke(cgData);
    expect(zeroDec.manager.createGame).toHaveBeenCalledWith(
      "coinflip",
      expect.objectContaining({ amount: 10 }),
      2,
      2,
      3_600,
      7n,
      expect.any(Object),
      HARNESS_CHAT,
      undefined,
    );

    // 2. Missing chat and missing from (bypassing creator guard) + missing clearPendingGameCreation.
    const bare = makeGameCallbacksHarness({
      manager: { clearPendingGameCreation: undefined },
      deps: {
        withCreatorContext: (_opts, handler) => async (ctx) =>
          handler(ctx, {
            creatorId: HARNESS_CREATOR,
            userId: 7,
            session: undefined,
            tokenContext: { tokenMint: "mint-fixture", tokenTicker: "TKN", tokenDecimals: 6 },
            updateSession: () => fake({}),
            clearSession: () => {},
          }),
      },
    });
    await bare.invoke(cgData, { chat: null, from: null, message: null });
    expect(bare.manager.createGameMessage).toHaveBeenCalledWith(
      expect.anything(),
      "GAME",
      "Coinflip",
      10_000_000,
      "Unknown",
      "TKN",
      "Active",
      undefined,
      { reserveDelivery: true },
    );
    expect(bare.manager.recoverPendingGameCreationByAddress).not.toHaveBeenCalled();

    // 3. Warnings when clearing markup, setting progress text, and deleting confirmation message fail.
    const warnHarness = makeGameCallbacksHarness();
    seedHarnessSession();
    await warnHarness.invoke(cgData, {
      api: {
        editMessageReplyMarkup: mock(async () => {
          throw new Error("markup err");
        }),
        editMessageText: mock(async () => {
          throw new Error("progress err");
        }),
        deleteMessage: mock(async () => {
          throw new Error("delete err");
        }),
      },
    });
    expect(warnSpy).toHaveBeenCalledWith(
      "Failed to clear confirm keyboard before game creation:",
      expect.any(Error),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      "Failed to set progress text before game creation:",
      expect.any(Error),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      "Could not delete confirmation message:",
      expect.any(Error),
    );

    // 4. Confirmed failure without recoverPendingGameCreationByAddress and without messageId or chatId.
    const recHarness = makeGameCallbacksHarness({
      manager: {
        createGame: mock(async () => ({
          success: false,
          confirmedSignature: "sig",
          gameAddress: GAME_ADDR,
        })),
        recoverPendingGameCreationByAddress: undefined,
      },
    });
    const noMsgDel = mock(async () => true);
    await recHarness.invoke(cgData, { message: null, api: { deleteMessage: noMsgDel } });
    expect(noMsgDel).not.toHaveBeenCalled();

    const noChatDel = mock(async () => true);
    await recHarness.invoke(cgData, { chat: null, api: { deleteMessage: noChatDel } });
    expect(noChatDel).not.toHaveBeenCalled();

    // 5. Missing gameAddress logs confirm_game_missing_address on edit failure.
    warnSpy.mockClear();
    const missingAddr = makeGameCallbacksHarness({
      manager: {
        createGame: mock(async () => ({ success: true, gameAddress: "" })),
      },
    });
    await missingAddr.invoke(cgData, { editError: new Error("edit failed") });
    expect(
      warnSpy.mock.calls.some((args: unknown[]) =>
        String(args[0]).startsWith("confirm_game_missing_address: "),
      ),
    ).toBe(true);

    // 6. Delivery throws after createdGameAddress is set, with recoverPendingGameCreationByAddress omitted.
    const deliveryFail = makeGameCallbacksHarness({
      manager: {
        createGameMessage: mock(async () => {
          throw new Error("delivery failed");
        }),
        recoverPendingGameCreationByAddress: undefined,
      },
    });
    const delCall = await deliveryFail.invoke(cgData);
    expect(delCall.answerCallbackQuery).toHaveBeenCalled();
  });

  test("cancel_game_setup logs errors and back_to_amounts passes tokenMint, handles missing copy/suggestions, and passes amount selection context", async () => {
    const cancelFail = makeGameCallbacksHarness();
    await cancelFail.invoke(`cancel_game_setup_${HARNESS_CREATOR}`, {
      editError: new Error("edit failed"),
      reply: async () => {
        throw new Error("reply failed");
      },
    });
    expect(errorSpy).toHaveBeenCalledWith(
      "Error in creator-protected cancel callback:",
      expect.any(Error),
    );

    // back_to_amounts: passes tokenMint and renders suggestionLabel when configured.
    const withSug = makeGameCallbacksHarness({
      policyMinimum: 1,
      deps: {
        gameSetupCopy: {
          coinflip: { ...GAME_SETUP_COPY.coinflip, suggestionLabel: "Suggested" },
          giveaway: GAME_SETUP_COPY.giveaway,
        },
      },
    });
    seedHarnessSession({ contractMinimum: 1 });
    const backRes = await withSug.invoke(`back_to_amounts_coinflip_${HARNESS_CREATOR}`);
    expect(withSug.fetchTokenPriceUSD).toHaveBeenCalledWith({ tokenMint: "mint-fixture" });
    expect(String(backRes.editMessageText.mock.calls[0]?.[0])).toContain("Suggested:");

    // back_to_amounts with missing gameSetupCopy entry does not throw.
    const missingCopy = makeGameCallbacksHarness({
      deps: { gameSetupCopy: fake({}) },
    });
    seedHarnessSession();
    const withoutCopy = await missingCopy.invoke(`back_to_amounts_coinflip_${HARNESS_CREATOR}`);
    expect(withoutCopy.answerCallbackQuery.mock.calls).toEqual([[]]);
    expect(withoutCopy.editMessageText).toHaveBeenCalledTimes(1);

    // back_to_amounts with missing ctx.from logs error with "amount selection" context.
    errorSpy.mockClear();
    const missingUser = makeGameCallbacksHarness({
      deps: {
        withCreatorContext: (_opts, handler) => async (ctx) =>
          handler(ctx, {
            creatorId: HARNESS_CREATOR,
            userId: 7,
            session: undefined,
            tokenContext: { tokenMint: "mint-fixture", tokenTicker: "TKN", tokenDecimals: 6 },
            updateSession: () => fake({}),
            clearSession: () => {},
          }),
      },
    });
    await missingUser.invoke(`back_to_amounts_coinflip_${HARNESS_CREATOR}`, { from: null });
    expect(
      errorSpy.mock.calls.some((args: unknown[]) => String(args[1]).includes("amount selection")),
    ).toBe(true);
  });
});
