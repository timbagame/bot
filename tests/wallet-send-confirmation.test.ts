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
