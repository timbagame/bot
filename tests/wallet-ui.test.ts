import { afterEach, describe, expect, test } from "bun:test";
import { InlineKeyboard, type Context } from "grammy";
import {
  buildQuickAmountKeyboard,
  buildQuickAmountRows,
  buildWalletActionMenu,
  buildWalletCaption,
  buildWalletTokenLines,
  buildWalletActionMenuForUser,
  showCustomAmountPrompt,
  persistInputPrompt,
  persistInputPromptFromContext,
  sanitizeTokenSymbol,
} from "../src/utils/wallet-ui";
import { INPUT_TIMEOUT_HINT, LAMPORTS_PER_SOL, WSOL_MINT } from "../src/utils/constants";
import { getInputSession, clearAllInputSessions } from "../src/utils/user-state";

type EditCall = { text: string; options: any };
type ReplyCall = { text: string; options: any; message_id: number };

type CreateMockContextOptions = {
  overrides?: Record<string, any>;
  replyCalls?: ReplyCall[];
  editError?: Error;
  replyChatId?: number;
};

const createMockContext = (edits: EditCall[], options: CreateMockContextOptions = {}) => {
  const { overrides = {}, replyCalls, editError, replyChatId } = options;
  const { callbackQuery: overrideCallbackQuery, chat: overrideChat, ...restOverrides } = overrides;

  let nextMessageId = 10_000;

  const ctx: any = {
    callbackQuery: overrideCallbackQuery ?? { message: { message_id: 321 } },
    chat: overrideChat ?? { id: 654 },
    editMessageText: async (text: string, options: any) => {
      edits.push({ text, options });
      if (editError) {
        throw editError;
      }
    },
    reply: async (text: string, options: any) => {
      const message_id = nextMessageId++;
      const chatId = replyChatId ?? (typeof ctx.chat?.id === "number" ? ctx.chat.id : undefined);
      const message = {
        message_id,
        chat: typeof chatId === "number" ? { id: chatId } : undefined,
        text,
        options,
      };
      replyCalls?.push({ text, options, message_id });
      return message;
    },
  };

  return Object.assign(ctx, restOverrides);
};

const expectSingleEdit = (edits: EditCall[]): EditCall => {
  expect(edits.length).toBe(1);

  const firstEdit = edits[0];
  if (!firstEdit) {
    throw new Error("Expected a single edit call");
  }

  return firstEdit;
};

afterEach(() => {
  clearAllInputSessions();
});

test("buildWalletCaption formats address and token lines", () => {
  const originalNetwork = process.env.SOLANA_NETWORK;
  process.env.SOLANA_NETWORK = "https://api.mainnet-beta.solana.com";

  try {
    const caption = buildWalletCaption("AbCdEf", [
      { ticker: "SOL", amount: "1.234567", usdValue: "123.46", unit: "SOL" },
      { ticker: "TIMBA", amount: "123", usdValue: "6,150" },
      { ticker: "USDC", amount: "10.00", usdValue: "10" },
    ]);

    expect(caption).toContain('Solana address <a href="https://solscan.io/account/AbCdEf">🔎</a>');
    expect(caption).toContain("<code>AbCdEf</code> (Tap to copy)");
    expect(caption).toContain("SOL: <code>1.234567</code> SOL ($123.46)");
    expect(caption).toContain("TIMBA: <code>123</code> ($6,150)");
    expect(caption).not.toContain(") +");
    expect(caption).toContain("USDC: <code>10.00</code> ($10)");
    expect(caption).not.toContain("SOL: <code>1.234567</code> SOL ($123.46) (Tap to copy)");
    expect(caption.split("(Tap to copy)")[1]).not.toContain("Tap to copy");

    const withPnl = buildWalletCaption("AbCdEf", [
      { ticker: "TIMBA", mint: "mint", amount: "123", usdValue: "6,150", pnlPercent: 0.184 },
    ]);
    expect(withPnl).toContain("TIMBA: <code>123</code> ($6,150) +18.4%");
  } finally {
    if (originalNetwork === undefined) {
      Reflect.deleteProperty(process.env, "SOLANA_NETWORK");
    } else {
      process.env.SOLANA_NETWORK = originalNetwork;
    }
  }
});

