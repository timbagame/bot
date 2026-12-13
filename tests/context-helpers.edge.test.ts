import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import {
  MissingTelegramIdError,
  MISSING_TELEGRAM_ID_MESSAGE,
  categorizeError,
  containsBalanceInfo,
  createMessageEditAdapter,
  getRequiredTelegramIdForContext,
  getTelegramId,
  getTelegramIdString,
  handleCallbackErrorSafe,
  isGroupChat,
  requireTelegramId,
  resolveTelegramIdOrRespond,
  respondMissingIdentity,
  safeAnswerCallbackQuery,
} from "../src/utils/context-helpers";
import { __test_resetGlobals } from "../src/utils/telegram-rate-limiter";
import { fake } from "./helpers/fakes";
import { makeTestTelegramContext } from "./helpers/grammy";

let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  __test_resetGlobals();
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  warnSpy.mockRestore();
  errorSpy.mockRestore();
  __test_resetGlobals();
});

describe("getTelegramId unusual inputs", () => {
  test("truncates fractional numeric ids", () => {
    expect(getTelegramId({ from: { id: 42.9 } })).toBe(42n);
  });

  test("returns the fallback for blank strings, NaN and non-coercible objects", () => {
    expect(getTelegramId({ from: { id: "   " } }, 5n)).toBe(5n);
    expect(getTelegramId({ from: { id: Number.NaN } }, 5n)).toBe(5n);
    expect(getTelegramId({ from: { id: { valueOf: () => "x" } } }, 5n)).toBe(5n);
    expect(getTelegramId({ from: { id: Symbol("id") } }, 5n)).toBe(5n);
    expect(getTelegramId(null, 5n)).toBe(5n);
  });

  test("getTelegramIdString hides the missing-id sentinel", () => {
    expect(getTelegramIdString({ from: { id: 77 } })).toBe("77");
    expect(getTelegramIdString({})).toBeUndefined();
  });

  test.each(["+-42", "-+42", "++42", "4x2", "id42", "42id", "0x2a"])(
    "falls back for a malformed decimal ID %s",
    (id) => {
      expect(getTelegramId({ from: { id } }, 73n)).toBe(73n);
    },
  );

  test.each([
    [" +9007199254740993 ", 9_007_199_254_740_993n],
    ["-42", -42n],
    ["-0", 0n],
    ["00042", 42n],
    [false, 0n],
    [null, 73n],
  ] as const)("keeps decimal and coercible ID %p as %p", (id, expected) => {
    expect(getTelegramId({ from: { id } }, 73n)).toBe(expected);
  });
});

