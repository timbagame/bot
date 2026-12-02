import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { type Connection, PublicKey, type VersionedTransaction } from "#solana";
import bs58 from "bs58";
import { AccountLayout, TOKEN_PROGRAM_ID } from "#token";
import { WalletManager } from "../src/utils/wallet";
import { INPUT_TIMEOUT_MS, WSOL_MINT } from "../src/utils/constants";
import {
  answers,
  botModule,
  buttons,
  lastMessage,
  lastText,
  messageIdOf,
  press,
  resetCalls,
  restoreStubs,
  sendText,
  stub,
  useBotHarness,
  wallet,
} from "./helpers/bot-harness";
import { fake } from "./helpers/fakes";
import { stubInstantTimers, withinTestDeadline } from "./helpers/timers";

useBotHarness();

let userId = 195_000;
const SOL = 1_000_000_000;
const MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const OTHER_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const RECIPIENT = "11111111111111111111111111111112";
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const holding = (mint: string, ticker: string, balance: number, decimals: number) => ({
  mint,
  ticker,
  balance,
  decimals,
  rawBalance: String(balance),
});
const seed = (tokens = [holding(WSOL_MINT, "WSOL", 2 * SOL, 9)]) => {
  void botModule.__test_clearWalletCache(BigInt(userId));
  botModule.__test_setWalletCache(BigInt(userId), { solBalance: 5 * SOL, tokenBalances: tokens });
};

beforeEach(() => {
  userId += 1;
  resetCalls();
  seed();
  stub(wallet, "getBalance", async () => 5 * SOL);
  stub(wallet, "getTokenTransferSafety", async () => ({ warnings: [] }));
  stub(wallet, "confirmTransaction", async () => {});
});
afterEach(restoreStubs);

const reply = (text: string) => sendText(text, { userId, replyTo: messageIdOf(lastMessage()) });
const button = (label: RegExp) => {
  const call = lastMessage();
  const data = buttons(call).find(({ text }) => label.test(text))?.data;
  const messageId = messageIdOf(call);
  if (!data || messageId === undefined) throw new Error(`Missing ${label} button`);
  return { data, messageId };
};
const tap = ({ data, messageId }: ReturnType<typeof button>, actor = userId, chatId = userId) =>
  press(data, { userId: actor, chatId, messageId });
const openNativeSend = async (amount: "25%" | "MAX") => {
  await press("cmd_withdraw", { userId });
  await tap(button(/^SOL(?:\s|$)/));
  await tap(button(new RegExp(`^${amount}$`)));
  await reply(RECIPIENT);
  return button(/Confirm Send/);
};
const openConversion = async (kind: "wrap" | "unwrap") => {
  if (kind === "wrap") await press("wrap_amount_25%", { userId });
  else await press("cmd_unwrap", { userId });
  return button(kind === "wrap" ? /Confirm Wrap/ : /Unwrap All/);
};

const localWallet = (
  balance: number,
  options: { wsol?: bigint; failure?: "submit" | "confirm" } = {},
) => {
  const submitted: string[] = [];
  const statusReads: string[] = [];
  const fees: number[] = [];
  const manager: WalletManager = WalletManager.createForTest(MNEMONIC, {
    connection: fake<Connection>({
      rpcEndpoint: "http://127.0.0.1:8899",
      getBalance: async () => balance,
      getAccountInfo: async () => {
        if (options.wsol === undefined) return null;
        const rent = 2_039_280n;
        const data = Buffer.alloc(AccountLayout.span);
        AccountLayout.encode(
          {
            mint: new PublicKey(WSOL_MINT),
            owner: (await manager.getKeyPair(BigInt(userId))).publicKey,
            amount: options.wsol,
            state: 1,
            isNativeOption: 1,
            isNative: rent,
          },
          data,
        );
        return { data, owner: TOKEN_PROGRAM_ID, lamports: options.wsol + rent };
      },
      getLatestBlockhash: async () => ({
        blockhash: PublicKey.default.toBase58(),
        lastValidBlockHeight: 1_000,
      }),
      getFeeForMessage: async () => {
        fees.push(5_000);
        return { context: { slot: 5 }, value: 5_000 };
      },
      sendTransaction: async (tx: VersionedTransaction) => {
        const sig = tx.signatures[0];
        if (!sig) throw new Error("Missing fixture signature");
        const signature = bs58.encode(sig);
        submitted.push(signature);
        if (options.failure === "submit") throw new Error("Synthetic RPC lost the send response");
        return signature;
      },
      getSignatureStatus: async () => ({ value: null }),
      getSignatureStatuses: async (signatures: string[]) => {
        statusReads.push(...signatures);
        if (options.failure === "confirm") throw new Error("Synthetic RPC refused the status read");
        return {
          context: { slot: 10 },
          value: signatures.map(() => ({
            slot: 10,
            err: null,
            confirmations: 1,
            confirmationStatus: "confirmed",
          })),
        };
      },
    }),
  });
  return { manager, submitted, statusReads, fees };
};