test("buildWalletCaption escapes HTML-sensitive ticker and address", () => {
  const originalNetwork = process.env.SOLANA_NETWORK;
  process.env.SOLANA_NETWORK = "https://api.mainnet-beta.solana.com";

  try {
    const caption = buildWalletCaption('ADDR<&"', [
      { ticker: 'BAD<&"', amount: "5 & rising", usdValue: "12.34" },
    ]);

    expect(caption).toContain(
      'Solana address <a href="https://solscan.io/account/ADDR%3C%26%22">🔎</a>',
    );
    expect(caption).toContain("<code>ADDR&lt;&amp;&quot;</code> (Tap to copy)");
    expect(caption).toContain("BAD&lt;&amp;&quot;: <code>5 &amp; rising</code> ($12.34)");
  } finally {
    if (originalNetwork === undefined) {
      Reflect.deleteProperty(process.env, "SOLANA_NETWORK");
    } else {
      process.env.SOLANA_NETWORK = originalNetwork;
    }
  }
});

test("sanitizeTokenSymbol truncates long token metadata", () => {
  expect(
    sanitizeTokenSymbol(
      "PUMPAPI.IO CREATE BOTS ON PUMP.FUN,METEORA, RAYDIUM BOT IN A FEW SECONDS.",
    ),
  ).toBe("PUMPAPI.I…");
});

test("sanitizeTokenSymbol removes control and invisible formatting characters", () => {
  expect(sanitizeTokenSymbol("BAD\n\tTOKEN\u202e\u200b  NAME")).toBe("BADTOKEN …");
});

test("sanitizeTokenSymbol falls back to an abbreviated mint", () => {
  expect(sanitizeTokenSymbol("\u200b\n", "HGBiGfyR9GF36J4SMPjxsRkFuwYNuNYuzdCjgR4aw4FC")).toBe(
    "HGBi…w4FC",
  );
});

test("buildWalletCaption sanitizes token symbols before escaping HTML", () => {
  const caption = buildWalletCaption("AbCdEf", [
    {
      ticker: "<PUMPAPI.IO CREATE BOTS\nNOW>",
      mint: "mint-1",
      amount: "20",
      usdValue: "0",
    },
  ]);

  expect(caption).toContain("&lt;PUMPAPI.…: <code>20</code> ($0)");
  expect(caption).not.toContain("CREATE BOTS");
  expect(caption).not.toContain("\nNOW");
});

test("buildWalletCaption shows the on-chain amount once and copies it exactly", () => {
  const originalNetwork = process.env.SOLANA_NETWORK;
  process.env.SOLANA_NETWORK = "https://api.mainnet-beta.solana.com";

  try {
    const caption = buildWalletCaption("AbCdEf", [
      {
        ticker: "MAGAIBA",
        mint: "mint",
        amount: "3703.33795",
        copyAmount: "3703.33795378",
        usdValue: "0.57",
        pnlPercent: -0.0174,
      },
    ]);
    const tokenLine = caption.split("\n").find((line) => line.includes("MAGAIBA"));

    expect(tokenLine).toBe("MAGAIBA: <code>3703.33795378</code> ($0.57) -1.74%");
  } finally {
    if (originalNetwork === undefined) {
      Reflect.deleteProperty(process.env, "SOLANA_NETWORK");
    } else {
      process.env.SOLANA_NETWORK = originalNetwork;
    }
  }
});

test("buildWalletCaption paginates token lines", () => {
  const tokenLines = Array.from({ length: 10 }, (_, index) => ({
    ticker: `T${index}`,
    mint: `mint-${index}`,
    amount: String(index),
  }));

  const firstPage = buildWalletCaption("AbCdEf", tokenLines, { page: 0, pageSize: 4 });
  const lastPage = buildWalletCaption("AbCdEf", tokenLines, { page: 2, pageSize: 4 });

  expect(firstPage).toContain("T0: <code>0</code>");
  expect(firstPage).toContain("T3: <code>3</code>");
  expect(firstPage).not.toContain("T4: <code>4</code>");
  expect(lastPage).toContain("T8: <code>8</code>");
  expect(lastPage).toContain("T9: <code>9</code>");
});

test("buildWalletCaption disambiguates duplicate symbols by mint", () => {
  const caption = buildWalletCaption("AbCdEf", [
    { ticker: "SAME", mint: "111111111111", amount: "1" },
    { ticker: "SAME", mint: "222222222222", amount: "2" },
  ]);

  expect(caption).toContain("SAME (1111…1111): <code>1</code>");
  expect(caption).toContain("SAME (2222…2222): <code>2</code>");
});

