import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { AbortController } from "abort-controller";
import { HttpError } from "grammy";
import {
  answers,
  bot,
  botModule,
  buttons,
  callsTo,
  failApiMethod,
  lastCall,
  lastMessage,
  messageCalls,
  stub,
  overrideApiMethod,
  press,
  resetCalls,
  sendText,
  restoreStubs,
  texts,
  useBotHarness,
  useFakeApiTransport,
} from "./helpers/bot-harness";
import {
  clearAllInputSessions,
  getInputSession,
  markInputSessionProcessing,
  setInputSession,
} from "../src/utils/user-state";
import * as pricesModule from "../src/utils/prices";
import { reached } from "./helpers/timers";

useBotHarness();

let CHAT = -1_011_000;
const ADMIN = 7_001;
const PROMPT = 40;
let updateId = 91_000_000;
let errorSpy: ReturnType<typeof spyOn>;
let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let savedTokenManager: any;

beforeEach(() => {
  CHAT -= 1;
  resetCalls();
  clearAllInputSessions();
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  // The confirmation menu shows the chat's default token; keep this suite
  // independent of whichever token manager an earlier suite left behind.
  savedTokenManager = botModule.__test_getTokenManager();
  botModule.__test_setTokenManager({
    getDefaultToken: () => ({
      token_mint: "So11111111111111111111111111111111111111112",
      token_ticker: "SOL",
      decimals: 9,
    }),
    getChatDefaultToken: () => ({
      token_mint: "So11111111111111111111111111111111111111112",
      token_ticker: "SOL",
      decimals: 9,
    }),
  } as any);
  overrideApiMethod("getChatMember", (payload) => ({
    status: "administrator",
    user: { id: payload.user_id },
  }));
});

afterEach(() => {
  botModule.__test_setTokenManager(savedTokenManager);
  restoreStubs();
  clearAllInputSessions();
  errorSpy.mockRestore();
  logSpy.mockRestore();
  warnSpy.mockRestore();
});

const prompt = (setting: string, initiatorId = String(ADMIN)) =>
  setInputSession(`${CHAT}_${PROMPT}`, {
    type: "chat_defaults",
    setting,
    chatId: CHAT,
    messageId: PROMPT,
    initiatorId,
  } as any);

const sendMedia = (
  media: Record<string, unknown>,
  options: { from?: number | null; replyTo?: number } = {},
) =>
  bot.handleUpdate({
    update_id: ++updateId,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: CHAT, type: "supergroup", title: "Group" },
      ...(options.from === null
        ? {}
        : { from: { id: options.from ?? ADMIN, is_bot: false, first_name: "A" } }),
      ...(options.replyTo === undefined
        ? {}
        : {
            reply_to_message: {
              message_id: options.replyTo,
              date: 1,
              chat: { id: CHAT, type: "supergroup", title: "Group" },
              text: "prompt",
            },
          }),
      ...media,
    },
  } as any);

// A refused media reply reaches only the admin who sent it, as a reply to it.
const expectSenderOnly = (text: string) => {
  expect(lastCall("sendMessage")?.payload).toEqual({
    chat_id: CHAT,
    text,
    parse_mode: "HTML",
    reply_to_message_id: updateId,
    ephemeral_message_parameters: { receiver_user_id: ADMIN },
  });
};

const video = {
  video: { file_id: "video-file", file_unique_id: "v", width: 1, height: 1, duration: 1 },
};
const photo = {
  photo: [
    { file_id: "small", file_unique_id: "s", width: 1, height: 1 },
    { file_id: "medium-photo", file_unique_id: "m", width: 2, height: 2 },
    { file_id: "large-photo", file_unique_id: "l", width: 3, height: 3 },
  ],
};
const gif = {
  animation: { file_id: "gif-file", file_unique_id: "g", width: 1, height: 1, duration: 1 },
};
const documentMessage = {
  document: { file_id: "doc-file", file_unique_id: "d", file_name: "a.mp4" },
};

/** The button under an input error. */
const BACK_TO_WALLET = [{ text: "← Back to Wallet", data: "main_wallet" }];

/** The hint that a refused settings reply ends with. */
const RETRY_HINT = "\n\nReply to the prompt to try again.";
const INVALID_FILE_ID = "Bad Request: invalid file_id";
const PREVIEW_FAILURE =
  "❌ Telegram could not preview this video. Check that the file ID is for a video from this bot, or send the media directly. Your current media was not changed.";
const PASTED_VIDEO_ID = "BAACAgIAAxkBAAIDGWY7yGVkSzTtU14RsOHppY_NEyyTAALuFwACmLAZSh2VOEsT-kkNNQQ";

const videoPreview = (fileId: string, fileSize = 427_208) => ({
  message_id: 500_123,
  date: 1,
  chat: { id: CHAT, type: "supergroup", title: "Group" },
  video: { ...video.video, file_id: fileId, file_size: fileSize },
});

test("a late reply cannot change the buy alert minimum after Back", async () => {
  const chatDb = botModule.__test_getChatDatabase();
  chatDb.upsertChatBuyAlerts(CHAT, { min_sol_lamports: 500_000_000 });
  const menu = { chatId: CHAT, userId: ADMIN, messageId: PROMPT };

  await press("chat_defaults_set_buy_alerts_min_custom", menu);
  expect(getInputSession(`${CHAT}_${PROMPT}`)).toMatchObject({ target: "buy_alerts_min_custom" });
  expect(buttons(lastMessage())).toEqual([{ text: "← Back", data: "chat_defaults_buy_alerts" }]);
  await press("chat_defaults_buy_alerts", menu);
  expect(texts().at(-1)).toContain("Min buy: 0.5 SOL");

  await sendText("0.25", { chatId: CHAT, userId: ADMIN, replyTo: PROMPT });

  expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
  expect(chatDb.getChatBuyAlerts(CHAT)?.min_sol_lamports).toBe(500_000_000);
});

