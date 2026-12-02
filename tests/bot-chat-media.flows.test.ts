import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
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
} from "./helpers/bot-harness";
import {
  clearAllInputSessions,
  getInputSession,
  markInputSessionProcessing,
  setInputSession,
} from "../src/utils/user-state";
import * as pricesModule from "../src/utils/prices";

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

/** The hint that a refused settings reply ends with. */
const RETRY_HINT = "\n\nReply to the prompt to try again.";
const INVALID_FILE_ID = "Bad Request: invalid file_id";
const PASTED_VIDEO_ID = "BAACAgIAAxkBAAIDGWY7yGVkSzTtU14RsOHppY_NEyyTAALuFwACmLAZSh2VOEsT-kkNNQQ";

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
    failApiMethod("getFile", "Internal Server Error", 500);

    await sendMedia(video, { replyTo: PROMPT });

    expect(callsTo("getFile")).toHaveLength(0);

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
      failApiMethod("getFile", INVALID_FILE_ID);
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
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeDefined();
  });

  test("a prompt already being processed is left alone", async () => {
    prompt("video_coinflip");
    markInputSessionProcessing(`${CHAT}_${PROMPT}`, "someone-else");

    await sendMedia(video, { replyTo: PROMPT });

    expect(botModule.__test_getChatDatabase().getChatGameSettings(CHAT)).toBeNull();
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
      "❌ Invalid file ID. Please send a valid Telegram file ID." + RETRY_HINT,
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
      failApiMethod("getFile", INVALID_FILE_ID);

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

  test("keeps working buy alert media when Telegram rejects a typed file ID", async () => {
    const chatDb = botModule.__test_getChatDatabase();
    chatDb.upsertChatBuyAlerts(CHAT, {
      enabled: true,
      media_file_id: "working-gif",
      media_type: "animation",
    });
    const original = chatDb.getChatBuyAlerts(CHAT);
    promptFor({ setting: "video_buy_alerts" });
    failApiMethod("getFile", INVALID_FILE_ID);

    await sendReply("hello");

    expect(chatDb.getChatBuyAlerts(CHAT)).toEqual(original);
    expect(callsTo("getFile").map((call) => call.payload)).toEqual([{ file_id: "hello" }]);
    expectRefusalOnlyToSender(
      "❌ Invalid file ID. Please send a valid Telegram file ID." + RETRY_HINT,
    );
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toMatchObject({
      setting: "video_buy_alerts",
      replyOnly: true,
    });

    overrideApiMethod("getFile", () => ({
      file_id: PASTED_VIDEO_ID,
      file_unique_id: "AgAD7hcAApiwGUo",
      file_size: 427_208,
      file_path: "videos/file_12.mp4",
    }));
    await sendReply(`  ${PASTED_VIDEO_ID}  `);

    expect(callsTo("getFile").map((call) => call.payload)).toEqual([
      { file_id: "hello" },
      { file_id: PASTED_VIDEO_ID },
    ]);
    expect(chatDb.getChatBuyAlerts(CHAT)).toMatchObject({
      enabled: true,
      media_file_id: PASTED_VIDEO_ID,
      media_type: "video",
    });
    expect(texts()).toContain("✅ Buy alert video set.");
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
  });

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
    [
      "a network failure",
      () => {
        throw new HttpError("Network request for 'getFile' failed!", new Error("connection reset"));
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
    overrideApiMethod("getFile", response);

    await sendReply(PASTED_VIDEO_ID);

    expect(chatDb.getChatGameSettings(CHAT)).toEqual(original);
    expect(callsTo("getFile")).toHaveLength(1);
    expectRefusalOnlyToSender(
      "❌ Telegram could not verify this file ID right now. Your current media was not changed. You can send the media directly instead." +
        RETRY_HINT,
    );
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toMatchObject({
      setting: "video_giveaway",
      replyOnly: true,
    });

    await sendMedia(gif, { replyTo: PROMPT });
    expect(chatDb.getChatGameSettings(CHAT)).toMatchObject({
      giveaway_video_id: "gif-file",
      giveaway_media_type: "animation",
    });
    expect(callsTo("getFile")).toHaveLength(1);
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
  });

  test("a verified file too large to download remains usable by ID", async () => {
    const chatDb = botModule.__test_getChatDatabase();
    promptFor({ setting: "video_coinflip" });
    failApiMethod("getFile", "Bad Request: file is too big");

    await sendReply(PASTED_VIDEO_ID);

    expect(chatDb.getChatGameSettings(CHAT)).toMatchObject({
      coinflip_video_id: PASTED_VIDEO_ID,
      coinflip_media_type: "video",
    });
    expect(callsTo("getFile").map((call) => call.payload)).toEqual([{ file_id: PASTED_VIDEO_ID }]);
    expect(texts()).toContain("✅ Default coinflip video set. New games will use this video.");
    expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
  });

  test.each(["cLeAr", "ReMoVe"])(
    "%s still clears media without a getFile request",
    async (alias) => {
      const chatDb = botModule.__test_getChatDatabase();
      chatDb.upsertChatBuyAlerts(CHAT, {
        enabled: true,
        media_file_id: "working-gif",
        media_type: "animation",
      });
      promptFor({ setting: "video_buy_alerts" });
      failApiMethod("getFile", "Internal Server Error", 500);

      await sendReply(`  ${alias}  `);

      expect(chatDb.getChatBuyAlerts(CHAT)).toMatchObject({
        enabled: true,
        media_file_id: "",
        media_type: null,
      });
      expect(callsTo("getFile")).toHaveLength(0);
      expect(texts()).toContain("✅ Buy alert media cleared.");
      expect(getInputSession(`${CHAT}_${PROMPT}`)).toBeUndefined();
    },
  );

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
