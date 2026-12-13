import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { type Connection, Keypair, PublicKey, type VersionedTransaction } from "#solana";
import bs58 from "bs58";
import { AccountLayout, TOKEN_PROGRAM_ID } from "#token";
import { getMintEncoder } from "@solana-program/token";
import { WalletManager } from "../src/utils/wallet";
import { INPUT_TIMEOUT_MS, WALLET_RATE_LIMIT_MS, WSOL_MINT } from "../src/utils/constants";
import {
  answers,
  botModule,
  buttons,
  callsTo,
  clearApiOverride,
  lastMessage,
  lastText,
  messageCalls,
  messageText,
  messageIdOf,
  overrideApiMethod,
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

let throttleTimers: ReturnType<typeof stubInstantTimers>;
beforeEach(() => {
  userId += 1;
  resetCalls();
  seed();
  stub(wallet, "getBalance", async () => 5 * SOL);
  stub(wallet, "reviewTokenTransfer", async () => ({ decimals: 6, warnings: [] }));
  stub(wallet, "getEffectiveWrappedSolBalance", async () => 2 * SOL);
  stub(wallet, "confirmTransaction", async () => {});
  throttleTimers = stubInstantTimers((ms) => ms > 0 && ms <= WALLET_RATE_LIMIT_MS);
});
afterEach(() => {
  throttleTimers.restore();
  restoreStubs();
});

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
  options: {
    wsol?: bigint | (() => { amount: bigint; effective: bigint });
    mintDecimals?: () => number;
    metadataDecimals?: number;
    onSubmit?: (tx: VersionedTransaction) => void;
    failure?: "submit" | "confirm";
  } = {},
) => {
  const submitted: string[] = [];
  const statusReads: string[] = [];
  const fees: number[] = [];
  const { metadataDecimals } = options;
  const manager: WalletManager = WalletManager.createForTest(MNEMONIC, {
    tokenMetadataResolver:
      metadataDecimals === undefined ? undefined : () => ({ decimals: metadataDecimals }),
    connection: fake<Connection>({
      rpcEndpoint: "http://127.0.0.1:8899",
      getBalance: async () => balance,
      getAccountInfo: async (key: PublicKey) => {
        if (key.toBase58() === MINT && options.mintDecimals) {
          const data = Uint8Array.from(
            getMintEncoder().encode({
              mintAuthority: null,
              supply: 100_000_000n,
              decimals: options.mintDecimals(),
              isInitialized: true,
              freezeAuthority: null,
            }),
          );
          return { data, owner: TOKEN_PROGRAM_ID, lamports: 1n };
        }
        if (options.wsol === undefined) return null;
        const { amount, effective } =
          typeof options.wsol === "function"
            ? options.wsol()
            : { amount: options.wsol, effective: options.wsol };
        const rent = 2_039_280n;
        const data = Buffer.alloc(AccountLayout.span);
        AccountLayout.encode(
          {
            mint: new PublicKey(WSOL_MINT),
            owner: (await manager.getKeyPair(BigInt(userId))).publicKey,
            amount,
            state: 1,
            isNativeOption: 1,
            isNative: rent,
          },
          data,
        );
        return { data, owner: TOKEN_PROGRAM_ID, lamports: effective + rent };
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
        options.onSubmit?.(tx);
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

test.each(["before review", "before signing", "unchanged"] as const)(
  "a token transfer validates the authoritative mint scale %s",
  async (caseName) => {
    const balanceDecimals = caseName === "before review" ? 9 : 6;
    seed([holding(MINT, "SOL", 5_000_000, balanceDecimals)]);
    let mintDecimals = 6;
    const instructions: { amount: bigint; decimals: number }[] = [];
    const { manager, submitted, statusReads } = localWallet(5 * SOL, {
      mintDecimals: () => mintDecimals,
      metadataDecimals: caseName === "unchanged" ? 9 : undefined,
      onSubmit: (tx) => {
        const instruction = tx.message.compiledInstructions.at(-1);
        if (!instruction || instruction.data[0] !== 12) throw new Error("Missing TransferChecked");
        const data = Buffer.from(instruction.data);
        instructions.push({ amount: data.readBigUInt64LE(1), decimals: data.readUInt8(9) });
      },
    });
    stub(wallet, "reviewTokenTransfer", (mint: string) => manager.reviewTokenTransfer(mint));
    stub(wallet, "transferToken", manager.transferToken.bind(manager));
    await press(`send_amount_${MINT}_CUSTOM`, { userId });
    await reply("0.001");
    const recipient = (await Keypair.generate()).publicKey.toBase58();
    await reply(recipient);

    if (caseName === "before review") {
      expect(lastText()).toContain("Token decimals changed");
      expect(buttons(lastMessage()).some(({ text }) => text.includes("Confirm Send"))).toBe(false);
      expect(submitted).toEqual([]);
      return;
    }

    expect(lastText()).toContain("<b>Amount:</b> 0.001 SOL");
    const approval = button(/Confirm Send/);
    if (caseName === "before signing") mintDecimals = 9;
    await tap(approval);
    if (caseName === "before signing") {
      expect(lastText()).toContain("Token decimals changed");
      expect(instructions).toEqual([]);
      expect(submitted).toEqual([]);
    } else {
      expect(instructions).toEqual([{ amount: 1_000n, decimals: 6 }]);
      expect(submitted).toHaveLength(1);
      expect(statusReads).toEqual(submitted);
      expect(lastText()).toContain("Sent 0.001 SOL");
    }
  },
);

test.each([
  "unsynced at review",
  "changed before planning",
  "changed before signing",
  "changed at execution",
] as const)(
  "full unwrap uses effective lamports and does not claim the executed amount when %s",
  async (when) => {
    const stored = 2n * BigInt(SOL);
    let effective = when === "unsynced at review" ? 3n * BigInt(SOL) : stored;
    let reads = 0;
    const signedOps: number[][] = [];
    const { manager, submitted } = localWallet(5 * SOL, {
      wsol: () => {
        if (++reads === 3 && when === "changed before signing") effective = 3n * BigInt(SOL);
        return { amount: stored, effective };
      },
      onSubmit: (tx) => {
        if (when === "changed at execution") effective = 3n * BigInt(SOL);
        signedOps.push(tx.message.compiledInstructions.map(({ data }) => data[0] ?? -1));
      },
    });
    stub(wallet, "getEffectiveWrappedSolBalance", (id: bigint) =>
      manager.getEffectiveWrappedSolBalance(id),
    );
    stub(wallet, "unwrapSol", manager.unwrapSol.bind(manager));
    const approval = await openConversion("unwrap");
    expect(lastText()).toContain(`<b>WSOL:</b> ${when === "unsynced at review" ? 3 : 2}`);
    if (when === "changed before planning") effective = 3n * BigInt(SOL);
    await tap(approval);

    if (when === "changed before planning" || when === "changed before signing") {
      expect(lastText()).toContain("WSOL balance changed");
      expect(submitted).toEqual([]);
    } else {
      expect(submitted).toHaveLength(1);
      expect(signedOps[0]?.slice(-2)).toEqual([17, 9]); // SyncNative, then CloseAccount.
      expect(lastText()).toContain("WSOL account closed");
      expect(lastText()).toContain("rent reserve");
      expect(lastText()).not.toMatch(/Unwrapped [\d.]+ WSOL/);
    }
  },
);

test.each([
  ["send", 400, "accepted"],
  ["wrap", 400, "accepted"],
  ["unwrap", 400, "accepted"],
  ["send", 429, "accepted"],
  ["wrap", 429, "accepted"],
  ["unwrap", 429, "accepted"],
  ["send", 429, "expired"],
  ["wrap", 429, "expired"],
  ["unwrap", 429, "expired"],
  ["send", 429, "all refused"],
] as const)(
  "a confirmed %s keeps its signature after receipt error %i with alert %s",
  async (kind, code, delivery) => {
    const { manager, submitted, statusReads } = localWallet(5 * SOL, { wsol: 2n * BigInt(SOL) });
    stub(wallet, "transferSol", manager.transferSol.bind(manager));
    stub(wallet, "wrapSol", manager.wrapSol.bind(manager));
    stub(wallet, "unwrapSol", manager.unwrapSol.bind(manager));
    const approval = kind === "send" ? await openNativeSend("25%") : await openConversion(kind);
    if (delivery !== "accepted") {
      overrideApiMethod("answerCallbackQuery", ({ show_alert }) =>
        show_alert
          ? { ok: false, error_code: 400, description: "Bad Request: query is too old" }
          : true,
      );
    }
    let rejected = 0;
    for (const method of ["editMessageText", "sendMessage"]) {
      overrideApiMethod(method, ({ text, message_id, chat_id }) => {
        if (
          delivery === "all refused" &&
          method === "sendMessage" &&
          String(text).includes("Signature:")
        ) {
          return {
            ok: false,
            error_code: 403,
            description: "Forbidden: bot was blocked by the user",
          };
        }
        if (typeof text === "string" && text.includes("Completed")) {
          rejected += 1;
          return {
            ok: false,
            error_code: code,
            description:
              code === 429 ? "Too Many Requests" : "Bad Request: message can't be edited",
          };
        }
        return { message_id: message_id ?? 999_001, chat: { id: chat_id }, date: 1, text };
      });
    }
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      await tap(approval);
      if (delivery === "all refused") {
        expect(errors.mock.calls).toContainEqual([
          "Could not send standalone confirmed transaction receipt:",
          submitted[0],
          expect.objectContaining({ error_code: 403 }),
        ]);
      }
    } finally {
      errors.mockRestore();
    }
    expect(rejected).toBe(code === 429 ? 1 : 2);
    expect(submitted).toHaveLength(1);
    expect(statusReads).toEqual(submitted);
    expect(
      messageCalls().some((call) => /didn.t go through|Try again/.test(messageText(call))),
    ).toBe(false);
    expect(callsTo("answerCallbackQuery").at(-1)?.payload).toMatchObject({
      text: `Transaction confirmed. Do not retry.\nSignature: ${submitted[0]}`,
      show_alert: true,
    });
    const receipt = `Transaction confirmed. Do not retry.\nSignature: ${submitted[0]}`;
    const messages = callsTo("sendMessage").filter((call) => messageText(call) === receipt);
    expect(messages.map((call) => call.payload.chat_id)).toEqual(
      delivery === "accepted" ? [] : [userId],
    );
    expect(messages[0]?.payload.reply_parameters).toBeUndefined();
    expect(messages[0]?.payload.reply_to_message_id).toBeUndefined();
    await tap(approval);
    expect(submitted).toHaveLength(1);
  },
);

test.each([
  ["the edit", false],
  ["both edit and reply", true],
] as const)("Send Cancel revokes when Telegram refuses %s", async (_stage, failReply) => {
  const sent: unknown[][] = [];
  stub(wallet, "transferSol", async (...args: unknown[]) => {
    sent.push(args);
    return "send-fixture";
  });
  const approval = await openNativeSend("25%");
  const cancel = button(/Cancel/);
  const refused = () => ({
    ok: false,
    error_code: 400,
    description: "Bad Request: message can't be edited",
  });
  overrideApiMethod("editMessageText", refused);
  if (failReply) overrideApiMethod("sendMessage", refused);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await tap(cancel);
    expect(answers().at(-1)).toBe("Send cancelled");
    const replacement = callsTo("sendMessage").at(-1);
    expect(messageText(replacement)).toContain("Quick Send Amounts");
    if (failReply) {
      expect(errors.mock.calls).toContainEqual([
        "Error showing menu after Send Cancel:",
        expect.objectContaining({ error_code: 400 }),
      ]);
    } else {
      expect(replacement?.result).toMatchObject({ message_id: expect.any(Number) });
    }
  } finally {
    errors.mockRestore();
  }
  await tap(approval);
  expect(answers().at(-1)).toBe("❌ Transaction expired or not found");
  expect(sent).toEqual([]);
});

test.each([
  ["wrap_amount_25%", /Confirm Wrap/],
  ["cmd_unwrap", /Unwrap All/],
] as const)("a rate-limited %s card cannot authorize a conversion", async (action, label) => {
  const id = 88123;
  overrideApiMethod("editMessageText", () => ({
    ok: false,
    error_code: 429,
    description: "Too Many Requests",
  }));
  await press(action, { userId, messageId: id });
  const token = buttons(callsTo("editMessageText").at(-1)).find(({ text }) =>
    label.test(text),
  )?.data;
  if (!token) throw new Error("Missing attempted conversion card");
  await tap({ data: token, messageId: id });
  expect(answers().at(-1)).toBe("❌ Transaction expired or not found");
});

test("a throttled Send approval keeps the address prompt usable and cannot submit", async () => {
  const sent: number[] = [];
  stub(wallet, "transferSol", async (_id: bigint, _recipient: PublicKey, amount: number) => {
    sent.push(amount);
    return "send-fixture";
  });
  await press("send_amount_native-sol_0.5", { userId });
  const prompt = messageIdOf(lastMessage());
  overrideApiMethod("editMessageCaption", () => ({
    ok: false,
    error_code: 429,
    description: "Too Many Requests",
  }));
  await sendText(RECIPIENT, { userId, replyTo: prompt });
  expect(lastText()).toBe(
    "Telegram could not show the wallet card. Please try your reply again in a moment.",
  );
  const attempted = callsTo("editMessageCaption").at(-1);
  const token = buttons(attempted).find(({ text }) => /Confirm Send/.test(text))?.data;
  if (!token || prompt === undefined) throw new Error("Missing attempted send card");
  await tap({ data: token, messageId: prompt });
  expect(answers().at(-1)).toBe("❌ Transaction expired or not found");
  expect(sent).toEqual([]);
  clearApiOverride("editMessageCaption");
  await sendText(RECIPIENT, { userId, replyTo: prompt });
  await tap(button(/Confirm Send/));
  expect(sent).toEqual([500_000_000]);
});

test("only the delivered fallback send card can authorize the transfer", async () => {
  const sent: number[] = [];
  stub(wallet, "transferSol", async (_id: bigint, _recipient: PublicKey, amount: number) => {
    sent.push(amount);
    return "send-fixture";
  });
  await press("send_amount_native-sol_0.5", { userId });
  const prompt = messageIdOf(lastMessage());
  for (const method of ["editMessageText", "editMessageCaption"]) {
    overrideApiMethod(method, () => ({
      ok: false,
      error_code: 400,
      description: "Bad Request: message can't be edited",
    }));
  }
  await reply(RECIPIENT);
  clearApiOverride("editMessageText");
  clearApiOverride("editMessageCaption");
  const approval = button(/Confirm Send/);
  expect(approval.messageId).not.toBe(prompt);
  await tap({ ...approval, messageId: prompt });
  await tap(approval, userId, userId + 1);
  expect(sent).toEqual([]);
  expect(answers().at(-1)).toBe("❌ Transaction expired or not found");
  await tap(approval);
  expect(sent).toEqual([500_000_000]);
});

test("an address review cannot authorize a fallback card reported in another chat", async () => {
  const sent: number[] = [];
  stub(wallet, "transferSol", async (_id: bigint, _recipient: PublicKey, amount: number) => {
    sent.push(amount);
    return "send-fixture";
  });
  await press("send_amount_native-sol_0.5", { userId });
  const wrongChat = userId + 1;
  for (const method of ["editMessageText", "editMessageCaption"]) {
    overrideApiMethod(method, () => ({
      ok: false,
      error_code: 400,
      description: "Bad Request: message can't be edited",
    }));
  }
  overrideApiMethod("sendMessage", ({ text }) => ({
    message_id: 500_100,
    chat: { id: wrongChat },
    date: 1,
    text,
  }));
  await reply(RECIPIENT);
  const copied = button(/Confirm Send/);
  await tap(copied, userId, wrongChat);
  expect(answers().at(-1)).toBe("❌ Transaction expired or not found");
  expect(sent).toEqual([]);
});

test("an obsolete, copied, or foreign Send Cancel does not revoke the current card", async () => {
  const sent: number[] = [];
  stub(wallet, "transferSol", async (_id: bigint, _recipient: PublicKey, amount: number) => {
    sent.push(amount);
    return "send-fixture";
  });
  const old = await openNativeSend("25%");
  const oldCancel = button(/Cancel/);
  await press("send_amount_native-sol_0.5", { userId, messageId: old.messageId });
  await reply(RECIPIENT);
  const approval = button(/Confirm Send/);
  const cancel = button(/Cancel/);
  expect(approval.messageId).toBe(old.messageId);
  const rendered = messageCalls().length;
  await tap(oldCancel);
  expect(answers().at(-1)).toBe("❌ Transaction expired or not found");
  await tap(cancel, userId + 1);
  expect(answers().at(-1)).toBe("❌ Unauthorized transaction");
  await tap({ ...cancel, messageId: approval.messageId + 1 });
  expect(answers().at(-1)).toBe("❌ Transaction expired or not found");
  await tap(old);
  expect(messageCalls()).toHaveLength(rendered);
  expect(sent).toEqual([]);
  await tap(approval);
  expect(sent).toEqual([500_000_000]);
});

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
  const clear = spyOn(wallet, "clearCachedWalletData");
  try {
    await tap(confirmation);
    expect(clear.mock.calls).toEqual([[BigInt(userId)]]);
  } finally {
    clear.mockRestore();
  }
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
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await press("send_amount_COIN_CUSTOM", { userId });
    expect(lastText()).toBeUndefined();
    expect(answers().at(-1)).toBe("❌ Error processing amount");
    expect(errors.mock.calls).toContainEqual([
      "Error in send amount selection:",
      expect.objectContaining({ message: "Ambiguous token ticker. Select the asset again." }),
    ]);
  } finally {
    errors.mockRestore();
  }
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
    expect(lastText()).toContain(kind === "wrap" ? "Wrapped 1.24999 SOL" : "WSOL account closed");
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
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await press("send_amount_SOL_25%", { userId });
    expect(lastText()).toBeUndefined();
    expect(answers().at(-1)).toBe("❌ Error processing amount");
    expect(errors.mock.calls).toContainEqual([
      "Error in send amount selection:",
      expect.objectContaining({
        message: "Ambiguous legacy SOL selection. Select the asset again.",
      }),
    ]);
  } finally {
    errors.mockRestore();
  }
  const confirmation = await openNativeSend("25%");
  const amounts: unknown[] = [];
  stub(wallet, "transferSol", async (_id: bigint, _address: PublicKey, amount: number) => {
    amounts.push(amount);
    return "native-fixture";
  });
  await tap(confirmation);
  expect(amounts).toEqual([1_249_990_000]);
});