describe("media replies for chat defaults", () => {
  test("a video reply sets the coinflip media", async () => {
    prompt("video_coinflip");
    failApiMethod("sendVideo", "Internal Server Error", 500);

    await sendMedia(video, { replyTo: PROMPT });

    expect(callsTo("sendVideo")).toHaveLength(0);

    expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toMatchObject({
      coinflip_video_id: "video-file",
      coinflip_media_type: "video",
    });
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
  });

  test("a photo sent without replying saves the largest size in the open prompt", async () => {
    prompt("video_giveaway");

    await sendMedia(photo);

    expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toMatchObject({
      giveaway_video_id: "large-photo",
      giveaway_media_type: "photo",
    });
  });

  test.each([
    ["an empty photo list", { photo: [] }],
    ["a photo without a file ID", { photo: [{}] }],
  ] as const)("rejects %s and keeps the prompt open", async (_name, media) => {
    prompt("video_giveaway");

    await sendMedia(media, { replyTo: PROMPT });

    expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toBeNull();
    expectSenderOnly("❌ Invalid file ID. Please send a valid Telegram file ID." + RETRY_HINT);
    expect(callsTo("sendVideo")).toHaveLength(0);
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toMatchObject({
      setting: "video_giveaway",
      replyOnly: true,
    });
  });

  test("a GIF sets the buy alert media", async () => {
    prompt("video_buy_alerts");

    await sendMedia(gif, { replyTo: PROMPT });

    expect(botModule.__test_getChatDatabase().getChatBuyAlerts(CHAT)).toMatchObject({
      media_file_id: "gif-file",
      media_type: "animation",
    });
  });

  test("files sent as documents are rejected and the prompt takes the next media", async () => {
    prompt("video_coinflip");

    await sendMedia(documentMessage, { replyTo: PROMPT });

    expectSenderOnly(
      "❌ <b>Please send media directly</b>\n\n" +
        "Only <b>photos</b>, <b>videos</b>, or <b>GIFs</b> sent directly are accepted.\n\n" +
        "Files sent as documents are not supported." +
        RETRY_HINT,
    );
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toMatchObject({ setting: "video_coinflip" });

    await sendMedia(video, { replyTo: PROMPT });

    expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toMatchObject({
      coinflip_video_id: "video-file",
    });
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
  });

  test("media with an unusable file id is refused and the prompt takes the next media", async () => {
    prompt("video_coinflip");

    await sendMedia(
      { video: { file_id: "", file_unique_id: "v", width: 1, height: 1, duration: 1 } },
      { replyTo: PROMPT },
    );

    expectSenderOnly("❌ Invalid file ID. Please send a valid Telegram file ID." + RETRY_HINT);
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toMatchObject({ setting: "video_coinflip" });

    await sendMedia(video, { replyTo: PROMPT });

    expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toMatchObject({
      coinflip_video_id: "video-file",
    });
  });

  test.each([
    ["a document", documentMessage],
    ["a text with a bad file id", { text: "abc" }],
    [
      "a video with a bad file id",
      { video: { file_id: "", file_unique_id: "v", width: 1, height: 1, duration: 1 } },
    ],
  ] as const)(
    "after %s is refused, only a reply fills the prompt, not any later media",
    async (_name, refused) => {
      prompt("video_coinflip");
      failApiMethod("sendVideo", INVALID_FILE_ID);
      await sendMedia(refused, { replyTo: PROMPT });

      // A later photo that does not reply to the prompt is not taken as the game media.
      await sendMedia(photo);
      expect(
        botModule.__test_getChatDatabase().getChatGameSettings(CHAT)?.coinflip_video_id ?? null,
      ).toBeNull();
      expect(getInputSession(`${CHAT}_${PROMPT}`)).toMatchObject({ setting: "video_coinflip" });

      await sendMedia(video, { replyTo: PROMPT });
      expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toMatchObject({
        coinflip_video_id: "video-file",
      });
    },
  );

  test("replies from another member are refused", async () => {
    prompt("video_coinflip", "9999");

    await sendMedia(video, { replyTo: PROMPT });

    expectSenderOnly(
      "❌ <b>This prompt is no longer active for you.</b>\n\nOpen the defaults menu again to continue.",
    );
    expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toBeNull();
    expect(getInputSession(`${CHAT}_${PROMPT}`)?.initiatorId).toBe("9999");
  });

  test.each([
    ["empty", ""],
    ["missing", undefined],
  ] as const)(
    "allows a direct media reply to a legacy prompt with owner %s",
    async (_label, owner) => {
      const key = `${CHAT}_${PROMPT}`;
      setInputSession(key, {
        type: "chat_defaults",
        setting: "video_coinflip",
        chatId: CHAT,
        messageId: PROMPT,
        initiatorId: owner,
      });

      await sendMedia(video, { replyTo: PROMPT });

      expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toMatchObject({
        coinflip_video_id: "video-file",
        coinflip_media_type: "video",
      });
      expect(getInputSession(key)).toBeUndefined();
    },
  );

  test("media is ignored without a matching media prompt", async () => {
    prompt("timeout");

    await sendMedia(video, { replyTo: PROMPT });
    await sendMedia(video);
    await sendMedia(video, { from: null });

    expect(texts()).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeDefined();
  });

  test("media without a sender is ignored, also as a reply to a media prompt", async () => {
    prompt("video_coinflip");

    await sendMedia(video, { from: null, replyTo: PROMPT });

    expect(callsTo("sendMessage")).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toBeNull();
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeDefined();
  });

  test("media that replies to another kind of prompt goes to the open media prompt", async () => {
    prompt("video_giveaway");
    setInputSession(`${CHAT}_${PROMPT + 1}`, {
      type: "send_address",
      chatId: CHAT,
      messageId: PROMPT + 1,
      initiatorId: String(ADMIN),
    });

    await sendMedia(photo, { replyTo: PROMPT + 1 });

    expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toMatchObject({
      giveaway_video_id: "large-photo",
    });
    expect(getInputSession(`${CHAT}_${PROMPT + 1}`)).toBeDefined();
  });

  test("media that replies to nothing goes only to the sender's own prompt in this chat", async () => {
    // The same admin has a media prompt in another chat.
    setInputSession(`${CHAT - 500_000}_${PROMPT}`, {
      type: "chat_defaults",
      setting: "video_giveaway",
      chatId: CHAT - 500_000,
      messageId: PROMPT,
      initiatorId: String(ADMIN),
    });
    // Another admin has a media prompt in this chat.
    prompt("video_coinflip", "9999");

    await sendMedia(photo);

    const chatDb = botModule.__test_getChatDatabase();
    expect(chatDb.getChatGameSettings(CHAT)).toBeNull();
    expect(chatDb.getChatGameSettings(CHAT - 500_000)).toBeNull();
    expect(callsTo("sendMessage")).toEqual([]);
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeDefined();
    expect(getInputSession(`${CHAT - 500_000}_${PROMPT}`)).toBeDefined();
  });

  test("a prompt already being processed is left alone", async () => {
    prompt("video_coinflip");
    markInputSessionProcessing(`${CHAT}_${PROMPT}`, "someone-else");

    await sendMedia(video, { replyTo: PROMPT });

    expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toBeNull();
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toMatchObject({ processingBy: "someone-else" });
  });

  test("a failure while saving closes the prompt with an error", async () => {
    prompt("video_coinflip");
    const chatDb = botModule.__test_getChatDatabase();
    const upsert = spyOn(chatDb, "upsertChatGameSettings").mockImplementation(() => {
      throw new Error("db locked");
    });
    try {
      await sendMedia(video, { replyTo: PROMPT });
    } finally {
      upsert.mockRestore();
    }

    expectSenderOnly("❌ <b>Error processing media</b>\n\nPlease try again.");
    expect(errorSpy).toHaveBeenCalledWith(
      "Error handling media input for chat defaults:",
      expect.any(Error),
    );
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
  });
});