test("buildWalletCaption stays within Telegram's media caption limit", () => {
  const caption = buildWalletCaption(
    "AbCdEf",
    Array.from({ length: 8 }, (_, index) => ({
      ticker: `TOKEN${index}`,
      mint: `mint-${index}`,
      amount: "9".repeat(2_000),
      usdValue: "8".repeat(2_000),
    })),
  );

  expect(caption.length).toBeLessThanOrEqual(1_024);
});

test("buildWalletTokenLines uses hold marks instead of swap PNL", async () => {
  const { createMemoryHoldMarkStore } = await import("../src/services/hold-marks");
  const store = createMemoryHoldMarkStore();
  const timba = "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump";
  const token = {
    mint: timba,
    ticker: "TIMBA",
    balance: 16_350_307,
    decimals: 0,
  };

  const first = await buildWalletTokenLines({
    solBalanceLamports: LAMPORTS_PER_SOL,
    tokenBalances: [token],
    formatSolBalance: () => "1",
    walletAddress: "wallet-hold",
    holdMarks: store,
    fetchPricesUSD: async () => ({ [WSOL_MINT]: 100, [timba]: 0.00000551 }),
  });
  expect(first.find((line) => line.ticker === "TIMBA")?.pnlPercent).toBeUndefined();

  const doubled = await buildWalletTokenLines({
    solBalanceLamports: LAMPORTS_PER_SOL,
    tokenBalances: [token],
    formatSolBalance: () => "1",
    walletAddress: "wallet-hold",
    holdMarks: store,
    fetchPricesUSD: async () => ({ [WSOL_MINT]: 100, [timba]: 0.00001102 }),
  });
  expect(doubled.find((line) => line.ticker === "TIMBA")?.pnlPercent).toBeCloseTo(1, 8);
  expect(
    buildWalletCaption(
      "AbCdEf",
      doubled.filter((line) => line.ticker === "TIMBA"),
    ),
  ).toContain(" +100%");
});

test("buildWalletTokenLines omits unavailable USD prices", async () => {
  const lines = await buildWalletTokenLines({
    solBalanceLamports: LAMPORTS_PER_SOL,
    tokenBalances: [{ mint: "mint", ticker: "TOK", balance: 1, decimals: 0 }],
    formatSolBalance: () => "1",
    fetchPricesUSD: async () => ({}),
  });

  expect(lines[0]?.usdValue).toBeUndefined();
  expect(lines[1]?.usdValue).toBeUndefined();
});

test("buildWalletTokenLines batches price lookups and reuses cached values", async () => {
  const calls: string[] = [];
  const lines = await buildWalletTokenLines({
    solBalanceLamports: 2 * LAMPORTS_PER_SOL,
    tokenBalances: [
      { mint: "mint-1", ticker: "TOKEN", balance: 2_000_000, decimals: 6 },
      { mint: "mint-1", ticker: "TOKEN-B", balance: 3_000_000, decimals: 6 },
      {
        mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        ticker: "USDC",
        balance: 10_000_000,
        decimals: 6,
      },
    ],
    formatSolBalance: (lamports) => `${lamports / LAMPORTS_PER_SOL} SOL`,
    formatTokenBalance: (balance, decimals) => (balance / Math.pow(10, decimals)).toFixed(2),
    fetchPricesUSD: async (references) => {
      const record: Record<string, number> = {};
      for (const reference of references) {
        calls.push(reference);
        switch (reference) {
          case WSOL_MINT:
            record[reference] = 25;
            break;
          case "mint-1":
            record[reference] = 0.5;
            break;
          case "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v":
            record[reference] = 1;
            break;
          default:
            record[reference] = 0;
        }
      }
      return record;
    },
  });

  expect(calls).toEqual([WSOL_MINT, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "mint-1"]);
  expect(lines).toHaveLength(4);
  expect(lines[0]).toEqual({
    ticker: "SOL",
    amount: "2 SOL",
    copyAmount: "2",
    usdValue: "50",
    unit: "SOL",
  });
  const tokenLine = lines.find((line) => line.ticker === "TOKEN")!;
  const tokenLineB = lines.find((line) => line.ticker === "TOKEN-B")!;
  const stablecoinLine = lines.find((line) => line.ticker === "USDC")!;
  expect(tokenLine.usdValue).toBe("1");
  expect(tokenLineB.usdValue).toBe("1.5");
  expect(stablecoinLine.usdValue).toBe("10");
});

