import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Keypair } from "#solana";
import {
  bindWalletSendApproval,
  type PendingSendTransaction,
} from "../src/bot/flows/wallet-send-confirmation";
import {
  bot,
  botModule,
  callsTo,
  answers,
  buttons,
  failApiMethod,
  lastCall,
  lastMessage,
  lastText,
  messageCalls,
  messageIdOf,
  messageText,
  press,
  resetCalls,
  restoreStubs,
  sendText,
  stub,
  texts,
  useBotHarness,
  wallet,
} from "./helpers/bot-harness";
import * as amountModule from "../src/utils/amount";
import { INPUT_TIMEOUT_HINT, MIN_SOL_FOR_TX, WSOL_MINT } from "../src/utils/constants";
import { MISSING_TELEGRAM_ID_MESSAGE } from "../src/utils/context-helpers";
import { TransactionOutcomeUnknownError } from "../src/utils/wallet";
import { __test_listInputSessions, clearAllInputSessions } from "../src/utils/user-state";

useBotHarness();

// Each test uses a fresh user so the per-user wallet RPC budget never runs out.
let USER = 71_000;
let OTHER_USER = 81_000;
const TOKEN_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const LAMPORTS = 1_000_000_000;

let recipient: string;
let transfers: Array<{ kind: string; args: unknown[] }>;

let walletTokens: Array<{
  mint: string;
  ticker: string;
  balance: number;
  decimals: number;
  rawBalance: string;
}> = [];

const seedWallet = (
  overrides: { solBalance?: number; tokenBalance?: number; wsol?: number } = {},
) => {
  const tokenBalance = overrides.tokenBalance ?? 2_500_000;
  walletTokens = [
    {
      mint: TOKEN_MINT,
      ticker: "USDT",
      balance: tokenBalance,
      decimals: 6,
      rawBalance: String(tokenBalance),
    },
    ...(overrides.wsol
      ? [
          {
            mint: WSOL_MINT,
            ticker: "WSOL",
            balance: overrides.wsol,
            decimals: 9,
            rawBalance: String(overrides.wsol),
          },
        ]
      : []),
  ];
  botModule.__test_clearWalletCache(BigInt(USER));
  botModule.__test_setWalletCache(BigInt(USER), {
    solBalance: overrides.solBalance ?? 5 * LAMPORTS,
    tokenBalances: walletTokens,
  });
};

beforeAll(async () => {
  recipient = (await Keypair.generate()).publicKey.toBase58();
});

beforeEach(() => {
  USER += 1;
  OTHER_USER += 1;
  resetCalls();
  clearAllInputSessions();
  transfers = [];
  seedWallet();
  // Other suites replace wallet methods on the shared singleton; pin the ones these flows read.
  stub(wallet, "getAllWalletTokenBalances", async () => walletTokens);
  stub(wallet, "getBalance", async () => 5 * LAMPORTS);
  stub(wallet, "getTokenBalance", async () => 0);
  stub(
    wallet,
    "getEffectiveWrappedSolBalance",
    async () => walletTokens.find(({ mint }) => mint === WSOL_MINT)?.balance ?? 0,
  );
  stub(wallet, "confirmTransaction", async (signature: string) => {
    transfers.push({ kind: "confirm", args: [signature] });
  });
  stub(wallet, "reviewTokenTransfer", async () => ({ decimals: 6, warnings: [] }));
  stub(wallet, "transferSol", async (...args: unknown[]) => {
    transfers.push({ kind: "sol", args });
    return "sol-signature";
  });
  stub(wallet, "transferToken", async (...args: unknown[]) => {
    transfers.push({ kind: "token", args });
    return "token-signature";
  });
  stub(wallet, "withdrawAllSol", async (...args: unknown[]) => {
    transfers.push({ kind: "withdrawAll", args });
    return { signature: "max-signature", totalLamportsSent: 4 * LAMPORTS };
  });
});

afterEach(() => {
  restoreStubs();
  clearAllInputSessions();
});

/** Reply to the latest prompt the bot sent or edited. */
const replyToPrompt = async (text: string, userId = USER) => {
  const prompt = messageCalls()
    .filter((call) => /Reply to this message/.test(messageText(call)))
    .at(-1)!;
  const messageId = prompt.payload.message_id ?? 77;
  await sendText(text, { userId, chatId: USER, replyTo: messageId });
};

const confirmButton = (prefix: string) =>
  buttons(
    messageCalls()
      .filter((call) => buttons(call).some((button) => button.data?.startsWith(prefix)))
      .at(-1),
  ).find((button) => button.data.startsWith(prefix))!.data;

const tapConversion = (kind: "wrap" | "unwrap") =>
  press(confirmButton(`confirm_${kind}_`), { userId: USER, messageId: messageIdOf(lastMessage()) });

const openWrap = () => press("wrap_amount_1", { userId: USER });
const openUnwrap = async () => {
  seedWallet({ wsol: LAMPORTS });
  await press("cmd_unwrap", { userId: USER });
};

const checkErrorLog = async (action: () => Promise<void>, stage: string, error: unknown) => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await action();
    expect(errors.mock.calls).toContainEqual([stage, error]);
  } finally {
    errors.mockRestore();
  }
};