test("a MAX token review uses the balance at address entry and sends exactly that amount", async () => {
  seed([holding(MINT, "COIN", 2_500_000, 6)]);
  await press(`send_amount_${MINT}_MAX`, { userId });
  expect(lastText()).toContain("MAX (~2.5 COIN)");

  seed([holding(MINT, "COIN", 3_123_456, 6)]);
  await reply(RECIPIENT);
  expect(lastText()).toContain("<b>Amount:</b> 3.123456 COIN");
  const confirmation = button(/Confirm Send/);

  seed([holding(MINT, "COIN", 4_000_000, 6)]);
  const sent: unknown[][] = [];
  stub(wallet, "transferToken", async (...args: unknown[]) => {
    sent.push(args);
    return "token-fixture";
  });
  await tap(confirmation);
  expect(sent.map((args) => args.slice(2))).toEqual([
    [3_123_456, MINT, undefined, { expectedDecimals: 6 }],
  ]);
  expect(lastText()).toContain("Sent 3.123456 COIN");
});

test.each([
  ["changed decimals", 2_500_000, 9, "Token decimals changed. Select the asset again."],
  ["zero balance", 0, 6, "Invalid transaction amount"],
] as const)(
  "a MAX token quote with %s does not show a send card",
  async (_, balance, decimals, why) => {
    seed([holding(MINT, "COIN", 2_500_000, 6)]);
    await press(`send_amount_${MINT}_MAX`, { userId });
    expect(lastText()).toContain("Enter destination address");

    seed([holding(MINT, "COIN", balance, decimals)]);
    stub(wallet, "reviewTokenTransfer", async () => ({ decimals, warnings: [] }));
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      await reply(RECIPIENT);
      expect(lastText()).toContain("Error processing input");
      expect(messageCalls().some((call) => messageText(call).includes("Send Confirmation"))).toBe(
        false,
      );
      expect(errors.mock.calls).toContainEqual([
        "Error handling user input:",
        expect.objectContaining({ message: why }),
      ]);
    } finally {
      errors.mockRestore();
    }
  },
);

