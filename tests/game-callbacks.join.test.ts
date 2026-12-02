import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { PublicKey } from "#solana";
import { JOIN_PENDING_TOAST } from "../src/handlers/game-callbacks";
import { CALLBACK_ANSWER_GRACE_MS } from "../src/utils/context-helpers";
import { clearAllGameSetupSessions } from "../src/utils/user-state";
import { HARNESS_CHAT as CHAT, makeGameCallbacksHarness } from "./helpers/game-callbacks-harness";
import { stubInstantTimers, withinTestDeadline } from "./helpers/timers";

const GAME = "So11111111111111111111111111111111111111112";
const MISSING = Object.assign(new Error("Account does not exist"), {});

const game = (overrides: Record<string, unknown> = {}) => ({
  game_address: GAME,
  status: "active",
  game_type: "coinflip",
  amount: 5,
  token_ticker: "TKN",
  ...overrides,
});

/** A harness whose database knows one game. */
const withGame = (
  row: Record<string, unknown> | null = game(),
  options: Parameters<typeof makeGameCallbacksHarness>[0] = {},
) =>
  makeGameCallbacksHarness({
    ...options,
    db: { getGame: mock((_address: string): unknown => row), ...options.db },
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
});

// Each test uses its own sender, so the join answer suppression of one test
// does not reach another.
let sender = 1_000;
const nextSender = () => ({ id: ++sender, username: "alice" });

describe("generic game callback routing", () => {
  test.each([
    ["empty data", "", { id: 7 }],
    ["missing sender", `join_${GAME}`, null],
  ] as const)("%s passes on", async (_name, data, from) => {
    const h = withGame();
    const { next, answerCallbackQuery } = await h.generic(data, { from });
    expect(next).toHaveBeenCalledTimes(1);
    expect(answerCallbackQuery).not.toHaveBeenCalled();
    expect(h.db.getGame).not.toHaveBeenCalled();
  });

  test.each(["noop", "main_wallet", "swap_x", "nounderscore", "join_", "_x"])(
    "%p passes on without a game lookup",
    async (data) => {
      const h = withGame();
      const { next } = await h.generic(data, { from: nextSender() });
      expect(next).toHaveBeenCalledTimes(1);
      expect(h.db.getGame).not.toHaveBeenCalled();
    },
  );

  test("an unknown action on a known game passes on", async () => {
    const h = withGame();
    const { next, answerCallbackQuery } = await h.generic(`vote_${GAME}`, { from: nextSender() });
    expect(next).toHaveBeenCalledTimes(1);
    expect(answerCallbackQuery).not.toHaveBeenCalled();
  });

  test("an unknown action on an unknown game is not loaded from chain", async () => {
    const h = withGame(null);
    const { answerCallbackQuery, next } = await h.generic(`vote_${GAME}`, { from: nextSender() });
    expect(h.manager.ensureGameDataFromChain).not.toHaveBeenCalled();
    expect(answerCallbackQuery.mock.calls).toEqual([["Game not found or has expired."]]);
    expect(next).not.toHaveBeenCalled();
  });

  test.each(["join", "refresh"])("%s loads an unknown game from chain", async (action) => {
    const h = withGame(null);
    h.manager.ensureGameDataFromChain.mockImplementation(async () => game());
    await h.generic(`${action}_${GAME}`, { from: nextSender() });
    expect(h.manager.ensureGameDataFromChain.mock.calls).toEqual([[GAME]]);
  });

  test("a game that cannot be loaded from chain has expired", async () => {
    const h = withGame(null);
    h.manager.ensureGameDataFromChain.mockImplementation(async () => {
      throw new Error("rpc down");
    });
    const { answerCallbackQuery } = await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(answerCallbackQuery.mock.calls).toEqual([["Game not found or has expired."]]);
  });

  test("a sender without a usable id cannot use the game buttons", async () => {
    const h = withGame();
    const { answerCallbackQuery } = await h.generic(`join_${GAME}`, {
      from: { id: Number.NaN },
    });
    expect(answerCallbackQuery.mock.calls.at(-1)).toEqual([
      "Unable to identify user. Please try again.",
    ]);
    expect(h.manager.joinGame).not.toHaveBeenCalled();
  });

  test("an address that is not a public key is answered as an error", async () => {
    const h = withGame(game({ game_address: "bad" }));
    const { answerCallbackQuery } = await h.generic("join_bad", { from: nextSender() });
    expect(errorSpy.mock.calls[0]?.[0]).toBe("Error in callback join:");
    expect(answerCallbackQuery).toHaveBeenCalledTimes(1);
    expect(h.manager.joinGame).not.toHaveBeenCalled();
  });

  test("a challenge for other players keeps the sender out", async () => {
    const h = withGame(game(), {
      db: {
        getGameChallenge: mock((_address: string): unknown => [
          { telegramId: "1", displayName: "@bob" },
        ]),
      },
    });
    const { answerCallbackQuery } = await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(h.db.getGameChallenge.mock.calls).toEqual([[GAME]]);
    expect(answerCallbackQuery.mock.calls).toEqual([["This challenge is for @bob."]]);
    expect(h.manager.joinGame).not.toHaveBeenCalled();
  });
});

