import { describe, expect, mock, test } from "bun:test";
import type { Context } from "grammy";
import {
  buildGameConfirmMenuConfig,
  buildGameConfirmationMessage,
  buildPlayerSelectionMessage,
  determineFractionDigits,
  presentConfirmMenu,
  presentCustomAmountPrompt,
  toTitleCase,
} from "../src/handlers/game-callbacks/ui-builders";
import { createGameConfirmKeyboard } from "../src/utils/keyboards";
import { fake } from "./helpers/fakes";

const advanced = { isPrivate: false, minPlayers: 2, timeoutSeconds: 3_600 };

describe("toTitleCase", () => {
  test.each([
    ["coinflip", "Coinflip"],
    ["giveaway", "Giveaway"],
    ["", ""],
    ["x", "X"],
  ])("%p gives %p", (input, output) => {
    expect(toTitleCase(input)).toBe(output);
  });
});

describe("determineFractionDigits", () => {
  test.each([
    // No fraction: six digits, or fewer when the token has fewer decimals.
    ["5", 9, 6],
    ["5", 2, 2],
    ["5.", 9, 6],
    // A fraction: its length, capped by the token decimals and by six.
    ["1.25", 9, 2],
    ["1.25", 1, 1],
    ["1.123456789", 9, 6],
    ["1.1234567", 7, 6],
    ["1.123", 6, 3],
  ])("%p with %p decimals gives %p", (value, decimals, digits) => {
    expect(determineFractionDigits(value, decimals)).toBe(digits);
  });
});

describe("buildPlayerSelectionMessage", () => {
  test("shows the amount, the ticker and the USD value", () => {
    expect(buildPlayerSelectionMessage("giveaway", "1.5", "TKN", "$3")).toBe(
      [
        "<b>Giveaway - Choose Maximum Players</b>",
        "",
        "Amount: <b>1.5 TKN</b> ($3)",
        "",
        "Select the number of players:",
      ].join("\n"),
    );
  });

  test.each([undefined, null, ""])("leaves out a USD value of %p", (usd) => {
    expect(buildPlayerSelectionMessage("coinflip", "2", "TKN", usd)).toBe(
      [
        "<b>Coinflip - Choose Maximum Players</b>",
        "",
        "Amount: <b>2 TKN</b>",
        "",
        "Select the number of players:",
      ].join("\n"),
    );
  });
});

describe("buildGameConfirmationMessage", () => {
  const confirm = (overrides: Partial<Parameters<typeof buildGameConfirmationMessage>[0]> = {}) =>
    buildGameConfirmationMessage({
      gameType: "coinflip",
      amount: "1234.5",
      players: 4,
      tokenTicker: "TKN",
      tokenDecimals: 6,
      advanced,
      ...overrides,
    });

  test("shows every setting of a public game", () => {
    expect(confirm({ usdApproximation: "$12" })).toBe(
      [
        "<b>Confirm Coinflip</b>",
        "",
        "Amount: <b>1,234.5 TKN</b> ($12)",
        "Players: <b>4</b>",
        "",
        "Timeout: <b>1h</b>",
        "Visibility: <b>Public</b>",
        "Min players to start: <b>2/4</b>",
      ].join("\n"),
    );
  });

  test("a private game without a USD value", () => {
    expect(
      confirm({
        gameType: "giveaway",
        advanced: { isPrivate: true, minPlayers: 3, timeoutSeconds: 90 },
        usdApproximation: null,
      }),
    ).toBe(
      [
        "<b>Confirm Giveaway</b>",
        "",
        "Amount: <b>1,234.5 TKN</b>",
        "Players: <b>4</b>",
        "",
        "Timeout: <b>1m</b>",
        "Visibility: <b>Private</b>",
        "Min players to start: <b>3/4</b>",
      ].join("\n"),
    );
  });

  test("an exact amount is shown as typed", () => {
    expect(confirm({ amount: "1234.500", exactAmount: true })).toContain(
      "Amount: <b>1234.500 TKN</b>",
    );
  });

  test("the fraction digits follow the typed amount, capped by the token decimals", () => {
    expect(confirm({ amount: "1.123456789", tokenDecimals: 9 })).toContain(
      "Amount: <b>1.123457 TKN</b>",
    );
    expect(confirm({ amount: "1.25", tokenDecimals: 1 })).toContain("Amount: <b>1.3 TKN</b>");
    // The typed text, not the number, decides the digits: 9.9e-7 rounds to six places.
    expect(confirm({ amount: "0.00000099", tokenDecimals: 9 })).toContain(
      "Amount: <b>0.000001 TKN</b>",
    );
  });

  test.each(["abc", "Infinity"])("an amount %p that is not finite shows as 0", (amount) => {
    expect(confirm({ amount })).toContain("Amount: <b>0 TKN</b>");
  });
});