const WSOL = "So11111111111111111111111111111111111111112";

describe("typed replies to chat default prompts", () => {
  const minPrompt = (initiatorId = String(ADMIN)) =>
    setInputSession(`${CHAT}_${PROMPT}`, {
      type: "chat_defaults",
      target: "buy_alerts_min_custom",
      chatId: CHAT,
      messageId: PROMPT,
      initiatorId,
    } as any);

  const sendReply = (text: string, options: { from?: number | null; replyTo?: number } = {}) =>
    sendMedia({ text }, { replyTo: PROMPT, ...options });

  const promptFor = (fields: Record<string, unknown>) =>
    setInputSession(`${CHAT}_${PROMPT}`, {
      type: "chat_defaults",
      chatId: CHAT,
      messageId: PROMPT,
      initiatorId: String(ADMIN),
      ...fields,
    } as any);
  // The refusal goes only to the admin who typed; the menu that follows stays public.
  const expectRefusalOnlyToSender = (text: string) => {
    const [refusal, ...rest] = callsTo("sendMessage").map((call) => call.payload);
    expect(refusal).toEqual({
      chat_id: CHAT,
      text,
      parse_mode: "HTML",
      reply_to_message_id: updateId,
      ephemeral_message_parameters: { receiver_user_id: ADMIN },
    });
    expect(rest.filter((payload) => "ephemeral_message_parameters" in payload)).toEqual([]);
  };

  test.each([
    ["empty", ""],
    ["missing", undefined],
  ] as const)(
    "allows an admin reply to a legacy text prompt with owner %s",
    async (_label, owner) => {
      promptFor({ setting: "timeout", initiatorId: owner });

      await sendReply("900");

      expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)?.timeout_seconds).toBe(
        900,
      );
      expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
    },
  );

  test.each([
    [
      "an invalid player count",
      { setting: "coinflip" },
      "many",
      // Startup reads the limit from the oracle account, so it follows the module state.
      () =>
        `❌ Invalid number. Please enter a value between 2-${botModule.__test_getOracleMaxPlayers()}.${RETRY_HINT}`,
    ],
    [
      "an invalid timeout",
      { setting: "timeout" },
      "soon",
      "❌ Please enter a valid number of seconds." + RETRY_HINT,
    ],
    [
      "an invalid media file id",
      { setting: "video_coinflip" },
      "abc",
      PREVIEW_FAILURE + RETRY_HINT,
    ],
    [
      "an invalid minimum buy",
      { target: "buy_alerts_min_custom" },
      "lots",
      "❌ Invalid amount. Enter a number between 0.001 and 10000 SOL, or 0 / off." + RETRY_HINT,
    ],
    [
      "an expired minimum buy prompt",
      { target: "buy_alerts_min_custom", chatId: undefined },
      "1",
      "❌ Session expired. Please try again.",
    ],
    [
      "an invalid join rate",
      { target: "join_rate_custom" },
      "999",
      "❌ Invalid rate. Please enter a number between 0 and 30." + RETRY_HINT,
    ],
    [
      "an expired join rate prompt",
      { target: "join_rate_custom", chatId: undefined },
      "1",
      "❌ Session expired. Please try again.",
    ],
  ] as const)(
    "%s is answered only to the admin who typed it",
    async (_name, fields, input, text) => {
      promptFor(fields);
      failApiMethod("sendVideo", INVALID_FILE_ID);

      await sendReply(input);

      expectRefusalOnlyToSender(typeof text === "function" ? text() : text);
    },
  );

  test.each([
    ["players", { setting: "coinflip" }, "many", "12", { coinflip_max_players: 12 }],
    ["timeout", { setting: "timeout" }, "soon", "900", { timeout_seconds: 900 }],
    ["join rate", { target: "join_rate_custom" }, "999", "5", { join_notifications_per_minute: 5 }],
  ] as const)(
    "a %s prompt takes a valid reply after an invalid one",
    async (_name, fields, invalid, valid, saved) => {
      promptFor(fields);

      await sendReply(invalid);
      // The refusal does not post a new menu: the prompt is still the one to reply to.
      expect(callsTo("sendMessage")).toHaveLength(1);
      expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeDefined();

      await sendReply(valid);

      expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toMatchObject(saved);
      expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
    },
  );

  test.each([
    ["photo", "AgACAgIAAxkBAAICAmZVR5cY8y-2-HySLAHqXtIrrp7aAAIq2jEb", false],
    ["audio", "CQACAgIAAxkBAAICBGZVR85uTdptWzVnh-EIuX9uXhdoAALETwAC", true],
  ] as const)("a pasted %s ID cannot replace a saved video", async (_type, fileId, tooBig) => {
    const chatDb = botModule.__test_getChatDatabase();
    chatDb.upsertChatBuyAlerts(CHAT, { media_file_id: "working-video", media_type: "video" });
    const original = chatDb.getChatBuyAlerts(CHAT);
    promptFor({ setting: "video_buy_alerts" });
    if (tooBig) {
      failApiMethod("getFile", "Bad Request: file is too big");
    } else {
      overrideApiMethod("getFile", () => ({
        file_id: fileId,
        file_unique_id: "AgAD2",
        file_path: "photos/file_2.jpg",
      }));
    }
    failApiMethod("sendVideo", "Bad Request: wrong file identifier/HTTP URL specified");

    await sendReply(fileId);

    expect(chatDb.getChatBuyAlerts(CHAT)).toEqual(original);
    expect(callsTo("getFile")).toHaveLength(0);
    expect(callsTo("sendVideo").map(({ payload }) => payload.video)).toEqual([fileId]);
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toMatchObject({ replyOnly: true });

    await sendMedia(photo, { replyTo: PROMPT });
    expect(chatDb.getChatBuyAlerts(CHAT)).toMatchObject({
      media_file_id: "large-photo",
      media_type: "photo",
    });
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
  });

  const otherAdminMenu = () => ({ chatId: CHAT, userId: ADMIN + 1, messageId: PROMPT });

  test.each([
    ["chat_defaults_clear_video_giveaway", PROMPT, ""],
    ["chat_defaults_clear_video_giveaway", PROMPT + 1, ""],
    ["chat_defaults_disable_video_giveaway", PROMPT + 1, "__DISABLED__"],
    ["chat_defaults_cancel", PROMPT, "previous"],
  ] as const)(
    "a pending paste cannot undo %s on message %i",
    async (action, messageId, expected) => {
      const db = botModule.__test_getChatDatabase();
      db.upsertChatGameSettings(CHAT, {
        giveaway_video_id: "previous",
        giveaway_media_type: "video",
      });
      prompt("video_giveaway");
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      overrideApiMethod("sendVideo", async () => {
        started.resolve();
        await finish.promise;
        return videoPreview(PASTED_VIDEO_ID);
      });
      const pending = sendReply(PASTED_VIDEO_ID);
      await started.promise;
      try {
        await press(action, { ...otherAdminMenu(), messageId });
        expect(db.getChatGameSettings(CHAT)?.giveaway_video_id).toBe(expected);
      } finally {
        finish.resolve();
        await pending;
      }
      expect(db.getChatGameSettings(CHAT)?.giveaway_video_id).toBe(expected);
      expect(callsTo("sendMessage")).toHaveLength(0);
      expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
    },
  );

  test.each(["rate limit", "missing reply"])(
    "a reset cancels the next preview attempt after %s",
    async (failure) => {
      prompt("video_giveaway");
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const cleanup = new AbortController();
      let attempts = 0;
      useFakeApiTransport(
        ["sendVideo"],
        async () => {
          if (++attempts === 1) {
            started.resolve();
            await finish.promise;
            return Response.json(
              failure === "rate limit"
                ? {
                    ok: false,
                    error_code: 429,
                    description: "Too Many Requests",
                    parameters: { retry_after: 0 },
                  }
                : {
                    ok: false,
                    error_code: 400,
                    description: "Bad Request: message to be replied not found",
                  },
            );
          }
          return Response.json({ ok: true, result: videoPreview(PASTED_VIDEO_ID) });
        },
        cleanup.signal,
      );
      const pending = sendReply(PASTED_VIDEO_ID);
      try {
        await reached(started.promise, pending, "the first preview request");
        await press("chat_defaults_clear_video_giveaway", otherAdminMenu());
      } finally {
        finish.resolve();
        await pending;
        cleanup.abort();
      }
      expect(attempts).toBe(1);
      expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)?.giveaway_video_id).toBe(
        "",
      );
      expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
      expect(callsTo("sendMessage")).toHaveLength(0);
    },
  );

  test("a late preview refusal leaves the replacement admin's prompt usable without a reply", async () => {
    prompt("video_giveaway");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    overrideApiMethod("sendVideo", async () => {
      started.resolve();
      await finish.promise;
      return { ok: false, error_code: 400, description: INVALID_FILE_ID };
    });
    const pending = sendReply(PASTED_VIDEO_ID);
    await started.promise;
    try {
      await press("chat_defaults_set_video_giveaway", otherAdminMenu());
    } finally {
      finish.resolve();
      await pending;
    }
    expect(getInputSession(`${CHAT}_${PROMPT}`)?.initiatorId).toBe(String(ADMIN + 1));
    expect(getInputSession(`${CHAT}_${PROMPT}`)?.["replyOnly"]).toBeUndefined();
    expect(callsTo("sendMessage")).toHaveLength(0);
    expect(errorSpy).not.toHaveBeenCalledWith("Error handling user input:", expect.any(Error));
    await sendMedia(photo, { from: ADMIN + 1 });
    expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)?.giveaway_video_id).toBe(
      "large-photo",
    );
  });

  test.each(["response lost", "server error", "server error with retry hint"])(
    "ambiguous delivery (%s) publishes one preview and preserves the setting",
    async (failure) => {
      prompt("video_giveaway");
      const db = botModule.__test_getChatDatabase();
      db.upsertChatGameSettings(CHAT, {
        giveaway_video_id: "previous",
        giveaway_media_type: "video",
      });
      let published = 0;
      const cleanup = new AbortController();
      useFakeApiTransport(
        ["sendVideo"],
        async () => {
          if (++published === 1) {
            if (failure === "response lost")
              throw new Error("reply lost after Telegram accepted sendVideo");
            return Response.json({
              ok: false,
              error_code: 502,
              ...(failure === "server error with retry hint"
                ? { parameters: { retry_after: 0 } }
                : {}),
              description: "Bad Gateway: message to be replied not found",
            });
          }
          return Response.json({ ok: true, result: videoPreview(PASTED_VIDEO_ID) });
        },
        cleanup.signal,
      );
      try {
        await sendReply(PASTED_VIDEO_ID);
        expect(published).toBe(1);
        expect(db.getChatGameSettings(CHAT)?.giveaway_video_id).toBe("previous");
        expectRefusalOnlyToSender(PREVIEW_FAILURE + RETRY_HINT);
        await sendMedia(video, { replyTo: PROMPT });
        expect(db.getChatGameSettings(CHAT)?.giveaway_video_id).toBe("video-file");
      } finally {
        cleanup.abort();
      }
    },
    8_000,
  );

  test("a missing reply target retries the same quiet preview without the reply target", async () => {
    prompt("video_giveaway");
    const requests: Record<string, unknown>[] = [];
    const cleanup = new AbortController();
    useFakeApiTransport(
      ["sendVideo"],
      async (_url, { body }) => {
        requests.push(JSON.parse(body));
        if (requests.length === 1)
          return Response.json({
            ok: false,
            error_code: 400,
            description: "Bad Request: message to be replied not found",
          });
        return Response.json({ ok: true, result: videoPreview(PASTED_VIDEO_ID) });
      },
      cleanup.signal,
    );
    await sendReply(PASTED_VIDEO_ID);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.["reply_to_message_id"]).toBe(updateId);
    expect(requests[1]?.["reply_to_message_id"]).toBeUndefined();
    for (const request of requests)
      expect(request).toMatchObject({
        caption: "Video preview for this setting.",
        disable_notification: true,
        video: PASTED_VIDEO_ID,
      });
    expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)?.giveaway_video_id).toBe(
      PASTED_VIDEO_ID,
    );
  });

  test.each(["confirmation", "menu"])(
    "a stalled success %s releases the sender's queue",
    async (stage) => {
      prompt("video_giveaway");
      overrideApiMethod("sendVideo", () => videoPreview(PASTED_VIDEO_ID));
      const cleanup = new AbortController();
      const started = Promise.withResolvers<void>();
      let sends = 0;
      let aborted = false;
      useFakeApiTransport(
        ["sendMessage"],
        async (_url, { signal }) => {
          if (++sends === (stage === "confirmation" ? 1 : 2)) {
            started.resolve();
            await new Promise<never>((_, reject) =>
              signal.addEventListener(
                "abort",
                () => {
                  aborted = true;
                  reject(new Error("stalled success response"));
                },
                { once: true },
              ),
            );
          }
          return Response.json({ ok: true, result: { message_id: 212, chat: { id: CHAT } } });
        },
        cleanup.signal,
      );
      const guard = setTimeout(() => cleanup.abort(), 3500);
      try {
        const pending = sendReply(PASTED_VIDEO_ID);
        await started.promise;
        await Promise.all([pending, sendText("/help", { chatId: CHAT, userId: ADMIN })]);
        expect(cleanup.signal.aborted).toBe(false);
        expect(aborted).toBe(true);
        expect(warnSpy).toHaveBeenCalledWith(
          "Could not send media setting confirmation to Telegram:",
          expect.any(HttpError),
        );
        expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
        expect(
          botModule.__test_getChatDatabase().getChatGameSettings(CHAT)?.giveaway_video_id,
        ).toBe(PASTED_VIDEO_ID);
        expect(texts().some((text) => text.includes("Error processing input"))).toBe(false);
      } finally {
        clearTimeout(guard);
        cleanup.abort();
      }
    },
    6_000,
  );

  test("a replacement during the membership check cancels an attachment", async () => {
    prompt("video_giveaway");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    overrideApiMethod("getChatMember", async ({ user_id }) => {
      if (user_id === ADMIN) {
        started.resolve();
        await finish.promise;
      }
      return { status: "administrator", user: { id: user_id } };
    });
    const pending = sendMedia(photo, { replyTo: PROMPT });
    await started.promise;
    try {
      await press("chat_defaults_set_video_giveaway", otherAdminMenu());
    } finally {
      finish.resolve();
      await pending;
    }
    expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toBeNull();
    expect(getInputSession(`${CHAT}_${PROMPT}`)?.initiatorId).toBe(String(ADMIN + 1));
  });

  test("a document refusal in flight leaves a replacement prompt open to media", async () => {
    prompt("video_giveaway");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    overrideApiMethod("sendMessage", async ({ text }) => {
      if (text.includes("Please send media directly")) {
        started.resolve();
        await finish.promise;
      }
      return { message_id: 501, chat: { id: CHAT } };
    });
    const pending = sendMedia(documentMessage, { replyTo: PROMPT });
    await started.promise;
    try {
      await press("chat_defaults_set_video_giveaway", otherAdminMenu());
    } finally {
      finish.resolve();
      await pending;
    }
    await sendMedia(gif, { from: ADMIN + 1 });
    expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)?.giveaway_video_id).toBe(
      "gif-file",
    );
  });

  test("only a pending write to the same setting in this chat is superseded", async () => {
    const key = (chat: number, id: number) => `${chat}_${id}`;
    for (const [chatId, id, setting, busy] of [
      [CHAT, PROMPT + 1, "video_giveaway", true],
      [CHAT, PROMPT + 2, "video_coinflip", true],
      [CHAT - 1, PROMPT + 3, "video_giveaway", true],
      [CHAT, PROMPT + 4, "video_giveaway", false],
    ] as const) {
      setInputSession(key(chatId, id), { type: "chat_defaults", chatId, messageId: id, setting });
      if (busy) markInputSessionProcessing(key(chatId, id), "other");
    }
    prompt("video_giveaway");
    await sendMedia(video, { replyTo: PROMPT });
    expect(getInputSession(key(CHAT, PROMPT + 1))).toBeUndefined();
    expect(getInputSession(key(CHAT, PROMPT + 2))?.processingBy).toBe("other");
    expect(getInputSession(key(CHAT - 1, PROMPT + 3))?.processingBy).toBe("other");
    expect(getInputSession(key(CHAT, PROMPT + 4))?.["setting"]).toBe("video_giveaway");
    expect(lastMessage()?.payload.reply_markup.inline_keyboard.length).toBeGreaterThan(0);
  });

  test.each([
    ["receipt", 1, 429],
    ["menu", 2, 429],
    ["receipt", 1, 400],
    ["menu", 2, 400],
  ] as const)(
    "a reset suppresses the %s retry after error %i/%i",
    async (_stage, blockedAttempt, code) => {
      prompt("video_giveaway");
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const cleanup = new AbortController();
      let attempts = 0;
      useFakeApiTransport(
        ["sendMessage"],
        async () => {
          if (++attempts === blockedAttempt) {
            started.resolve();
            await release.promise;
            return Response.json(
              code === 429
                ? {
                    ok: false,
                    error_code: 429,
                    description: "Too Many Requests",
                    parameters: { retry_after: 0 },
                  }
                : {
                    ok: false,
                    error_code: 400,
                    description: "Bad Request: message to be replied not found",
                  },
            );
          }
          return Response.json({ ok: true, result: { message_id: 502, chat: { id: CHAT } } });
        },
        cleanup.signal,
      );
      const pending = sendMedia(video, { replyTo: PROMPT });
      try {
        await started.promise;
        await press("chat_defaults_clear_video_giveaway", {
          ...otherAdminMenu(),
          messageId: PROMPT + 1,
        });
      } finally {
        release.resolve();
        await pending;
        cleanup.abort();
      }
      expect(attempts).toBe(blockedAttempt);
      expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)?.giveaway_video_id).toBe(
        "",
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "Could not send media setting confirmation to Telegram:",
        expect.objectContaining({ message: "The media setting prompt was superseded" }),
      );
    },
  );

  test("a refused receipt preserves Telegram's error and chat migration details", async () => {
    prompt("video_giveaway");
    const cleanup = new AbortController();
    const migration = -1001234567890;
    const description = "Bad Request: group chat was upgraded to a supergroup chat";
    let attempts = 0;
    useFakeApiTransport(
      ["sendMessage"],
      async () => {
        attempts++;
        return Response.json({
          ok: false,
          error_code: 400,
          description,
          parameters: { migrate_to_chat_id: migration, retry_after: 0 },
        });
      },
      cleanup.signal,
    );
    try {
      await sendMedia(video, { replyTo: PROMPT });
      expect(attempts).toBe(1);
      expect(warnSpy).toHaveBeenCalledWith(
        "Could not send media setting confirmation to Telegram:",
        expect.objectContaining({
          error_code: 400,
          description,
          parameters: { migrate_to_chat_id: migration },
        }),
      );
      expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)?.giveaway_video_id).toBe(
        video.video.file_id,
      );
    } finally {
      cleanup.abort();
    }
  });

  test("a replacement prompt while confirmation is in flight suppresses the old menu", async () => {
    prompt("video_giveaway");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    overrideApiMethod("sendMessage", async ({ text }) => {
      if (text.includes("giveaway video set")) {
        started.resolve();
        await finish.promise;
      }
      return { message_id: 502, chat: { id: CHAT } };
    });
    const pending = sendMedia(video, { replyTo: PROMPT });
    await started.promise;
    try {
      await press("chat_defaults_set_video_giveaway", otherAdminMenu());
    } finally {
      finish.resolve();
      await pending;
    }
    expect(callsTo("sendMessage")).toHaveLength(1);
    expect(getInputSession(`${CHAT}_${PROMPT}`)?.initiatorId).toBe(String(ADMIN + 1));
  });

  test("a cancelled token lookup cannot save its result", async () => {
    prompt("token");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const manager = botModule.__test_getTokenManager();
    let saves = 0;
    stub(manager, "setChatDefaultToken", () => {
      saves++;
    });
    stub(manager, "getKnownTokenByTicker", () => null);
    stub(manager, "resolveSwapToken", async () => {
      started.resolve();
      await finish.promise;
      return { token_mint: WSOL, token_ticker: "SOL", decimals: 9, added_at: 1 };
    });
    const pending = sendReply("SOL");
    await started.promise;
    try {
      await press("chat_defaults_cancel", otherAdminMenu());
    } finally {
      finish.resolve();
      await pending;
    }
    expect(saves).toBe(0);
  });

  test("ordinary membership requests can retry a lost response before the preview", async () => {
    prompt("video_giveaway");
    const cleanup = new AbortController();
    let attempts = 0;
    useFakeApiTransport(
      ["getChatMember"],
      async () => {
        if (++attempts === 1) throw new Error("lost membership response");
        return Response.json({
          ok: true,
          result: { status: "administrator", user: { id: ADMIN } },
        });
      },
      cleanup.signal,
    );
    overrideApiMethod("sendVideo", () => videoPreview(PASTED_VIDEO_ID));
    try {
      await sendReply(PASTED_VIDEO_ID);
      expect(attempts).toBe(2);
      expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)?.giveaway_video_id).toBe(
        PASTED_VIDEO_ID,
      );
      expect(callsTo("sendMessage")[0]?.payload).toMatchObject({
        parse_mode: "HTML",
        text: "✅ Default giveaway video set. New games will use this video.",
      });
    } finally {
      cleanup.abort();
    }
  }, 8_000);

  test.each([
    ["repeated immediate rate limits", 0, 4],
    ["a rate limit over the configured maximum", 61, 1],
  ] as const)("stops after %s", async (_label, delay, limit) => {
    prompt("video_giveaway");
    const cleanup = new AbortController();
    let attempts = 0;
    useFakeApiTransport(
      ["sendVideo"],
      async () => {
        if (++attempts > limit)
          return Response.json({ ok: true, result: videoPreview(PASTED_VIDEO_ID) });
        return Response.json({
          ok: false,
          error_code: 429,
          description: "Too Many Requests",
          parameters: { retry_after: delay },
        });
      },
      cleanup.signal,
    );
    const guard = setTimeout(() => cleanup.abort(), 1500);
    try {
      await sendReply(PASTED_VIDEO_ID);
      expect(cleanup.signal.aborted).toBe(false);
      expect(attempts).toBe(limit);
      expectRefusalOnlyToSender(PREVIEW_FAILURE + RETRY_HINT);
    } finally {
      clearTimeout(guard);
      cleanup.abort();
    }
  });

  test("a long rate limit is cancelled within the preview deadline", async () => {
    prompt("video_giveaway");
    const cleanup = new AbortController();
    let attempts = 0;
    useFakeApiTransport(
      ["sendVideo"],
      async () => {
        attempts++;
        return Response.json({
          ok: false,
          error_code: 429,
          description: "Too Many Requests",
          parameters: { retry_after: 30 },
        });
      },
      cleanup.signal,
    );
    const guard = setTimeout(() => cleanup.abort(), 6500);
    try {
      await sendReply(PASTED_VIDEO_ID);
      expect(cleanup.signal.aborted).toBe(false);
      expect(attempts).toBe(1);
      expectRefusalOnlyToSender(PREVIEW_FAILURE + RETRY_HINT);
      expect(getInputSession(`${CHAT}_${PROMPT}`)?.processing).toBeUndefined();
    } finally {
      clearTimeout(guard);
      cleanup.abort();
    }
  }, 9_000);

  test("persistent Telegram transport errors release the lock and the same user's queue", async () => {
    const chatDb = botModule.__test_getChatDatabase();
    chatDb.upsertChatGameSettings(CHAT, {
      giveaway_video_id: "working-video",
      giveaway_media_type: "video",
    });
    const original = chatDb.getChatGameSettings(CHAT);
    promptFor({ setting: "video_giveaway" });

    const attempts: string[] = [];
    const firstAttempt = Promise.withResolvers<void>();
    const cleanup = new AbortController();
    useFakeApiTransport(
      ["getFile", "sendVideo"],
      async (url) => {
        attempts.push(new URL(url).pathname.split("/").at(-1) ?? "");
        firstAttempt.resolve();
        throw new Error("simulated connection reset");
      },
      cleanup.signal,
    );
    // Stop the fake request even if the tested code forgets to set its deadline.
    const guard = setTimeout(() => cleanup.abort(), 6_500);
    try {
      const refused = sendReply(PASTED_VIDEO_ID);
      await reached(firstAttempt.promise, refused, "the first preview request");
      const following = sendMedia(gif, { replyTo: PROMPT });
      expect(chatDb.getChatGameSettings(CHAT)).toEqual(original);

      await refused;
      await following;

      expect(cleanup.signal.aborted).toBe(false);
      expect(attempts).toEqual(["sendVideo"]);
      expect(chatDb.getChatGameSettings(CHAT)).toMatchObject({
        giveaway_video_id: "gif-file",
        giveaway_media_type: "animation",
      });
      expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
    } finally {
      clearTimeout(guard);
      cleanup.abort();
    }
  }, 10_000);

  test("a definite Telegram rate limit can recover and save the previewed video", async () => {
    promptFor({ setting: "video_giveaway" });
    const cleanup = new AbortController();
    let attempts = 0;
    useFakeApiTransport(
      ["sendVideo"],
      async (_url, { body }) => {
        if (++attempts === 1)
          return Response.json({
            ok: false,
            error_code: 429,
            description: "Too Many Requests",
            parameters: { retry_after: 0 },
          });
        return Response.json({ ok: true, result: videoPreview(JSON.parse(body).video) });
      },
      cleanup.signal,
    );
    const guard = setTimeout(() => cleanup.abort(), 6_500);
    try {
      await sendReply(PASTED_VIDEO_ID);

      expect(cleanup.signal.aborted).toBe(false);
      expect(attempts).toBe(2);
      expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toMatchObject({
        giveaway_video_id: PASTED_VIDEO_ID,
        giveaway_media_type: "video",
      });
      expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
    } finally {
      clearTimeout(guard);
      cleanup.abort();
    }
  }, 9_000);

  test("the prompt stays open even when Telegram cannot deliver the refusal", async () => {
    promptFor({ setting: "video_giveaway" });
    failApiMethod("sendVideo", INVALID_FILE_ID);

    const cleanup = new AbortController();
    let refusalAborted = false;
    useFakeApiTransport(
      ["sendMessage"],
      async (_url, { signal, body }) => {
        if (JSON.parse(body).text === PREVIEW_FAILURE + RETRY_HINT) {
          await new Promise<never>((_resolve, reject) =>
            signal.addEventListener(
              "abort",
              () => {
                refusalAborted = true;
                reject(new Error("simulated connection stalled"));
              },
              { once: true },
            ),
          );
        }
        return Response.json({ ok: true, result: { message_id: 56, chat: { id: CHAT } } });
      },
      cleanup.signal,
    );
    const guard = setTimeout(() => cleanup.abort(), 3_500);
    try {
      await sendReply("not-a-video");
      expect(cleanup.signal.aborted).toBe(false);
      expect(refusalAborted).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(
        "Could not send prompt refusal to Telegram:",
        expect.any(HttpError),
      );
      expect(getInputSession(`${CHAT}_${PROMPT}`)).toMatchObject({ replyOnly: true });

      await sendMedia(gif, { replyTo: PROMPT });
      expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toMatchObject({
        giveaway_video_id: "gif-file",
        giveaway_media_type: "animation",
      });
      expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
    } finally {
      clearTimeout(guard);
      cleanup.abort();
    }
  });

  test("the buy alert menu previews a valid pasted video after refusing an invalid ID", async () => {
    const chatDb = botModule.__test_getChatDatabase();
    chatDb.upsertChatBuyAlerts(CHAT, {
      enabled: true,
      media_file_id: "working-gif",
      media_type: "animation",
    });
    const original = chatDb.getChatBuyAlerts(CHAT);
    await press("chat_defaults_set_video_buy_alerts", {
      chatId: CHAT,
      userId: ADMIN,
      messageId: PROMPT,
    });
    expect(texts().at(-1)).toContain("a quiet preview appears here before saving");
    failApiMethod("sendVideo", INVALID_FILE_ID);

    await sendReply("hello");

    expect(chatDb.getChatBuyAlerts(CHAT)).toEqual(original);
    expect(callsTo("sendVideo").map(({ payload }) => payload.video)).toEqual(["hello"]);
    expectRefusalOnlyToSender(PREVIEW_FAILURE + RETRY_HINT);
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toMatchObject({
      setting: "video_buy_alerts",
      replyOnly: true,
    });

    overrideApiMethod("sendVideo", (payload) => {
      expect(chatDb.getChatBuyAlerts(CHAT)).toEqual(original);
      return videoPreview(payload.video);
    });
    await sendMedia(
      { text: `  ${PASTED_VIDEO_ID}  `, is_topic_message: true, message_thread_id: 123 },
      { replyTo: PROMPT },
    );

    expect(callsTo("getFile")).toHaveLength(0);
    expect(callsTo("sendVideo").map(({ payload }) => payload.video)).toEqual([
      "hello",
      PASTED_VIDEO_ID,
    ]);
    expect(lastCall("sendVideo")?.payload).toEqual({
      chat_id: CHAT,
      video: PASTED_VIDEO_ID,
      message_thread_id: 123,
      caption: "Video preview for this setting.",
      disable_notification: true,
      reply_to_message_id: updateId,
    });
    expect(chatDb.getChatBuyAlerts(CHAT)).toMatchObject({
      enabled: true,
      media_file_id: PASTED_VIDEO_ID,
      media_type: "video",
    });
    expect(texts()).toContain("✅ Buy alert video set.");
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
  });

  test.each(["https://example.invalid/video.mp4", "attach://video", "A A", "", "@username"])(
    "does not send non-file-ID text to the preview API (%j)",
    async (input) => {
      promptFor({ setting: "video_giveaway" });

      await sendReply(input);

      expect(callsTo("sendVideo")).toHaveLength(0);
      expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toBeNull();
      expectRefusalOnlyToSender(
        "❌ Invalid file ID. Please send a valid Telegram file ID." + RETRY_HINT,
      );
      expect(getInputSession(`${CHAT}_${PROMPT}`)).toMatchObject({ replyOnly: true });
    },
  );

  test.each([
    [
      "an ambiguous Telegram refusal",
      () => ({
        ok: false,
        error_code: 400,
        description: "Bad Request: wrong file_id or the file is temporarily unavailable",
      }),
    ],
    [
      "a Telegram service error",
      () => ({ ok: false, error_code: 500, description: "Internal Server Error" }),
    ],
    [
      "a Telegram rate limit",
      () => ({
        ok: false,
        error_code: 429,
        description: "Too Many Requests: retry after 30",
        parameters: { retry_after: 30 },
      }),
    ],
    ["a response without a video", () => ({ message_id: 11 })],
    [
      "a network failure",
      () => {
        throw new HttpError(
          "Network request for 'sendVideo' failed!",
          new Error("connection reset"),
        );
      },
    ],
  ] as const)("keeps saved game media and the prompt after %s", async (_name, response) => {
    const chatDb = botModule.__test_getChatDatabase();
    chatDb.upsertChatGameSettings(CHAT, {
      giveaway_video_id: "working-image",
      giveaway_media_type: "photo",
    });
    const original = chatDb.getChatGameSettings(CHAT);
    promptFor({ setting: "video_giveaway" });
    overrideApiMethod("sendVideo", response);

    await sendReply(PASTED_VIDEO_ID);

    expect(chatDb.getChatGameSettings(CHAT)).toEqual(original);
    expect(callsTo("sendVideo")).toHaveLength(1);
    expectRefusalOnlyToSender(PREVIEW_FAILURE + RETRY_HINT);
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toMatchObject({
      setting: "video_giveaway",
      replyOnly: true,
    });

    await sendMedia(gif, { replyTo: PROMPT });
    expect(chatDb.getChatGameSettings(CHAT)).toMatchObject({
      giveaway_video_id: "gif-file",
      giveaway_media_type: "animation",
    });
    expect(callsTo("sendVideo")).toHaveLength(1);
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
  });

  test("a 45 MB video is previewed and saved without downloading it", async () => {
    const chatDb = botModule.__test_getChatDatabase();
    promptFor({ setting: "video_coinflip" });
    failApiMethod("getFile", "Bad Request: file is too big");
    overrideApiMethod("sendVideo", (payload) => videoPreview(payload.video, 45_000_000));

    await sendReply(PASTED_VIDEO_ID);

    expect(chatDb.getChatGameSettings(CHAT)).toMatchObject({
      coinflip_video_id: PASTED_VIDEO_ID,
      coinflip_media_type: "video",
    });
    expect(callsTo("getFile")).toHaveLength(0);
    expect(callsTo("sendVideo").map(({ payload }) => payload.video)).toEqual([PASTED_VIDEO_ID]);
    expect(texts()).toContain("✅ Default coinflip video set. New games will use this video.");
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
  });

  test.each(["cLeAr", "ReMoVe"])("%s still clears media without a preview", async (alias) => {
    const chatDb = botModule.__test_getChatDatabase();
    chatDb.upsertChatBuyAlerts(CHAT, {
      enabled: true,
      media_file_id: "working-gif",
      media_type: "animation",
    });
    promptFor({ setting: "video_buy_alerts" });
    failApiMethod("sendVideo", "Internal Server Error", 500);

    await sendReply(`  ${alias}  `);

    expect(chatDb.getChatBuyAlerts(CHAT)).toMatchObject({
      enabled: true,
      media_file_id: "",
      media_type: null,
    });
    expect(callsTo("sendVideo")).toHaveLength(0);
    expect(texts()).toContain("✅ Buy alert media cleared.");
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
  });

  test("a minimum buy prompt takes a valid reply after an invalid one", async () => {
    minPrompt();

    await sendReply("lots");
    await sendReply("0.5");

    expect(botModule.__test_getChatDatabase().getChatBuyAlerts(CHAT)).toMatchObject({
      min_sol_lamports: 500_000_000,
    });
  });

  test("an unknown token is answered only to the admin who typed it", async () => {
    botModule.__test_setTokenManager({
      getKnownTokenByTicker: () => null,
      getSupportedGameTokens: () => [{ ticker: "AAA" }],
      getDefaultToken: () => ({ token_mint: WSOL, token_ticker: "SOL", decimals: 9 }),
      getChatDefaultToken: () => ({ token_mint: WSOL, token_ticker: "SOL", decimals: 9 }),
    } as any);
    promptFor({ setting: "token" });

    await sendReply("nope");

    expectRefusalOnlyToSender(
      '❌ Token "NOPE" not found.\n\n📋 Supported tokens:\n• AAA\n' + RETRY_HINT,
    );
  });

  test("a non-admin's typed reply is answered only to them", async () => {
    overrideApiMethod("getChatMember", (payload) => ({
      status: "member",
      user: { id: payload.user_id },
    }));
    minPrompt();

    await sendReply("0.5");

    expectRefusalOnlyToSender("🔒 Only group administrators can update chat defaults.");
  });

  test("an admin's typed minimum is saved for buy alerts", async () => {
    minPrompt();

    await sendReply("0.5");

    expect(botModule.__test_getChatDatabase().getChatBuyAlerts(CHAT)).toMatchObject({
      min_sol_lamports: 500_000_000,
    });
    expect(texts()).toContain("✅ Min buy set to 0.5 SOL");
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
  });

  test("users whose admin status cannot be checked are refused", async () => {
    failApiMethod("getChatMember", "Bad Request: user not found");
    minPrompt();

    await sendReply("0.5");

    expect(texts()).toContain("🔒 Only group administrators can update chat defaults.");
    expect(
      warnSpy.mock.calls.some((call: unknown[]) =>
        String(call[0]).startsWith(`Error checking admin status for user ${ADMIN}`),
      ),
    ).toBe(true);
  });

  test("messages without a sender or not replying to a prompt are ignored", async () => {
    minPrompt();

    await sendReply("0.5", { from: null });
    await sendReply("0.5", { replyTo: PROMPT + 1 });

    expect(texts()).toHaveLength(0);
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeDefined();
  });

  test("a failing prompt handler reports the error by editing the message", async () => {
    stub(botModule.__test_getChatDatabase() as any, "upsertChatBuyAlerts", () => {
      throw new Error("db locked");
    });
    minPrompt();

    await sendReply("0.5");

    expect(errorSpy).toHaveBeenCalledWith("Error handling user input:", expect.any(Error));
    expect(texts().at(-1)).toContain("❌ <b>Error processing input</b>");
    expect(lastMessage()?.payload).toMatchObject({ parse_mode: "HTML" });
    expect(buttons(lastMessage())).toEqual(BACK_TO_WALLET);
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
  });

  test("when the error cannot be edited in, it is sent as a reply", async () => {
    stub(botModule.__test_getChatDatabase() as any, "upsertChatBuyAlerts", () => {
      throw new Error("db locked");
    });
    failApiMethod("editMessageText", "Bad Request: message can't be edited");
    minPrompt();

    await sendReply("0.5");

    const last = messageCalls().at(-1)!;
    expect(last.method).toBe("sendMessage");
    expect(last.payload.text).toContain("❌ <b>Error processing input</b>");
    expect(last.payload).toMatchObject({ parse_mode: "HTML" });
    expect(buttons(last)).toEqual(BACK_TO_WALLET);
  });
});