describe("send flow", () => {
  test("withdraw, select, and send show the full review details before moving funds", async () => {
    // The bot accepts short Base58 encodings of a 32-byte public key.
    const shortAddress = "11111111111111111111111111111112";
    const sender = "11111111111111111111111111111113";
    stub(wallet, "getKeyPair", async () => ({ publicKey: { toBase58: () => sender } }));

    await press("cmd_withdraw", { userId: USER });
    expect(lastText()).toContain(
      `<b>From:</b> <code>${sender}</code>\n\n<b>Select token to withdraw:</b>`,
    );
    expect(answers()).toEqual(["💸 Select Token to Withdraw"]);

    const select = buttons(lastMessage()).find(
      (button) => button.data === "send_select_native-sol",
    );
    expect(select).toBeDefined();
    await press(select?.data ?? "", { userId: USER });
    expect(lastText()).toBe(
      `📤 <b>Send</b>\n\n<b>From:</b> <code>${sender}</code>\n<b>Balance:</b> 5 SOL\n\n<b>Quick Send Amounts:</b>`,
    );
    expect(buttons(lastMessage())).toEqual([
      { text: "25%", data: "send_amount_native-sol_25%" },
      { text: "50%", data: "send_amount_native-sol_50%" },
      { text: "75%", data: "send_amount_native-sol_75%" },
      { text: "MAX", data: "send_amount_native-sol_MAX" },
      { text: "✏️ Custom Amount", data: "send_amount_native-sol_CUSTOM" },
      { text: "← Back", data: "cmd_withdraw" },
      { text: "← Back to Wallet", data: "main_wallet" },
    ]);

    await press("send_amount_SOL_0.1", { userId: USER });
    expect(lastText()).toBe(
      [
        "📤 <b>Send 0.1 SOL</b>",
        "",
        "<b>Step 2:</b> Enter destination address",
        "",
        "Reply to this message with the Solana wallet address.",
        "",
        "<b>Format:</b> Base58 public key",
        `<b>Example:</b> <code>${sender}</code>`,
        "",
        INPUT_TIMEOUT_HINT,
      ].join("\n"),
    );
    expect(buttons(lastMessage())).toEqual([{ text: "❌ Cancel", data: "send_select_native-sol" }]);
    await sendText(shortAddress, { userId: USER, replyTo: messageIdOf(lastMessage()) });
    expect(lastText()).toBe(
      [
        "✅ <b>Send Confirmation</b>",
        "",
        "<b>Amount:</b> 0.1 SOL",
        `<b>To:</b> <code>${shortAddress}</code>`,
        "",
        "⚠️ <b>Please confirm this transaction</b>",
        "This action cannot be undone.",
      ].join("\n"),
    );
    const confirm = confirmButton("confirm_send_");
    expect(buttons(lastMessage())).toEqual([
      { text: "✅ Confirm Send", data: confirm },
      { text: "❌ Cancel", data: confirm.replace("confirm_send_", "cancel_send_") },
    ]);
    expect(lastMessage()?.payload.parse_mode).toBe("HTML");
    expect(transfers).toEqual([]);

    await press(confirm, { userId: USER });
    expect(transfers.map(({ kind, args }) => [kind, ...args.map(String)])).toEqual([
      ["sol", String(USER), shortAddress, "100000000"],
    ]);
    expect(lastText()).toBe(
      [
        "✅ <b>Transaction Completed</b>",
        "",
        "Sent 0.1 SOL",
        `To: <code>${shortAddress}</code>`,
        "",
        '<a href="https://solscan.io/tx/sol-signature">🔗 View transaction</a>',
      ].join("\n"),
    );
    expect(lastMessage()?.payload.link_preview_options).toEqual({ is_disabled: true });
    expect(buttons(lastMessage())).toEqual([{ text: "← Back to Wallet", data: "main_wallet" }]);
    expect(answers().at(-1)).toBe("✅ Transaction submitted");

    await press(confirm, { userId: USER });
    expect(answers().at(-1)).toBe("❌ Transaction expired or not found");
    expect(transfers).toHaveLength(1);
  });

  test.each([
    ["SOL", "SOL", ["• <code>0.5</code>", "• <code>1.25</code>"], "0.5", "0.5 SOL"],
    [TOKEN_MINT, "USDT", ["• <code>1000</code>", "• <code>250.5</code>"], "0.5", "0.5 USDT"],
  ] as const)(
    "custom amount examples and cancel buttons match the asset %s",
    async (selection, ticker, examples, amount, label) => {
      await press(`send_amount_${selection}_CUSTOM`, { userId: USER });
      expect(lastText()).toBe(
        [
          `✏️ <b>Custom Amount - ${ticker}</b>`,
          "",
          "Reply to this message with the amount you want to send.",
          "",
          "<b>Examples:</b>",
          ...examples,
          "",
          INPUT_TIMEOUT_HINT,
        ].join("\n"),
      );
      const cancel = [
        {
          text: "❌ Cancel",
          data: `send_select_${selection === "SOL" ? "native-sol" : selection}`,
        },
      ];
      expect(buttons(lastMessage())).toEqual(cancel);
      expect(answers().at(-1)).toBe("Send the amount as a message");

      await sendText(amount, { userId: USER, replyTo: messageIdOf(lastMessage()) });
      expect(lastText()?.split("\n")[0]).toBe(`📤 <b>Send ${label}</b>`);
      expect(buttons(lastMessage())).toEqual(cancel);
      expect(transfers).toEqual([]);
    },
  );

  test("the address prompt keeps the percent label when a quick amount has surrounding spaces", async () => {
    await press("send_amount_SOL_ 50% ", { userId: USER });
    expect(lastText()?.split("\n")[0]).toBe("📤 <b>Send 50% (~2.49998 SOL)</b>");
    expect(transfers).toEqual([]);
  });

  test("a stale token button returns to the withdraw menu without offering send amounts", async () => {
    await press("cmd_withdraw", { userId: USER });
    const selector = buttons(lastMessage()).find(
      ({ data }) => data === `send_select_${TOKEN_MINT}`,
    );
    if (!selector) throw new Error("Missing the wallet token selector");

    walletTokens = [];
    await botModule.__test_clearWalletCache(BigInt(USER));
    await press(selector.data, { userId: USER, messageId: messageIdOf(lastMessage()) });
    expect(lastText()).toContain(`<b>Balance:</b> 0 ${TOKEN_MINT}`);
    expect(buttons(lastMessage())).toEqual([
      { text: "← Back", data: "cmd_withdraw" },
      { text: "← Back to Wallet", data: "main_wallet" },
    ]);
    expect(answers().at(-1)).toBe("Token selected");
  });

  test("the withdraw menu lists SOL and wallet tokens", async () => {
    await press("cmd_withdraw", { userId: USER });
    expect(lastText()).toContain("Withdraw");
    const data = buttons(lastMessage()).map((button) => button.data);
    expect(data).toContain("send_select_native-sol");
    expect(data).toContain(`send_select_${TOKEN_MINT}`);
  });

  test("selecting a token shows its balance and quick amounts", async () => {
    await press(`send_select_${TOKEN_MINT}`, { userId: USER });
    expect(lastText()).toContain("<b>Balance:</b> 2.5 USDT");
    const data = buttons(lastMessage()).map((button) => button.data);
    expect(data).toContain(`send_amount_${TOKEN_MINT}_50%`);
    expect(data).toContain(`send_amount_${TOKEN_MINT}_CUSTOM`);
    expect(answers()).toContain("Token selected");

    await press("send_select_SOL", { userId: USER });
    expect(lastText()).toContain("<b>Balance:</b> 5 SOL");
  });

  test("a percentage of SOL leads to address entry and a confirmed transfer", async () => {
    await press("send_amount_SOL_50%", { userId: USER });
    expect(lastText()).toContain("Send 50% (~");
    expect(lastText()).toContain("Enter destination address");

    await replyToPrompt(recipient);
    expect(lastText()).toContain("Send Confirmation");
    expect(lastText()).toContain(recipient);

    await press(confirmButton("confirm_send_"), { userId: USER });
    const sol = transfers.find((entry) => entry.kind === "sol")!;
    expect(sol.args[0]).toBe(BigInt(USER));
    expect(String(sol.args[1])).toBe(recipient);
    expect(Number(sol.args[2])).toBeGreaterThan(2 * LAMPORTS);
    expect(transfers.map(({ kind }) => kind)).toEqual(["sol"]);
    expect(lastText()).toContain("Transaction Completed");
    expect(answers()).toContain("✅ Transaction submitted");
  });

  test("MAX SOL withdraws the whole balance", async () => {
    await press("send_amount_SOL_MAX", { userId: USER });
    expect(lastText()).toContain("Send MAX (~4.99996 SOL)");
    await replyToPrompt(recipient);
    await press(confirmButton("confirm_send_"), { userId: USER });
    expect(transfers[0]!.kind).toBe("withdrawAll");
    expect(lastText()).toContain("Sent 4 SOL");
  });

  test("MAX SOL that cannot cover fees reports a friendly error", async () => {
    stub(wallet, "withdrawAllSol", async () => {
      throw new Error(
        "Not enough SOL to cover the transaction fee. Leave a small amount for fees and try again.",
      );
    });
    await press("send_amount_SOL_MAX", { userId: USER });
    await replyToPrompt(recipient);
    await press(confirmButton("confirm_send_"), { userId: USER });
    expect(lastText()).toContain("💰 Not enough SOL for fees");
    expect(transfers).toEqual([]);
    expect(answers()).toContain("❌ Send failed");
  });

  test("custom SOL amounts are checked against the fee buffer", async () => {
    await press("send_amount_SOL_CUSTOM", { userId: USER });
    expect(lastText()).toContain("Custom Amount - SOL");
    expect(answers()).toContain("Send the amount as a message");

    await replyToPrompt("1.5");
    expect(lastText()).toContain("Send 1.5 SOL");
    await replyToPrompt(recipient);
    stub(wallet, "getBalance", async () => LAMPORTS);
    await press(confirmButton("confirm_send_"), { userId: USER });
    expect(transfers.filter((entry) => entry.kind === "sol")).toHaveLength(0);
    expect(answers()).toContain("❌ Send failed");
  });

  test("token sends show transfer warnings and send raw token units", async () => {
    stub(wallet, "reviewTokenTransfer", async () => ({
      decimals: 6,
      warnings: ["This token charges a fee <1%>", "The recipient gets less"],
    }));
    await press(`send_amount_${TOKEN_MINT}_CUSTOM`, { userId: USER });
    expect(lastText()).toContain("Custom Amount - USDT");
    await replyToPrompt("1.25");
    await replyToPrompt(recipient);
    expect(lastText()).toContain(
      `<b>To:</b> <code>${recipient}</code>\n\n⚠️ This token charges a fee &lt;1%&gt;\n⚠️ The recipient gets less\n\n⚠️ <b>Please confirm this transaction</b>`,
    );
    await press(confirmButton("confirm_send_"), { userId: USER });
    const token = transfers.find((entry) => entry.kind === "token")!;
    expect(token.args[2]).toBe(1_250_000);
    expect(token.args[3]).toBe(TOKEN_MINT);
    expect(lastText()).toContain("Sent 1.25 ");
    expect(lastText()).toContain("Transaction Completed");
  });

  test("blocked tokens cannot be sent", async () => {
    stub(wallet, "reviewTokenTransfer", async () => ({
      decimals: 6,
      warnings: [],
      blockedReason: "Token is frozen",
    }));
    await press(`send_amount_${TOKEN_MINT}_50%`, { userId: USER });
    await replyToPrompt(recipient);
    expect(lastText()).toContain("Error processing input");
  });

  test("a quick percentage of a token sends that share of its balance", async () => {
    await press(`send_amount_${TOKEN_MINT}_50%`, { userId: USER });
    await replyToPrompt(recipient);
    await press(confirmButton("confirm_send_"), { userId: USER });
    expect(transfers.find((entry) => entry.kind === "token")?.args[2]).toBe(1_250_000);
  });

  test("a typed percentage of a token sends that share of its balance", async () => {
    await press(`send_amount_${TOKEN_MINT}_CUSTOM`, { userId: USER });
    await replyToPrompt("50%");
    await replyToPrompt(recipient);
    await press(confirmButton("confirm_send_"), { userId: USER });
    expect(transfers.find((entry) => entry.kind === "token")?.args[2]).toBe(1_250_000);
  });

  test("MAX token sends use the full balance", async () => {
    await press(`send_amount_${TOKEN_MINT}_MAX`, { userId: USER });
    expect(lastText()).toContain("Send MAX (~2.5 USDT)");
    await replyToPrompt(recipient);
    await press(confirmButton("confirm_send_"), { userId: USER });
    expect(transfers.find((entry) => entry.kind === "token")!.args[2]).toBe(2_500_000);
  });

  test("token sends larger than the balance fail", async () => {
    await press(`send_amount_${TOKEN_MINT}_CUSTOM`, { userId: USER });
    await replyToPrompt("1");
    await replyToPrompt(recipient);
    seedWallet({ tokenBalance: 10 });
    await press(confirmButton("confirm_send_"), { userId: USER });
    expect(transfers.filter((entry) => entry.kind === "token")).toHaveLength(0);
    expect(answers()).toContain("❌ Send failed");
  });

  test("invalid addresses are refused and the prompt takes the next reply", async () => {
    await press("send_amount_SOL_25%", { userId: USER });
    for (const invalid of ["short", "1".repeat(51), "0".repeat(44)]) {
      await replyToPrompt(invalid);
      expect(lastText()).toBe(
        "❌ Invalid wallet address format\n\nReply to the prompt with a Solana wallet address.",
      );
    }

    await replyToPrompt(recipient);
    expect(lastText()).toContain("Send Confirmation");
  });

  test("an invalid custom send amount is refused and the prompt takes the next reply", async () => {
    await press("send_amount_SOL_CUSTOM", { userId: USER });
    for (const [invalid, reason] of [
      ["abc", "Invalid amount format"],
      ["150%", "Invalid percentage format"],
      ["0", "Amount must be greater than zero"],
    ] as const) {
      await replyToPrompt(invalid);
      expect(lastText()).toBe(
        `❌ ${reason}\n\nReply to the prompt with an amount such as 0.5, 25% or max.`,
      );
    }

    await replyToPrompt("0.5");
    expect(lastText()).toContain("Enter destination address");
  });

  test("a custom SOL amount the balance refuses gives the send wording", async () => {
    await press("send_amount_SOL_CUSTOM", { userId: USER });
    await replyToPrompt("5");
    expect(lastText()).toBe(
      "❌ Insufficient SOL balance to send this amount and pay fees\n\nReply to the prompt with an amount such as 0.5, 25% or max.",
    );

    seedWallet({ solBalance: 1_000 });
    stub(wallet, "getBalance", async () => 1_000);
    await replyToPrompt("10%");
    expect(lastText()).toMatch(
      /^❌ Not enough SOL to send this amount and pay fees \(keep ~[\d.]+ SOL for fees\)\n\n/,
    );
    expect(lastText()).not.toContain("purchase");
  });

  test("a bug in the custom send amount step ends the prompt with the generic error", async () => {
    await press("send_amount_SOL_CUSTOM", { userId: USER });
    stub(wallet, "formatSolBalance", () => {
      throw new TypeError("format bug");
    });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      await replyToPrompt("max");

      expect(lastText()).toContain("Error processing input");
      expect(errors).toHaveBeenCalledWith(
        "Error handling user input:",
        expect.objectContaining({ message: "format bug" }),
      );
    } finally {
      errors.mockRestore();
    }
    expect(__test_listInputSessions()).toHaveLength(0);
  });

  test.each([
    ["SOL", "SOL", "4.99996"],
    [TOKEN_MINT, "USDT", "2.5"],
  ])(
    "a custom max of %s shows the formatted balance it sends",
    async (selection, ticker, expected) => {
      await press(`send_amount_${selection}_CUSTOM`, { userId: USER });
      await replyToPrompt("max");
      expect(lastText()).toContain(`Send MAX (~${expected} ${ticker})`);
    },
  );

  test("prompts are locked to the user who opened them", async () => {
    await press("send_amount_SOL_25%", { userId: USER });
    await replyToPrompt(recipient, OTHER_USER);
    expect(lastText()).toContain("This prompt is no longer active for you");
  });

  test("confirmations expire and belong to their creator", async () => {
    await press("confirm_send_missing", { userId: USER });
    expect(answers()).toContain("❌ Transaction expired or not found");

    await press("send_amount_SOL_25%", { userId: USER });
    await replyToPrompt(recipient);
    const confirm = confirmButton("confirm_send_");
    await press(confirm, { userId: OTHER_USER, chatId: USER });
    expect(answers()).toContain("❌ Unauthorized transaction");
  });

  test.each([
    ["UNKNOWN_50%", "Token UNKNOWN not found in wallet"],
    ["SOL", "Invalid amount selection"],
    ["_50%", "Invalid amount selection"],
    ["SOL_0._5", "Invalid amount format"],
  ])("rejects send selection %s without opening a prompt", async (data, reason) => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      await press(`send_amount_${data}`, { userId: USER });
      expect(answers()).toEqual(["❌ Error processing amount"]);
      expect(messageCalls()).toEqual([]);
      expect(__test_listInputSessions()).toEqual([]);
      expect(errors.mock.calls).toContainEqual([
        "Error in send amount selection:",
        expect.objectContaining({ message: reason }),
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  test("an old ticker button still selects the token's mint", async () => {
    await press("send_select_USDT", { userId: USER });
    expect(lastText()).toContain("<b>Balance:</b> 2.5 USDT");
    const max = buttons(lastMessage()).find(({ text }) => text === "MAX");
    expect(max?.data).toBe(`send_amount_${TOKEN_MINT}_MAX`);
    await press(max?.data ?? "", { userId: USER });
    await replyToPrompt(recipient);
    await press(confirmButton("confirm_send_"), { userId: USER });
    expect(transfers.find(({ kind }) => kind === "token")?.args.slice(2)).toEqual([
      2_500_000,
      TOKEN_MINT,
      undefined,
      { expectedDecimals: 6 },
    ]);
  });
});

describe("wrap and unwrap flows", () => {
  test("a custom wrap reply uses current balances and keeps its prompt active", async () => {
    seedWallet({ wsol: 2 * LAMPORTS });
    await press("wrap_custom", { userId: USER });
    expect(lastText()).toBe(
      [
        "✏️ <b>Custom Wrap Amount</b>",
        "",
        "Reply to this message with the amount of SOL you want to wrap.",
        "",
        "<b>Examples:</b>",
        "• <code>0.5</code>",
        "• <code>1.25</code>",
        "",
        INPUT_TIMEOUT_HINT,
      ].join("\n"),
    );
    expect(buttons(lastMessage())).toEqual([{ text: "❌ Cancel", data: "cmd_wrap" }]);
    expect(answers().at(-1)).toBe("Send the amount as a message");

    await sendText("0.25", { userId: USER, replyTo: messageIdOf(lastMessage()) });
    expect(lastText()).toBe(
      [
        "✅ <b>Wrap Confirmation</b>",
        "",
        "<b>Amount:</b> 0.25 SOL → WSOL",
        "<b>Available SOL:</b> 5",
        "<b>Current WSOL:</b> 2",
        "",
        "⚠️ <b>Please confirm this transaction</b>",
        "This will convert 0.25 SOL to 0.25 WSOL.",
      ].join("\n"),
    );
    expect(buttons(lastMessage())).toEqual([
      { text: "✅ Confirm Wrap", data: expect.stringMatching(/^confirm_wrap_tx_/) },
      { text: "❌ Cancel", data: "cmd_wrap" },
    ]);
    expect(__test_listInputSessions()).toHaveLength(1);

    await sendText("1.25", { userId: USER, replyTo: messageIdOf(lastMessage()) });
    expect(confirmButton("confirm_wrap_")).toMatch(/^confirm_wrap_tx_/);
    expect(lastText()).toContain("<b>Amount:</b> 1.25 SOL → WSOL");
    expect(transfers).toEqual([]);
  });

  test("the wrap menu prevents a quick amount when SOL is below the minimum", async () => {
    stub(wallet, "getBalance", async () => 9_999);
    await press("cmd_wrap", { userId: USER });
    expect(lastText()).toBe(
      [
        "🔧 <b>Wrap SOL</b>",
        "",
        "<b>Native SOL:</b> 0.000009999",
        "<b>WSOL:</b> 0",
        "",
        "Convert native SOL to WSOL tokens for DeFi operations.",
        "",
        "<b>Quick Wrap Amounts:</b>",
      ].join("\n"),
    );
    expect(buttons(lastMessage())).toEqual([
      { text: "❌ Insufficient SOL balance", data: "noop" },
      { text: "← Back to Settings", data: "wallet_settings" },
    ]);
    expect(answers()).toEqual(["🔧 Select wrap amount"]);
  });

  test.each([
    [
      3 * LAMPORTS,
      "3",
      "Unwrap closes the WSOL account and returns all its SOL, including the rent reserve.\nThe balance shown can change before the transaction completes.",
      "✅ Unwrap All WSOL",
      expect.stringMatching(/^confirm_unwrap_tx_/),
    ],
    [0, "0", "You currently have no WSOL to unwrap.", "❌ No WSOL to unwrap", "noop"],
  ] as const)(
    "unwrap shows the correct navigation for a %d-lamport balance",
    async (balance, display, instructions, label, data) => {
      seedWallet({ wsol: balance });
      await press("cmd_unwrap", { userId: USER });
      expect(lastText()).toBe(
        `🧼 <b>Unwrap WSOL</b>\n\n<b>Native SOL:</b> 5\n<b>WSOL:</b> ${display}\n\n${instructions}`,
      );
      expect(buttons(lastMessage())).toEqual([
        { text: label, data },
        { text: "← Back to Settings", data: "wallet_settings" },
      ]);
    },
  );

  test("the wrap menu shows native SOL and WSOL balances", async () => {
    stub(wallet, "getTokenBalance", async () => 2 * LAMPORTS);
    await press("cmd_wrap", { userId: USER });
    expect(lastText()).toContain("<b>Native SOL:</b> 5");
    expect(lastText()).toContain("<b>WSOL:</b> 2");
    expect(buttons(lastMessage())).toEqual([
      { text: "25%", data: "wrap_amount_25%" },
      { text: "50%", data: "wrap_amount_50%" },
      { text: "75%", data: "wrap_amount_75%" },
      { text: "MAX", data: "wrap_amount_MAX" },
      { text: "✏️ Custom Amount", data: "wrap_custom" },
      { text: "← Back to Settings", data: "wallet_settings" },
    ]);
  });

  test.each([
    ["25%", "25%"],
    ["75%", "75%"],
    ["MAX", "MAX"],
    ["1.25", null],
  ] as const)("shows the correct selection label for wrap amount %s", async (choice, label) => {
    await press(`wrap_amount_${choice}`, { userId: USER });

    expect(lastText()).toContain("Wrap Confirmation");
    if (label) {
      expect(lastText()).toContain(`<b>Selection:</b> ${label} of available SOL`);
    } else {
      expect(lastText()).not.toContain("<b>Selection:</b>");
      expect(confirmButton("confirm_wrap_")).toMatch(/^confirm_wrap_tx_/);
      expect(lastText()).toContain("<b>Amount:</b> 1.25 SOL → WSOL");
    }
    expect(transfers).toEqual([]);
  });

  test("wrap amount selection handles whitespace without opening an invalid prompt", async () => {
    await press("wrap_amount_  ", { userId: USER });
    expect(answers()).toEqual(["❌ Amount cannot be empty"]);
    expect(messageCalls()).toEqual([]);

    await press("wrap_amount_ 25% ", { userId: USER });
    expect(lastText()).toContain("<b>Selection:</b> 25% of available SOL");
    expect(confirmButton("confirm_wrap_")).toMatch(/^confirm_wrap_tx_/);
    expect(lastText()).toContain("<b>Amount:</b> 1.24999 SOL → WSOL");
    expect(transfers).toEqual([]);
  });

  test("quick wrap amounts ask for confirmation and then wrap", async () => {
    await press("wrap_amount_50%", { userId: USER });
    expect(lastText()).toContain("Wrap Confirmation");
    expect(lastText()).toContain(
      "<b>Selection:</b> 50% of available SOL\n\n⚠️ <b>Please confirm this transaction</b>",
    );
    expect(answers().at(-1)).toBe("Wrap 2.49998 SOL");

    const wraps: unknown[][] = [];
    stub(wallet, "wrapSol", async (...args: unknown[]) => {
      wraps.push(args);
      return "wrap-signature";
    });
    await press(confirmButton("confirm_wrap_"), { userId: USER });
    expect(wraps).toEqual([[BigInt(USER), 2_499_980_000]]);
    expect(transfers).toEqual([]);
    expect(texts()).toContain(
      "⏳ <b>Wrapping…</b>\n\nWrapping 2.49998 SOL to WSOL...\n\n<i>This usually takes a few seconds.</i>",
    );
    expect(lastText()).toBe(
      '✅ <b>Wrap Completed</b>\n\nWrapped 2.49998 SOL to WSOL\n\n<a href="https://solscan.io/tx/wrap-signature">🔗 View transaction</a>',
    );
    expect(lastMessage()?.payload.link_preview_options).toEqual({ is_disabled: true });
    expect(buttons(lastMessage())).toEqual([{ text: "← Back to Wallet", data: "main_wallet" }]);
    expect(answers().at(-1)).toBe("✅ Wrapped SOL to WSOL");
  });

  test("a low SOL balance logs the fee reserve without exposing the log in the callback", async () => {
    seedWallet({ solBalance: 1_000 });
    stub(wallet, "getBalance", async () => 1_000);
    await checkErrorLog(
      () => press("wrap_amount_25%", { userId: USER }),
      "Error in wrap amount selection:",
      expect.objectContaining({ message: expect.stringContaining("keep ~0.00004 SOL for fees") }),
    );
    expect(answers()).toEqual(["❌ Error processing wrap amount"]);
    expect(transfers).toEqual([]);
  });

  test("wrapping more than the balance allows is refused", async () => {
    await openWrap();
    stub(wallet, "getBalance", async () => 1_000);
    await tapConversion("wrap");
    expect(lastText()).toBe(
      `❌ <b>Wrap Failed</b>\n\nNot enough SOL to wrap 1.\nKeep at least ${MIN_SOL_FOR_TX} SOL for fees and try again.`,
    );
    expect(buttons(lastMessage())).toEqual([{ text: "← Back to Wallet", data: "main_wallet" }]);
    expect(answers().at(-1)).toBe("❌ Not enough SOL");
  });

  test.each([
    ["a trailing unit", "100lamports"],
    ["a fractional value", "100.1"],
    ["an exponent", "1e4"],
    ["an unsafe integer", "9007199254740993"],
    ["a negative value", "-1"],
    ["zero", "0"],
    ["a repeated prefix", "confirm_wrap_100"],
  ])("rejects an old wrap payload with %s without moving funds", async (_label, amount) => {
    const wraps: unknown[][] = [];
    stub(wallet, "wrapSol", async (...args: unknown[]) => {
      wraps.push(args);
      return "fake-wrap";
    });
    await press(`confirm_wrap_${amount}`, { userId: USER });
    expect(wraps).toEqual([]);
    expect(answers().at(-1)).toBe("❌ Transaction expired or not found");
    expect(messageCalls()).toEqual([]);
  });

  test("wrap failures and invalid amounts show an error", async () => {
    stub(wallet, "wrapSol", async () => {
      throw new Error("rpc down");
    });
    await openWrap();
    await checkErrorLog(
      () => tapConversion("wrap"),
      "Error in wrap confirmation:",
      expect.objectContaining({ message: "rpc down" }),
    );
    expect(lastText()).toBe(
      "❌ Something went wrong\nThat didn't go through. Try again in a moment, or ask an admin if it keeps happening.",
    );
    expect(buttons(lastMessage())).toEqual([{ text: "← Back to Wallet", data: "main_wallet" }]);
    // Seen on a real chain: the error message came with a "submitted" toast.
    expect(answers().at(-1)).toBe("❌ Wrap failed");

    await press("confirm_wrap_abc", { userId: USER });
    expect(answers().at(-1)).toBe("❌ Transaction expired or not found");

    await press("wrap_amount_0", { userId: USER });
    expect(answers().at(-1)).toBe("❌ Error processing wrap amount");
  });

  test("custom wrap amounts are entered as a reply", async () => {
    await press("wrap_custom", { userId: USER });
    expect(lastText()).toContain("Custom Wrap Amount");
    expect(lastText()).toContain("• <code>0.5</code>\n• <code>1.25</code>");
    await replyToPrompt("0.25");
    expect(lastText()).toContain("Wrap Confirmation");
    expect(lastText()).toContain("0.25");

    await press("wrap_custom", { userId: USER });
    for (const [invalid, reason] of [
      ["nope", "Invalid amount format"],
      ["50%", "Invalid amount format"],
      ["1e2", "Invalid amount format"],
      ["-1", "Invalid amount format"],
      ["0.0000000001", "This token supports 9 decimal places"],
    ] as const) {
      await replyToPrompt(invalid);
      expect(lastText()).toBe(
        `❌ ${reason}\n\nReply to the prompt with a SOL amount such as 0.5 or 1.25.`,
      );
    }

    await replyToPrompt("0.5");
    expect(lastText()).toContain("Wrap Confirmation");
  });

  test("the unwrap menu reflects the WSOL balance", async () => {
    seedWallet({ wsol: 3 * LAMPORTS });
    await press("cmd_unwrap", { userId: USER });
    expect(lastText()).toContain("Unwrap closes the WSOL account");
    expect(answers()).toContain("🧼 Ready to unwrap WSOL");

    seedWallet({ wsol: 0 });
    await press("cmd_unwrap", { userId: USER });
    expect(lastText()).toContain("You currently have no WSOL to unwrap.");
    expect(answers()).toContain("ℹ️ No WSOL balance found");
  });

  test("unwrapping reports success, empty accounts and failures", async () => {
    stub(wallet, "unwrapSol", async () => ({ signature: "unwrap-sig", amountLamports: LAMPORTS }));
    await openUnwrap();
    await tapConversion("unwrap");
    expect(texts()).toContain(
      "⏳ <b>Unwrapping…</b>\n\nClosing the WSOL account and returning its SOL.\n\n<i>This usually takes a few seconds.</i>",
    );
    expect(transfers).toEqual([]);
    expect(lastText()).toBe(
      '✅ <b>Unwrap Completed</b>\n\nWSOL account closed. Its SOL and rent reserve were returned to your wallet.\n\n<a href="https://solscan.io/tx/unwrap-sig">🔗 View transaction</a>',
    );
    expect(lastMessage()?.payload.link_preview_options).toEqual({ is_disabled: true });
    expect(buttons(lastMessage())).toEqual([{ text: "← Back to Wallet", data: "main_wallet" }]);
    expect(answers().at(-1)).toBe("✅ Unwrapped WSOL to SOL");

    stub(wallet, "unwrapSol", async () => {
      throw new Error("No WSOL account found");
    });
    await openUnwrap();
    await tapConversion("unwrap");
    expect(lastText()).toBe("❌ <b>Unwrap Failed</b>\n\nYour WSOL account is already empty.");
    expect(buttons(lastMessage())).toEqual([{ text: "← Back to Wallet", data: "main_wallet" }]);
    expect(answers().at(-1)).toBe("ℹ️ No WSOL to unwrap");

    stub(wallet, "unwrapSol", async () => {
      throw new Error("rpc down");
    });
    await openUnwrap();
    await checkErrorLog(
      () => tapConversion("unwrap"),
      "Error in unwrap confirmation:",
      expect.objectContaining({ message: "rpc down" }),
    );
    expect(answers().at(-1)).toBe("❌ Unwrap failed");
    expect(lastText()).toBe(
      "❌ Something went wrong\nThat didn't go through. Try again in a moment, or ask an admin if it keeps happening.",
    );
    expect(buttons(lastMessage())).toEqual([{ text: "← Back to Wallet", data: "main_wallet" }]);
    expect(transfers).toEqual([]);
  });

  // Review of PR #465: a confirmation timeout said "❌ Wrap failed", and a send whose result was
  // unknown also said "That didn't go through", but both transactions may still land.
  test.each([
    [
      "a confirmation timeout",
      "confirm",
      "Transaction confirmation timeout after 45000ms. Transaction may still succeed - check signature SIG-SLOW",
    ],
    [
      "a send with an unknown result",
      "send",
      "Transaction submission outcome is unknown for SIG-SLOW",
    ],
  ] as const)("wrap and unwrap say %s may still go through", async (_label, _stage, message) => {
    const unknown = () => new TransactionOutcomeUnknownError("SIG-SLOW", message);
    stub(wallet, "wrapSol", async () => {
      throw unknown();
    });
    stub(wallet, "unwrapSol", async () => {
      throw unknown();
    });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const [kind, toast] of [
        ["wrap", "⏳ Wrap still confirming. It may still go through."],
        ["unwrap", "⏳ Unwrap still confirming. It may still go through."],
      ] as const) {
        await (kind === "wrap" ? openWrap() : openUnwrap());
        await tapConversion(kind);
        expect(answers().at(-1)).toBe(toast);
        expect(lastText()).toBe(
          "⏳ Still confirming\nThe network is slow, so this may still go through.\n" +
            "Signature: SIG-SLOW\nCheck it on Solscan before you retry.",
        );
      }
    } finally {
      errors.mockRestore();
    }
  });
});