describe("buildGameConfirmMenuConfig", () => {
  test("builds the confirm keyboard for HTML menus and replies", () => {
    const config = buildGameConfirmMenuConfig({
      gameType: "coinflip",
      amount: "2",
      players: 3,
      creatorId: "7",
      advanced,
      ui: { lockVisibilityToPublic: true },
    });
    const keyboard = createGameConfirmKeyboard("coinflip", "2", "3", "7", advanced, {
      lockVisibilityToPublic: true,
    });
    expect(config).toEqual({
      menu: { parseMode: "HTML", keyboard },
      replyMarkup: { parse_mode: "HTML", reply_markup: keyboard },
    });
  });
});

type EditCall = [string, Record<string, unknown>];

const menuCtx = (chatType?: string) => {
  const editMessageText = mock(async (..._args: EditCall) => true);
  const ctx = fake<Context>({
    ...(chatType ? { chat: { id: -100, type: chatType } } : {}),
    callbackQuery: { id: "cb", data: "x", message: { message_id: 5, chat: { id: -100 } } },
    editMessageText,
  });
  return { ctx, editMessageText };
};

describe("presentConfirmMenu", () => {
  const present = (chatType?: string, logLabel?: string) => {
    const call = menuCtx(chatType);
    const params = {
      ctx: call.ctx,
      gameType: "coinflip" as const,
      amount: "2",
      players: 3,
      tokenTicker: "TKN",
      tokenDecimals: 6,
      creatorId: "7",
      advanced: { ...advanced, isPrivate: true },
      usdApproximation: "$4",
      ...(logLabel ? { logLabel } : {}),
    };
    return { ...call, done: presentConfirmMenu(params) };
  };

  test.each([
    ["private", { lockVisibilityToPublic: true }],
    ["supergroup", undefined],
    [undefined, undefined],
  ] as const)("edits the callback message in a %s chat", async (chatType, ui) => {
    const { editMessageText, done } = present(chatType);
    await done;
    const text = buildGameConfirmationMessage({
      gameType: "coinflip",
      amount: "2",
      players: 3,
      tokenTicker: "TKN",
      tokenDecimals: 6,
      advanced: { ...advanced, isPrivate: true },
      usdApproximation: "$4",
    });
    const keyboard = createGameConfirmKeyboard(
      "coinflip",
      "2",
      "3",
      "7",
      { ...advanced, isPrivate: true },
      ui,
    );
    expect(editMessageText.mock.calls).toEqual([
      [
        text,
        { parse_mode: "HTML", reply_markup: keyboard, link_preview_options: { is_disabled: true } },
      ],
    ]);
  });

  test.each([
    [undefined, "confirm_menu"],
    ["custom_label", "custom_label"],
  ])("logs a failed edit with the label %p", async (label, expected) => {
    const warn = mock((..._args: unknown[]) => {});
    const original = console.warn;
    console.warn = warn;
    try {
      const call = menuCtx("supergroup");
      call.editMessageText.mockImplementation(async () => {
        throw new Error("Bad Request: message can't be edited");
      });
      const reply = mock(async (..._args: unknown[]) => ({ message_id: 9, chat: { id: -100 } }));
      Object.assign(call.ctx, { reply });
      await presentConfirmMenu({
        ctx: call.ctx,
        gameType: "coinflip",
        amount: "2",
        players: 3,
        tokenTicker: "TKN",
        tokenDecimals: 6,
        advanced,
        ...(label ? { logLabel: label } : {}),
      });
      expect(String(warn.mock.calls[0]?.[0])).toStartWith(`${expected}: `);
      expect(reply).toHaveBeenCalledTimes(1);
    } finally {
      console.warn = original;
    }
  });
});

describe("presentCustomAmountPrompt", () => {
  test("asks for the amount with the minimum and a cancel button", async () => {
    const { ctx, editMessageText } = menuCtx("supergroup");
    const result = await presentCustomAmountPrompt({
      ctx,
      gameType: "giveaway",
      tokenTicker: "TKN",
      contractMin: 0.5,
      creatorId: "7",
    });
    expect(result).toEqual({ messageId: 5, chatId: -100, respondedWithReply: false });
    const [text, options] = editMessageText.mock.calls[0] ?? [];
    expect(text).toBe(
      [
        "✏️ <b>Type Custom Amount - Giveaway</b>",
        "",
        "Please type the amount you want to use.",
        "",
        "Min: 0.5 TKN",
      ].join("\n"),
    );
    expect(options).toEqual({
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [[{ text: "❌ Cancel", callback_data: "cancel_game_setup_7" }], []],
      },
      link_preview_options: { is_disabled: true },
    });
  });
});
