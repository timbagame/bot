import { expect, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import {
  bindWalletSendApproval,
  takeWalletSendApproval,
} from "../src/bot/flows/wallet-send-confirmation";
import { INPUT_TIMEOUT_MS } from "../src/utils/constants";
import { fake } from "./helpers/fakes";

test("an inline send callback with no delivered card cannot authorize a transfer", () => {
  const ctx = fake<Context>({
    from: { id: 240_003 },
    callbackQuery: { data: "confirm_send_test" },
  });
  expect(takeWalletSendApproval(ctx, "test")).toEqual({ status: "expired" });
});

test("a message that is not a button tap cannot authorize a transfer", () => {
  const ctx = fake<Context>({ chat: { id: 240_001 }, from: { id: 240_003 } });
  expect(takeWalletSendApproval(ctx, "test")).toEqual({ status: "expired" });
});

test("a foreign sender gets an unauthorized result and does not consume the owner's approval", () => {
  const chatId = 240_004;
  const messageId = 240_005;
  const userId = 240_006;
  const pending = {
    userId: String(userId),
    token: "native-sol",
    address: "fixture",
    amount: "1",
    rawAmount: 1_000_000_000,
  };
  const tap = (from: number) =>
    fake<Context>({
      chat: { id: chatId },
      callbackQuery: { message: { message_id: messageId } },
      from: { id: from },
    });
  bindWalletSendApproval(chatId, messageId, "send-owner", pending);
  expect(takeWalletSendApproval(tap(userId + 1), "send-owner")).toEqual({ status: "unauthorized" });
  expect(takeWalletSendApproval(tap(userId), "send-owner")).toEqual({
    status: "success",
    transaction: pending,
  });
});

test("a send approval that expires during consumption cannot authorize the transfer", () => {
  const chatId = 240_001;
  const messageId = 240_002;
  const userId = 240_003;
  const ctx = fake<Context>({
    chat: { id: chatId },
    callbackQuery: { message: { message_id: messageId } },
    from: { id: userId },
  });
  const shownAt = Date.now();
  const timer = spyOn(Date, "now").mockReturnValue(shownAt);
  try {
    bindWalletSendApproval(chatId, messageId, "send-expiry", {
      userId: String(userId),
      token: "native-sol",
      address: "fixture",
      amount: "1",
      rawAmount: 1_000_000_000,
    });
    const boundary = shownAt + INPUT_TIMEOUT_MS;
    timer.mockReturnValueOnce(boundary).mockReturnValue(boundary + 1);
    expect(takeWalletSendApproval(ctx, "send-expiry")).toEqual({ status: "expired" });
  } finally {
    timer.mockRestore();
  }
});