test.each([5_000, 0])(
  "MAX SOL reports the real wallet refusal at %d lamports after the card opens",
  async (balance) => {
    const confirmation = await openNativeSend("MAX");
    const { manager, submitted, fees } = localWallet(balance);
    stub(wallet, "withdrawAllSol", manager.withdrawAllSol.bind(manager));
    await tap(confirmation);
    expect(fees).toEqual(balance > 0 ? [5_000] : []);
    expect(submitted).toEqual([]);
    expect(lastText()).toContain("💰 Not enough SOL for fees");
    expect(answers().at(-1)).toBe("❌ Send failed");
  },
);

test("a successful real SOL transfer polls its signature just once", async () => {
  const confirmation = await openNativeSend("25%");
  const { manager, submitted, statusReads } = localWallet(5 * SOL);
  stub(wallet, "transferSol", manager.transferSol.bind(manager));
  stub(wallet, "confirmTransaction", manager.confirmTransaction.bind(manager));
  await tap(confirmation);
  expect(submitted).toHaveLength(1);
  expect(statusReads).toEqual(submitted);
  expect(lastText()).toContain("Transaction Completed");
});

test.each(["wrap", "unwrap"] as const)(
  "a %s card permits only one submission across queued taps",
  async (kind) => {
    const card = await openConversion(kind);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calls: unknown[][] = [];
    const add = async (...args: unknown[]) => {
      calls.push(args);
      if (calls.length === 1) {
        entered.resolve();
        await release.promise;
      }
    };
    stub(wallet, "wrapSol", async (...args: unknown[]) => {
      await add(...args);
      return "wrap-fixture";
    });
    stub(wallet, "unwrapSol", async (...args: unknown[]) => {
      await add(...args);
      return { signature: "unwrap-fixture", amountLamports: 2 * SOL };
    });
    const working = tap(card);
    let queued: Promise<void> | undefined;
    try {
      await withinTestDeadline(entered.promise, "start the fake conversion");
      queued = tap(card);
    } finally {
      release.resolve();
      await working;
    }
    await queued;
    await tap(card);
    expect(calls).toHaveLength(1);
    expect(answers()).toContain("❌ Transaction expired or not found");
  },
);

test("old and replaced conversions, wrong users, and copies in another message cannot submit", async () => {
  const calls: unknown[][] = [];
  stub(wallet, "wrapSol", async (...args: unknown[]) => {
    calls.push(args);
    return "wrap-fixture";
  });
  stub(wallet, "unwrapSol", async (...args: unknown[]) => {
    calls.push(args);
    return { signature: "unwrap-fixture", amountLamports: 2 * SOL };
  });
  const old = await openConversion("wrap");
  await press("wrap_amount_50%", { userId });
  const current = button(/Confirm Wrap/);
  await tap(old);
  await tap(current, userId + 1);
  await tap({ ...current, messageId: current.messageId + 1 });
  await press("confirm_wrap_1000000000", { userId });
  await press("unwrap_confirm", { userId });
  expect(calls).toEqual([]);
  await tap(current);
  expect(calls).toEqual([[BigInt(userId), 2_499_980_000]]);
});

test("an SPL token called SOL keeps its six decimals and mint through the send review", async () => {
  seed([holding(MINT, "SOL", 2_500_000, 6)]);
  const sent: unknown[][] = [];
  stub(wallet, "transferSol", async (...args: unknown[]) => {
    sent.push(["native", ...args]);
    return "native";
  });
  stub(wallet, "transferToken", async (...args: unknown[]) => {
    sent.push(["token", ...args]);
    return "token";
  });
  await press(`send_amount_${MINT}_CUSTOM`, { userId });
  await reply("1.234567");
  expect(lastText()).toContain("Send 1.234567 SOL");
  await reply(RECIPIENT);
  expect(lastText()).toContain(MINT);
  expect(lastText()).toContain("1.234567 SOL");
  await tap(button(/Confirm Send/));
  expect(
    sent.map(([type, id, address, amount, mint]) => [type, id, String(address), amount, mint]),
  ).toEqual([["token", BigInt(userId), RECIPIENT, 1_234_567, MINT]]);
});

