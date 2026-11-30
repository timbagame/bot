import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import type { GameData } from "../src/types";
import { GameManager } from "../src/utils/game";
import type { PendingGameCreationRecord } from "../src/utils/game-database";
import type { CachedPriceLookup } from "../src/utils/price-service";
import { RpcRetryLaterError } from "../src/utils/rpc-request-budget";
import { fake, makeTestGameManager, type GameManagerFakes } from "./helpers/fakes";

const GAME_ADDRESS = "BPFLoader1111111111111111111111111111111111";
const NOW = 1_700_000_000_000;

let errorSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let nowSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  GameManager.resetForTest();
  errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  nowSpy = spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => {
  nowSpy.mockRestore();
  errorSpy.mockRestore();
  warnSpy.mockRestore();
  GameManager.resetForTest();
});

const pendingRecord = (
  overrides: Partial<PendingGameCreationRecord> = {},
): PendingGameCreationRecord => ({
  game_address: GAME_ADDRESS,
  creator_telegram_id: "1",
  creator_display_name: null,
  amount: 100,
  game_type: "lottery",
  token_mint: "MINT",
  token_ticker: "TOK",
  max_players: 2,
  min_players: 2,
  chat_id: 5,
  timeout_seconds: 3600,
  expires_at: NOW + 3_600_000,
  transaction_signature: "SIG",
  state: "submitted",
  is_private: null,
  transaction_blockhash: null,
  last_valid_block_height: null,
  attempts: 0,
  last_error: null,
  next_attempt_at: 0,
  created_at: NOW,
  updated_at: NOW,
  ...overrides,
});

const price: CachedPriceLookup = { price: 2, identifier: "jupiter", resolvedAt: NOW };

describe("createGameMessage", () => {
  const sent = { message_id: 50, chat: { id: 9 } };
  type PayloadBuilder = GameManager["buildGameMessagePayload"];
  const build = (
    db: GameManagerFakes["db"] = {},
    payload: Partial<Awaited<ReturnType<PayloadBuilder>>> = {},
  ) => {
    const gm = makeTestGameManager({ db: { saveGameMessage: () => undefined, ...db } });
    const buildPayload = mock<PayloadBuilder>(async () => ({
      text: "Card",
      keyboard: [],
      ...payload,
    }));
    gm["buildGameMessagePayload"] = buildPayload;
    return { gm, buildPayload };
  };
  const makeCtx = (chat: { id: number } | undefined, videoError?: Error) => {
    const reply = mock(async (_text: string, _options: unknown) => sent);
    const replyWithVideo = mock(async () => {
      if (videoError) throw videoError;
      return sent;
    });
    return { ctx: fake<Context>({ chat, reply, replyWithVideo }), reply };
  };
  const create = (
    gm: GameManager,
    ctx: Context,
    options?: Parameters<GameManager["createGameMessage"]>[8],
  ) =>
    gm.createGameMessage(ctx, GAME_ADDRESS, "lottery", 1, "creator", "TOK", "Active", 7, options);

  test("sends HTML text without a keyboard when the card has no buttons", async () => {
    const { gm } = build();
    const { ctx, reply } = makeCtx({ id: 9 });

    expect(await create(gm, ctx)).toBe(50);
    expect(reply).toHaveBeenCalledWith("Card", {
      parse_mode: "HTML",
      reply_markup: undefined,
      reply_to_message_id: 7,
    });
  });

  test.each([
    ["the given price hint", { priceHint: price }, undefined, price],
    ["the cached price", {}, price, price],
    ["no price", {}, undefined, null],
  ])("the payload gets %s", async (_name, options, cached, expected) => {
    const { gm, buildPayload } = build();
    if (cached) gm["gamePriceCache"].setWithTTL(GAME_ADDRESS, cached);

    await create(gm, makeCtx({ id: 9 }).ctx, options);

    expect(buildPayload.mock.calls[0]?.[1]).toMatchObject({
      chatId: 9,
      options: { priceHint: expected },
    });
  });

  test("a context without a chat reserves no delivery", async () => {
    const reserveGameMessageDelivery = mock(() => ({ acquired: true }));
    const { gm } = build({ reserveGameMessageDelivery });

    await create(gm, makeCtx(undefined).ctx, { reserveDelivery: true });

    expect(reserveGameMessageDelivery).not.toHaveBeenCalled();
  });

  test("a failure after the send keeps the reserved delivery", async () => {
    const error = new Error("database locked");
    const releaseGameMessageDelivery = mock(() => undefined);
    const { gm } = build({
      reserveGameMessageDelivery: () => ({ acquired: true }),
      completeGameMessageDelivery: () => {
        throw error;
      },
      releaseGameMessageDelivery,
    });

    await expect(create(gm, makeCtx({ id: 9 }).ctx, { reserveDelivery: true })).rejects.toBe(error);
    expect(releaseGameMessageDelivery).not.toHaveBeenCalled();
  });

  test("a failed video send falls back to text and names the game video", async () => {
    const error = new Error("Bad Request: wrong file identifier");
    const { gm } = build({}, { media: { fileId: "video-id", mediaType: "video" } });
    const { ctx, reply } = makeCtx({ id: 9 }, error);

    await create(gm, ctx);

    expect(reply).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "Falling back to text after game video send failure:",
      error,
    );
  });

  test.each([
    ["an unavailable state", { stateUnavailable: true }, true],
    ["a skipped update", { skipUpdate: true }, true],
    ["live state", {}, false],
  ])("%s schedules a recovery: %p", async (_name, flags, scheduled) => {
    const { gm } = build({}, flags);

    await create(gm, makeCtx({ id: 9 }).ctx);

    expect(gm["unavailableStateRecoveryTimers"].size).toBe(scheduled ? 1 : 0);
  });
});