describe("buttons on a finished game", () => {
  const finished = (winner: unknown) => game({ status: "completed", winner_address: winner });

  test.each([
    ["W", "W", "Game completed - message updated!"],
    ["", undefined, "Game completed - message updated!"],
    ["cancelled", "cancelled", "Game cancelled - message updated!"],
  ])("a winner of %p redraws the card", async (winner, shown, toast) => {
    const h = withGame(finished(winner));
    const { ctx, answerCallbackQuery } = await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(h.manager.updateGameMessageFromData.mock.calls).toEqual([
      [ctx, GAME, "Completed", shown],
    ]);
    expect(answerCallbackQuery.mock.calls).toEqual([[toast]]);
  });

  test("a game that is gone when the card is redrawn is reported", async () => {
    const h = withGame(finished("W"));
    h.db.getGame.mockImplementationOnce(() => finished("W")).mockImplementation(() => null);
    const { answerCallbackQuery } = await h.generic(`refresh_${GAME}`, { from: nextSender() });
    expect(answerCallbackQuery.mock.calls).toEqual([
      ["Game data not found - game may have been completed"],
    ]);
    expect(warnSpy.mock.calls).toEqual([[`Game data not found for ${GAME}`]]);
  });

  test("a failed redraw is reported", async () => {
    const h = withGame(finished("W"));
    h.manager.updateGameMessageFromData.mockImplementation(async () => {
      throw new Error("edit refused");
    });
    const { answerCallbackQuery } = await h.generic(`refresh_${GAME}`, { from: nextSender() });
    expect(answerCallbackQuery.mock.calls).toEqual([["Failed to update game message"]]);
  });
});