test("showCustomAmountPrompt formats send custom amount flow", async () => {
  const edits: EditCall[] = [];
  const ctx = createMockContext(edits);

  await showCustomAmountPrompt({
    ctx,
    userId: "send-user",
    title: "✏️ <b>Custom Amount - SOL</b>",
    instructions: ["Please send a message with the amount you want to send."],
    examples: ["• <code>0.5</code>", "• <code>1.25</code>"],
    cancelCallback: "send_select_SOL",
    state: { type: "send_custom_amount", token: "SOL" },
  });

  const { text, options } = expectSingleEdit(edits);
  expect(text).toContain("✏️ <b>Custom Amount - SOL</b>");
  expect(text).toContain("Please send a message with the amount you want to send.");
  expect(text).toContain("<b>Examples:</b>");
  expect(text).toContain("• <code>0.5</code>");
  expect(text).toContain(INPUT_TIMEOUT_HINT);
  expect(options.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data).toBe("send_select_SOL");

  const session = getInputSession("654_321");
  expect(session?.type).toBe("send_custom_amount");
  expect(session?.["token"]).toBe("SOL");
  expect(session?.messageId).toBe(321);
  expect(session?.chatId).toBe(654);
});

test.each([
  [
    "with a heading",
    "Amount",
    "<b>Examples:</b>",
    "Amount\n\n<b>Examples:</b>\n• <code>0.5</code>",
  ],
  ["without a title or heading", "", "", "\n\n• <code>0.5</code>"],
] as const)("keeps exact example spacing %s", async (_case, title, examplesHeading, expected) => {
  const edits: EditCall[] = [];
  await showCustomAmountPrompt({
    ctx: createMockContext(edits),
    userId: "amount-user",
    title,
    instructions: [],
    examplesHeading,
    examples: [" ", 17 as unknown as string, "• <code>0.5</code>", ""],
    footerLines: [],
    cancelCallback: "send_select_SOL",
    state: { type: "send_custom_amount", token: "SOL" },
  });

  expect(expectSingleEdit(edits).text).toBe(expected);
});

test("showCustomAmountPrompt formats sell custom amount flow", async () => {
  const edits: EditCall[] = [];
  const ctx = createMockContext(edits, {
    overrides: {
      callbackQuery: { message: { message_id: 111 } },
      chat: { id: 222 },
    },
  });

  await showCustomAmountPrompt({
    ctx,
    userId: "sender",
    title: "📤 <b>Send TIMBA - Custom Amount</b>",
    instructions: ["Please send a message with the amount of TIMBA you want to send."],
    examples: [
      "• <code>100</code> (send 100 TIMBA)",
      "• <code>50%</code> (send 50% of balance)",
      "• <code>max</code> (send all TIMBA)",
    ],
    cancelCallback: "cmd_withdraw",
    state: { type: "send_custom_amount", token: "TIMBA" },
  });

  const { text, options } = expectSingleEdit(edits);
  expect(text).toContain("📤 <b>Send TIMBA - Custom Amount</b>");
  expect(text).toContain("amount of TIMBA you want to send.");
  expect(text).toContain("• <code>100</code> (send 100 TIMBA)");
  expect(options.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data).toBe("cmd_withdraw");

  const session = getInputSession("222_111");
  expect(session?.type).toBe("send_custom_amount");
  expect(session?.["token"]).toBe("TIMBA");
  expect(session?.messageId).toBe(111);
  expect(session?.chatId).toBe(222);
});

