import { describe, expect, mock, spyOn, test } from "bun:test";
import { InlineKeyboard } from "grammy";
import { respondWithMenu } from "../src/utils/menu-response";

const basePayload = {
  text: "<b>Hello</b>",
  keyboard: new InlineKeyboard().text("OK", "noop"),
};

type MakeCtxOptions = {
  message?: Record<string, unknown>;
  replyResult?: Record<string, unknown>;
  api?: Record<string, unknown>;
};

const makeCtx = (options: MakeCtxOptions = {}) => {
  const calls: Array<{ type: string; args: any[] }> = [];
  const message = Object.assign(
    {
      chat: { id: 42 },
      message_id: 99,
    },
    options.message ?? {},
  );

  const defaultReply = {
    message_id: 123,
    chat: { id: (message as any)?.chat?.id ?? 42 },
  };

  const ctx: any = {
    callbackQuery: {
      message,
    },
    api: Object.assign(
      {
        editMessageText: async (_chatId: number, _messageId: number, _text: string, opts: any) => {
          calls.push({ type: "api_text", args: [_chatId, _messageId, _text, opts] });
          return { ok: true };
        },
      },
      options.api ?? {},
    ),
    editMessageCaption: async (opts: any) => {
      calls.push({ type: "caption", args: [opts] });
      return { ok: true };
    },
    editMessageText: async (text: string, opts: unknown) => {
      calls.push({ type: "text", args: [text, opts] });
      return { ok: true };
    },
    reply: async (text: string, opts: any) => {
      calls.push({ type: "reply", args: [text, opts] });
      return options.replyResult ?? defaultReply;
    },
  };

  ctx.__calls = calls;

  return ctx;
};

