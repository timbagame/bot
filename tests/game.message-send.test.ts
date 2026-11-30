import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import { PublicKey } from "#solana";
import type { GameMessageFormat } from "../src/types";
import { ChatDatabase } from "../src/utils/chat-database";
import { getCoinflipVideoId } from "../src/utils/constants";
import { GameManager } from "../src/utils/game";
import { buildGameStateUnavailableMessage } from "../src/utils/game-ui";
import { resetTestDatabase } from "./helpers/database";
import { fake, makeTestGameManager } from "./helpers/fakes";

const GAME = new PublicKey("BPFLoader1111111111111111111111111111111111");
const GAME_ADDRESS = GAME.toBase58();
const BUTTONS = [[{ text: "🎮 Join", callback_data: `join_${GAME_ADDRESS}` }]];
const REFRESH = [[{ text: "🔁 Refresh", callback_data: `refresh_${GAME_ADDRESS}` }]];

let warnSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  GameManager.resetForTest();
  resetTestDatabase("chat-settings.sqlite");
  ChatDatabase.resetForTesting();
  warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warnSpy.mockRestore();
  GameManager.resetForTest();
});

const sent = { message_id: 50, chat: { id: 9 } };

const makeCtx = (chat: { id: number } | undefined, mediaError?: Error) => {
  const reply = mock(async (_text: string, _options: unknown) => sent);
  const replyWithVideo = mock(async (_id: string, _options: unknown) => {
    if (mediaError) throw mediaError;
    return sent;
  });
  const ctx = fake<Context>({ chat, reply, replyWithVideo });
  return { ctx, reply, replyWithVideo };
};

const setup = (formatted: GameMessageFormat) => {
  const saveGameMessage = mock((_game: string, _message: number, _chat: number) => undefined);
  const gm = makeTestGameManager({ db: { saveGameMessage } });
  spyOn(gm, "formatGameMessage").mockResolvedValue(formatted);
  return { gm, saveGameMessage };
};

const send = (gm: GameManager, ctx: Context, gameType = "lottery") =>
  gm.formatAndSendGameMessage(ctx, GAME, gameType, 1, "creator", "Active", "TIMBA");

describe("formatAndSendGameMessage", () => {
  test("sends formatted text with its buttons as HTML, and schedules no recovery", async () => {
    const { gm, saveGameMessage } = setup({ messageText: "Card", keyboard: BUTTONS });
    const { ctx, reply } = makeCtx({ id: 9 });

    await send(gm, ctx);

    expect(reply).toHaveBeenCalledWith("Card", {
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: BUTTONS },
    });
    expect(saveGameMessage).toHaveBeenCalledWith(GAME_ADDRESS, 50, 9);
    expect(gm["unavailableStateRecoveryTimers"].size).toBe(0);
  });

  test("an empty keyboard of live state stays empty", async () => {
    const { gm } = setup({ messageText: "Card", keyboard: [] });
    const { ctx, reply } = makeCtx({ id: 9 });

    await send(gm, ctx);

    expect(reply).toHaveBeenCalledWith("Card", {
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [] },
    });
  });

  test.each([
    ["skipped update", { skipUpdate: true }],
    ["unavailable state", { stateUnavailable: true }],
  ])(
    "a %s with blank text gets the unavailable card and a refresh button",
    async (_name, flags) => {
      const { gm } = setup({ messageText: "  ", keyboard: [], ...flags });
      const { ctx, reply } = makeCtx({ id: 9 });

      await send(gm, ctx);

      expect(reply).toHaveBeenCalledWith(
        buildGameStateUnavailableMessage(GAME_ADDRESS, "lottery"),
        {
          parse_mode: "HTML",
          reply_markup: { inline_keyboard: REFRESH },
        },
      );
      expect(gm["unavailableStateRecoveryTimers"].has(`${GAME_ADDRESS}:9`)).toBe(true);
    },
  );

  test("a context without a chat still sends the card", async () => {
    const { gm } = setup({ messageText: "Card", keyboard: BUTTONS });
    const { ctx, reply } = makeCtx(undefined);

    await send(gm, ctx);

    expect(reply).toHaveBeenCalledTimes(1);
  });

  test("a coinflip card goes out as an HTML video caption", async () => {
    const { gm } = setup({ messageText: "Card", keyboard: BUTTONS });
    const { ctx, replyWithVideo } = makeCtx({ id: 9 });

    await send(gm, ctx, "coinflip");

    expect(replyWithVideo).toHaveBeenCalledWith(getCoinflipVideoId(), {
      caption: "Card",
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: BUTTONS },
    });
    expect(gm["activeGameMessages"].get(GAME_ADDRESS)?.get(9)?.usesVideo).toBe(true);
  });

  test("a bad media file falls back to text and logs a warning", async () => {
    const { gm } = setup({ messageText: "Card", keyboard: BUTTONS });
    const error = new Error("Bad Request: wrong file identifier");
    const { ctx, reply } = makeCtx({ id: 9 }, error);

    await send(gm, ctx, "coinflip");

    expect(reply).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "Falling back to text announcement after media send failure:",
      error,
    );
    expect(gm["activeGameMessages"].get(GAME_ADDRESS)?.get(9)?.usesVideo).toBe(false);
  });
});

describe("buildGameMessagePayload", () => {
  const params = (chatId?: number) => ({
    gameAddress: GAME_ADDRESS,
    gameType: "coinflip",
    amount: 1,
    creatorUsername: "creator",
    status: "Active",
    tokenTicker: "TIMBA",
    ...(chatId === undefined ? {} : { chatId }),
  });

  test("the given chat chooses the media, not the chat of the update", async () => {
    ChatDatabase.getInstance().upsertChatGameSettings(100, {
      coinflip_video_id: "chat-100-photo",
      coinflip_media_type: "photo",
      set_by_telegram_id: "admin",
    });
    const gm = makeTestGameManager();
    const ctx = fake<Context>({ chat: { id: 200 } });

    const payload = await gm["buildGameMessagePayload"](ctx, params(100), {
      messageText: "Card",
      keyboard: BUTTONS,
    });

    expect(payload.media).toEqual({ fileId: "chat-100-photo", mediaType: "photo" });
    expect(payload.text).toBe("Card");
    expect(payload.keyboard).toEqual(BUTTONS);
  });

  test.each([
    ["skipped update", { skipUpdate: true }, REFRESH],
    ["unavailable state", { stateUnavailable: true }, REFRESH],
    ["live state", {}, []],
  ])("a %s without text or buttons", async (_name, flags, keyboard) => {
    const gm = makeTestGameManager();
    const ctx = fake<Context>({ chat: { id: 200 } });

    const payload = await gm["buildGameMessagePayload"](ctx, params(), {
      messageText: " ",
      keyboard: [],
      ...flags,
    });

    expect(payload.text).toBe(buildGameStateUnavailableMessage(GAME_ADDRESS, "coinflip"));
    expect(payload.keyboard).toEqual(keyboard);
  });
});