test("legacy tickers cannot switch the asset after the wallet list changes", async () => {
  seed([holding(MINT, "COIN", 2_500_000, 6)]);
  await press("send_amount_COIN_CUSTOM", { userId });
  seed([holding(OTHER_MINT, "COIN", 2_500_000, 6)]);
  await reply("1");
  expect(lastText()).not.toContain("Enter destination address");
});

test("legacy ticker selections do not guess when two assets have the same name", async () => {
  seed([holding(MINT, "COIN", 1_000_000, 6), holding(OTHER_MINT, "COIN", 2_000_000, 6)]);
  await press("send_amount_COIN_CUSTOM", { userId });
  expect(lastText()).toBeUndefined();
  expect(answers().at(-1)).toBe("❌ Error processing amount");
});

test.each(["wrap", "unwrap"] as const)(
  "a successful real %s polls once and uses the approved amount",
  async (kind) => {
    const card = await openConversion(kind);
    const { manager, submitted, statusReads } = localWallet(5 * SOL, { wsol: 2n * BigInt(SOL) });
    stub(wallet, "wrapSol", manager.wrapSol.bind(manager));
    stub(wallet, "unwrapSol", manager.unwrapSol.bind(manager));
    stub(wallet, "confirmTransaction", manager.confirmTransaction.bind(manager));
    await tap(card);
    expect(submitted).toHaveLength(1);
    expect(statusReads).toEqual(submitted);
    expect(lastText()).toContain(kind === "wrap" ? "Wrapped 1.24999 SOL" : "Unwrapped 2 WSOL");
  },
);

test("a reviewed full unwrap does not submit after the actual WSOL balance changes", async () => {
  const card = await openConversion("unwrap");
  const { manager, submitted, fees } = localWallet(5 * SOL, { wsol: 3n * BigInt(SOL) });
  stub(wallet, "unwrapSol", manager.unwrapSol.bind(manager));
  await tap(card);
  expect(submitted).toEqual([]);
  expect(fees).toEqual([]);
  expect(lastText()).toContain("WSOL balance changed");
});

test.each(["submit", "confirm"] as const)(
  "a real wallet send with no definitive %s result stays unknown",
  async (failure) => {
    const confirmation = await openNativeSend("25%");
    const { manager, submitted } = localWallet(5 * SOL, { failure });
    stub(wallet, "transferSol", manager.transferSol.bind(manager));
    stub(wallet, "confirmTransaction", manager.confirmTransaction.bind(manager));
    const timers = stubInstantTimers((ms) => ms >= 1_000);
    try {
      await tap(confirmation);
    } finally {
      timers.restore();
    }
    expect(new Set(submitted).size).toBe(1); // Same wire can be retried, never a fresh transfer.
    expect(lastText()).toContain("Check it on Solscan before you retry.");
    expect(answers().at(-1)).toBe("⏳ Send still confirming. It may still go through.");
    const attemptsBeforeReplay = submitted.length;
    await tap(confirmation);
    expect(submitted).toHaveLength(attemptsBeforeReplay);
  },
);

test("cancelled, expired and wrong-action approvals never move funds", async () => {
  const movements: unknown[][] = [];
  stub(wallet, "wrapSol", async (...args: unknown[]) => {
    movements.push(args);
    return "wrap-fixture";
  });
  stub(wallet, "unwrapSol", async (...args: unknown[]) => {
    movements.push(args);
    return { signature: "unwrap-fixture", amountLamports: 2 * SOL };
  });
  const cancelled = await openConversion("wrap");
  await tap(button(/Cancel/));
  await tap(cancelled);
  const expired = await openConversion("unwrap");
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + INPUT_TIMEOUT_MS + 1);
  try {
    await tap(expired);
  } finally {
    clock.mockRestore();
  }
  const current = await openConversion("wrap");
  await tap({ ...current, data: current.data.replace("confirm_wrap_", "confirm_unwrap_") });
  expect(movements).toEqual([]);
  await tap(current);
  expect(movements).toEqual([[BigInt(userId), 1_249_990_000]]);
});

test("a ticker menu pins the mint even if the wallet changes before amount selection", async () => {
  seed([holding(MINT, "COIN", 2_500_000, 6)]);
  await press("send_select_COIN", { userId });
  const amount = button(/^25%$/);
  expect(amount.data).toContain(MINT);
  seed([holding(OTHER_MINT, "COIN", 2_500_000, 6)]);
  await tap(amount);
  expect(answers().at(-1)).toBe("❌ Error processing amount");
  expect(lastText()).not.toContain("Enter destination address");
});

