import { describe, expect, test } from "bun:test";
import {
  getErrorDescription,
  getRetryAfterSeconds,
  hasRetryAfterHint,
  isBotNotAdmin,
  isChatInaccessible,
  isDuplicateContent,
  isEditProhibited,
  isBotInitiationForbidden,
  isMessageMissing,
  isMessageNotModified,
  isMissingEditableContent,
  isRateLimited,
  isRequestRefused,
  shouldFallbackToReply,
} from "../src/utils/telegram-errors";

describe("telegram error helpers", () => {
  test("isBotNotAdmin matches only Telegram's missing admin rights refusal", () => {
    expect(
      isBotNotAdmin(new Error("Call to 'sendMessage' failed! (400: Bad Request: BOT_NOT_ADMIN)")),
    ).toBe(true);
    expect(isBotNotAdmin({ description: "Bad Request: bot_not_admin" })).toBe(true);
    expect(isBotNotAdmin(new Error("Bad Request: not enough rights to send text messages"))).toBe(
      false,
    );
    expect(isBotNotAdmin(undefined)).toBe(false);
  });

  test("isRequestRefused matches only requests Telegram answered with a refusal", () => {
    expect(isRequestRefused({ error_code: 400, description: "Bad Request: BOT_NOT_ADMIN" })).toBe(
      true,
    );
    expect(isRequestRefused({ error_code: 403, description: "Forbidden: bot was kicked" })).toBe(
      true,
    );
    expect(isRequestRefused({ error_code: 429, description: "Too Many Requests" })).toBe(false);
    expect(isRequestRefused({ error_code: 502, description: "Bad Gateway" })).toBe(false);
    expect(isRequestRefused(new Error("Network request for 'sendMessage' failed!"))).toBe(false);
    expect(isRequestRefused(undefined)).toBe(false);
  });

  test("getErrorDescription extracts string and object messages", () => {
    expect(getErrorDescription("simple error")).toBe("simple error");
    expect(getErrorDescription({ message: "From message" })).toBe("From message");
    expect(getErrorDescription({ description: "From description" })).toBe("From description");
    expect(getErrorDescription(42)).toBe("");
    expect(getErrorDescription({ description: null, message: "Message fallback" })).toBe(
      "Message fallback",
    );
    expect(getErrorDescription({ description: 429, message: "Message fallback" })).toBe("");
  });

  test("message predicates are case-insensitive", () => {
    expect(isMessageNotModified("MESSAGE IS NOT MODIFIED")).toBe(true);
    expect(isMessageMissing({ description: "Message to edit not found" })).toBe(true);
    expect(isEditProhibited("Message CAN'T be edited")).toBe(true);
    expect(isChatInaccessible({ message: "Bot was blocked by the user" })).toBe(true);
    expect(isMissingEditableContent("There is no caption in the message to edit")).toBe(true);
    expect(isDuplicateContent("Message with the same content already exists")).toBe(true);
  });

  test("predicates return false for unrelated errors", () => {
    const unrelated = "some other error";
    expect(isMessageNotModified(unrelated)).toBe(false);
    expect(isMessageMissing(unrelated)).toBe(false);
    expect(isEditProhibited(unrelated)).toBe(false);
    expect(isChatInaccessible(unrelated)).toBe(false);
    expect(isMissingEditableContent(unrelated)).toBe(false);
    expect(isDuplicateContent(unrelated)).toBe(false);
    expect(isBotInitiationForbidden(unrelated)).toBe(false);
  });

  test("predicates return false when the error carries no description", () => {
    for (const empty of [null, undefined, "", {}, { description: 404 }]) {
      expect(isMessageNotModified(empty)).toBe(false);
      expect(isMessageMissing(empty)).toBe(false);
      expect(isDuplicateContent(empty)).toBe(false);
      expect(shouldFallbackToReply(empty)).toBe(false);
    }
  });

  test("shouldFallbackToReply aggregates individual predicates", () => {
    expect(shouldFallbackToReply("Message to delete not found")).toBe(true);
    expect(shouldFallbackToReply("some other error")).toBe(false);
  });

  test("isBotInitiationForbidden detects 403 initiation errors", () => {
    expect(
      isBotInitiationForbidden({
        error_code: 403,
        description: "Forbidden: bot can't initiate conversation with a user",
      }),
    ).toBe(true);
    expect(
      isBotInitiationForbidden({
        error_code: 403,
        description: "Forbidden: bot was blocked by the user",
      }),
    ).toBe(true);
  });

  test("requires a Telegram 403 rather than similar text or a non-Telegram error code", () => {
    const description = "Forbidden: bot can't initiate conversation with a user";
    expect(isBotInitiationForbidden(description)).toBe(false);
    expect(isBotInitiationForbidden(null)).toBe(false);
    expect(isBotInitiationForbidden({ error_code: 400, description })).toBe(false);
    expect(isBotInitiationForbidden({ error_code: 403, description: "other reason" })).toBe(false);
  });

  test("isRateLimited detects 429 and retry-after messages", () => {
    expect(isRateLimited({ error_code: 429, description: "Too Many Requests" })).toBe(true);
    expect(isRateLimited({ description: "Too Many Requests: retry after 3" })).toBe(true);
    expect(isRateLimited("retry after 1")).toBe(true);
    expect(isRateLimited("not a rate limit")).toBe(false);
  });

  test("recognizes a bare numeric 429 and otherwise uses the response text", () => {
    expect(isRateLimited({ error_code: 429 })).toBe(true);
    expect(isRateLimited({ error_code: "429" })).toBe(false);
    expect(isRateLimited({ error_code: 400 })).toBe(false);
    expect(isRateLimited(null)).toBe(false);
    expect(isRateLimited({ message: "Retry After 123" })).toBe(true);
  });

  test("does not inspect a thrown callback as a Telegram error object", () => {
    let reads = 0;
    const callback = () => {};
    Object.defineProperties(callback, {
      error_code: {
        get() {
          reads++;
          return 429;
        },
      },
      description: {
        get() {
          reads++;
          return "Too many requests: retry after 7";
        },
      },
    });

    expect(getErrorDescription(callback)).toBe("");
    expect(isRateLimited(callback)).toBe(false);
    expect(isBotInitiationForbidden(callback)).toBe(false);
    expect(getRetryAfterSeconds(callback)).toBeNull();
    expect(reads).toBe(0);
  });

  test("getRetryAfterSeconds reads retry_after from Telegram error objects and descriptions", () => {
    expect(getRetryAfterSeconds({ error_code: 429, parameters: { retry_after: 7 } })).toBe(7);
    expect(getRetryAfterSeconds({ retry_after: 2 })).toBe(2);
    expect(getRetryAfterSeconds({ description: "Too Many Requests: retry after 4" })).toBe(4);
    expect(getRetryAfterSeconds({ description: "Too Many Requests: Retry After 0" })).toBe(0);
    expect(getRetryAfterSeconds({ description: "Too Many Requests" })).toBeNull();
    expect(getRetryAfterSeconds("retry after 9")).toBeNull();
  });

  test.each([
    ["a delay in the parameters", { parameters: { retry_after: 1e308 } }, true],
    ["a top-level delay", { retry_after: 0 }, true],
    ["a delay in the description", { description: `retry after ${"9".repeat(35)}` }, true],
    ["a delay in the message", new Error("Too Many Requests: Retry After 3"), true],
    ["a delay that is not a number", { parameters: { retry_after: "5" }, retry_after: NaN }, false],
    ["null parameters", { parameters: null, description: "Too Many Requests" }, false],
    ["no delay", { description: "Too Many Requests: retry later" }, false],
    ["a text error", "retry after 9", false],
    ["no error", null, false],
  ])("hasRetryAfterHint with %s", (_name, error, expected) => {
    expect(hasRetryAfterHint(error)).toBe(expected);
  });

  test("rejects Retry-After hints that cannot be represented in milliseconds", () => {
    expect(getRetryAfterSeconds({ parameters: { retry_after: 1e308 } })).toBeNull();
    expect(
      getRetryAfterSeconds({ description: `Too Many Requests: retry after ${"9".repeat(35)}` }),
    ).toBeNull();
    expect(
      getRetryAfterSeconds({ retry_after: 1e308, description: "Too Many Requests: retry after 7" }),
    ).toBe(7);
  });

  test.each([
    ["fractional seconds", 1.25, 1.25],
    ["negative seconds", -1.25, 0],
    ["negative zero", -0, 0],
    ["a numeric string", "1.25", 7],
    ["an infinite value", -Infinity, 7],
    ["an absent value", undefined, 7],
  ] as const)("reads %s without coercing the provider field", (_label, retry_after, expected) => {
    expect(getRetryAfterSeconds({ retry_after, description: "Retry after 7" })).toBe(expected);
  });

  test("prefers the structured delay, keeps zero, and reads the whole fallback delay", () => {
    const description = "Too Many Requests: retry after 123";
    expect(
      getRetryAfterSeconds({ parameters: { retry_after: 0 }, retry_after: 7, description }),
    ).toBe(0);
    expect(getRetryAfterSeconds({ parameters: { retry_after: -2 }, description })).toBe(0);
    expect(
      getRetryAfterSeconds({ parameters: { retry_after: "4" }, retry_after: 7, description }),
    ).toBe(7);
    expect(getRetryAfterSeconds({ parameters: { retry_after: NaN }, description })).toBe(123);
    expect(getRetryAfterSeconds({ parameters: { retry_after: -Infinity }, description })).toBe(123);
    expect(getRetryAfterSeconds({ retry_after: Infinity, description })).toBe(123);
    expect(getRetryAfterSeconds({ description })).toBe(123);
    expect(getRetryAfterSeconds({ description: null, message: description })).toBe(123);
    expect(getRetryAfterSeconds({ description: "Please retry after lunch" })).toBeNull();
    expect(getRetryAfterSeconds(null)).toBeNull();
  });
});
