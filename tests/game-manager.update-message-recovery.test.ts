import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Api, Context } from "grammy";
import { PublicKey } from "#solana";
import {
  makeDbStub,
  makeProgramStub,
  makeWalletStub,
  resetGameManager,
} from "./helpers/game-manager";
import { withinTestDeadline } from "./helpers/timers";
import { GameManager } from "../src/utils/game";
import { ChatDatabase } from "../src/utils/chat-database";
import { CHAT_MEDIA_DISABLED_SENTINEL } from "../src/utils/constants";
import { resetTestDatabase } from "./helpers/database";
import { fake } from "./helpers/fakes";
import type { GameMessage } from "../src/types";

// Each Telegram method answers from its own script, one entry per call.
// An entry made with fail() throws; any other entry is returned. When a
// script runs out, the method succeeds with a default Telegram reply.
type Failure = { fail: unknown };
const fail = (error: unknown): Failure => ({ fail: error });
const isFailure = (entry: unknown): entry is Failure =>
  typeof entry === "object" && entry !== null && "fail" in entry;

type Method = "caption" | "media" | "text" | "retire" | "send" | "video" | "delete";

const recoverable = { description: "Bad Request: wrong file identifier/HTTP URL specified" };
const noCaption = { description: "Bad Request: there is no caption in the message to edit" };
const noText = { description: "Bad Request: there is no text in the message to edit" };
const editGone = { description: "Bad Request: message to edit not found" };
const notModified = { description: "Bad Request: message is not modified" };
const refused = new Error("synthetic Telegram refusal");

const CHAT = 1;
const ORIGINAL = 46;
const REPLACEMENT = 777;
const EMPTY_KEYBOARD = { reply_markup: { inline_keyboard: [] } };

// The fields of a Telegram options or media object that these tests read.
type Payload = {
  caption?: string;
  parse_mode?: string;
  type?: string;
  media?: string;
  reply_markup?: { inline_keyboard: unknown[] };
};
const isPayload = (value: unknown): value is Payload => typeof value === "object" && value !== null;

function scriptedCtx(script: Partial<Record<Method, unknown[]>> = {}) {
  const calls: [Method, ...unknown[]][] = [];
  const answer = async (method: Method, args: unknown[], fallback: unknown) => {
    calls.push([method, ...args]);
    const queue = script[method];
    const entry = queue && queue.length > 0 ? queue.shift() : fallback;
    if (isFailure(entry)) throw entry.fail;
    return entry;
  };
  const sent = (chatId: unknown) => ({ message_id: REPLACEMENT, chat: { id: chatId } });
  const ctx = fake<Context>({
    chat: { id: CHAT, type: "supergroup" },
    api: fake<Api>({
      getChatMember: async (_chat: number, id: number) => ({
        user: { username: `user${id}` },
        status: "member",
      }),
      editMessageCaption: (...args: unknown[]) => answer("caption", args, { message_id: ORIGINAL }),
      editMessageMedia: (...args: unknown[]) => answer("media", args, { message_id: ORIGINAL }),
      editMessageText: (...args: unknown[]) => answer("text", args, { message_id: ORIGINAL }),
      editMessageReplyMarkup: (...args: unknown[]) => answer("retire", args, true),
      deleteMessage: (...args: unknown[]) => answer("delete", args, true),
      sendMessage: (...args: unknown[]) => answer("send", args, sent(args[0])),
      sendVideo: (...args: unknown[]) => answer("video", args, sent(args[0])),
    }),
  });
  const call = (index: number): [Method, ...unknown[]] => {
    const entry = calls[index];
    if (!entry) throw new Error(`Telegram call ${index} was not made`);
    return entry;
  };
  // The options or media object at `position` in call `index` (the method name is position 0).
  const payload = (index: number, position: number): Payload => {
    const value = call(index)[position];
    if (!isPayload(value)) throw new Error(`Telegram call ${index} has no object at ${position}`);
    return value;
  };
  return { ctx, calls, call, payload, names: () => calls.map((entry) => entry[0]) };
}