describe("send confirmation edge cases", () => {
  let txCounter = 0;
  const pending = (fields: Partial<PendingSendTransaction>) => {
    const txId = `edge-${++txCounter}`;
    bindWalletSendApproval(USER, 77, txId, {
      userId: String(USER),
      address: recipient,
      token: "native-sol",
      amount: "0.5",
      ...fields,
    });
    return `confirm_send_${txId}`;
  };

  test("a normal SOL send uses a fresh balance and accepts the exact amount plus fees", async () => {
    const amount = LAMPORTS / 2;
    const reserve = botModule.__test_getSolFeeBufferLamports();
    const getBalance = spyOn(wallet, "getBalance").mockResolvedValue(amount + reserve - 1);
    try {
      await press(pending({ token: "native-sol", amount: "0.5" }), { userId: USER });
      expect(transfers).toEqual([]);
      expect(lastText()).toContain("💰 Not enough SOL for fees");
      expect(answers().at(-1)).toBe("❌ Send failed");

      getBalance.mockResolvedValue(amount + reserve);
      await press(pending({ token: "native-sol", amount: "0.5" }), { userId: USER });
      expect(getBalance.mock.calls).toEqual([
        [BigInt(USER), { forceFresh: true, allowStaleOnError: true }],
        [BigInt(USER), { forceFresh: true, allowStaleOnError: true }],
      ]);
      expect(transfers.find(({ kind }) => kind === "sol")?.args[2]).toBe(amount);
      expect(answers().at(-1)).toBe("✅ Transaction submitted");
    } finally {
      getBalance.mockRestore();
    }
  });

  test("an exact token balance is spendable and a lower balance does not ask for more SOL", async () => {
    seedWallet({ tokenBalance: 1_249_999 });
    const approval = { token: TOKEN_MINT, amount: "1.25", rawAmount: 1_250_000, tokenDecimals: 6 };
    await press(pending(approval), { userId: USER });
    expect(transfers).toEqual([]);
    expect(lastText()).toBe(
      "💰 Not enough tokens\nCheck your balance with /balance and top up before trying again.",
    );
    expect(answers().at(-1)).toBe("❌ Send failed");

    seedWallet({ tokenBalance: 1_250_000 });
    await press(pending(approval), { userId: USER });
    expect(transfers.find(({ kind }) => kind === "token")?.args[2]).toBe(1_250_000);
    expect(answers().at(-1)).toBe("✅ Transaction submitted");
  });

  test.each(["submit", "confirm"] as const)(
    "an unknown send outcome during %s does not say it failed",
    async (stage) => {
      const unknown = new TransactionOutcomeUnknownError(
        "SIG-SLOW",
        "Transaction submission outcome is unknown for SIG-SLOW",
      );
      stub(wallet, "transferSol", async (...args: unknown[]) => {
        if (stage === "confirm") transfers.push({ kind: "sol", args });
        throw unknown;
      });
      const callback = pending({ token: "SOL", amount: "0.5" });

      await press(callback, { userId: USER });
      expect(lastText()).toBe(
        "⏳ Still confirming\nThe network is slow, so this may still go through.\n" +
          "Signature: SIG-SLOW\nCheck it on Solscan before you retry.",
      );
      expect(lastCall("answerCallbackQuery")?.payload.text).toBe(
        "⏳ Send still confirming. It may still go through.",
      );

      await press(callback, { userId: USER });
      expect(answers().at(-1)).toBe("❌ Transaction expired or not found");
      expect(transfers.map(({ kind }) => kind)).toEqual(stage === "submit" ? [] : ["sol"]);
    },
  );

  test("summarises a stored amount when no display label was saved", async () => {
    await press(pending({ token: "SOL", amount: "0.5" }), { userId: USER });
    expect(texts()).toContain(
      "⏳ <b>Sending…</b>\n\nSending 0.5 SOL...\n\n<i>This usually takes a few seconds.</i>",
    );
    expect(transfers.find((entry) => entry.kind === "sol")?.args[2]).toBe(LAMPORTS / 2);

    await press(
      pending({ token: TOKEN_MINT, amount: "max", rawAmount: 2_500_000, tokenDecimals: 6 }),
      { userId: USER },
    );
    expect(texts().some((text) => text.includes(`Sending MAX ${TOKEN_MINT}...`))).toBe(true);
    expect(transfers.find((entry) => entry.kind === "token")?.args[2]).toBe(2_500_000);
  });

  test.each([
    ["no recipient", { token: "SOL", amount: "0.1", address: "" }, "Invalid recipient address"],
    ["no token", { token: "", amount: "1" }, "Token not specified in transaction"],
    [
      "no reviewed raw amount",
      { token: TOKEN_MINT, amount: "1", tokenDecimals: 6 },
      "The token transfer amount was not reviewed.",
    ],
    [
      "no reviewed decimals",
      { token: TOKEN_MINT, amount: "1", rawAmount: 1_000_000 },
      "The token transfer amount was not reviewed.",
    ],
    [
      "a token missing from the wallet",
      { token: "NOPE", amount: "1" },
      "Token NOPE not found in wallet",
    ],
  ])("fails a send with %s without moving funds", async (_label, fields, reason) => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      await press(pending(fields), { userId: USER });
      expect(answers().at(-1)).toBe("❌ Send failed");
      expect(transfers).toEqual([]);
      expect(errors.mock.calls).toContainEqual([
        "Transaction failed:",
        expect.objectContaining({ message: reason }),
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  test("fails a MAX token send when the balance is empty", async () => {
    seedWallet({ tokenBalance: 0 });

    await press(
      pending({ token: TOKEN_MINT, amount: "max", rawAmount: 2_500_000, tokenDecimals: 6 }),
      { userId: USER },
    );

    expect(answers().at(-1)).toBe("❌ Send failed");
    expect(lastText()).toContain("Not enough tokens");
    expect(transfers).toEqual([]);
  });

  test("fails a send for a wallet token without a mint", async () => {
    walletTokens = [{ mint: "", ticker: "GHOST", balance: 10, decimals: 0, rawBalance: "10" }];
    botModule.__test_clearWalletCache(BigInt(USER));
    botModule.__test_setWalletCache(BigInt(USER), {
      solBalance: LAMPORTS,
      tokenBalances: walletTokens,
    });

    await press(pending({ token: "GHOST", amount: "1" }), { userId: USER });

    expect(answers().at(-1)).toBe("❌ Send failed");
    expect(transfers).toEqual([]);
  });

  test("the address prompt still works when the wallet address cannot be derived", async () => {
    stub(wallet, "getKeyPair", async () => {
      throw new Error("derivation failed");
    });

    await press("send_amount_SOL_25%", { userId: USER });

    expect(lastText()).toContain("Enter destination address");
    expect(lastText()).not.toContain("<b>Example:</b>");
  });
});

describe("wallet transaction callback routing", () => {
  test.each([
    "other_confirm_wrap_1000",
    "other_confirm_unwrap_tx_1000",
    "other_confirm_send_test",
    "other_cancel_send_test",
  ])("%s does not enter a wallet confirmation handler", async (data) => {
    await press(data, { userId: USER });
    expect(messageCalls()).toEqual([]);
    expect(answers()).toEqual(["Game not found or has expired."]);
    expect(transfers).toEqual([]);
  });
});

describe("wallet transaction callbacks without a Telegram identity", () => {
  test("token selection logs which action could not resolve the sender", async () => {
    await checkErrorLog(
      () => press(`send_select_${TOKEN_MINT}`, { userId: 0, chatId: 5 }),
      "Error in send token selection:",
      expect.objectContaining({ message: "Missing Telegram user id for send token selection" }),
    );
    expect(answers()).toEqual(["❌ Error processing selection"]);
    expect(messageCalls()).toEqual([]);
  });

  test.each(["wrap_custom", "send_amount_SOL_CUSTOM"])(
    "%s does not open a prompt with no sender",
    async (data) => {
      await press(data, { userId: 0, chatId: 5, chatType: "private" });
      expect(messageCalls()).toEqual([]);
      expect(answers()).toEqual([]);
      expect(__test_listInputSessions()).toEqual([]);
    },
  );

  test.each([
    ["cmd_unwrap", "unwrap menu"],
    ["wrap_amount_50%", "wrap amount selection"],
    ["unwrap_confirm", "unwrap confirmation"],
    [`confirm_wrap_${LAMPORTS}`, "wrap confirmation"],
  ])("%s reports a missing sender and names the operation in the log", async (data, operation) => {
    const wraps: unknown[] = [];
    stub(wallet, "wrapSol", async (...args: unknown[]) => {
      wraps.push(args);
      return "sig";
    });
    stub(wallet, "unwrapSol", async (...args: unknown[]) => {
      wraps.push(args);
      return { signature: "sig", amountLamports: 1 };
    });

    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      await press(data, { userId: 0, chatId: 5, chatType: "private" });
      expect(answers()).toEqual(["❌ Unable to resolve Telegram identity"]);
      expect(texts()).toEqual([MISSING_TELEGRAM_ID_MESSAGE]);
      expect(wraps).toEqual([]);
      expect(warnings.mock.calls).toContainEqual([`Missing Telegram ID for ${operation}`]);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      warnings.mockRestore();
    }
  });
});

describe("custom wrap input edge cases", () => {
  test("a zero amount is rejected", async () => {
    await press("wrap_custom", { userId: USER });
    await replyToPrompt("0");
    expect(lastText()).toBe(
      "❌ Amount must be greater than zero\n\nReply to the prompt with a SOL amount such as 0.5 or 1.25.",
    );
  });

  test("a bug in the custom wrap amount step ends the prompt with the generic error", async () => {
    await press("wrap_custom", { userId: USER });
    const parse = spyOn(amountModule, "parseDecimalAmount").mockImplementation(() => {
      throw new TypeError("parse bug");
    });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      await replyToPrompt("0.25");

      expect(lastText()).toContain("Error processing input");
      expect(errors).toHaveBeenCalledWith(
        "Error handling user input:",
        expect.objectContaining({ message: "parse bug" }),
      );
    } finally {
      parse.mockRestore();
      errors.mockRestore();
    }
    expect(__test_listInputSessions()).toHaveLength(0);
  });

  test("the confirmation is still shown when balances cannot be loaded", async () => {
    await press("wrap_custom", { userId: USER });
    botModule.__test_clearWalletCache(BigInt(USER));
    stub(wallet, "getAllWalletTokenBalances", async () => {
      throw new Error("rpc down");
    });
    stub(wallet, "getBalance", async () => {
      throw new Error("rpc down");
    });

    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await replyToPrompt("0.25");
      expect(warnings.mock.calls).toContainEqual([
        "Failed to load wallet balances for wrap confirmation:",
        expect.any(Error),
      ]);
    } finally {
      warnings.mockRestore();
    }
    expect(lastText()).toContain(
      "<b>Amount:</b> 0.25 SOL → WSOL\n<b>Available SOL:</b> 0\n<b>Current WSOL:</b> 0",
    );
    expect(confirmButton("confirm_wrap_")).toMatch(/^confirm_wrap_tx_/);
  });
});