describe("respondWithMenu", () => {
  test.each([
    ["existing caption", { caption: "previous caption" }],
    ["empty caption", { caption: "" }],
    ["photo", { photo: [{ file_id: "photo" }] }],
    ["video", { video: { file_id: "video" } }],
    ["animation", { animation: { file_id: "animation" } }],
    ["document", { document: { file_id: "document" } }],
    ["audio", { audio: { file_id: "audio" } }],
  ])("edits a caption for %s without sending a new message", async (_name, message) => {
    const ctx = makeCtx({ message });

    const result = await respondWithMenu(ctx, basePayload);

    expect(ctx.__calls).toEqual([
      {
        type: "caption",
        args: [
          { caption: basePayload.text, parse_mode: "HTML", reply_markup: basePayload.keyboard },
        ],
      },
    ]);
    expect(result).toEqual({
      messageId: 99,
      chatId: 42,
      respondedWithReply: false,
    });
  });

  test("falls back to reply when both caption and text edits fail with missing-content errors", async () => {
    const ctx = makeCtx({
      replyResult: { message_id: 314, chat: { id: 900 } },
    });
    ctx.callbackQuery.message.photo = [{ file_id: "abc" }];

    ctx.editMessageCaption = async () => {
      const err: any = new Error("no caption");
      err.description = "Bad Request: there is no caption in the message to edit";
      throw err;
    };
    ctx.editMessageText = async () => {
      const err: any = new Error("no text");
      err.description = "Bad Request: there is no text in the message to edit";
      throw err;
    };

    const result = await respondWithMenu(ctx as any, basePayload);

    const replies = ctx.__calls.filter((c: any) => c.type === "reply");
    expect(replies.length).toBe(1);
    const replyArgs = replies[0].args;
    expect(replyArgs[0]).toBe(basePayload.text);
    expect(result).toEqual({
      messageId: 314,
      chatId: 900,
      respondedWithReply: true,
    });
  });

  test("does not reply when edit fails due to Telegram rate limits", async () => {
    const ctx = makeCtx();

    ctx.editMessageText = async () => {
      const err: any = new Error("Too Many Requests");
      err.error_code = 429;
      err.description = "Too Many Requests: retry after 33";
      throw err;
    };

    const result = await respondWithMenu(ctx as any, basePayload);

    expect(result).toEqual({
      messageId: 99,
      chatId: 42,
      respondedWithReply: false,
    });

    const replies = ctx.__calls.filter((c: any) => c.type === "reply");
    expect(replies.length).toBe(0);
  });

  test("does not reply when explicit target edits are rate limited", async () => {
    const ctx = makeCtx({
      api: {
        editMessageText: async () => {
          const err: any = new Error("Too Many Requests");
          err.error_code = 429;
          err.description = "Too Many Requests: retry after 10";
          throw err;
        },
      },
    });

    const result = await respondWithMenu(ctx as any, basePayload, {
      targetChatId: 777,
      targetMessageId: 888,
    });

    expect(result).toEqual({
      messageId: 888,
      chatId: 777,
      respondedWithReply: false,
    });

    const replies = ctx.__calls.filter((c: any) => c.type === "reply");
    expect(replies.length).toBe(0);
  });

  test("edits text when caption not supported", async () => {
    const ctx = makeCtx();

    const result = await respondWithMenu(ctx as any, basePayload);

    expect(ctx.__calls).toEqual([
      {
        type: "text",
        args: [
          basePayload.text,
          {
            parse_mode: "HTML",
            reply_markup: basePayload.keyboard,
            link_preview_options: { is_disabled: true },
          },
        ],
      },
    ]);
    expect(result).toEqual({
      messageId: 99,
      chatId: 42,
      respondedWithReply: false,
    });
  });

  test("passes the selected parse mode and link-preview setting when replying", async () => {
    const ctx = makeCtx();
    await respondWithMenu(
      ctx,
      { text: "*New menu*", parseMode: "MarkdownV2", disableLinkPreview: false },
      { skipEdit: true, replyToMessageId: 500 },
    );
    expect(ctx.__calls).toEqual([
      {
        type: "reply",
        args: [
          "*New menu*",
          {
            parse_mode: "MarkdownV2",
            reply_markup: undefined,
            link_preview_options: { is_disabled: false },
            reply_to_message_id: 500,
          },
        ],
      },
    ]);
  });

  test.each([
    ["trigger message", { message_id: 50, message_thread_id: 7 }, 7],
    ["callback message", { message_id: 50 }, 8],
    ["callback only", undefined, 8],
  ])("sends a standalone card in the topic from the %s", async (_name, message, threadId) => {
    const sendMessage = mock(async () => ({ message_id: 321 }));
    const ctx = makeCtx({ message: { message_thread_id: 8 }, api: { sendMessage } });
    ctx.chat = { id: 42 };
    ctx.message = message;
    const result = await respondWithMenu(ctx, basePayload, {
      skipEdit: true,
      replyToMessageId: null,
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(42, basePayload.text, {
      parse_mode: "HTML",
      reply_markup: basePayload.keyboard,
      link_preview_options: { is_disabled: true },
      message_thread_id: threadId,
    });
    expect(ctx.__calls).toEqual([]);
    expect(result).toEqual({ messageId: 321, chatId: 42, respondedWithReply: true });
  });

  test("leaves invalid receipt IDs unknown instead of replacing the reply with an edit", async () => {
    const ctx = makeCtx({ replyResult: { message_id: "not a number" } });
    ctx.chat = undefined;
    const result = await respondWithMenu(ctx, basePayload, { skipEdit: true });
    expect(result).toEqual({ messageId: null, chatId: null, respondedWithReply: true });
  });

  test("can disable both adapter and callback edits without disabling an explicit edit", async () => {
    const ctx = makeCtx();
    ctx.__editAdapterTarget = { messageId: 10, chatId: 999 };

    const edited = await respondWithMenu(ctx, basePayload, {
      allowContextEdit: false,
      targetMessageId: 31,
      targetChatId: 37,
    });
    const replied = await respondWithMenu(ctx, basePayload, { allowContextEdit: false });

    expect(edited).toEqual({ messageId: 31, chatId: 37, respondedWithReply: false });
    expect(replied).toEqual({ messageId: 123, chatId: 42, respondedWithReply: true });
    expect(ctx.__calls.map(({ type }: { type: string }) => type)).toEqual(["api_text", "reply"]);
  });

  test("skips edits and replies directly when skipEdit is true", async () => {
    const ctx = makeCtx();

    const result = await respondWithMenu(ctx as any, basePayload, { skipEdit: true });

    const calls = ctx.__calls;
    expect(calls.some((c: any) => c.type === "caption")).toBe(false);
    expect(calls.some((c: any) => c.type === "text")).toBe(false);

    const replies = calls.filter((c: any) => c.type === "reply");
    expect(replies.length).toBe(1);
    const [text, opts] = replies[0].args;
    expect(text).toBe(basePayload.text);
    expect(opts.reply_to_message_id).toBe(99);
    expect(result).toEqual({
      messageId: 123,
      chatId: 42,
      respondedWithReply: true,
    });
  });

  test("retries reply when Telegram responds with 429", async () => {
    const ctx = makeCtx();
    ctx.callbackQuery = undefined;

    const originalSetTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    globalThis.setTimeout = ((callback: (...args: any[]) => void, ms?: number) => {
      delays.push(ms ?? 0);
      callback();
      return 0 as any;
    }) as any;

    let attempts = 0;
    const replyResult: any = { message_id: 777, chat: { id: 501 } };
    ctx.reply = async (text: string, opts: any) => {
      attempts += 1;
      if (attempts === 1) {
        const error: any = new Error("Too Many Requests");
        error.error_code = 429;
        error.parameters = { retry_after: 1 };
        throw error;
      }
      ctx.__calls.push({ type: "reply", args: [text, opts] });
      return replyResult;
    };

    try {
      const result = await respondWithMenu(ctx as any, basePayload);
      expect(result).toEqual({
        messageId: replyResult.message_id,
        chatId: replyResult.chat.id,
        respondedWithReply: true,
      });
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }

    expect(attempts).toBe(2);
    expect(delays).toEqual([1000]);
    const replies = ctx.__calls.filter((c: any) => c.type === "reply");
    expect(replies.length).toBe(1);
  });

  test("uses adapter target metadata to edit without callback context", async () => {
    const ctx = makeCtx();
    ctx.callbackQuery = undefined;
    ctx.__editAdapterTarget = { chatId: 777, messageId: 888 };

    const result = await respondWithMenu(ctx as any, basePayload);

    const calls = ctx.__calls;
    expect(calls[0]?.type).toBe("caption");
    expect(calls.find((c: any) => c.type === "reply")).toBeUndefined();
    expect(result).toEqual({
      messageId: 888,
      chatId: 777,
      respondedWithReply: false,
    });
  });

  test("does not reply when adapter target edits are rate limited", async () => {
    const ctx = makeCtx();
    ctx.callbackQuery = undefined;
    ctx.__editAdapterTarget = { chatId: 321, messageId: 654 };

    const error = Object.assign(new Error("Too Many Requests"), {
      error_code: 429,
      description: "Too Many Requests: retry after 25",
    });
    ctx.editMessageCaption = mock(async () => {
      throw error;
    });
    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await respondWithMenu(ctx, basePayload)).toEqual({
        messageId: 654,
        chatId: 321,
        respondedWithReply: false,
      });
      expect(ctx.editMessageCaption).toHaveBeenCalledTimes(1);
      expect(ctx.__calls).toEqual([]);
      expect(warnings.mock.calls).toEqual([
        ["respondWithMenu: editMessage throttled, keeping current message", error],
      ]);
    } finally {
      warnings.mockRestore();
    }
  });

  test("falls back to reply when adapter edits cannot proceed", async () => {
    const ctx = makeCtx({
      replyResult: { message_id: 222, chat: { id: 333 } },
    });
    ctx.callbackQuery = undefined;
    ctx.__editAdapterTarget = { chatId: 777, messageId: 888 };

    ctx.editMessageCaption = async () => {
      const err: any = new Error("no caption");
      err.description = "Bad Request: there is no caption in the message to edit";
      throw err;
    };
    ctx.editMessageText = async () => {
      const err: any = new Error("no text");
      err.description = "Bad Request: there is no text in the message to edit";
      throw err;
    };

    const result = await respondWithMenu(ctx as any, basePayload);

    const replies = ctx.__calls.filter((c: any) => c.type === "reply");
    expect(replies.length).toBe(1);
    expect(result).toEqual({
      messageId: 222,
      chatId: 333,
      respondedWithReply: true,
    });
  });

  test("treats an unchanged message as a successful edit", async () => {
    const ctx = makeCtx();
    ctx.callbackQuery.message.caption = "same";
    ctx.editMessageCaption = async () => {
      const err: any = new Error("not modified");
      err.description = "Bad Request: message is not modified";
      throw err;
    };

    const result = await respondWithMenu(ctx as any, basePayload);

    expect(ctx.__calls).toEqual([]);
    expect(result).toEqual({ messageId: 99, chatId: 42, respondedWithReply: false });
  });

  test("explicit caption edit errors skip the text edit for that target and log why", async () => {
    const captionError: any = new Error("forbidden");
    captionError.description = "Bad Request: message can't be edited";
    const ctx = makeCtx({
      api: {
        editMessageCaption: async () => {
          throw captionError;
        },
      },
    });
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await respondWithMenu(ctx as any, basePayload, {
        targetChatId: 777,
        targetMessageId: 888,
        logLabel: "menu",
      });

      expect(ctx.__calls.map((c: any) => c.type)).toEqual(["text"]);
      expect(result).toEqual({ messageId: 99, chatId: 42, respondedWithReply: false });
      expect(warnSpy).toHaveBeenCalledWith(
        "menu: editMessageCaption failed for explicit target, replying instead:",
        captionError,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("explicit text edit errors log why before the next target is tried", async () => {
    const textError = Object.assign(new Error("forbidden"), {
      description: "Bad Request: message can't be edited",
    });
    const ctx = makeCtx({
      api: {
        editMessageText: async () => {
          throw textError;
        },
      },
    });
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await respondWithMenu(ctx, basePayload, {
        targetChatId: 777,
        targetMessageId: 888,
        logLabel: "menu",
      });

      expect(result).toEqual({ messageId: 99, chatId: 42, respondedWithReply: false });
      expect(warnSpy).toHaveBeenCalledWith(
        "menu: editMessageText failed for explicit target, replying instead:",
        textError,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("explicit caption edits fall through to text edits when the message has no caption", async () => {
    const captionError: any = new Error("no caption");
    captionError.description = "Bad Request: there is no caption in the message to edit";
    const ctx = makeCtx({
      api: {
        editMessageCaption: async () => {
          throw captionError;
        },
      },
    });
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await respondWithMenu(ctx as any, basePayload, {
        targetChatId: 777,
        targetMessageId: 888,
        logLabel: "menu",
      });

      expect(ctx.__calls.map((c: any) => c.type)).toEqual(["api_text"]);
      expect(result).toEqual({ messageId: 888, chatId: 777, respondedWithReply: false });
      expect(warnSpy).toHaveBeenCalledWith(
        "menu: editMessageCaption failed (missing caption), attempting text edit:",
        captionError,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("adapter targets fall back to the context chat id, or null when unknown", async () => {
    const withChat = makeCtx();
    withChat.callbackQuery = undefined;
    withChat.chat = { id: 555 };
    withChat.__editAdapterTarget = { messageId: 10 };
    expect(await respondWithMenu(withChat as any, basePayload)).toEqual({
      messageId: 10,
      chatId: 555,
      respondedWithReply: false,
    });

    const withoutChat = makeCtx();
    withoutChat.callbackQuery = undefined;
    withoutChat.__editAdapterTarget = { chatId: "bad", messageId: "bad" };
    expect(await respondWithMenu(withoutChat as any, basePayload)).toEqual({
      messageId: null,
      chatId: null,
      respondedWithReply: false,
    });
  });

  test.each(["HTML", "Markdown", "MarkdownV2"] as const)(
    "passes %s through the explicit caption edit with both target IDs intact",
    async (parseMode) => {
      const editMessageCaption = mock(
        async (_chat: number, _message: number, _options: unknown) => ({}),
      );
      const ctx = makeCtx({ api: { editMessageCaption } });
      expect(
        await respondWithMenu(
          ctx,
          { ...basePayload, parseMode },
          {
            targetChatId: -123,
            targetMessageId: 0,
          },
        ),
      ).toEqual({ messageId: 0, chatId: -123, respondedWithReply: false });
      expect(editMessageCaption.mock.calls).toEqual([
        [
          -123,
          0,
          { caption: basePayload.text, parse_mode: parseMode, reply_markup: basePayload.keyboard },
        ],
      ]);
      expect(ctx.__calls).toEqual([]);
    },
  );

  test("uses the adapter text edit when its caption edit cannot run", async () => {
    const ctx = makeCtx({ message: { caption: "not the adapter message" } });
    ctx.__editAdapterTarget = { messageId: 0, chatId: -123 };
    ctx.editMessageCaption = undefined;
    expect(await respondWithMenu(ctx, basePayload)).toEqual({
      messageId: 0,
      chatId: -123,
      respondedWithReply: false,
    });
    expect(ctx.__calls).toEqual([
      {
        type: "text",
        args: [
          basePayload.text,
          {
            parse_mode: "HTML",
            reply_markup: basePayload.keyboard,
            link_preview_options: { is_disabled: true },
          },
        ],
      },
    ]);
  });

  test("replies without a reply anchor for a callback with no message", async () => {
    const ctx = makeCtx({ replyResult: { message_id: 0 } });
    ctx.callbackQuery = { inline_message_id: "inline-message" };
    ctx.chat = { id: -505 };
    expect(await respondWithMenu(ctx, basePayload)).toEqual({
      messageId: 0,
      chatId: -505,
      respondedWithReply: true,
    });
    expect(ctx.__calls).toEqual([
      {
        type: "reply",
        args: [
          basePayload.text,
          {
            parse_mode: "HTML",
            reply_markup: basePayload.keyboard,
            link_preview_options: { is_disabled: true },
            reply_to_message_id: undefined,
          },
        ],
      },
    ]);
  });

  test.each([
    [
      "callback with caption",
      { caption: "existing" },
      false,
      [
        "respondWithMenu: editMessageCaption failed, attempting text edit:",
        "respondWithMenu: editMessageText failed after caption fallback, replying instead:",
      ],
    ],
    [
      "callback with text",
      { text: "existing" },
      false,
      ["respondWithMenu: editMessageText failed, falling back to reply:"],
    ],
    [
      "adapter",
      {},
      true,
      [
        "respondWithMenu: adapter editMessageCaption failed, attempting text edit:",
        "respondWithMenu: adapter editMessageText failed, replying instead:",
      ],
    ],
  ] as const)("logs each failed edit once for a %s", async (_label, message, adapter, expected) => {
    const error = new Error("message cannot be edited");
    const fail = async () => {
      throw error;
    };
    const ctx = makeCtx({ message });
    if (adapter) {
      ctx.callbackQuery = undefined;
      ctx.__editAdapterTarget = { chatId: 99, messageId: 71 };
    }
    ctx.editMessageCaption = fail;
    ctx.editMessageText = fail;
    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await respondWithMenu(ctx, basePayload)).toEqual({
        messageId: 123,
        chatId: 42,
        respondedWithReply: true,
      });
      expect(warnings.mock.calls).toEqual(expected.map((message) => [message, error]));
    } finally {
      warnings.mockRestore();
    }
  });

  test("keeps falsey edit errors silent and still sends a reply", async () => {
    const ctx = makeCtx({ message: { caption: "existing" } });
    ctx.editMessageCaption = async () => {
      throw undefined;
    };
    ctx.editMessageText = async () => {
      throw 0;
    };
    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await respondWithMenu(ctx, basePayload)).toEqual({
        messageId: 123,
        chatId: 42,
        respondedWithReply: true,
      });
      expect(warnings).not.toHaveBeenCalled();
    } finally {
      warnings.mockRestore();
    }
  });

  test.each([
    ["only a message id", { targetMessageId: 9 }],
    ["only a chat id", { targetChatId: 5 }],
  ])("sends a new message when the card to edit has %s", async (_name, target) => {
    const ctx = makeCtx();

    const result = await respondWithMenu(ctx, basePayload, { ...target, allowContextEdit: false });

    expect(ctx.__calls.map(({ type }: { type: string }) => type)).toEqual(["reply"]);
    expect(result).toEqual({ messageId: 123, chatId: 42, respondedWithReply: true });
  });

  test("edits the caption of the given card as HTML by default", async () => {
    const captionEdits: unknown[][] = [];
    const ctx = makeCtx({
      api: {
        editMessageCaption: async (...args: unknown[]) => {
          captionEdits.push(args);
        },
      },
    });

    const result = await respondWithMenu(ctx, basePayload, {
      targetChatId: 5,
      targetMessageId: 9,
    });

    expect(captionEdits).toEqual([
      [5, 9, { caption: basePayload.text, parse_mode: "HTML", reply_markup: basePayload.keyboard }],
    ]);
    expect(ctx.__calls).toEqual([]);
    expect(result).toEqual({ messageId: 9, chatId: 5, respondedWithReply: false });
  });

  test("reports no chat for an edited callback message when neither it nor the update names one", async () => {
    const ctx = makeCtx();
    ctx.callbackQuery.message = { message_id: 99 };

    const result = await respondWithMenu(ctx, basePayload);

    expect(result).toEqual({ messageId: 99, chatId: null, respondedWithReply: false });
  });

  test("reports the chat of the update for an edited callback message that names none", async () => {
    const ctx = makeCtx();
    ctx.callbackQuery.message = { message_id: 99 };
    ctx.chat = { id: -77 };

    const result = await respondWithMenu(ctx, basePayload);

    expect(result).toEqual({ messageId: 99, chatId: -77, respondedWithReply: false });
  });

  test("gives the rate limit error to a caller that needs the card delivered", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const rateLimit = Object.assign(new Error("Too Many Requests: retry after 5"), {
        error_code: 429,
        description: "Too Many Requests: retry after 5",
      });
      const ctx = makeCtx();
      ctx.editMessageText = async () => {
        throw rateLimit;
      };

      const attempt = respondWithMenu(ctx, basePayload, { requireDelivery: true });

      expect(attempt).rejects.toBe(rateLimit);
      await attempt.catch(() => {});
      expect(ctx.__calls).toEqual([]);
      expect(warn).not.toHaveBeenCalled();

      const kept = await respondWithMenu(ctx, basePayload, { logLabel: "card" });

      expect(kept).toEqual({ messageId: 99, chatId: 42, respondedWithReply: false });
      expect(warn.mock.calls).toEqual([
        ["card: editMessage throttled, keeping current message", rateLimit],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  test.each([
    ["an update without a callback", undefined],
    ["a callback without a message", { inline_message_id: "inline-message" }],
  ])("sends a standalone card outside a topic for %s", async (_name, callbackQuery) => {
    const sent: unknown[][] = [];
    const ctx = makeCtx({
      api: {
        sendMessage: async (...args: unknown[]) => {
          sent.push(args);
          return { message_id: 555, chat: { id: -505 } };
        },
      },
    });
    ctx.callbackQuery = callbackQuery;
    ctx.chat = { id: -505 };

    const result = await respondWithMenu(ctx, basePayload, { replyToMessageId: null });

    expect(sent).toEqual([
      [
        -505,
        basePayload.text,
        {
          parse_mode: "HTML",
          reply_markup: basePayload.keyboard,
          link_preview_options: { is_disabled: true },
          message_thread_id: undefined,
        },
      ],
    ]);
    expect(ctx.__calls).toEqual([]);
    expect(result).toEqual({ messageId: 555, chatId: -505, respondedWithReply: true });
  });

  test("reports unknown ids when the send gives no message back", async () => {
    const ctx = makeCtx();
    ctx.reply = async () => undefined;
    ctx.chat = undefined;

    const result = await respondWithMenu(ctx, basePayload, { skipEdit: true });

    expect(result).toEqual({ messageId: null, chatId: null, respondedWithReply: true });
  });
});
