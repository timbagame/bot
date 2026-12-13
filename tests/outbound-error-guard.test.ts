import { describe, expect, test, vi } from "bun:test";
import {
  GENERIC_USER_ERROR_MESSAGE,
  guardOutboundText,
  outboundErrorGuard,
} from "../src/utils/outbound-error-guard";

describe("outbound Telegram error guard", () => {
  test.each([
    ["stack location", "at async checkout (/workspace/checkout.js:38:2)"],
    ["bare source location", "file:///workspace/context.ts:24:15"],
    ["cause header", "Caused by: invalid response shape"],
    ["bare validator token", "unrecognized_keys"],
    ["network error code", "EHOSTUNREACH"],
    ["HTTP status message", "status was 403"],
    ["failing fetch", "fetch unexpected result"],
    ["contract diagnostics", "custom program error"],
    ["structured nested diagnostic", '{"nested":[{"cOdE":"REJECTED"}]}'],
    ["structured validator", '[{"metadata":{"issues":[{"unexpected":"shape"}]}}]'],
  ] as const)("filters a %s without the other diagnostic markers", (_case, text) => {
    expect(guardOutboundText(text)).toBe(GENERIC_USER_ERROR_MESSAGE);
  });

  test.each([
    ["first-line stack frame", "at   processReceipt"],
    ["indented stack frame", "No confirmation\n    at async   processReceipt"],
    ["stack frame without a location", "Payment stalled\n    at settle"],
    ["cause header spacing", "Caused by   : no confirmation"],
    ["compiled JavaScript location", "/workspace/generated/bot.cjs:44"],
    ["plain Python location", "/workspace/tasks/run.py:28"],
    ["nested TSX location", "/workspace/src/menus/wallet.tsx:309:2"],
    ["Undici failure code", "UND_ERR_CONNECT_TIMEOUT"],
    ["HTTP major version", "HTTP/2 503"],
    ["HTTP minor version", "HTTP/1.1 503"],
    ["HTTP status spacing", "HTTP   status   503"],
    ["expanded status code", "status   code was   503"],
    ["response context", "Unexpected upstream response"],
    ["swap service context", "Failed while contacting Jupiter"],
  ] as const)("replaces a standalone %s at the outbound boundary", (_case, text) => {
    expect(guardOutboundText(text)).toBe(GENERIC_USER_ERROR_MESSAGE);
  });

  test.each([
    ["empty text", ""],
    ["whitespace-only text", " \n\t "],
    ["normal channel count", "Status: waiting for 601 players"],
    ["normal documentation link", "Read https://example.invalid/help/faq"],
    ["normal JSON array", '  [{"title":"Round 2"}]  '],
    ["plain heading", "Next steps before the request concludes"],
    ["word that ends in at", "Great job, see you at noon"],
    ["friendly non-JSON notice", "[Summary: prizes arrive after confirmation]"],
  ] as const)("does not replace %s", (_case, text) => {
    expect(guardOutboundText(text)).toBe(text);
  });

  test("the replacement message tells the user what to do", () => {
    expect(GENERIC_USER_ERROR_MESSAGE).toBe(
      "❌ Something went wrong. Please try again in a moment. If this keeps happening, contact an admin.",
    );
  });

  test.each([
    ["error name without a type", "Error while saving"],
    ["validator field without a space", 'Got "received":5'],
    ["validator field with a space before the colon", 'Got "path" : 5'],
    ["HTTP status without a version", "HTTP 503"],
    ["HTTP status after two spaces", "HTTP  503"],
    ["status code after a colon", "status:503"],
    ["status code without a linking word", "status 503"],
    ["request failure with words between", "The request has failed"],
    ["JSON with spaces around it", '  {"message":"hello"}  '],
    ["JSON cause", '{"cause":"x"}'],
    ["JSON error message", '{"errorMessage":"x"}'],
    ["JSON message", '{"message":"x"}'],
    ["JSON stack", '{"stack":"x"}'],
    ["JSON status text", '{"status":"ok"}'],
    ["JSON diagnostic next to other keys", '{"title":"x","message":"y"}'],
    ["JSON diagnostic next to other values", '{"a":1,"b":{"message":"x"}}'],
  ] as const)("replaces a %s", (_case, text) => {
    expect(guardOutboundText(text)).toBe(GENERIC_USER_ERROR_MESSAGE);
  });

  test.each([
    ["an empty JSON object", "{}"],
    ["a JSON number", "503"],
    ["a JSON string", '"hello"'],
  ] as const)("does not replace %s", (_case, text) => {
    expect(guardOutboundText(text)).toBe(text);
  });

  test("passes missing values through and guards an object without a prototype", async () => {
    const prev = vi.fn(async (_method, payload) => ({ ok: true, result: payload })) as any;
    const bare = Object.assign(Object.create(null), { text: "TypeError: broken" });

    await outboundErrorGuard(
      prev,
      "sendMessage",
      { chat_id: 1, text: "ok", reply_markup: null, entities: undefined, bare } as any,
      undefined,
    );

    expect(prev.mock.calls[0]?.[1]).toEqual({
      chat_id: 1,
      text: "ok",
      reply_markup: null,
      entities: undefined,
      bare: { text: GENERIC_USER_ERROR_MESSAGE },
    });
  });

  test("continues searching for a diagnostic after null and primitive values", () => {
    const text = JSON.stringify([null, false, 2, "plain", { outer: { statusText: "Busy" } }]);
    expect(guardOutboundText(text)).toBe(GENERIC_USER_ERROR_MESSAGE);
  });

  test("preserves structured user text that only contains short strings and primitive values", () => {
    const text = '[{"room":["a",["b"],1,null,false]}]';
    expect(guardOutboundText(text)).toBe(text);
  });

  test.each([
    [5, true],
    [6, false],
  ] as const)(
    "inspects structured messages through object depth 5 (depth %i)",
    (depth, blocked) => {
      let value: object = { statusText: "Busy" };
      for (let index = 0; index < depth; index++) value = { child: value };
      const text = JSON.stringify(value);
      expect(guardOutboundText(text)).toBe(blocked ? GENERIC_USER_ERROR_MESSAGE : text);
    },
  );

  test.each([
    `Failed to request Jupiter order: [
      { "expected": "string", "code": "invalid_type", "path": ["routePlan"] }
    ]`,
    "Unexpected HTTP status 500 for GET /stats",
    "Expected HTTP 200, received 401: Unauthorized",
    "Transaction simulation failed",
    "Request failed with status 500: upstream unavailable",
    "ProtocolHttpError: GET /stats returned 503",
    "TypeError: Cannot read properties of undefined\n    at swap (/app/src/swap.ts:42:7)",
    '{"error":"route unavailable","status":503}',
    "RPC response failed: blockhash not found",
    "Jupiter execute returned status Failed",
    "connect ECONNRESET 127.0.0.1:8899",
  ])("replaces raw diagnostic: %s", (raw) => {
    expect(guardOutboundText(raw)).toBe(GENERIC_USER_ERROR_MESSAGE);
  });

  test.each([
    "❌ Not enough SOL. Add more SOL and try again.",
    "🌐 Jupiter is temporarily unavailable. Please try again in a moment.",
    "Transaction confirmed successfully.",
    "Status: waiting for another player",
    "Open https://solscan.io/tx/example to view your transaction.",
    "You have 1.25 SOL and need 2 SOL.",
    "[Tip] Use /help to see every command.",
    '{"title":"Weekly leaderboard"}',
  ])("preserves normal user-facing message: %s", (friendly) => {
    expect(guardOutboundText(friendly)).toBe(friendly);
  });

  test("guards top-level text for send and edit methods", async () => {
    const prev = vi.fn(async (_method, payload) => ({ ok: true, result: payload })) as any;

    for (const method of [
      "sendMessage",
      "editMessageText",
      "answerCallbackQuery",
      "answerWebAppQuery",
    ]) {
      await outboundErrorGuard(
        prev,
        method as any,
        { chat_id: 1, text: "TypeError: broken" },
        undefined,
      );
    }

    for (const call of prev.mock.calls) {
      expect(call[1].text).toBe(GENERIC_USER_ERROR_MESSAGE);
    }
  });

  test("guards captions for every media send and edit shape", async () => {
    const prev = vi.fn(async (_method, payload) => ({ ok: true, result: payload })) as any;

    for (const method of [
      "sendPhoto",
      "sendAnimation",
      "sendAudio",
      "sendDocument",
      "sendVideo",
      "sendVoice",
      "editMessageCaption",
    ]) {
      await outboundErrorGuard(
        prev,
        method as any,
        { chat_id: 1, caption: "Request failed with status 500" },
        undefined,
      );
    }

    await outboundErrorGuard(
      prev,
      "editMessageMedia",
      { chat_id: 1, media: { type: "photo", media: "file", caption: "RPC error: boom" } },
      undefined,
    );
    await outboundErrorGuard(
      prev,
      "sendMediaGroup",
      {
        chat_id: 1,
        media: [
          { type: "photo", media: "one", caption: "HTTP status 502" },
          { type: "video", media: "two", caption: "Normal caption" },
        ],
      },
      undefined,
    );

    for (const call of prev.mock.calls.slice(0, 7)) {
      expect(call[1].caption).toBe(GENERIC_USER_ERROR_MESSAGE);
    }
    expect(prev.mock.calls[7]?.[1].media.caption).toBe(GENERIC_USER_ERROR_MESSAGE);
    expect(prev.mock.calls[8]?.[1].media[0].caption).toBe(GENERIC_USER_ERROR_MESSAGE);
    expect(prev.mock.calls[8]?.[1].media[1].caption).toBe("Normal caption");
  });

  test("guards nested inline text without mutating the caller payload", async () => {
    const prev = vi.fn(async (_method, payload) => ({ ok: true, result: payload })) as any;
    const payload = {
      inline_query_id: "query",
      results: [
        {
          type: "article",
          id: "one",
          title: "Result title",
          input_message_content: { message_text: "ZodError: invalid input" },
        },
      ],
    };

    await outboundErrorGuard(prev, "answerInlineQuery", payload as any, undefined);

    expect(prev.mock.calls[0]?.[1].results[0].input_message_content.message_text).toBe(
      GENERIC_USER_ERROR_MESSAGE,
    );
    expect(payload.results[0]?.input_message_content.message_text).toBe("ZodError: invalid input");
  });

  test("guards every user-renderable nested string shape", async () => {
    const prev = vi.fn(async (_method, payload) => ({ ok: true, result: payload })) as any;
    const raw = "TypeError: upstream exploded";

    await outboundErrorGuard(
      prev,
      "answerInlineQuery",
      {
        inline_query_id: "query",
        results: [{ type: "article", id: "one", title: raw, description: raw }],
        reply_markup: { inline_keyboard: [[{ text: raw, callback_data: "retry" }]] },
      } as any,
      undefined,
    );

    const guarded = prev.mock.calls[0]?.[1];
    expect(guarded.results[0].title).toBe(GENERIC_USER_ERROR_MESSAGE);
    expect(guarded.results[0].description).toBe(GENERIC_USER_ERROR_MESSAGE);
    expect(guarded.reply_markup.inline_keyboard[0][0].text).toBe(GENERIC_USER_ERROR_MESSAGE);
    expect(guarded.reply_markup.inline_keyboard[0][0].callback_data).toBe("retry");
  });

  test("preserves non-plain upload values", async () => {
    const prev = vi.fn(async (_method, payload) => ({ ok: true, result: payload })) as any;
    class Upload {
      readonly bytes = new Uint8Array([1, 2, 3]);
    }
    const upload = new Upload();

    await outboundErrorGuard(
      prev,
      "sendDocument",
      { chat_id: 1, document: upload, caption: "Normal caption" } as any,
      undefined,
    );

    expect(prev.mock.calls[0]?.[1].document).toBe(upload);
  });
});