function managerFor(
  status: "Active" | "Completed",
  address: string,
  options: { usesVideo?: boolean; saveGameMessage?: (...args: unknown[]) => void } = {},
) {
  resetGameManager();
  const completed = status === "Completed";
  const gameAccount = {
    ticketsCount: completed ? 2 : 1,
    maxTickets: 2,
    minTickets: 1,
    totalAmount: 0,
    createdAt: 1_000_000,
    timeout: 60,
    gameType: { coinflip: {} },
  };
  const saved: unknown[][] = [];
  const gm = GameManager.getInstance(
    makeProgramStub(gameAccount),
    makeWalletStub({ tokenFormatter: (n, d) => (Number(n) / Math.pow(10, d)).toFixed(0) }),
    makeDbStub({
      gameOverride: { game_type: "coinflip" },
      extra: {
        getPlayerTelegramId: () => null,
        saveGameMessage:
          options.saveGameMessage ??
          ((...args: unknown[]) => {
            saved.push(args);
          }),
      },
    }),
  );
  const messages = new Map<number, GameMessage>();
  const card: GameMessage = { chatId: CHAT, messageId: ORIGINAL };
  if (options.usesVideo !== undefined) card.usesVideo = options.usesVideo;
  messages.set(CHAT, card);
  // The database restore always sets `usesVideo` to true, and a public send adds extra
  // Telegram calls to each script. Typed bracket access seeds the exact card instead.
  gm["activeGameMessages"].set(address, messages);
  const update = (ctx: Context) =>
    withinTestDeadline(
      gm.updateGameMessage(
        ctx,
        address,
        "coinflip",
        1_000_000_000,
        "@creator",
        status,
        "TOK",
        completed ? "SomeWinner" : undefined,
      ),
      "updateGameMessage",
    );
  const cards = () => gm.getActiveGameMessages(address);
  return { gm, saved, update, cards, card: () => cards()?.get(CHAT) };
}

let address = 0;
const nextAddress = () => {
  address += 1;
  return new PublicKey(new Uint8Array(32).fill(address)).toBase58();
};

let warn: ReturnType<typeof spyOn>;
let error: ReturnType<typeof spyOn>;
beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => {});
  error = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
  error.mockRestore();
});
const warnings = (): string[] => warn.mock.calls.map((call: unknown[]) => String(call[0]));

describe("game card edit arguments", () => {
  test("an active video card edits its caption with the card text and controls", async () => {
    const game = managerFor("Active", nextAddress());
    const telegram = scriptedCtx();
    await game.update(telegram.ctx);

    expect(telegram.names()).toEqual(["caption"]);
    const [, chatId, messageId] = telegram.call(0);
    const options = telegram.payload(0, 3);
    expect([chatId, messageId]).toEqual([CHAT, ORIGINAL]);
    expect(Object.keys(options).sort()).toEqual(["caption", "parse_mode", "reply_markup"]);
    expect(options.parse_mode).toBe("HTML");
    expect(options.caption?.length).toBeGreaterThan(0);
    expect(options.reply_markup?.inline_keyboard.length).toBeGreaterThan(0);
    // A card with no recorded media flag is known to be media after the edit.
    expect(game.card()?.usesVideo).toBe(true);
    expect(warnings()).toEqual([]);
  });

  test("a completed video card replaces its media with the winner video", async () => {
    const game = managerFor("Completed", nextAddress());
    const telegram = scriptedCtx();
    await game.update(telegram.ctx);

    expect(telegram.names()).toEqual(["media"]);
    const [, chatId, messageId] = telegram.call(0);
    const media = telegram.payload(0, 3);
    const extra = telegram.payload(0, 4);
    expect([chatId, messageId]).toEqual([CHAT, ORIGINAL]);
    expect(media.type).toBe("video");
    expect(media.media?.length).toBeGreaterThan(0);
    expect(media.parse_mode).toBe("HTML");
    expect(media.caption?.length).toBeGreaterThan(0);
    expect(Object.keys(extra)).toEqual(["reply_markup"]);
    expect(game.card()?.usesVideo).toBe(true);
  });

  test("a text card falls back to a caption edit with the same text and controls", async () => {
    const game = managerFor("Active", nextAddress(), { usesVideo: false });
    const telegram = scriptedCtx({ text: [fail(noText)] });
    await game.update(telegram.ctx);

    expect(telegram.names()).toEqual(["text", "caption"]);
    const [, , , text] = telegram.call(0);
    const textOptions = telegram.payload(0, 4);
    expect(textOptions.parse_mode).toBe("HTML");
    expect(textOptions.reply_markup?.inline_keyboard.length).toBeGreaterThan(0);
    expect(telegram.call(1)).toEqual([
      "caption",
      CHAT,
      ORIGINAL,
      { caption: text, parse_mode: "HTML", reply_markup: textOptions.reply_markup },
    ]);
    // The caption worked, so the card is media from now on.
    expect(game.card()?.usesVideo).toBe(true);
    expect(warnings()).toContain("Falling back to text after game text update (1) failure:");
  });
});

