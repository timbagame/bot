import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  CONFIRM_RETRY_LABEL,
  buildRestoredConfirmMessage,
  restoreConfirmMessage,
  snapshotConfirmMessage,
} from "../src/handlers/game-callbacks/confirm-restore";

const keyboard = { inline_keyboard: [[{ text: "Confirm", callback_data: "cg|x" }]] };
const bold = { type: "bold" as const, offset: 0, length: 4 };

let warnSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warnSpy.mockRestore();
});

describe("snapshotConfirmMessage", () => {
  test("the retry label", () => {
    expect(CONFIRM_RETRY_LABEL).toBe("🔁 Try again");
  });

  test.each([
    ["null message", null],
    ["undefined message", undefined],
    ["no text field", {}],
    ["non-text value", { text: 5 }],
    ["empty text", { text: "" }],
  ])("a card with %s has nothing to restore", (_name, message) => {
    expect(snapshotConfirmMessage(message)).toBeNull();
  });

  test("keeps the text, entities and keyboard", () => {
    expect(
      snapshotConfirmMessage({ text: "Card", entities: [bold], reply_markup: keyboard }),
    ).toEqual({ text: "Card", entities: [bold], replyMarkup: keyboard });
  });

  test("drops entities and a keyboard that are not lists", () => {
    expect(
      snapshotConfirmMessage({
        text: "Card",
        entities: "bold",
        reply_markup: { inline_keyboard: "x" },
      }),
    ).toStrictEqual({ text: "Card", entities: undefined, replyMarkup: undefined });
    expect(snapshotConfirmMessage({ text: "Card", reply_markup: null })).toStrictEqual({
      text: "Card",
      entities: undefined,
      replyMarkup: undefined,
    });
  });
});

describe("buildRestoredConfirmMessage", () => {
  test("without a snapshot, only the notice and a retry button", () => {
    expect(buildRestoredConfirmMessage(null, "Failed", "cg|retry")).toStrictEqual({
      text: "Failed",
      entities: [{ type: "bold", offset: 0, length: 6 }],
      replyMarkup: { inline_keyboard: [[{ text: "🔁 Try again", callback_data: "cg|retry" }]] },
    });
    expect(buildRestoredConfirmMessage(null, "Failed")).toStrictEqual({
      text: "Failed",
      entities: [{ type: "bold", offset: 0, length: 6 }],
      replyMarkup: undefined,
    });
  });

  test("puts the notice above the card and shifts its entities", () => {
    expect(
      buildRestoredConfirmMessage(
        { text: "Card", entities: [bold], replyMarkup: keyboard },
        "No",
        "cg|retry",
      ),
    ).toStrictEqual({
      text: "No\n\nCard",
      entities: [
        { type: "bold", offset: 0, length: 2 },
        { type: "bold", offset: 4, length: 4 },
      ],
      replyMarkup: keyboard,
    });
  });

  test("a card without entities or keyboard gets the retry button", () => {
    expect(buildRestoredConfirmMessage({ text: "Card" }, "No", "cg|retry")).toStrictEqual({
      text: "No\n\nCard",
      entities: [{ type: "bold", offset: 0, length: 2 }],
      replyMarkup: { inline_keyboard: [[{ text: "🔁 Try again", callback_data: "cg|retry" }]] },
    });
  });
});

describe("restoreConfirmMessage", () => {
  const restored = { text: "No\n\nCard", entities: [bold] };

  test("edits the placeholder with the card and its keyboard", async () => {
    const editMessageText = mock(async (..._args: unknown[]) => true);
    await expect(
      restoreConfirmMessage(
        { editMessageText },
        { chatId: -1, messageId: 2 },
        { ...restored, replyMarkup: keyboard },
      ),
    ).resolves.toBe(true);
    expect(editMessageText.mock.calls).toEqual([
      [
        -1,
        2,
        "No\n\nCard",
        { entities: [bold], link_preview_options: { is_disabled: true }, reply_markup: keyboard },
      ],
    ]);
  });

  test("a card without a keyboard sends no reply_markup", async () => {
    const editMessageText = mock(async (..._args: unknown[]) => true);
    await restoreConfirmMessage({ editMessageText }, { chatId: -1, messageId: 2 }, restored);
    expect(editMessageText.mock.calls[0]?.[3]).toStrictEqual({
      entities: [bold],
      link_preview_options: { is_disabled: true },
    });
  });

  test("an unchanged message counts as restored", async () => {
    const editMessageText = mock(async () => {
      throw new Error("Bad Request: message is not modified");
    });
    await expect(
      restoreConfirmMessage({ editMessageText }, { chatId: -1, messageId: 2 }, restored),
    ).resolves.toBe(true);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("a failed edit is logged and reported", async () => {
    const error = new Error("Bad Request: message to edit not found");
    const editMessageText = mock(async () => {
      throw error;
    });
    await expect(
      restoreConfirmMessage({ editMessageText }, { chatId: -1, messageId: 2 }, restored),
    ).resolves.toBe(false);
    expect(warnSpy.mock.calls).toEqual([
      ["Failed to restore game confirmation after creation failure:", error],
    ]);
  });
});
