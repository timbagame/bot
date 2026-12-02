import { expect, test } from "bun:test";
import { Bot } from "grammy";
import { createWalletMenuModule, type WalletCacheSnapshot } from "../src/handlers/wallet-menu";
import { createWalletTransactionsModule } from "../src/handlers/wallet-transactions";
import { createMemoryHoldMarkStore } from "../src/services/hold-marks";
import type { WrapCallbackHandler } from "../src/utils/callback-registry";
import { SlidingWindowRateLimiter } from "../src/utils/rate-limiter";
import { getInputSession } from "../src/utils/user-state";
import type { WalletManager } from "../src/utils/wallet";
import {
  answers,
  buttons,
  lastMessage,
  lastText,
  messageCalls,
  press,
  resetCalls,
  sendText,
  useBotHarness,
} from "./helpers/bot-harness";
import { fake, findItem } from "./helpers/fakes";
import { withinTestDeadline } from "./helpers/timers";

const SOL = 1_000_000_000;
const snapshot: WalletCacheSnapshot = {
  solBalance: 5 * SOL,
  nativeSolBalance: 5 * SOL,
  wsolBalance: 2 * SOL,
  tokenBalances: [],
  knownTokens: [],
};

test.each(["custom wrap", "quick wrap", "unwrap"])(
  "a superseded %s quote cannot edit the replacement card or acknowledge the old request",
  async (kind) => {
    resetCalls();
    // Drive the registered handlers without the polling bot's per-user queue. This
    // exercises their own protection when a newer request wins during a balance read.
    const bot = new Bot("1:test");
    useBotHarness(bot);
    const userId = 196_000;
    const messageId = 198_000;
    const options = { userId, messageId };
    const olderRead = Promise.withResolvers<void>();
    const olderSnapshot = Promise.withResolvers<WalletCacheSnapshot>();
    let balanceReads = 0;
    const getQuote = async () => {
      if (++balanceReads === 1) {
        olderRead.resolve();
        return olderSnapshot.promise;
      }
      return snapshot;
    };
    const wrapCalls: number[] = [];
    const wallet = fake<WalletManager>({
      onWalletCacheCleared: () => {},
      getKeyPair: async () => ({ publicKey: { toBase58: () => "fixture-wallet" } }),
      getBalance: async () => 5 * SOL,
      getEffectiveWrappedSolBalance: async () => {
        const result = await getQuote();
        return result.wsolBalance;
      },
      formatSolBalance: (lamports: number) => String(lamports / SOL),
      wrapSol: async (_walletId: bigint, lamports: number) => {
        wrapCalls.push(lamports);
        return "wrap-fixture";
      },
    });
    const wrapCallbackHandler: WrapCallbackHandler = (handler) => async (ctx, next) => {
      await handler(ctx, next);
    };
    const walletMenu = createWalletMenuModule({
      bot,
      wallet,
      getTokenManager: () => undefined,
      rpcRateLimiter: { limiter: new SlidingWindowRateLimiter() },
      wrapCallbackHandler,
      holdMarks: createMemoryHoldMarkStore(),
    });
    const transactions = createWalletTransactionsModule({
      bot,
      wallet,
      ...walletMenu,
      getCachedWalletData: getQuote,
      clearWalletCache: () => {},
      wrapCallbackHandler,
      getSolFeeBufferLamports: () => 0,
    });
    transactions.registerHandlers();
    bot.on("message:text", async (ctx) => {
      const replyId = ctx.message.reply_to_message?.message_id;
      const session = getInputSession(`${ctx.chat.id}_${replyId}`);
      if (!session || session.type !== "wrap_custom_amount") {
        throw new Error("Expected a custom wrap reply to the original prompt");
      }
      await transactions.handleWrapAmountInput(ctx, session, ctx.message.text);
    });

    if (kind === "custom wrap") await press("wrap_custom", options, bot);
    const old =
      kind === "custom wrap"
        ? sendText("0.75", { userId, replyTo: messageId }, bot)
        : press(kind === "quick wrap" ? "wrap_amount_25%" : "cmd_unwrap", options, bot);

    try {
      await withinTestDeadline(olderRead.promise, "start the older quote's balance read");
      resetCalls();
      await withinTestDeadline(press("wrap_amount_2", options, bot), "show the replacement quote");
      expect(lastText()).toContain("<b>Amount:</b> 2 SOL → WSOL");
    } finally {
      olderSnapshot.resolve({ ...snapshot, nativeSolBalance: 3 * SOL });
      await old;
    }

    expect(messageCalls()).toHaveLength(1);
    expect(answers()).toHaveLength(1);
    expect(wrapCalls).toEqual([]);
    const confirmation = findItem(buttons(lastMessage()), ({ text }) =>
      text.includes("Confirm Wrap"),
    );
    await press(confirmation.data, options, bot);
    expect(wrapCalls).toEqual([2 * SOL]);
    expect(lastText()).toContain("Wrapped 2 SOL to WSOL");
  },
);