describe("game card recovery after a failed media edit", () => {
  test("an active card that is no longer media is replaced once, without restoring old controls", async () => {
    const game = managerFor("Active", nextAddress());
    const telegram = scriptedCtx({
      caption: [fail(noCaption), fail(noCaption)],
      text: [fail(noText)],
    });
    await game.update(telegram.ctx);

    expect(telegram.names()).toEqual(["caption", "text", "caption", "retire", "send"]);
    const captionOptions = telegram.payload(0, 3);
    const text = captionOptions.caption;
    const keyboard = captionOptions.reply_markup;
    expect(telegram.call(1)).toEqual([
      "text",
      CHAT,
      ORIGINAL,
      text,
      { parse_mode: "HTML", reply_markup: keyboard },
    ]);
    // The second caption attempt is the media recovery, with the same content.
    expect(telegram.call(2)).toEqual(["caption", CHAT, ORIGINAL, captionOptions]);
    expect(telegram.call(3)).toEqual(["retire", CHAT, ORIGINAL, EMPTY_KEYBOARD]);
    expect(telegram.call(4).slice(0, 3)).toEqual(["send", CHAT, text]);
    expect(telegram.payload(4, 3).reply_markup).toBe(keyboard);
    expect(game.saved).toEqual([[expect.any(String), REPLACEMENT, CHAT]]);
    expect(game.card()).toEqual({ chatId: CHAT, messageId: REPLACEMENT, usesVideo: false });
    expect(warnings()).toEqual(["Falling back to text after game media update (1) failure:"]);
  });

  test("an unchanged caption during recovery keeps the card as media", async () => {
    const game = managerFor("Completed", nextAddress(), { usesVideo: true });
    const telegram = scriptedCtx({
      media: [fail(recoverable)],
      text: [fail(noText)],
      caption: [fail(notModified)],
    });
    await game.update(telegram.ctx);

    expect(telegram.names()).toEqual(["media", "text", "caption"]);
    const media = telegram.payload(0, 3);
    const extra = telegram.payload(0, 4);
    expect(telegram.call(2)).toEqual([
      "caption",
      CHAT,
      ORIGINAL,
      { caption: media.caption, parse_mode: "HTML", reply_markup: extra.reply_markup },
    ]);
    expect(game.card()).toEqual({ chatId: CHAT, messageId: ORIGINAL, usesVideo: true });
    expect(warnings()).toEqual(["Falling back to text after game media update (1) failure:"]);
  });

  test("a refused caption during recovery stops before the old card is retired", async () => {
    const game = managerFor("Completed", nextAddress(), { usesVideo: true });
    const telegram = scriptedCtx({
      media: [fail(recoverable)],
      text: [fail(noText)],
      caption: [fail(refused)],
    });
    await game.update(telegram.ctx);

    expect(telegram.names()).toEqual(["media", "text", "caption"]);
    expect(game.saved).toEqual([]);
    expect(game.card()).toEqual({ chatId: CHAT, messageId: ORIGINAL, usesVideo: true });
    const unexpected = warn.mock.calls.find((call: unknown[]) =>
      String(call[0]).startsWith("Unexpected error in media edit path"),
    );
    expect(unexpected?.[1]).toBe(refused);
  });

  test("an old card that is already gone is not given its controls back", async () => {
    const game = managerFor("Active", nextAddress());
    const telegram = scriptedCtx({
      caption: [fail(noCaption), fail(noCaption)],
      text: [fail(noText)],
      retire: [fail(editGone)],
      send: [fail(refused)],
    });
    await game.update(telegram.ctx);

    expect(telegram.names()).toEqual(["caption", "text", "caption", "retire", "send"]);
    expect(game.saved).toEqual([]);
    expect(game.card()?.messageId).toBe(ORIGINAL);
  });

  test("a cleared card without controls is not given an empty keyboard", async () => {
    const game = managerFor("Completed", nextAddress(), { usesVideo: true });
    const telegram = scriptedCtx({
      media: [fail(recoverable)],
      text: [fail(noText)],
      caption: [fail(noCaption)],
      send: [fail(refused)],
    });
    await game.update(telegram.ctx);

    expect(telegram.payload(0, 4).reply_markup).toBeUndefined();
    expect(telegram.names()).toEqual(["media", "text", "caption", "retire", "send"]);
    expect(game.card()?.messageId).toBe(ORIGINAL);
  });

  test("an old card gets its controls back when the replacement cannot be sent", async () => {
    const game = managerFor("Active", nextAddress());
    const telegram = scriptedCtx({
      caption: [fail(noCaption), fail(noCaption)],
      text: [fail(noText)],
      send: [fail(refused)],
    });
    await game.update(telegram.ctx);

    const keyboard = telegram.payload(0, 3).reply_markup;
    expect(telegram.names()).toEqual(["caption", "text", "caption", "retire", "send", "retire"]);
    expect(telegram.call(5)).toEqual(["retire", CHAT, ORIGINAL, { reply_markup: keyboard }]);
    expect(game.card()?.messageId).toBe(ORIGINAL);
    expect(warnings()).not.toContain(`Failed to restore game keyboard ${CHAT}:${ORIGINAL}:`);
  });

  test("a failed keyboard restore is reported with the card that keeps no controls", async () => {
    const game = managerFor("Active", nextAddress());
    const telegram = scriptedCtx({
      caption: [fail(noCaption), fail(noCaption)],
      text: [fail(noText)],
      send: [fail(refused)],
      retire: [true, fail(refused)],
    });
    await game.update(telegram.ctx);

    expect(telegram.names()).toEqual(["caption", "text", "caption", "retire", "send", "retire"]);
    const restore = warn.mock.calls.find(
      (call: unknown[]) => call[0] === `Failed to restore game keyboard ${CHAT}:${ORIGINAL}:`,
    );
    expect(restore?.[1]).toBe(refused);
  });
});