describe("deliverPendingGameCreation", () => {
  const gameData = (overrides: Partial<GameData> = {}): GameData => ({
    game_address: GAME_ADDRESS,
    creator_telegram_id: "1",
    amount: 0,
    created_at: NOW,
    status: "active",
    game_type: "",
    ...overrides,
  });
  const build = (db: GameManagerFakes["db"] = {}) => {
    const gm = makeTestGameManager({ db });
    const createMessage = spyOn(gm, "createGameMessage").mockResolvedValue(77);
    const finish = mock(async () => undefined);
    gm["finishCreationPlaceholder"] = finish;
    const username = spyOn(gm, "getPlayerUsername").mockResolvedValue("@creator");
    return { gm, createMessage, finish, username };
  };
  const ctx = fake<Context>({ chat: { id: 5 } });

  test.each([
    ["a card in another chat", { chatId: 6, messageId: 3 }],
    ["a card without a message", { chat_id: 5, message_id: 0 }],
  ])("%s does not count as delivered", async (_name, message) => {
    const { gm, createMessage, finish } = build({ getGameMessages: () => [message] });

    await gm["deliverPendingGameCreation"](ctx, pendingRecord(), gameData());

    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledTimes(1);
  });

  test("a stored creator name is used without a lookup", async () => {
    const getCreatorInfo = mock(() => ({ telegramId: "1", publicKey: "Key" }));
    const { gm, createMessage, username } = build({ getCreatorInfo });

    await gm["deliverPendingGameCreation"](
      ctx,
      pendingRecord({ creator_display_name: "Alice" }),
      gameData(),
    );

    expect(createMessage.mock.calls[0]?.[4]).toBe("Alice");
    expect(getCreatorInfo).not.toHaveBeenCalled();
    expect(username).not.toHaveBeenCalled();
  });

  test.each([
    ["no creator lookup", {}],
    ["no creator record", { getCreatorInfo: () => null }],
    ["a creator without a key", { getCreatorInfo: () => ({ telegramId: "1", publicKey: null }) }],
  ])("%s keeps Unknown quietly", async (_name, db) => {
    const { gm, createMessage, username } = build(db);

    await gm["deliverPendingGameCreation"](ctx, pendingRecord(), gameData());

    expect(createMessage.mock.calls[0]?.[4]).toBe("Unknown");
    expect(username).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test.each([
    ["a completed status in any case", { status: "Completed" }, true],
    ["a cancelled status", { status: "cancelled" }, true],
    ["a winner", { winner_address: "W", total_amount: 9 }, true],
    ["an active game", {}, false],
  ])("%s gives a terminal card: %p", async (_name, overrides, terminal) => {
    const { gm, createMessage } = build();

    await gm["deliverPendingGameCreation"](ctx, pendingRecord(), gameData(overrides));

    const call = createMessage.mock.calls[0];
    expect(call?.[6]).toBe(terminal ? "Completed" : "Active");
    expect(call?.[8]).toEqual({
      reserveDelivery: true,
      winnerAddress: terminal ? gameData(overrides).winner_address : undefined,
      totalPot: terminal ? gameData(overrides).total_amount : undefined,
    });
  });

  test("stored game details win over the pending request, which fills the gaps", async () => {
    const { gm, createMessage } = build();

    await gm["deliverPendingGameCreation"](
      ctx,
      pendingRecord(),
      gameData({ game_type: "coinflip", amount: 5, token_ticker: "BONK" }),
    );
    await gm["deliverPendingGameCreation"](ctx, pendingRecord(), gameData());

    expect(createMessage.mock.calls.map((call) => [call[2], call[3], call[5]])).toEqual([
      ["coinflip", 5, "BONK"],
      ["lottery", 100, "TOK"],
    ]);
  });
});

describe("runPendingGameCreationRecovery", () => {
  const ctx = fake<Context>({ chat: { id: 5 } });
  const build = (
    db: GameManagerFakes["db"],
    attempt: () => Promise<boolean> = async () => true,
  ) => {
    const gm = makeTestGameManager({ db });
    const recover = mock(attempt);
    gm["recoverPendingGameCreationAttempt"] = recover;
    const finish = mock(async () => undefined);
    gm["finishCreationPlaceholder"] = finish;
    return { gm, recover, finish };
  };

  test("a retry time that is now has passed", async () => {
    const pending = pendingRecord({ recovery_retry_not_before: NOW });
    const { gm, recover } = build({ getPendingGameCreation: () => pending });

    expect(await gm["runPendingGameCreationRecovery"](ctx, pending)).toBe(true);
    expect(recover).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["confirmed", "confirmed" as const],
    ["delivered", "delivered" as const],
  ])("a %s creation uses the delivery recovery window", async (_name, state) => {
    const pending = pendingRecord({ state, recovery_started_at: NOW - 1_000_000 });
    const { gm, recover } = build({ getPendingGameCreation: () => pending });

    expect(await gm["runPendingGameCreationRecovery"](ctx, pending)).toBe(true);
    expect(recover).toHaveBeenCalledTimes(1);
  });

  test("the automatic recovery window ends at exactly fifteen minutes", async () => {
    const pending = pendingRecord({ recovery_started_at: NOW - 900_000 });
    const scheduleGameCreationRecovery = mock((..._args: unknown[]) => undefined);
    const { gm, recover } = build({
      getPendingGameCreation: () => pending,
      scheduleGameCreationRecovery,
    });

    await expect(gm["runPendingGameCreationRecovery"](ctx, pending)).rejects.toThrow(
      "Automatic recovery window ended",
    );
    expect(recover).not.toHaveBeenCalled();
  });

  test("a failure without a current record is rethrown as it is", async () => {
    const error = new Error("rpc down");
    const { gm } = build({ getPendingGameCreation: () => undefined }, async () => {
      throw error;
    });

    await expect(gm["runPendingGameCreationRecovery"](ctx, pendingRecord())).rejects.toBe(error);
  });

  test("a database that cannot schedule a retry still rethrows the failure", async () => {
    const error = new Error("rpc down");
    const pending = pendingRecord();
    const { gm } = build({ getPendingGameCreation: () => pending }, async () => {
      throw error;
    });

    await expect(gm["runPendingGameCreationRecovery"](ctx, pending)).rejects.toBe(error);
  });

  test.each([
    [
      "a rate limit before the minimum wait",
      "submitted" as const,
      new RpcRetryLaterError("busy", NOW),
      NOW + 3_000,
      NOW + 3_000,
    ],
    ["a confirmed creation", "confirmed" as const, new Error("x"), NOW + 15_000, null],
    ["a delivered creation", "delivered" as const, new Error("x"), NOW + 15_000, null],
    ["a failed creation", "failed" as const, new Error("x"), NOW + 15_000, null],
    ["a new submitted creation", "submitted" as const, new Error("x"), NOW + 3_000, null],
  ])("%s schedules the next try", async (_name, state, error, retryAt, notBefore) => {
    const pending = pendingRecord({ state });
    const scheduleGameCreationRecovery = mock((..._args: unknown[]) => undefined);
    const { gm } = build(
      { getPendingGameCreation: () => pending, scheduleGameCreationRecovery },
      async () => {
        throw error;
      },
    );

    await expect(gm["runPendingGameCreationRecovery"](ctx, pending)).rejects.toBe(error);
    expect(scheduleGameCreationRecovery.mock.calls).toEqual([
      [GAME_ADDRESS, "SIG", error.message, retryAt, notBefore, NOW],
    ]);
  });

  test.each([
    [
      "a placeholder prepared exactly three minutes ago is removed",
      "submitted" as const,
      NOW - 180_000,
      1,
    ],
    [
      "a failed creation keeps its placeholder for the failure edit",
      "failed" as const,
      NOW - 600_000,
      0,
    ],
  ])("%s", async (_name, state, preparedAt, removals) => {
    const pending = pendingRecord({
      state,
      creation_message_id: 12,
      transaction_prepared_at: preparedAt,
    });
    const setPendingCreationMessage = mock((_game: string, _id: number | null) => undefined);
    const { gm, finish } = build(
      {
        getPendingGameCreation: () => pending,
        scheduleGameCreationRecovery: () => undefined,
        setPendingCreationMessage,
      },
      async () => {
        throw new Error("rpc down");
      },
    );

    await expect(gm["runPendingGameCreationRecovery"](ctx, pending)).rejects.toThrow("rpc down");
    expect(finish).toHaveBeenCalledTimes(removals);
    expect(setPendingCreationMessage).toHaveBeenCalledTimes(removals);
  });
});