describe("the refresh button", () => {
  test("redraws the card from one account fetch", async () => {
    const account = { ticketsCount: 1 };
    const h = withGame();
    h.program.account.game.fetch.mockImplementation(async () => account);
    const { ctx, answerCallbackQuery } = await h.generic(`refresh_${GAME}`, {
      from: nextSender(),
    });
    expect(h.program.account.game.fetch.mock.calls).toEqual([[new PublicKey(GAME)]]);
    expect(h.manager.updateGameMessageFromData.mock.calls).toEqual([
      [ctx, GAME, "Active", undefined, undefined, undefined, { gameAccount: account }],
    ]);
    expect(answerCallbackQuery.mock.calls).toEqual([["Game status refreshed!"]]);
  });

  test.each([
    ["token mismatch", { isValid: false, error: "Token mismatch" }, "Token mismatch"],
    ["unclassified error", { isValid: false }, "Invalid game data"],
  ])("invalid game data is refused on %s", async (_name, validation, toast) => {
    const h = withGame(game(), { deps: { validateGameTokenData: () => validation } });
    const { answerCallbackQuery } = await h.generic(`refresh_${GAME}`, { from: nextSender() });
    expect(answerCallbackQuery.mock.calls).toEqual([[toast]]);
    expect(h.program.account.game.fetch).not.toHaveBeenCalled();
  });

  test("a game completed after the lookup is not refreshed", async () => {
    const h = withGame();
    h.db.getGame
      .mockImplementationOnce(() => game())
      .mockImplementation(() => game({ status: "completed" }));
    const { answerCallbackQuery } = await h.generic(`refresh_${GAME}`, { from: nextSender() });
    expect(answerCallbackQuery.mock.calls).toEqual([["This game has already been completed!"]]);
    expect(h.program.account.game.fetch).not.toHaveBeenCalled();
  });

  test("a closed game is no longer active", async () => {
    const h = withGame();
    h.program.account.game.fetch.mockImplementation(async () => {
      throw MISSING;
    });
    const { answerCallbackQuery } = await h.generic(`refresh_${GAME}`, { from: nextSender() });
    expect(answerCallbackQuery.mock.calls).toEqual([["This game is no longer active!"]]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("other fetch errors are logged and reported", async () => {
    const h = withGame();
    const error = new Error("rpc down");
    h.program.account.game.fetch.mockImplementation(async () => {
      throw error;
    });
    const { answerCallbackQuery } = await h.generic(`refresh_${GAME}`, { from: nextSender() });
    expect(answerCallbackQuery.mock.calls).toEqual([["Error refreshing game status!"]]);
    expect(errorSpy.mock.calls).toEqual([[`Error refreshing game ${GAME}:`, error]]);
  });
});

describe("the join button", () => {
  test("joins, answers with the ticket count and redraws the card", async () => {
    const account = { ticketsCount: 1, maxTickets: 2 };
    const h = withGame();
    h.manager.joinGame.mockImplementation(async () => ({
      success: true,
      ticketsCount: 3,
      maxTickets: 4,
      gameAccount: account,
    }));
    const from = nextSender();
    const { ctx, answerCallbackQuery } = await h.generic(`join_${GAME}`, { from });
    expect(h.manager.joinGame.mock.calls).toEqual([[GAME, BigInt(from.id), CHAT, "@alice"]]);
    expect(h.program.account.game.fetch).not.toHaveBeenCalled();
    expect(answerCallbackQuery.mock.calls).toEqual([["✅ Joined! (3/4)"]]);
    expect(h.manager.updateGameMessageFromData.mock.calls).toEqual([
      [ctx, GAME, "Active", undefined, undefined, undefined, { gameAccount: account }],
    ]);
    expect(h.wallet.getKeyPair).toHaveBeenCalledTimes(1);
    expect(h.db.savePlayerMapping.mock.calls).toEqual([["PLAYER", String(from.id), "@alice"]]);
    expect(h.manager.primeUsernameCache.mock.calls).toEqual([
      [ctx, String(from.id), "@alice", true],
    ]);
  });

  test("the ticket count comes from the account when the join result has none", async () => {
    const h = withGame();
    h.manager.joinGame.mockImplementation(async () => ({ success: true }));
    h.program.account.game.fetch.mockImplementation(async () => ({
      ticketsCount: 2,
      maxTickets: 5,
    }));
    const { answerCallbackQuery } = await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(h.program.account.game.fetch.mock.calls).toEqual([[new PublicKey(GAME)]]);
    expect(answerCallbackQuery.mock.calls).toEqual([["✅ Joined! (2/5)"]]);
  });

  test("an account without counts shows 0/0", async () => {
    const h = withGame();
    h.manager.joinGame.mockImplementation(async () => ({ success: true }));
    const { answerCallbackQuery } = await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(answerCallbackQuery.mock.calls).toEqual([["✅ Joined! (0/0)"]]);
  });

  test("a game closed right after the join only says joined", async () => {
    const h = withGame();
    h.manager.joinGame.mockImplementation(async () => ({ success: true }));
    h.program.account.game.fetch.mockImplementation(async () => {
      throw MISSING;
    });
    const { answerCallbackQuery } = await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(answerCallbackQuery.mock.calls).toEqual([["✅ Joined!"]]);
    expect(h.manager.updateGameMessageFromData).not.toHaveBeenCalled();
  });

  test("another fetch error after the join is answered as an error", async () => {
    const h = withGame();
    h.manager.joinGame.mockImplementation(async () => ({ success: true }));
    h.program.account.game.fetch.mockImplementation(async () => {
      throw new Error("rpc down");
    });
    const { answerCallbackQuery } = await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(errorSpy.mock.calls[0]?.[0]).toBe("Error in callback join:");
    expect(answerCallbackQuery).toHaveBeenCalledTimes(1);
    expect(answerCallbackQuery.mock.calls[0]?.[0]).not.toContain("Joined");
  });

  test("a join that finds the game closed is no longer active", async () => {
    const h = withGame();
    h.manager.joinGame.mockImplementation(async () => {
      throw MISSING;
    });
    const { answerCallbackQuery } = await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(answerCallbackQuery.mock.calls).toEqual([["This game is no longer active!"]]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test.each([
    ["completed", "This game has already been completed!"],
    ["expired", "This game is no longer active!"],
  ])("a stored game that is %s is refused", async (status, toast) => {
    const h = withGame(game({ status }));
    // The generic route sends a completed game to the redraw, so call the join directly.
    const { ctx, answerCallbackQuery } = await h.generic("noop", { from: nextSender() });
    await h.module.__test_handleJoinGame(ctx, new PublicKey(GAME), 1n, game({ status }));
    expect(answerCallbackQuery.mock.calls).toEqual([[toast]]);
    expect(h.manager.joinGame).not.toHaveBeenCalled();
  });

  test("a game that the stored row says is completed is refused even if the card is active", async () => {
    const h = withGame(game({ status: "completed" }));
    const { ctx, answerCallbackQuery } = await h.generic("noop", { from: nextSender() });
    await h.module.__test_handleJoinGame(ctx, new PublicKey(GAME), 1n, game());
    expect(answerCallbackQuery.mock.calls).toEqual([["This game has already been completed!"]]);
  });

  test.each([
    ["Game already completed", "This game has already been completed!"],
    ["game is already full", "This game is already full!"],
    ["Game is no longer active", "This game is no longer active!"],
    ["Game not found or has expired", "This game is no longer active!"],
    ["join still pending", "Your join is still confirming on Solana. Tap Refresh in a moment."],
    [
      "You need 0.01 SOL more to join this game",
      "❌ Not enough SOL for network fees to join. Add SOL and try again.",
    ],
    ["missing SOL fee", "❌ Not enough SOL for network fees to join. Add SOL and try again."],
    [
      "Please add a small amount of SOL",
      "❌ Not enough SOL for network fees to join. Add SOL and try again.",
    ],
    ["add SOL first", "❌ Not enough SOL for network fees to join. Add SOL and try again."],
    ["Not enough tokens", "❌ Not enough TKN to join this game. Check /balance and try again."],
    [
      "You don't have any TKN",
      "❌ Not enough TKN to join this game. Check /balance and try again.",
    ],
    [
      "Balance below the required stake",
      "❌ Not enough TKN to join this game. Check /balance and try again.",
    ],
    ["Your balance: 1 TKN", "❌ Not enough TKN to join this game. Check /balance and try again."],
    ["internal: stack trace", "Failed to join game. Please try again."],
    [undefined, "Failed to join game. Please try again."],
  ])("a join error %p is shown as %p", async (error, toast) => {
    const h = withGame();
    h.manager.joinGame.mockImplementation(async () => ({ success: false, error }));
    const { answerCallbackQuery } = await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(answerCallbackQuery.mock.calls).toEqual([[toast]]);
  });

  test("a join error names the default ticker when the game has none", async () => {
    const h = withGame(game({ token_ticker: "" }));
    h.manager.joinGame.mockImplementation(async () => ({ success: false, error: "not enough" }));
    const { answerCallbackQuery } = await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(answerCallbackQuery.mock.calls).toEqual([
      ["❌ Not enough tokens to join this game. Check /balance and try again."],
    ]);
  });

  test("a failed join logs its reason", async () => {
    const h = withGame();
    h.manager.joinGame.mockImplementation(async () => ({ success: false }));
    const from = nextSender();
    await h.generic(`join_${GAME}`, { from });
    expect(warnSpy.mock.calls).toContainEqual([
      `Join failed for game ${GAME} (user ${from.id}): no reason given`,
    ]);
  });

  test("a second join redraws a missing card and says so", async () => {
    const h = withGame();
    h.manager.joinGame.mockImplementation(async () => ({
      success: false,
      error: "Player Already Joined",
    }));
    const { ctx, answerCallbackQuery } = await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(h.manager.updateGameMessageFromData.mock.calls).toEqual([[ctx, GAME, "Active"]]);
    expect(answerCallbackQuery.mock.calls).toEqual([["You already joined this game."]]);
  });

  test("a failed redraw after a second join is only logged", async () => {
    const h = withGame();
    h.manager.joinGame.mockImplementation(async () => ({
      success: false,
      error: "already joined",
    }));
    h.manager.updateGameMessageFromData.mockImplementation(async () => {
      throw new Error("edit refused");
    });
    const { answerCallbackQuery } = await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(answerCallbackQuery.mock.calls).toEqual([["You already joined this game."]]);
    expect(String(warnSpy.mock.calls[0]?.[0])).toBe(
      `Error recreating missing game message for ${GAME} after duplicate join:`,
    );
  });

  test("a second answer for the same player and game within seven seconds is dropped", async () => {
    const h = withGame(game({ status: "expired" }));
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const from = nextSender();
      const first = await h.generic(`join_${GAME}`, { from });
      now += 6_999;
      const second = await h.generic(`join_${GAME}`, { from });
      now += 1;
      const third = await h.generic(`join_${GAME}`, { from });
      expect(first.answerCallbackQuery.mock.calls).toEqual([["This game is no longer active!"]]);
      // The grace answer still closes the spinner without text.
      expect(second.answerCallbackQuery.mock.calls).toEqual([[]]);
      expect(third.answerCallbackQuery.mock.calls).toEqual([["This game is no longer active!"]]);
    } finally {
      Date.now = realNow;
    }
  });

  test("the answer suppression is kept per player", async () => {
    const h = withGame(game({ status: "expired" }));
    const first = await h.generic(`join_${GAME}`, { from: nextSender() });
    const second = await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(first.answerCallbackQuery.mock.calls).toEqual([["This game is no longer active!"]]);
    expect(second.answerCallbackQuery.mock.calls).toEqual([["This game is no longer active!"]]);
  });

  test("prunes a different player's answer at seven seconds, but not before", async () => {
    const h = withGame(game({ status: "expired" }));
    let now = 1_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const deleteEntry = spyOn(Map.prototype, "delete");
    const from = nextSender();
    const key = `${GAME}:${from.id}`;
    try {
      await h.generic(`join_${GAME}`, { from });
      now += 6_999;
      await h.generic(`join_${GAME}`, { from: nextSender() });
      expect(deleteEntry).not.toHaveBeenCalledWith(key);
      now += 1;
      await h.generic(`join_${GAME}`, { from: nextSender() });
      expect(deleteEntry).toHaveBeenCalledWith(key);
    } finally {
      deleteEntry.mockRestore();
      clock.mockRestore();
    }
  });
});

describe("a join from a chat without the game card", () => {
  test.each([
    ["no card anywhere", undefined],
    ["a card in another chat", new Map([[-1, 1]])],
  ])("recreates the card with %s", async (_name, messages) => {
    const h = withGame(game({ game_type: "giveaway", token_ticker: "" }));
    h.manager.getActiveGameMessages.mockImplementation(() => messages);
    const { ctx } = await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(h.manager.getActiveGameMessages.mock.calls).toEqual([[GAME]]);
    expect(h.manager.getGameCreatorUsername.mock.calls).toEqual([[ctx, GAME]]);
    expect(h.manager.createGameMessage.mock.calls).toEqual([
      [ctx, GAME, "Giveaway", 5, "@creator", "TOKENS", "Active", 5],
    ]);
  });

  test("a game without a type is labelled Game", async () => {
    const h = withGame(game({ game_type: undefined }));
    h.manager.getActiveGameMessages.mockImplementation(() => undefined);
    await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(h.manager.createGameMessage.mock.calls[0]?.slice(2, 6)).toEqual([
      "Game",
      5,
      "@creator",
      "TKN",
    ]);
  });

  test("a failed card is logged and the join goes on", async () => {
    const h = withGame();
    h.manager.getActiveGameMessages.mockImplementation(() => undefined);
    h.manager.createGameMessage.mockImplementation(async () => {
      throw new Error("send refused");
    });
    await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(String(warnSpy.mock.calls[0]?.[0])).toBe("Failed to recreate game message:");
    expect(h.manager.joinGame).toHaveBeenCalledTimes(1);
  });

  test("a chat that already has the card gets no new one", async () => {
    const h = withGame();
    await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(h.manager.createGameMessage).not.toHaveBeenCalled();
  });

  test("a callback without a chat neither checks nor recreates a card", async () => {
    const h = withGame();
    await h.generic(`join_${GAME}`, { from: nextSender(), chat: null });
    expect(h.manager.getActiveGameMessages).not.toHaveBeenCalled();
    expect(h.manager.joinGame.mock.calls[0]?.[2]).toBeUndefined();
  });
});

describe("the joining player's name", () => {
  test.each([
    ["padded handle", { username: "  @@bob " }, "@bob", true],
    ["only at-signs", { username: "@@" }, null, true],
    [
      "full name without a handle",
      { username: "  ", first_name: " Ann ", last_name: " Lee " },
      "Ann Lee",
      false,
    ],
    ["just first name", { first_name: "Ann" }, "Ann", false],
    ["just last name", { last_name: "Lee" }, "Lee", false],
    ["all whitespace", { first_name: " ", last_name: "" }, null, false],
    ["non-string name", { first_name: 5 }, null, false],
  ])("uses the expected display name for %s", async (_case, fields, name, isHandle) => {
    const h = withGame();
    const from = { id: ++sender, ...fields };
    const { ctx } = await h.generic(`join_${GAME}`, { from });
    expect(h.manager.primeUsernameCache.mock.calls).toEqual(
      name ? [[ctx, String(from.id), name, isHandle]] : [],
    );
    expect(h.db.savePlayerMapping.mock.calls).toEqual([["PLAYER", String(from.id), name]]);
    expect(h.manager.joinGame.mock.calls[0]?.[3]).toBe(name);
  });

  test("a failed player mapping is logged and the join goes on", async () => {
    const h = withGame(game(), {
      wallet: {
        getKeyPair: mock(async () => {
          throw new Error("no wallet");
        }),
      },
    });
    await h.generic(`join_${GAME}`, { from: nextSender() });
    expect(String(warnSpy.mock.calls[0]?.[0])).toBe(
      "Failed to persist player mapping when joining game:",
    );
    expect(h.db.savePlayerMapping).not.toHaveBeenCalled();
    expect(h.manager.joinGame).toHaveBeenCalledTimes(1);
  });
});

describe("a slow join", () => {
  const finishAfterPendingAnswer = async (result: Record<string, unknown>) => {
    const h = withGame();
    const outcome = Promise.withResolvers<Record<string, unknown>>();
    const answer = Promise.withResolvers<void>();
    h.manager.joinGame.mockImplementation(() => outcome.promise);
    const timers = stubInstantTimers((delay) => delay === CALLBACK_ANSWER_GRACE_MS);
    try {
      const running = h.generic(`join_${GAME}`, { from: nextSender(), onAnswer: answer.resolve });
      try {
        await withinTestDeadline(answer.promise, "pending join answer");
      } finally {
        outcome.resolve(result);
        await withinTestDeadline(running, "join callback after pending answer");
      }
      const call = await running;
      expect(call.answerCallbackQuery.mock.calls).toEqual([[JOIN_PENDING_TOAST]]);
      expect(timers.delays).toContain(CALLBACK_ANSWER_GRACE_MS);
      return call;
    } finally {
      timers.restore();
    }
  };

  test("shows the pending toast, then sends only failures to the player", async () => {
    const { reply } = await finishAfterPendingAnswer({
      success: false,
      error: "game is already full",
    });
    expect(JOIN_PENDING_TOAST).toBe("⏳ Joining…");
    expect(reply.mock.calls).toHaveLength(1);
    expect(reply.mock.calls[0]?.[0]).toBe("This game is already full!");
  });

  test.each([
    ["a late success", { success: true, ticketsCount: 1, maxTickets: 2, gameAccount: {} }],
    ["a late duplicate join", { success: false, error: "already joined" }],
  ])("%s sends nothing after the pending toast", async (_name, result) => {
    const { reply } = await finishAfterPendingAnswer(result);
    expect(reply).not.toHaveBeenCalled();
  });
});