test("a fixed native send reviews the entered amount without reloading the asset list", async () => {
  await press("send_amount_native-sol_0.123456789", { userId });
  expect(lastText()).toContain("Enter destination address");

  await botModule.__test_clearWalletCache(BigInt(userId));
  const tokenReads: bigint[] = [];
  stub(wallet, "getAllWalletTokenBalances", async (id: bigint) => {
    tokenReads.push(id);
    throw new Error("Asset list unavailable");
  });
  await reply(RECIPIENT);
  expect(lastText()).toContain("<b>Amount:</b> 0.123456789 SOL");
  const confirmation = button(/Confirm Send/);

  const sent: number[] = [];
  stub(wallet, "transferSol", async (_id: bigint, _address: PublicKey, amount: number) => {
    sent.push(amount);
    return "native-fixture";
  });
  await tap(confirmation);
  expect(tokenReads).toEqual([]);
  expect(sent).toEqual([123_456_789]);
  expect(lastText()).toContain("Sent 0.123456789 SOL");
});

test("a custom wrap reply approves the exact amount on the displayed card once", async () => {
  const wrapped: unknown[][] = [];
  stub(wallet, "wrapSol", async (...args: unknown[]) => {
    wrapped.push(args);
    return "wrap-fixture";
  });
  await press("wrap_custom", { userId });
  await reply("0.123456789");
  expect(lastText()).toContain("<b>Amount:</b> 0.123456789 SOL → WSOL");
  const confirmation = button(/Confirm Wrap/);
  await tap(confirmation);
  expect(lastText()).toContain("Wrapped 0.123456789 SOL to WSOL");
  await tap(confirmation);
  expect(answers().at(-1)).toBe("❌ Transaction expired or not found");
  expect(wrapped).toEqual([[BigInt(userId), 123_456_789]]);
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

test("a percent of SOL sends the exact lamports that the amount step pinned", async () => {
  await press("send_amount_native-sol_33%", { userId });
  expect(lastText()).toContain("Enter destination address");
  await reply(RECIPIENT);
  expect(lastText()).toContain("<b>Amount:</b> 33% (~1.6499868 SOL)");
  const confirmation = button(/Confirm Send/);

  const sent: number[] = [];
  stub(wallet, "transferSol", async (_id: bigint, _address: PublicKey, amount: number) => {
    sent.push(amount);
    return "native-fixture";
  });
  await tap(confirmation);
  expect(sent).toEqual([1_649_986_800]);
});

test("a percent of a token sends the exact units that the amount step pinned", async () => {
  seed([holding(MINT, "COIN", 123_456_789_123, 6)]);
  await press(`send_amount_${MINT}_33%`, { userId });
  await reply(RECIPIENT);
  expect(lastText()).toContain("<b>Amount:</b> 40740.74041 COIN");
  const confirmation = button(/Confirm Send/);

  const sent: unknown[][] = [];
  stub(wallet, "transferToken", async (...args: unknown[]) => {
    sent.push(args);
    return "token-fixture";
  });
  await tap(confirmation);
  expect(sent.map((args) => args.slice(2))).toEqual([
    [40_740_740_410, MINT, undefined, { expectedDecimals: 6 }],
  ]);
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