describe("input handlers guard their sessions", () => {
  const ctxFor = (userId?: number) =>
    ({
      from: userId === undefined ? undefined : { id: userId },
      chat: { id: USER, type: "private" },
      message: { message_id: 5 },
      api: bot.api,
      reply: (text: string, options?: unknown) => bot.api.sendMessage(USER, text, options),
    }) as any;

  test("cannot create a send confirmation after the selected token is gone", async () => {
    const currentWallet = { solBalance: 5 * LAMPORTS, tokenBalances: [] };
    botModule.__test_setWalletCache(BigInt(USER), currentWallet);

    await expect(
      botModule.__test_handleAddressInput(
        ctxFor(USER),
        { initiatorId: String(USER), token: "GONE", amount: "1" },
        recipient,
      ),
    ).rejects.toThrow("Token GONE not found in wallet");
    expect(lastText()).toBeUndefined();
  });

  test("reject input from someone other than the prompt's owner", async () => {
    await expect(
      botModule.__test_handleAddressInput(
        ctxFor(OTHER_USER),
        { initiatorId: String(USER) },
        recipient,
      ),
    ).rejects.toThrow("Input prompt locked to a different user");
  });

  test("reject input when the sender is unknown", async () => {
    await expect(
      botModule.__test_handleWrapAmountInput(ctxFor(), { initiatorId: String(USER) }, "1"),
    ).rejects.toThrow("Unable to resolve user for prompt session");
  });

  test("reject a custom amount for a token that left the wallet", async () => {
    await expect(
      botModule.__test_handleCustomAmountInput(
        ctxFor(USER),
        { initiatorId: String(USER), token: "GONE" },
        "1",
      ),
    ).rejects.toThrow("Token GONE not found in wallet");
  });

  test.each([
    ["max", "MAX SOL", false],
    ["0.125", "0.125 SOL", true],
  ] as const)(
    "a legacy %s send confirmation edits the message saved in the prompt",
    async (amount, amountLabel, hasSavedChatId) => {
      const storedChatId = USER;
      await botModule.__test_handleAddressInput(
        ctxFor(USER),
        {
          initiatorId: "",
          token: "SOL",
          amount,
          chatId: hasSavedChatId ? storedChatId : undefined,
          messageId: 42,
        },
        recipient,
      );
      const edits = callsTo("editMessageCaption");
      expect(edits).toHaveLength(1);
      expect(edits[0]?.payload).toMatchObject({
        chat_id: storedChatId,
        message_id: 42,
        parse_mode: "HTML",
      });
      expect(lastText()).toContain(`<b>Amount:</b> ${amountLabel}`);
      expect(callsTo("sendMessage")).toEqual([]);
      expect(transfers).toEqual([]);
    },
  );

  test("a legacy token send without a pinned amount reads the amount text", async () => {
    await botModule.__test_handleAddressInput(
      ctxFor(USER),
      { initiatorId: "", token: TOKEN_MINT, amount: "1.25", chatId: USER, messageId: 42 },
      recipient,
    );

    expect(lastText()).toContain("<b>Amount:</b> 1.25 USDT");
    expect(transfers).toEqual([]);
  });

  test("a token send uses the pinned amount, not the amount text", async () => {
    await botModule.__test_handleAddressInput(
      ctxFor(USER),
      {
        initiatorId: "",
        token: TOKEN_MINT,
        amount: "1.25",
        rawAmount: 1_500_000,
        chatId: USER,
        messageId: 42,
      },
      recipient,
    );

    expect(lastText()).toContain("<b>Amount:</b> 1.5 USDT");
  });

  test("a SOL send uses the pinned amount, not the amount text", async () => {
    await botModule.__test_handleAddressInput(
      ctxFor(USER),
      {
        initiatorId: "",
        token: "SOL",
        amount: "0.125",
        rawAmount: LAMPORTS / 5,
        chatId: USER,
        messageId: 42,
      },
      recipient,
    );
    await press(confirmButton("confirm_send_"), { userId: USER, messageId: 42 });

    expect(transfers.find((entry) => entry.kind === "sol")?.args[2]).toBe(LAMPORTS / 5);
  });

  test("the confirmation targets the current chat when the session has no chat id", async () => {
    const sent: Array<{ chatId: unknown; text: string }> = [];
    const ctx = {
      ...ctxFor(USER),
      reply: async (text: string) => {
        sent.push({ chatId: "reply", text });
        return { message_id: 9, chat: { id: USER } };
      },
      api: {
        sendMessage: async (chatId: number, text: string) => {
          sent.push({ chatId, text });
          return { message_id: 9, chat: { id: chatId } };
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

    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("Send Confirmation");
    expect(sent[0]!.text).toContain("0.1 SOL");
    expect([USER, "reply"]).toContain(sent[0]!.chatId as any);
  });
});

describe("Telegram failures while showing wallet transaction menus", () => {
  test.each([
    ["send_amount_selection", "", "send_amount_SOL_25%", "Enter destination address"],
    ["handleCustomAmountInput", "send_amount_SOL_CUSTOM", "0.25", "Enter destination address"],
    ["handleAddressInput", "send_amount_SOL_25%", "", "Send Confirmation"],
    ["handleWrapAmountInput", "wrap_custom", "0.25", "Wrap Confirmation"],
  ])(
    "%s logs an edit refusal and delivers the next wallet prompt",
    async (stage, open, input, output) => {
      if (open) await press(open, { userId: USER });
      const replyTo = messageIdOf(lastMessage());
      resetCalls();
      failApiMethod("editMessageCaption", "Bad Request: chat not found");
      failApiMethod("editMessageText", "Bad Request: chat not found");
      const warnings = spyOn(console, "warn").mockImplementation(() => {});
      try {
        if (open) {
          expect(replyTo).toBeDefined();
          await sendText(input || recipient, { userId: USER, replyTo });
        } else {
          await press(input, { userId: USER });
        }
        expect(callsTo("sendMessage").map(messageText)).toEqual([expect.stringContaining(output)]);
        expect(warnings.mock.calls).toContainEqual([
          `${stage}: editMessageCaption failed for explicit target, replying instead:`,
          expect.objectContaining({ error_code: 400 }),
        ]);
        expect(transfers).toEqual([]);
      } finally {
        warnings.mockRestore();
      }
    },
  );

  test.each([
    ["cmd_withdraw", "❌ Error loading send menu"],
    ["cmd_wrap", "❌ Error loading wrap menu"],
    ["cmd_unwrap", "❌ Error loading unwrap menu"],
  ])("%s reports the failed menu without exposing wallet details", async (data, expectedAck) => {
    const failure = new Error("private wallet lookup failed");
    stub(wallet, "getKeyPair", async () => {
      throw failure;
    });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      await press(data, { userId: USER });

      expect(answers()).toEqual([expectedAck]);
      expect(messageCalls()).toEqual([]);
      expect(transfers).toEqual([]);
      expect(errors.mock.calls).toContainEqual([`Error in ${data}:`, failure]);
    } finally {
      errors.mockRestore();
    }
  });

  test("does not open a wrap input session when Telegram cannot show the prompt", async () => {
    failApiMethod("editMessageText", "Bad Request: chat not found");
    failApiMethod("sendMessage", "Forbidden: bot was blocked by the user", 403);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      await press("wrap_custom", { userId: USER });

      expect(answers()).toEqual(["❌ Error processing custom amount"]);
      expect(__test_listInputSessions()).toEqual([]);
      expect(transfers).toEqual([]);
      expect(errors.mock.calls).toContainEqual([
        "Error in wrap_custom:",
        expect.objectContaining({ error_code: 403 }),
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  test("unwrap reports failure when the progress message cannot be shown", async () => {
    const unwraps: unknown[] = [];
    stub(wallet, "unwrapSol", async (...args: unknown[]) => {
      unwraps.push(args);
      return { signature: "sig", amountLamports: LAMPORTS };
    });
    await openUnwrap();
    failApiMethod("editMessageText", "Bad Request: chat not found");
    failApiMethod("sendMessage", "Forbidden: bot was blocked by the user", 403);

    await tapConversion("unwrap");

    expect(unwraps).toEqual([]);
    // The fallback error menu fails too, so the global handler answers the callback.
    expect(answers().at(-1)).toStartWith("❌");
  });

  test("send confirmation reports an error when the progress message cannot be shown", async () => {
    await press("send_amount_SOL_25%", { userId: USER });
    await replyToPrompt(recipient);
    const confirm = confirmButton("confirm_send_");
    failApiMethod("editMessageText", "Bad Request: chat not found");
    failApiMethod("sendMessage", "Forbidden: bot was blocked by the user", 403);

    await checkErrorLog(
      () => press(confirm, { userId: USER }),
      "Error in send confirmation:",
      expect.objectContaining({ error_code: 403 }),
    );

    expect(transfers).toEqual([]);
    expect(answers().at(-1)).toBe("❌ Error processing transaction");
  });

  test("token selection reports an error when the menu cannot be shown", async () => {
    failApiMethod("editMessageText", "Bad Request: chat not found");
    failApiMethod("sendMessage", "Forbidden: bot was blocked by the user", 403);

    await checkErrorLog(
      () => press(`send_select_${TOKEN_MINT}`, { userId: USER }),
      "Error in send token selection:",
      expect.objectContaining({ error_code: 403 }),
    );

    expect(answers().at(-1)).toBe("❌ Error processing selection");
  });
});