test("showCustomAmountPrompt formats buy custom amount flow", async () => {
  const edits: EditCall[] = [];
  const ctx = createMockContext(edits, {
    overrides: {
      callbackQuery: { message: { message_id: 777 } },
      chat: { id: 888 },
    },
  });

  await showCustomAmountPrompt({
    ctx,
    userId: "buy-user",
    title: "💱 <b>Swap TIMBA - Custom Amount</b>",
    tokenLines: ["<b>From:</b> USDC", "<b>To:</b> TIMBA"],
    instructions: ["Please send a message with the amount of USDC you want to spend."],
    examples: [
      "• <code>0.1</code> (spend 0.1 USDC)",
      "• <code>5</code> (spend 5 USDC)",
      "• <code>50%</code> (spend 50% of balance)",
      "• <code>max</code> (spend all available USDC)",
    ],
    cancelCallback: "cmd_swap",
    state: {
      type: "swap_custom_amount",
      fromToken: "USDC",
      toToken: "TIMBA",
    },
  });

  const { text, options } = expectSingleEdit(edits);
  expect(text).toContain("💱 <b>Swap TIMBA - Custom Amount</b>");
  expect(text).toContain("<b>From:</b> USDC");
  expect(text).toContain("Please send a message with the amount of USDC you want to spend.");
  expect(text).toContain("• <code>max</code> (spend all available USDC)");
  expect(options.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data).toBe("cmd_swap");

  const session = getInputSession("888_777");
  expect(session?.type).toBe("swap_custom_amount");
  expect(session?.["fromToken"]).toBe("USDC");
  expect(session?.["toToken"]).toBe("TIMBA");
  expect(session?.messageId).toBe(777);
  expect(session?.chatId).toBe(888);
});

test("showCustomAmountPrompt stores fallback reply identifiers when edit fails", async () => {
  const edits: EditCall[] = [];
  const replies: ReplyCall[] = [];
  const ctx = createMockContext(edits, {
    editError: new Error("Bad Request: there is no text in the message to edit"),
    replyCalls: replies,
    replyChatId: 9_001,
    overrides: {
      callbackQuery: { message: { message_id: 654321 } },
      chat: { id: 8_765 },
    },
  });

  await showCustomAmountPrompt({
    ctx,
    userId: "send-user",
    title: "✏️ <b>Custom Amount - SOL</b>",
    instructions: ["Please send a message with the amount you want to send."],
    cancelCallback: "send_select_SOL",
    state: { type: "send_custom_amount", token: "SOL" },
  });

  expect(edits.length).toBe(1);
  expect(replies.length).toBe(1);

  const reply = replies[0];
  expect(reply).toBeDefined();
  expect(reply?.text).toContain("✏️ <b>Custom Amount - SOL</b>");
  expect(reply?.options.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data).toBe(
    "send_select_SOL",
  );

  const replyMessageId = reply?.message_id;
  expect(replyMessageId).toBeDefined();

  const sessionKey = replyMessageId ? `9001_${replyMessageId}` : undefined;
  const session = sessionKey ? getInputSession(sessionKey) : undefined;

  expect(session?.type).toBe("send_custom_amount");
  expect(session?.messageId).toBe(replyMessageId);
  expect(session?.chatId).toBe(9_001);
});

test("persistInputPromptFromContext overwrites session with latest prompt", async () => {
  const edits: EditCall[] = [];
  const ctx = createMockContext(edits, {
    overrides: {
      from: { id: 999 },
    },
  });

  const keyboard = new InlineKeyboard().text("Cancel", "cancel");

  await persistInputPromptFromContext({
    ctx,
    text: "First prompt",
    keyboard,
    session: { type: "first_prompt", payload: 1 },
    logLabel: "first",
  });

  await persistInputPromptFromContext({
    ctx,
    text: "Second prompt",
    keyboard,
    session: { type: "second_prompt", payload: 2 },
    logLabel: "second",
  });

  const sessionKey = "654_321";
  const session = getInputSession(sessionKey);

  expect(session?.type).toBe("second_prompt");
  expect(session?.["payload"]).toBe(2);
});

test("persistInputPromptFromContext stores initiatorId by default", async () => {
  const edits: EditCall[] = [];
  const ctx = createMockContext(edits, {
    overrides: {
      from: { id: 111 },
    },
  });

  const keyboard = new InlineKeyboard().text("Cancel", "cancel");

  await persistInputPromptFromContext({
    ctx,
    text: "Prompt",
    keyboard,
    session: { type: "send_custom_amount" },
    logLabel: "initiator-default",
  });

  const sessionKey = "654_321";
  const session = getInputSession(sessionKey);
  expect(session?.initiatorId).toBe("111");
});

