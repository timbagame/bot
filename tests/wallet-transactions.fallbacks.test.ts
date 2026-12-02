import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Keypair } from "#solana";
import { WSOL_MINT } from "../src/utils/constants";
import {
  answers,
  botModule,
  buttons,
  callsTo,
  lastMessage,
  messageIdOf,
  messageText,
  overrideApiMethod,
  press,
  resetCalls,
  restoreStubs,
  stub,
  useBotHarness,
  wallet,
} from "./helpers/bot-harness";

useBotHarness();

let USER = 91_000;

beforeEach(() => {
  USER += 1;
  resetCalls();
});

afterEach(() => {
  restoreStubs();
});

describe("send confirmation without a chat on the context", () => {
  test("replies in place instead of targeting a chat id", async () => {
    const recipient = (await Keypair.generate()).publicKey.toBase58();
    const replies: Array<{ text: string; options: any }> = [];
    const sent: unknown[] = [];
    const ctx = {
      from: { id: USER },
      message: { message_id: 5 },
      reply: async (text: string, options: any) => {
        replies.push({ text, options });
        return { message_id: 9 };
      },
      api: {
        sendMessage: async (...args: unknown[]) => {
          sent.push(args);
          return { message_id: 10, chat: { id: USER } };
        },
        editMessageText: async () => {
          throw new Error("nothing to edit");
        },
      },
    } as any;

    await botModule.__test_handleAddressInput(
      ctx,
      { initiatorId: String(USER), token: "SOL", amount: "0.1" },
      recipient,
    );

    expect(sent).toEqual([]);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.text).toContain("Send Confirmation");
    expect(replies[0]!.text).toContain(recipient);
    expect(replies[0]!.options.reply_to_message_id).toBe(5);
  });
});

describe("conversion confirmation outer error handling", () => {
  test.each(["wrap", "unwrap"] as const)(
    "%s shows a friendly error if its progress menu cannot be shown",
    async (kind) => {
      const conversions: unknown[] = [];
      stub(wallet, "getBalance", async () => 5_000_000_000);
      stub(wallet, "getEffectiveWrappedSolBalance", async () => 1_000_000_000);
      stub(wallet, "wrapSol", async (...args: unknown[]) => {
        conversions.push(args);
        return "sig";
      });
      stub(wallet, "unwrapSol", async (...args: unknown[]) => {
        conversions.push(args);
        return { signature: "sig", amountLamports: 1_000_000_000 };
      });

      botModule.__test_setWalletCache(BigInt(USER), {
        solBalance: 1_000_000_000,
        tokenBalances: [{ mint: WSOL_MINT, ticker: "WSOL", balance: 1_000_000_000, decimals: 9 }],
      });
      await press(kind === "wrap" ? "wrap_amount_1" : "cmd_unwrap", { userId: USER });
      const card = lastMessage();
      const label = kind === "wrap" ? "Confirm Wrap" : "Unwrap All WSOL";
      const callback = buttons(card).find(({ text }) => text.includes(label))?.data;
      if (!callback) throw new Error("No conversion approval");

      // The progress menu fails to render (edit, then the send fallback), which makes
      // executeUnwrapFlow throw before the conversion starts. The outer catch then renders fine.
      let failuresLeft = 2;
      const failWhileBudgetLasts = () => {
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          return { ok: false, error_code: 400, description: "Bad Request: chat not found" };
        }
        return { message_id: 4242, date: 1, chat: { id: USER, type: "private" }, text: "ok" };
      };
      overrideApiMethod("editMessageText", failWhileBudgetLasts);
      overrideApiMethod("sendMessage", failWhileBudgetLasts);

      const errors = spyOn(console, "error").mockImplementation(() => {});
      try {
        await press(callback, { userId: USER, messageId: messageIdOf(card) });
        expect(errors.mock.calls).toContainEqual([
          `Error in ${kind} confirmation:`,
          expect.objectContaining({ error_code: 400 }),
        ]);
      } finally {
        errors.mockRestore();
      }

      expect(conversions).toEqual([]);
      expect(answers().at(-1)).toBe(kind === "wrap" ? "❌ Wrap failed" : "❌ Unwrap failed");
      const delivered = [...callsTo("editMessageText"), ...callsTo("sendMessage")].filter(
        (call) => call.result?.message_id === 4242,
      );
      expect(delivered).toHaveLength(1);
      expect(messageText(delivered[0])).toBe(
        "❌ Something went wrong\nThat didn't go through. Try again in a moment, or ask an admin if it keeps happening.",
      );
      expect(buttons(delivered[0])).toEqual([{ text: "← Back to Wallet", data: "main_wallet" }]);
    },
  );
});