test("a native button remains explicit when an SPL token also calls itself SOL", async () => {
  seed([holding(MINT, "SOL", 2_500_000, 6)]);
  await press("send_amount_SOL_25%", { userId });
  expect(lastText()).toBeUndefined();
  expect(answers().at(-1)).toBe("❌ Error processing amount");
  const confirmation = await openNativeSend("25%");
  const amounts: unknown[] = [];
  stub(wallet, "transferSol", async (_id: bigint, _address: PublicKey, amount: number) => {
    amounts.push(amount);
    return "native-fixture";
  });
  await tap(confirmation);
  expect(amounts).toEqual([1_249_990_000]);
});

test("a reviewed MAX token send does not grow when the balance grows", async () => {
  seed([holding(MINT, "COIN", 2_500_000, 6)]);
  await press(`send_amount_${MINT}_MAX`, { userId });
  await reply(RECIPIENT);
  expect(lastText()).toContain("2.5 COIN");
  const approval = button(/Confirm Send/);
  seed([holding(MINT, "COIN", 3_500_000, 6)]);
  const sent: unknown[][] = [];
  stub(wallet, "transferToken", async (...args: unknown[]) => {
    sent.push(args);
    return "token-fixture";
  });
  await tap(approval);
  expect(sent.map((args) => args.slice(2))).toEqual([[2_500_000, MINT]]);
});

test("a reviewed token does not submit if its decimals no longer match the checked asset", async () => {
  seed([holding(MINT, "COIN", 2_500_000, 6)]);
  await press(`send_amount_${MINT}_25%`, { userId });
  await reply(RECIPIENT);
  const approval = button(/Confirm Send/);
  seed([holding(MINT, "COIN", 2_500_000, 9)]);
  const movements: unknown[][] = [];
  stub(wallet, "transferToken", async (...args: unknown[]) => {
    movements.push(args);
    return "token-fixture";
  });
  await tap(approval);
  expect(answers().at(-1)).toBe("❌ Send failed");
  expect(movements).toEqual([]);
});

test("a token send does not show a confirmation if its pinned amount exceeds the current balance", async () => {
  seed([holding(MINT, "COIN", 2_500_000, 6)]);
  await press(`send_amount_${MINT}_50%`, { userId });
  expect(lastText()).toContain("1.25 COIN");
  seed([holding(MINT, "COIN", 1_249_999, 6)]);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await reply(RECIPIENT);
    expect(lastText()).toContain("Error processing input");
    expect(lastText()).not.toContain("Send Confirmation");
    expect(errors.mock.calls).toContainEqual([
      "Error handling user input:",
      expect.objectContaining({ message: "Insufficient token balance for this transfer" }),
    ]);
  } finally {
    errors.mockRestore();
  }
});

test.each(["wallet_settings", "wrap_custom"] as const)(
  "leaving the open conversion via %s invalidates its old confirmation",
  async (data) => {
    const approval = await openConversion("wrap");
    const sent: unknown[][] = [];
    stub(wallet, "wrapSol", async (...args: unknown[]) => {
      sent.push(args);
      return "wrap-fixture";
    });
    await tap({ data, messageId: approval.messageId });
    await tap(approval);
    expect(sent).toEqual([]);
    expect(answers().at(-1)).toBe("❌ Transaction expired or not found");
  },
);

test("a custom amount prompt refuses a mint whose reported decimals changed", async () => {
  seed([holding(MINT, "COIN", 2_500_000, 6)]);
  await press(`send_amount_${MINT}_CUSTOM`, { userId });
  seed([holding(MINT, "COIN", 2_500_000, 5)]);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await reply("1");
    expect(lastText()).toContain("Error processing input");
    expect(lastText()).not.toContain("Enter destination address");
    expect(errors.mock.calls).toContainEqual([
      "Error handling user input:",
      expect.objectContaining({ message: "Token decimals changed. Select the asset again." }),
    ]);
  } finally {
    errors.mockRestore();
  }
});

test("a different mint cannot replace the reviewed mint by reusing its identity as a ticker", async () => {
  seed([holding(MINT, "COIN", 2_500_000, 6)]);
  await press(`send_amount_${MINT}_50%`, { userId });
  await reply(RECIPIENT);
  const approval = button(/Confirm Send/);
  const sent: unknown[][] = [];
  stub(wallet, "transferToken", async (...args: unknown[]) => {
    sent.push(args);
    return "token-fixture";
  });
  seed([holding(OTHER_MINT, MINT, 2_500_000, 6)]);
  await tap(approval);
  expect(sent).toEqual([]);
  expect(answers().at(-1)).toBe("❌ Send failed");
});
