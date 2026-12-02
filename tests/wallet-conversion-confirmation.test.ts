import { expect, test } from "bun:test";
import type { Context } from "grammy";
import {
  beginWalletConversion,
  cancelWalletConversion,
  takeWalletConversion,
} from "../src/bot/flows/wallet-conversion-confirmation";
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
