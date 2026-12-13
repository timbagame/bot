import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  awaitTelegramRetry,
  editMediaWithFallback,
  isRecoverableMediaError,
  sendMediaWithFallback,
  trySendVideoWithFallback,
} from "../src/utils/media";

afterEach(() => {
  mock.restore();
});

const telegramError = (description: string, fields: object = {}) =>
  Object.assign(new Error(description), { description, ...fields });

/** A rate limit that asks for no wait, so a retry needs no clock. */
const rateLimit = (fields: object = {}) =>
  telegramError("Too Many Requests: retry after 0", {
    error_code: 429,
    parameters: { retry_after: 0 },
    ...fields,
  });
const wrongFile = () => telegramError("Bad Request: wrong file identifier specified");

/** An operation that fails with each given error in turn, then gives "done". */
const failingWith = (...errors: unknown[]) => {
  const pending = [...errors];
  return mock(async () => {
    if (pending.length > 0) throw pending.shift();
    return "done";
  });
};

describe("awaitTelegramRetry rate limit check", () => {
  test.each([
    ["the error code 429 and another description", rateLimit({ description: "Flood control" })],
    [
      "the rate limit text and no error code",
      telegramError("Too Many Requests: retry after 0", { parameters: { retry_after: 0 } }),
    ],
  ])("tries again for an error with %s", async (_name, error) => {
    const operation = failingWith(error);

    expect(await awaitTelegramRetry(operation)).toBe("done");
    expect(operation).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["no error value", null],
    ["an error without a description", new Error("")],
    ["another Telegram error", telegramError("Bad Request: chat not found", { error_code: 400 })],
  ])("gives up at once for %s", async (_name, error) => {
    const operation = failingWith(error, error);

    const attempt = awaitTelegramRetry(operation);

    expect(attempt).rejects.toBe(error);
    await attempt.catch(() => {});
    expect(operation).toHaveBeenCalledTimes(1);
  });
});

describe("isRecoverableMediaError", () => {
  test.each([null, undefined, "", {}, new Error("")])(
    "is false for the empty error %p",
    (error) => {
      expect(isRecoverableMediaError(error)).toBe(false);
    },
  );

  test.each([
    "Bad Request: WRONG FILE IDENTIFIER specified",
    "Bad Request: wrong file id",
    "Bad Request: wrong type of the web page content, HTTP URL specified",
    "Bad Request: file reference expired",
    "Bad Request: message is not a media message",
    "Bad Request: there is no text in the message to edit",
    "Bad Request: there is no caption in the message to edit",
  ])("is true for %j", (description) => {
    expect(isRecoverableMediaError(telegramError(description))).toBe(true);
  });
});

describe("media fallback log labels", () => {
  test("names the video send when no label is given", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = wrongFile();

    await trySendVideoWithFallback(
      async () => {
        throw error;
      },
      async () => "text",
    );

    expect(warn.mock.calls).toEqual([["Falling back to text after video send failure:", error]]);
  });

  test("names the media edit when no label is given", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = wrongFile();

    await editMediaWithFallback({
      edit: async () => {
        throw error;
      },
      fallback: async () => "text",
    });

    expect(warn.mock.calls).toEqual([["Falling back to text after media edit failure:", error]]);
  });

  test("names the edit and then the send of the media when no label is given", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const editError = telegramError("Bad Request: message can't be edited");
    const sendError = wrongFile();

    const response = await sendMediaWithFallback({
      videoFileId: "file",
      sendText: async () => "text",
      sendVideo: async () => {
        throw sendError;
      },
      editMessage: async () => {
        throw editError;
      },
    });

    expect(warn.mock.calls).toEqual([
      ["media edit failed, attempting send", editError],
      ["Falling back to text after media send failure:", sendError],
    ]);
    expect(response).toEqual({
      result: "text",
      usedVideo: false,
      usedFallback: true,
      skippedEdit: false,
    });
  });

  test("names the edit of the labelled media when the edit falls back to text", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = wrongFile();

    const response = await sendMediaWithFallback({
      videoFileId: "file",
      logLabel: "wallet card",
      sendText: async () => "text",
      editMessage: async () => {
        throw error;
      },
    });

    expect(warn.mock.calls).toEqual([
      ["Falling back to text after wallet card edit failure:", error],
    ]);
    expect(response).toEqual({
      result: "text",
      usedVideo: false,
      usedFallback: true,
      skippedEdit: false,
    });
  });
});

describe("editMediaWithFallback attempts", () => {
  test("makes no second attempt when one attempt is allowed", async () => {
    const error = rateLimit();
    const edit = failingWith(error);

    const attempt = editMediaWithFallback({ edit, maxAttempts: 1 });

    expect(attempt).rejects.toBe(error);
    await attempt.catch(() => {});
    expect(edit).toHaveBeenCalledTimes(1);
  });
});

describe("sendMediaWithFallback routes", () => {
  test("sends only the text when there is no video file", async () => {
    const sendText = mock(async () => "text");
    const sendVideo = mock(async () => "video");
    const editMessage = mock(async () => "edited");

    const response = await sendMediaWithFallback({
      videoFileId: "",
      sendText,
      sendVideo,
      editMessage,
    });

    expect(response).toEqual({
      result: "text",
      usedVideo: false,
      usedFallback: true,
      skippedEdit: false,
    });
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendVideo).not.toHaveBeenCalled();
    expect(editMessage).not.toHaveBeenCalled();
  });

  test("reports the video as shown when the edit works", async () => {
    const sendText = mock(async () => "text");
    const sendVideo = mock(async () => "video");

    const response = await sendMediaWithFallback({
      videoFileId: "file",
      sendText,
      sendVideo,
      editMessage: async () => "edited",
    });

    expect(response).toEqual({
      result: "edited",
      usedVideo: true,
      usedFallback: false,
      skippedEdit: false,
    });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendVideo).not.toHaveBeenCalled();
  });

  test("sends the text when there is a video file and no way to send or edit a video", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    const response = await sendMediaWithFallback({
      videoFileId: "file",
      sendText: async () => "text",
    });

    expect(response).toEqual({
      result: "text",
      usedVideo: false,
      usedFallback: true,
      skippedEdit: false,
    });
    expect(warn).not.toHaveBeenCalled();
  });
});