test("buildWalletActionMenuForUser assembles menu using shared dependencies", async () => {
  const keyboard = new InlineKeyboard();
  const balancesCalls: bigint[] = [];
  const deps = {
    requireTelegramId: (_ctx: any, label: string) => {
      expect(label).toBe("wallet action menu");
      return 77n;
    },
    getWalletAddress: async (telegramId: bigint) => {
      expect(telegramId).toBe(77n);
      return "WALLET111111111111111111111111111111111111";
    },
    getWalletBalances: async (telegramId: bigint) => {
      balancesCalls.push(telegramId);
      return {
        solBalance: 2_500_000_000,
        tokenBalances: [{ mint: "mint-aaa", ticker: "AAA", balance: 500_000_000, decimals: 9 }],
      };
    },
    formatSolBalance: (lamports: number) => `${lamports / 1_000_000_000} SOL`,
    formatTokenBalance: (balance: number, decimals: number) =>
      (balance / Math.pow(10, decimals)).toString(),
  } as const;

  const { menu, walletAddress, solBalance, tokenBalances } = await buildWalletActionMenuForUser(
    deps,
    {
      ctx: {} as Context,
      title: "💸 <b>Withdraw</b>",
      bodyLines: ["<b>Balances:</b>", "AAA tokens available"],
      quickActions: { type: "prebuilt", keyboard },
    },
  );

  expect(walletAddress).toBe("WALLET111111111111111111111111111111111111");
  expect(solBalance).toBe(2_500_000_000);
  expect(tokenBalances).toHaveLength(1);
  expect(menu.text).toContain("AAA tokens available");
  expect(balancesCalls).toEqual([77n]);

  const rows = menu.keyboard.inline_keyboard ?? [];
  const lastRow = rows[rows.length - 1];
  const lastButton = lastRow?.[0];
  expect(lastButton?.text).toBe("← Back to Wallet");
  expect(lastButton && "callback_data" in lastButton ? lastButton.callback_data : undefined).toBe(
    "main_wallet",
  );
});

test("buildWalletActionMenuForUser applies prepareBalances overrides", async () => {
  const deps = {
    requireTelegramId: () => 88n,
    getWalletAddress: () => "ADDR22222222222222222222222222222222222",
    getWalletBalances: async () => ({
      solBalance: 3_000_000_000,
      tokenBalances: [
        { mint: "mint-aaa", ticker: "AAA", balance: 1_000_000, decimals: 6 },
        { mint: "mint-bbb", ticker: "BBB", balance: 2_000_000, decimals: 6 },
      ],
    }),
    formatSolBalance: (lamports: number) => `${lamports / 1_000_000_000} SOL`,
    formatTokenBalance: (balance: number, decimals: number) =>
      (balance / Math.pow(10, decimals)).toFixed(3),
  } as const;

  let prepareCalledWith: { solBalance: number; tokenBalances: any[] } | undefined;

  const { menu } = await buildWalletActionMenuForUser(deps, {
    ctx: {} as Context,
    title: "🎯 <b>Select Token</b>",
    bodyLines: ["Choose a token"],
    quickActions: {
      type: "token-select",
      actionPrefix: "send_select_",
      includeSol: true,
    },
    prepareBalances: (balances) => {
      prepareCalledWith = balances;
      return {
        solBalanceLamports: balances.solBalance,
        tokenBalances: balances.tokenBalances.slice(0, 1),
      };
    },
  });

  expect(prepareCalledWith?.tokenBalances).toHaveLength(2);
  const rows = menu.keyboard.inline_keyboard ?? [];
  const flattened = rows.flat();
  const buttonLabels = flattened.map((btn) => btn?.text);
  expect(buttonLabels.filter((label) => label?.includes("AAA"))).toHaveLength(1);
  expect(buttonLabels.some((label) => label?.includes("BBB"))).toBe(false);
});

test("buildWalletTokenLines copies the exact raw on-chain amount when available", async () => {
  const lines = await buildWalletTokenLines({
    solBalanceLamports: 0,
    tokenBalances: [
      {
        mint: "mint-raw",
        ticker: "RAW",
        balance: 123.45678912,
        decimals: 9,
        rawBalance: " 123456789123 ",
      },
      { mint: "mint-bad-raw", ticker: "BAD", balance: 2, decimals: 0, rawBalance: "1.5" },
    ],
    formatSolBalance: () => "0",
    fetchPricesUSD: async () => ({}),
  });

  expect(lines.find((line) => line.ticker === "RAW")?.copyAmount).toBe("123.456789123");
  expect(lines.find((line) => line.ticker === "BAD")?.copyAmount).toBe("2");
});

