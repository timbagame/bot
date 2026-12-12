import { expect, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import {
  beginWalletConversion,
  cancelWalletConversion,
  takeWalletConversion,
} from "../src/bot/flows/wallet-conversion-confirmation";
import { INPUT_TIMEOUT_MS } from "../src/utils/constants";
import { fake } from "./helpers/fakes";

const context = (chatId: number, userId: number, messageId: number) =>
  fake<Context>({
    chat: { id: chatId },
    from: { id: userId },
    callbackQuery: { message: { message_id: messageId } },
  });

test("conversion approval cannot open without a Telegram user and chat", () => {
  const inline = fake<Context>({ from: { id: 12220 } });
  expect(() => beginWalletConversion(inline, "wrap")).toThrow(
    "Wallet confirmation requires a user and chat",
  );
  expect(takeWalletConversion(inline, "wrap", "fixture")).toBeUndefined();
  cancelWalletConversion(inline);
  const anonymous = fake<Context>({ chat: { id: 12_220 } });
  expect(() => beginWalletConversion(anonymous, "wrap")).toThrow(
    "Wallet confirmation requires a user and chat",
  );
  expect(takeWalletConversion(anonymous, "wrap", "fixture")).toBeUndefined();
});

test("only the latest card can bind the amount to the delivered message", () => {
  const ctx = context(22_000, 22_001, 12);
  const first = beginWalletConversion(ctx, "wrap");
  const latest = beginWalletConversion(ctx, "wrap");
  const id = latest.callback.slice("confirm_wrap_".length);
  expect(first.isCurrent()).toBe(false);
  expect(latest.isCurrent()).toBe(true);
  expect(latest.callback.length).toBeLessThanOrEqual(64);
  first.shown({ chatId: 22_000, messageId: 12 }, 60);
  latest.shown({ chatId: 22_002, messageId: 12 }, 50);
  latest.shown({ chatId: 22_000 }, 50);
  expect(takeWalletConversion(ctx, "wrap", id)).toBeUndefined();
  latest.shown({ chatId: 22_000, messageId: 12 }, 50);
  expect(takeWalletConversion(ctx, "unwrap", id)).toBeUndefined();
  expect(takeWalletConversion(context(22_002, 22_001, 12), "wrap", id)).toBeUndefined();
  expect(takeWalletConversion(context(22_000, 22_001, 13), "wrap", id)).toBeUndefined();
  expect(takeWalletConversion(ctx, "wrap", id)).toBe(50);
  expect(takeWalletConversion(ctx, "wrap", id)).toBeUndefined();
});

test("a tap without a delivered message cannot take or consume an approval", () => {
  const ctx = context(22_040, 22_041, 12);
  const card = beginWalletConversion(ctx, "wrap");
  const id = card.callback.slice("confirm_wrap_".length);
  const noMessage = fake<Context>({
    chat: { id: 22_040 },
    from: { id: 22_041 },
    callbackQuery: { data: card.callback },
  });
  const noCallback = fake<Context>({ chat: { id: 22_040 }, from: { id: 22_041 } });

  expect(takeWalletConversion(noMessage, "wrap", id)).toBeUndefined();
  expect(takeWalletConversion(noCallback, "wrap", id)).toBeUndefined();

  // The refused taps did not consume the approval: the delivered card still works.
  card.shown({ chatId: 22_040, messageId: 12 }, 70);
  expect(takeWalletConversion(noMessage, "wrap", id)).toBeUndefined();
  expect(takeWalletConversion(noCallback, "wrap", id)).toBeUndefined();
  expect(takeWalletConversion(ctx, "wrap", id)).toBe(70);
});

test("a failed or obsolete delivery cannot authorize the amount", () => {
  const ctx = context(22_020, 22_021, 12);
  const first = beginWalletConversion(ctx, "wrap");
  const firstId = first.callback.slice("confirm_wrap_".length);
  const current = beginWalletConversion(ctx, "wrap");
  const currentId = current.callback.slice("confirm_wrap_".length);
  first.shown({ chatId: 22_020, messageId: 12 }, 60);
  expect(takeWalletConversion(ctx, "wrap", firstId)).toBeUndefined();
  expect(current.isCurrent()).toBe(true);

  current.shown({ chatId: 22_022, messageId: 12 }, 50);
  expect(takeWalletConversion(ctx, "wrap", currentId)).toBeUndefined();
  expect(takeWalletConversion(context(22_020, 22_021, 13), "wrap", currentId)).toBeUndefined();
  current.shown({ chatId: 22_020 }, 50);
  const noMessage = fake<Context>({ chat: { id: 22_020 }, from: { id: 22_021 } });
  expect(takeWalletConversion(noMessage, "wrap", currentId)).toBeUndefined();

  cancelWalletConversion(ctx);
  expect(current.isCurrent()).toBe(false);
  current.shown({ chatId: 22_020, messageId: 12 }, 50);
  expect(takeWalletConversion(ctx, "wrap", currentId)).toBeUndefined();
});

test.each([0, 1])("a tap crossing the expiry boundary by %d ms is consumed safely", (elapsed) => {
  const ctx = context(22_030, 22_031, 12);
  const shownAt = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(shownAt);
  try {
    const approval = beginWalletConversion(ctx, "wrap");
    const id = approval.callback.slice("confirm_wrap_".length);
    approval.shown({ chatId: 22_030, messageId: 12 }, 100);

    // Validation sees the last valid millisecond. Consumption can run after it.
    const boundary = shownAt + INPUT_TIMEOUT_MS;
    clock.mockReturnValueOnce(boundary).mockReturnValue(boundary + elapsed);
    expect(takeWalletConversion(ctx, "wrap", id)).toBe(elapsed === 0 ? 100 : undefined);
    expect(takeWalletConversion(ctx, "wrap", id)).toBeUndefined();
  } finally {
    clock.mockRestore();
    cancelWalletConversion(ctx);
  }
});