describe("who can change chat defaults", () => {
  const openCoinflipDefaults = (chatType: "private" | "supergroup") =>
    press("chat_defaults_game_coinflip", {
      userId: ADMIN,
      chatId: chatType === "private" ? ADMIN : CHAT,
      chatType,
    });
  const REFUSAL = "Only admins can change chat defaults";

  test.each(["administrator", "creator"])("a chat %s can open the defaults", async (status) => {
    overrideApiMethod("getChatMember", (payload) => ({ status, user: { id: payload.user_id } }));

    await openCoinflipDefaults("supergroup");

    expect(callsTo("getChatMember").map((call) => call.payload)).toEqual([
      { chat_id: CHAT, user_id: ADMIN },
    ]);
    expect(answers()).not.toContain(REFUSAL);
  });

  test("a plain member cannot", async () => {
    overrideApiMethod("getChatMember", (payload) => ({
      status: "member",
      user: { id: payload.user_id },
    }));

    await openCoinflipDefaults("supergroup");

    expect(answers()).toEqual([REFUSAL]);
  });

  test("nobody can in a private chat, and no membership is read", async () => {
    await openCoinflipDefaults("private");

    expect(answers()).toEqual([REFUSAL]);
    expect(callsTo("getChatMember")).toHaveLength(0);
  });
});

describe("buy alert messages", () => {
  const WSOL = "So11111111111111111111111111111111111111112";

  test("a test alert is HTML without a link preview and prices the spend in USD", async () => {
    const prices = spyOn(pricesModule, "getPricesUSD").mockResolvedValue({ [WSOL]: 150 });
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch,
    );
    // mockRestore clears the calls, so keep a copy.
    const priceRequests: unknown[][] = [];
    try {
      await botModule.__test_buyAlertService.sendTest(CHAT);
      priceRequests.push(...prices.mock.calls);
    } finally {
      prices.mockRestore();
      fetchSpy.mockRestore();
    }

    const sent = lastCall("sendMessage")?.payload;
    expect(priceRequests).toEqual([[[WSOL]]]);
    expect(sent).toMatchObject({
      chat_id: CHAT,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
    expect(sent?.reply_markup?.inline_keyboard?.length).toBeGreaterThan(0);
    expect(sent?.text).toContain("Spent: <code>1.8998</code> SOL ($284.97)");
  });
});