test("showCustomAmountPrompt drops sections that contain only blank lines", async () => {
  const edits: EditCall[] = [];
  const ctx = createMockContext(edits);

  await showCustomAmountPrompt({
    ctx,
    userId: "blank-user",
    title: "Title",
    tokenLines: ["   ", ""],
    instructions: ["Enter an amount"],
    footerLines: [],
    cancelCallback: "cancel_blank",
    state: { type: "send_custom_amount", chatId: 654, messageId: 321 } as any,
  });

  expect(expectSingleEdit(edits).text).toBe("Title\n\nEnter an amount");
});

test("persistInputPrompt skips the session when no chat can be resolved", async () => {
  const replyCalls: ReplyCall[] = [];
  const edits: EditCall[] = [];
  const ctx = createMockContext(edits, {
    replyCalls,
    overrides: { callbackQuery: undefined, chat: undefined },
  });
  ctx.chat = undefined;
  ctx.callbackQuery = undefined;

  const result = await persistInputPrompt({
    ctx,
    userState: {},
    text: "Prompt",
    keyboard: new InlineKeyboard(),
    session: { type: "send_custom_amount", initiatorId: "" } as any,
    logLabel: "test",
    initiatorId: "44",
  });

  expect(replyCalls).toHaveLength(1);
  expect(result).toEqual({ chatId: undefined, messageId: replyCalls[0]!.message_id });
  expect(getInputSession(`undefined_${replyCalls[0]!.message_id}`)).toBeUndefined();
});

test("persistInputPrompt falls back to the provided initiator when the session has none", async () => {
  const replyCalls: ReplyCall[] = [];
  const ctx = createMockContext([], {
    replyCalls,
    overrides: { callbackQuery: undefined },
  });
  ctx.callbackQuery = undefined;

  const result = await persistInputPrompt({
    ctx,
    userState: {},
    text: "Prompt",
    keyboard: new InlineKeyboard(),
    session: { type: "send_custom_amount", initiatorId: "" } as any,
    logLabel: "test",
    initiatorId: "44",
  });

  expect(result.chatId).toBe(654);
  const stored = getInputSession(`654_${result.messageId}`) as any;
  expect(stored?.initiatorId).toBe("44");
});

test("persistInputPromptFromContext replies to the triggering text message", async () => {
  const replyCalls: ReplyCall[] = [];
  const ctx = createMockContext([], {
    replyCalls,
    overrides: { callbackQuery: undefined, message: { message_id: 808 }, from: { id: 5 } },
  });
  ctx.callbackQuery = undefined;

  await persistInputPromptFromContext({
    ctx,
    text: "Prompt",
    keyboard: new InlineKeyboard(),
    session: { type: "send_custom_amount" } as any,
    logLabel: "test",
  });

  expect(replyCalls).toHaveLength(1);
  expect(replyCalls[0]!.options.reply_to_message_id).toBe(808);
});

test("buildQuickAmountRows rejects invalid column counts and truncates fractional ones", () => {
  const buttons = [
    { label: "A", callback: "a" },
    { label: "B", callback: "b" },
    { label: "C", callback: "c" },
  ];
  expect(buildQuickAmountRows(buttons, 0)).toEqual([]);
  expect(buildQuickAmountRows(buttons, -1)).toEqual([]);
  expect(buildQuickAmountRows(buttons, Number.NaN)).toEqual([]);
  expect(buildQuickAmountRows(buttons, Infinity)).toEqual([]);
  expect(buildQuickAmountRows(buttons, "2" as unknown as number)).toEqual([]);
  expect(buildQuickAmountRows(buttons, 1)).toEqual(buttons.map((button) => [button]));
  expect(buildQuickAmountRows(buttons, 2.9).map((row) => row.map((b) => b.label))).toEqual([
    ["A", "B"],
    ["C"],
  ]);
});

test("buildQuickAmountRows refuses a width below one instead of looping", () => {
  expect(buildQuickAmountRows([{ label: "A", callback: "a" }], 0.5)).toEqual([]);
});