describe("game card recreation after the card is deleted", () => {
  test("each deleted card is recreated again after the previous recreation finished", async () => {
    const game = managerFor("Completed", nextAddress(), { usesVideo: true });
    const telegram = scriptedCtx({ media: [fail(editGone), fail(editGone)] });
    await game.update(telegram.ctx);
    // The recreated card is tracked; put the deleted one back to delete it again.
    const cards = game.cards();
    if (!cards) throw new Error("The recreated card is not tracked");
    cards.set(CHAT, { chatId: CHAT, messageId: ORIGINAL, usesVideo: true });
    await game.update(telegram.ctx);

    expect(telegram.names()).toEqual(["media", "video", "media", "video"]);
    expect(game.saved).toEqual([
      [expect.any(String), REPLACEMENT, CHAT],
      [expect.any(String), REPLACEMENT, CHAT],
    ]);
    expect(warnings().filter((text: string) => text.startsWith("Unexpected error"))).toEqual([]);
  });
});

describe("game card edits for a chat with media turned off", () => {
  const chatSettings = () => {
    resetTestDatabase("chat-settings.sqlite");
    ChatDatabase.resetForTesting();
    ChatDatabase.getInstance().upsertChatGameSettings(CHAT, {
      coinflip_video_id: CHAT_MEDIA_DISABLED_SENTINEL,
      coinflip_media_type: null,
      set_by_telegram_id: "admin",
    });
  };
  afterEach(() => {
    resetTestDatabase("chat-settings.sqlite");
    ChatDatabase.resetForTesting();
  });

  test("a video card is replaced as text without a second caption attempt", async () => {
    chatSettings();
    const game = managerFor("Active", nextAddress(), { usesVideo: true });
    const telegram = scriptedCtx({ caption: [fail(noCaption)], text: [fail(noText)] });
    await game.update(telegram.ctx);

    expect(telegram.names()).toEqual(["caption", "text", "retire", "send"]);
    const captionOptions = telegram.payload(0, 3);
    expect(Object.keys(captionOptions).sort()).toEqual(["caption", "parse_mode", "reply_markup"]);
    expect(captionOptions.parse_mode).toBe("HTML");
    expect(game.card()).toEqual({ chatId: CHAT, messageId: REPLACEMENT, usesVideo: false });
    expect(warnings()).toEqual(["Falling back to text after game caption update (1) failure:"]);
  });

  test("a card without a media flag is marked as media after its caption edit", async () => {
    chatSettings();
    const game = managerFor("Active", nextAddress());
    const telegram = scriptedCtx();
    await game.update(telegram.ctx);

    expect(telegram.names()).toEqual(["caption"]);
    expect(game.card()).toEqual({ chatId: CHAT, messageId: ORIGINAL, usesVideo: true });
  });

  test("an unchanged caption leaves the card flag as it was", async () => {
    chatSettings();
    const game = managerFor("Active", nextAddress());
    const telegram = scriptedCtx({ caption: [fail(notModified)] });
    await game.update(telegram.ctx);

    expect(telegram.names()).toEqual(["caption"]);
    expect(game.card()).toEqual({ chatId: CHAT, messageId: ORIGINAL });
  });

  test("a refused caption is reported once and does not recreate the card", async () => {
    chatSettings();
    const game = managerFor("Active", nextAddress());
    const telegram = scriptedCtx({ caption: [fail(refused)] });
    await game.update(telegram.ctx);

    expect(telegram.names()).toEqual(["caption"]);
    const unexpected = warn.mock.calls.filter((call: unknown[]) =>
      String(call[0]).startsWith("Unexpected error in caption edit path"),
    );
    expect(unexpected).toHaveLength(1);
    expect(unexpected[0][1]).toBe(refused);
  });
});