describe("missing identity notifications", () => {
  test("names the failed operation when no identity is available", () => {
    expect(new MissingTelegramIdError()).toMatchObject({
      name: "MissingTelegramIdError",
      message: "Missing Telegram user id",
    });
    expect(() => requireTelegramId(null)).toThrow("Missing Telegram user id for operation");
    expect(() => requireTelegramId(null, "withdrawal")).toThrow(
      "Missing Telegram user id for withdrawal",
    );
  });

  test("targets the triggering message and sends nothing for absent context", async () => {
    const ctx = makeTestTelegramContext({
      update_id: 1,
      message: {
        chat: { type: "private", id: 71, first_name: "A" },
        from: { id: 0, is_bot: false, first_name: "A" },
        message_id: 25,
        date: 1,
      },
    });
    const reply = spyOn(ctx.api, "sendMessage").mockResolvedValue({
      chat: { type: "private", id: 71, first_name: "A" },
      message_id: 26,
      date: 1,
      text: "notice",
    });
    expect(await getRequiredTelegramIdForContext(ctx)).toBeNull();
    expect(reply.mock.calls).toEqual([
      [71, MISSING_TELEGRAM_ID_MESSAGE, { reply_to_message_id: 25 }, undefined],
    ]);
    expect(await getRequiredTelegramIdForContext(undefined as unknown as typeof ctx)).toBeNull();
    expect(reply).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });
  test("falls back to the Bot API when the context cannot reply", async () => {
    const sendMessage = mock(async () => ({}));
    const ctx = { chat: { id: -5 }, message: { message_id: 8 }, api: { sendMessage } } as any;

    expect(await getRequiredTelegramIdForContext(ctx)).toBeNull();
    expect(sendMessage).toHaveBeenCalledWith(-5, MISSING_TELEGRAM_ID_MESSAGE, {
      reply_to_message_id: 8,
      link_preview_options: { is_disabled: true },
    });
  });

  test("stays silent when there is no chat to notify", async () => {
    const sendMessage = mock(async () => ({}));

    expect(await getRequiredTelegramIdForContext({ api: { sendMessage } } as any)).toBeNull();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("notifies the chat without a reply target when no message started it", async () => {
    const sendMessage = mock(async (_chatId: number, _text: string, _other: object) => ({}));
    const ctx = fake<Context>({
      chat: fake<Context["chat"]>({ id: -5 }),
      api: fake({ sendMessage }),
    });

    expect(await getRequiredTelegramIdForContext(ctx)).toBeNull();
    expect(sendMessage.mock.calls).toEqual([
      [
        -5,
        MISSING_TELEGRAM_ID_MESSAGE,
        { reply_to_message_id: undefined, link_preview_options: { is_disabled: true } },
      ],
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("a missing identity without a log message answers the button and logs nothing", async () => {
    const answerCallbackQuery = mock(async (_text: string) => true);

    await respondMissingIdentity({ answerCallbackQuery });

    expect(answerCallbackQuery.mock.calls).toEqual([["❌ Unable to resolve Telegram identity"]]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("a context without a chat is not a group chat", () => {
    expect(isGroupChat(fake<Context>({}))).toBe(false);
  });

  test("logs a failed notification instead of throwing", async () => {
    const ctx = {
      reply: async () => {
        throw new Error("blocked by user");
      },
    } as any;

    expect(await getRequiredTelegramIdForContext(ctx)).toBeNull();
    expect(errorSpy.mock.calls[0]?.[0]).toBe("Failed to send missing-id notification:");
  });

  test("logs a failing onMissing handler instead of throwing", async () => {
    const result = await getRequiredTelegramIdForContext({} as any, {
      onMissing: () => {
        throw new Error("handler broke");
      },
    });

    expect(result).toBeNull();
    expect(errorSpy.mock.calls[0]?.[0]).toBe("Missing Telegram ID handler failed:");
  });

  test("rethrows unexpected errors while reading the id", async () => {
    const ctx = {
      get from(): never {
        throw new Error("boom");
      },
    } as any;

    await expect(getRequiredTelegramIdForContext(ctx)).rejects.toThrow("boom");
  });

  test("resolveTelegramIdOrRespond answers the callback and logs the context", async () => {
    const answerCallbackQuery = mock(async () => true);
    const ctx = {
      callbackQuery: { id: "cb" },
      answerCallbackQuery,
      reply: async () => ({}),
    } as any;

    expect(await resolveTelegramIdOrRespond(ctx, "wrap confirmation")).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith("Missing Telegram ID for wrap confirmation");
    expect(answerCallbackQuery).toHaveBeenCalledWith("❌ Unable to resolve Telegram identity");
  });

  test("resolveTelegramIdOrRespond uses a custom log message", async () => {
    const ctx = { callbackQuery: { id: "cb" }, answerCallbackQuery: async () => true } as any;
    const onMissing = mock((_message: string) => {});

    await resolveTelegramIdOrRespond(ctx, "x", { logMessage: "custom", onMissing });

    expect(warnSpy).toHaveBeenCalledWith("custom");
    expect(onMissing.mock.calls).toEqual([[MISSING_TELEGRAM_ID_MESSAGE]]);
  });

  test("resolveTelegramIdOrRespond returns the id when present", async () => {
    expect(await resolveTelegramIdOrRespond({ from: { id: 9 } } as any, "x")).toBe(9n);
  });
});

describe("containsBalanceInfo", () => {
  test.each([
    ["Your balance is 3 SOL", true],
    ["Insufficient funds for fee", true],
    ["You have 1.5 SOL available", true],
    ["you have 10 lamports", true],
    ["You have 250 BONK in your wallet", true],
    ["Not enough to play: you have 3", true],
    ["You have 2 but need 5", true],
    ["You have joined the game", false],
    ["Something went wrong", false],
    ["", false],
  ])("%p -> %p", (text, expected) => {
    expect(containsBalanceInfo(text)).toBe(expected);
  });

  test("rejects non-string input", () => {
    expect(containsBalanceInfo(undefined as any)).toBe(false);
  });

  test.each([
    ["single digit", "you have 1 sol"],
    ["singular lamport", "you have 1 lamport"],
    ["singular coin", "you have 1 coin"],
    ["singular token", "you have 1 token"],
    ["unit separated by several spaces", "you have   12.25   sol"],
    ["upper-case ticker with extra spaces", "You have   6   BONK"],
    ["need qualifier with extra spaces", "You have   1 but need 2"],
    ["not enough prefix with extra spaces", "Not enough: you have   1"],
  ])("recognizes %s", (_label, text) => {
    expect(containsBalanceInfo(text)).toBe(true);
  });
});

test("categorizes a missing error or an error supplied as a string", () => {
  expect(categorizeError(undefined)).toEqual({
    message: "Unknown error",
    code: undefined,
    isAccountNotFound: false,
  });
  expect(categorizeError("could not find account")).toEqual({
    message: "could not find account",
    code: undefined,
    isAccountNotFound: true,
  });
  expect(categorizeError("")).toEqual({
    message: "Unknown error",
    code: undefined,
    isAccountNotFound: false,
  });
});

test.each([
  ["structured message", { message: { detail: "unavailable" }, code: 503 }, "[object Object]", 503],
  ["null prototype", Object.create(null), "Unknown error", undefined],
  ["non-callable toString", { toString: 42 }, "Unknown error", undefined],
  ["malformed Error message", Object.assign(new Error(), { message: 42 }), "Error: 42", undefined],
  ["empty Error message", new Error(""), "Error", undefined],
  ["boolean code", { message: "oops", code: true }, "oops", undefined],
  ["structured code", { message: "oops", code: { status: 503 } }, "oops", undefined],
] as const)(
  "still answers the callback when the error has a %s",
  async (_label, error, message, code) => {
    expect(categorizeError(error)).toEqual({ message, code, isAccountNotFound: false });
    const answerCallbackQuery = mock(async (_text: string) => {});
    await handleCallbackErrorSafe({ answerCallbackQuery }, error, "test action");
    expect(answerCallbackQuery.mock.calls).toEqual([
      [
        "❌ Something went wrong\nThat didn't go through. Try again in a moment, or ask an admin if it keeps happening.",
      ],
    ]);
  },
);

describe("createMessageEditAdapter", () => {
  test("requires a chat id", () => {
    expect(() => createMessageEditAdapter({ api: {} } as any, 1)).toThrow(
      "Cannot create edit adapter without a valid chat id",
    );
  });

  test("uses an explicit chat id when the context has no chat", async () => {
    const editMessageText = mock(async () => true);

    const adapter = createMessageEditAdapter({ api: { editMessageText } } as any, 7, -9);
    await adapter.editMessageText("hi", { parse_mode: "HTML" });

    expect(adapter.chat).toEqual({ id: -9 } as any);
    expect(editMessageText).toHaveBeenCalledWith(-9, 7, "hi", { parse_mode: "HTML" });
  });
});

describe("safeAnswerCallbackQuery error handling", () => {
  const failing = (error: unknown) =>
    ({
      callbackQuery: { id: "cb" },
      answerCallbackQuery: async () => {
        throw error;
      },
    }) as any;

  test("treats any 400 response as an expired query and previews long text", async () => {
    await safeAnswerCallbackQuery(
      failing({ error_code: 400, description: "Bad Request" }),
      "x".repeat(60),
    );

    expect(warnSpy).toHaveBeenCalledWith(`⚠️ Callback query timeout: ${"x".repeat(50)}...`);
  });

  test("recognises an invalid query id description", async () => {
    await safeAnswerCallbackQuery(failing({ description: "Bad Request: query ID is invalid" }));

    expect(warnSpy).toHaveBeenCalledWith("⚠️ Callback query timeout: ");
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("logs other failures", async () => {
    const error = { error_code: 500, description: "Internal" };

    await safeAnswerCallbackQuery(failing(error), "hi");

    expect(errorSpy).toHaveBeenCalledWith("Failed to answer callback query:", error);
  });

  test("logs a failure that carries no error value", async () => {
    await safeAnswerCallbackQuery(failing(undefined), "hi");

    expect(errorSpy.mock.calls).toEqual([["Failed to answer callback query:", undefined]]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test.each([
    ["no text", undefined, ""],
    ["a short text", "Joined", "Joined"],
    ["a text at the limit", "x".repeat(50), "x".repeat(50)],
    ["a longer text", "x".repeat(51), `${"x".repeat(50)}...`],
  ])(
    "an expired query raised as an error logs the preview for %s",
    async (_label, input, preview) => {
      await safeAnswerCallbackQuery(failing(new Error("Bad Request: query is too old")), input);

      expect(warnSpy.mock.calls).toEqual([[`⚠️ Callback query timeout: ${preview}`]]);
      expect(errorSpy).not.toHaveBeenCalled();
    },
  );

  test("warns when the context cannot answer at all", async () => {
    await safeAnswerCallbackQuery({ callbackQuery: { id: "cb" } }, "hi");

    expect(warnSpy).toHaveBeenCalledWith("Unable to answer callback query - invalid context");
  });

  test("an empty answer does not send a blank toast", async () => {
    const answerCallbackQuery = mock(async () => true);
    await safeAnswerCallbackQuery({ answerCallbackQuery }, "");
    expect(answerCallbackQuery.mock.calls).toEqual([[]]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("logs the distinct missing callback-id case without recording an error", async () => {
    await safeAnswerCallbackQuery(undefined);
    expect(warnSpy.mock.calls).toEqual([["Unable to answer callback query - missing callback id"]]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test.each([
    ["stale callback, no text", "query is too old", undefined, ""],
    ["stale callback, exact limit", "query is too old", "x".repeat(50), "x".repeat(50)],
    ["stale callback, truncated text", "query is too old", "x".repeat(51), `${"x".repeat(50)}...`],
    ["other 400, exact limit", "Bad request", "x".repeat(50), "x".repeat(50)],
  ])("logs the expected preview for %s", async (_label, description, input, preview) => {
    await safeAnswerCallbackQuery(failing({ error_code: 400, description }), input);
    expect(warnSpy.mock.calls).toEqual([[`⚠️ Callback query timeout: ${preview}`]]);
  });
});

describe("handleCallbackErrorSafe message length", () => {
  const answerFor = async (maxLength: number) => {
    const answerCallbackQuery = mock(async (_text: string) => true);
    await handleCallbackErrorSafe({ answerCallbackQuery }, new Error("unknown failure"), "join", {
      maxLength,
    });
    return answerCallbackQuery.mock.calls;
  };

  test("keeps the whole message when it fits", async () => {
    expect(await answerFor(108)).toEqual([
      [
        "❌ Something went wrong\nThat didn't go through. Try again in a moment, or ask an admin if it keeps happening.",
      ],
    ]);
  });

  test("cuts a long message after its first sentence", async () => {
    expect(await answerFor(60)).toEqual([["❌ Something went wrong\nThat didn't go through."]]);
  });

  test("cuts at a word when the first sentence does not fit", async () => {
    expect(await answerFor(40)).toEqual([["❌ Something went wrong\nThat didn't..."]]);
  });
});