test("buildQuickAmountKeyboard places non-empty extra rows before the percentages", () => {
  const keyboard = buildQuickAmountKeyboard({
    baseCallback: (value) => `buy_${value}`,
    backCallback: "back",
    extraRows: [[], [{ label: "0.1 SOL", value: "0.1" }]],
    percentages: ["MAX"],
    includeCustom: false,
  });

  expect(keyboard.inline_keyboard.filter((row) => row.length > 0)).toEqual([
    [{ text: "0.1 SOL", callback_data: "buy_0.1" }],
    [{ text: "MAX", callback_data: "buy_MAX" }],
    [{ text: "← Back", callback_data: "back" }],
  ]);
});

test("buildQuickAmountKeyboard shows only the insufficient notice when quick rows are hidden", () => {
  const keyboard = buildQuickAmountKeyboard({
    baseCallback: (value) => `buy_${value}`,
    backCallback: "back",
    showQuickRows: false,
    insufficientLabel: "❌ Not enough SOL",
  });
  expect(keyboard.inline_keyboard.filter((row) => row.length > 0)).toEqual([
    [{ text: "❌ Not enough SOL", callback_data: "noop" }],
    [{ text: "← Back", callback_data: "back" }],
  ]);

  const bare = buildQuickAmountKeyboard({
    baseCallback: (value) => `buy_${value}`,
    backCallback: "back",
    showQuickRows: false,
  });
  expect(bare.inline_keyboard.filter((row) => row.length > 0)).toEqual([
    [{ text: "← Back", callback_data: "back" }],
  ]);
});

describe("buildWalletActionMenu token selection", () => {
  const formatters = {
    formatSolBalance: (lamports: number) => (lamports / LAMPORTS_PER_SOL).toFixed(2),
    formatTokenBalance: (balance: number, decimals: number) =>
      (balance / Math.pow(10, decimals)).toFixed(2),
  };
  const balances = {
    solBalanceLamports: LAMPORTS_PER_SOL,
    tokenBalances: [
      { mint: "mint-aaa", ticker: "AAA", balance: 100, decimals: 2 },
      { mint: "mint-bbb", ticker: "BBB", balance: 200, decimals: 2 },
    ],
  };
  const callbacks = (menu: { keyboard: InlineKeyboard }) =>
    menu.keyboard.inline_keyboard.flat().map((button: any) => button.callback_data);

  test("omits SOL when not requested and honours the token filter", () => {
    const menu = buildWalletActionMenu({
      title: "Pick",
      walletAddress: "wallet",
      bodyLines: [],
      balances,
      formatters,
      quickActions: {
        type: "token-select",
        actionPrefix: "pick_",
        filter: (token) => token.ticker !== "AAA",
      },
    });
    expect(callbacks(menu)).toEqual(["pick_BBB"]);
  });

  test("includes SOL for option objects without an includeIf predicate", () => {
    const menu = buildWalletActionMenu({
      title: "Pick",
      walletAddress: "wallet",
      bodyLines: [],
      balances,
      formatters,
      quickActions: {
        type: "token-select",
        actionPrefix: "pick_",
        includeSol: { callback: "pick_native", label: (formatted) => `Native ${formatted}` },
        limit: 0,
      },
    });
    expect(menu.keyboard.inline_keyboard).toEqual([
      [{ text: "Native 1.00", callback_data: "pick_native" }],
    ]);
  });

  test("returns no keyboard rows when every token action is filtered out", () => {
    const menu = buildWalletActionMenu({
      title: "Pick",
      walletAddress: "wallet",
      bodyLines: [],
      balances,
      formatters,
      quickActions: { type: "token-select", actionPrefix: "pick_", limit: 0 },
    });
    expect(menu.keyboard.inline_keyboard).toEqual([]);
  });

  test("requires a wallet address and rejects unknown quick action types", () => {
    const base = { title: "Pick", bodyLines: [], balances, formatters };
    expect(() =>
      buildWalletActionMenu({
        ...base,
        walletAddress: "",
        quickActions: { type: "token-select", actionPrefix: "pick_" },
      }),
    ).toThrow("walletAddress is required");
    expect(() =>
      buildWalletActionMenu({
        ...base,
        walletAddress: "wallet",
        quickActions: { type: "carousel" } as any,
      }),
    ).toThrow("Unsupported wallet quick action: carousel");
  });
});
