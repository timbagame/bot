import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { InlineKeyboard, type Context } from "grammy";
import {
  buildQuickAmountKeyboard,
  buildWalletActionMenu,
  buildWalletActionMenuForUser,
  buildWalletCaption,
  buildWalletTokenLines,
  persistInputPrompt,
  persistInputPromptFromContext,
  showCustomAmountPrompt,
  upsertWalletMenuMessage,
  type TokenDisplayLine,
  type WalletActionQuickActions,
} from "../src/utils/wallet-ui";
import { createMemoryHoldMarkStore, type HoldMarkStore } from "../src/services/hold-marks";
import { INPUT_TIMEOUT_HINT, WSOL_MINT } from "../src/utils/constants";
import { PromptInputError } from "../src/utils/errors/prompt-input";
import { clearAllInputSessions, getInputSession } from "../src/utils/user-state";
import { fake, itemAt } from "./helpers/fakes";

afterEach(() => {
  clearAllInputSessions();
  mock.restore();
});

const formatSolBalance = (lamports: number) => `sol:${lamports}`;

describe("buildWalletTokenLines amounts and prices", () => {
  test("shows the exact SOL and token amounts without trailing zeros", async () => {
    const lines = await buildWalletTokenLines({
      solBalanceLamports: 1_500_000_000,
      tokenBalances: [
        { mint: "MintA", ticker: "AAA", balance: 1_500_000, decimals: 6, rawBalance: "1500000" },
        { mint: "MintB", ticker: "BBB", balance: 2_500_000, decimals: 6 },
      ],
      formatSolBalance,
      fetchPricesUSD: async () => ({ MintA: 2 }),
    });

    expect(lines).toEqual([
      { ticker: "SOL", amount: "sol:1500000000", copyAmount: "1.5", unit: "SOL" },
      { ticker: "AAA", mint: "MintA", amount: "1.5", copyAmount: "1.5", usdValue: "3" },
      { ticker: "BBB", mint: "MintB", amount: "2.5", copyAmount: "2.5" },
    ]);
  });

  test("leaves out empty balances and a token that is named SOL", async () => {
    const references: string[][] = [];
    const lines = await buildWalletTokenLines({
      solBalanceLamports: 1,
      tokenBalances: [
        { mint: "MintEmpty", ticker: "EMPTY", balance: 0, decimals: 6 },
        { mint: "MintFakeSol", ticker: "SOL", balance: 5, decimals: 0 },
        { mint: "MintKept", ticker: "KEPT", balance: 7, decimals: 0 },
      ],
      formatSolBalance,
      fetchPricesUSD: async (refs) => {
        references.push(refs);
        return {};
      },
    });

    expect(lines.map((line) => line.ticker)).toEqual(["SOL", "KEPT"]);
    expect(references).toEqual([[WSOL_MINT, "MintKept"]]);
  });

  test("lists SOL, then WSOL, then TIMBA, then the other tokens", async () => {
    const lines = await buildWalletTokenLines({
      solBalanceLamports: 1,
      tokenBalances: [
        { mint: "MintAaa", ticker: "AAA", balance: 1, decimals: 0 },
        { mint: "MintTimba", ticker: "TIMBA", balance: 2, decimals: 0 },
        { mint: "MintWsol", ticker: "WSOL", balance: 3, decimals: 0 },
      ],
      formatSolBalance,
      fetchPricesUSD: async () => ({}),
    });

    expect(lines.map((line) => [line.ticker, line.amount])).toEqual([
      ["SOL", "sol:1"],
      ["WSOL", "3"],
      ["TIMBA", "2"],
      ["AAA", "1"],
    ]);
  });

  test("asks no price for a token without a mint", async () => {
    const references: string[][] = [];
    await buildWalletTokenLines({
      solBalanceLamports: 1,
      tokenBalances: [{ mint: "", ticker: "NOMINT", balance: 7, decimals: 0 }],
      formatSolBalance,
      fetchPricesUSD: async (refs) => {
        references.push(refs);
        return {};
      },
    });

    expect(references).toEqual([[WSOL_MINT]]);
  });
});

describe("buildWalletTokenLines hold marks", () => {
  const balances = [{ mint: "MintA", ticker: "AAA", balance: 10, decimals: 0 }];
  const prices = async () => ({ MintA: 3 });

  test("shows the change from the saved mark only for a token that has one", async () => {
    const store = createMemoryHoldMarkStore();
    store.set("Wallet1", "MintA", 2);

    const lines = await buildWalletTokenLines({
      solBalanceLamports: 1,
      tokenBalances: [...balances, { mint: "MintNew", ticker: "NEW", balance: 1, decimals: 0 }],
      formatSolBalance,
      fetchPricesUSD: async () => ({ MintA: 3, MintNew: 4, [WSOL_MINT]: 100 }),
      walletAddress: "Wallet1",
      holdMarks: store,
    });

    expect(lines.map((line) => [line.ticker, line.pnlPercent])).toEqual([
      ["SOL", undefined],
      ["AAA", 0.5],
      ["NEW", undefined],
    ]);
    expect(store.get("Wallet1", "MintNew")).toBe(4);
    expect(store.listMints("Wallet1").sort()).toEqual(["MintA", "MintNew"]);
  });

  test("reads no mark when the wallet address is not given", async () => {
    const get = mock((_wallet: string, _mint: string) => 2);
    const store = fake<HoldMarkStore>({ get, set: mock(), listMints: mock(), delete: mock() });

    const lines = await buildWalletTokenLines({
      solBalanceLamports: 1,
      tokenBalances: balances,
      formatSolBalance,
      fetchPricesUSD: prices,
      holdMarks: store,
    });

    expect(get).not.toHaveBeenCalled();
    expect(itemAt(lines, 1).pnlPercent).toBeUndefined();
  });

  test("builds the lines when a wallet address comes without a mark store", async () => {
    const lines = await buildWalletTokenLines({
      solBalanceLamports: 1,
      tokenBalances: balances,
      formatSolBalance,
      fetchPricesUSD: prices,
      walletAddress: "Wallet1",
    });

    expect(lines.map((line) => line.ticker)).toEqual(["SOL", "AAA"]);
    expect(itemAt(lines, 1).pnlPercent).toBeUndefined();
  });
});

describe("buildWalletCaption details", () => {
  const header = "Solana address 🔎\n\n<code>ADDR</code> (Tap to copy)\n";

  test("removes invisible characters and outer spaces from the amount to copy", () => {
    const caption = buildWalletCaption(
      "ADDR",
      [{ ticker: "AAA", amount: "shown", copyAmount: " 1​.5\u0007 " }],
      { explorerUrl: null },
    );

    expect(caption).toBe(`${header}\nAAA: <code>1.5</code>`);
  });

  test("links the given explorer page and names the given network", () => {
    const caption = buildWalletCaption("ADDR", [], {
      explorerUrl: "https://explorer.example/ADDR",
      networkName: "Devnet",
    });

    expect(caption).toBe(
      'Devnet address <a href="https://explorer.example/ADDR">🔎</a>\n\n<code>ADDR</code> (Tap to copy)\n',
    );
  });

  test.each([
    ["not a number", Number.NaN],
    ["null", null],
    ["missing", undefined],
  ])("adds no age footer when the fetch time is %s", (_name, updatedAt) => {
    const caption = buildWalletCaption("ADDR", [{ ticker: "AAA", amount: "1" }], {
      explorerUrl: null,
      updatedAt,
      now: 100_000,
    });

    expect(caption).toBe(`${header}\nAAA: <code>1</code>`);
  });

  test("puts one blank line between the tokens and the age footer", () => {
    const caption = buildWalletCaption("ADDR", [{ ticker: "AAA", amount: "1" }], {
      explorerUrl: null,
      updatedAt: 1_000,
      now: 61_000,
    });

    expect(caption).toBe(`${header}\nAAA: <code>1</code>\n\n<i>Updated 1m ago</i>`);
  });

  test("puts one blank line between the address and the age footer when no token is listed", () => {
    const caption = buildWalletCaption("ADDR", [], {
      explorerUrl: null,
      updatedAt: 1_000,
      now: 61_000,
    });

    expect(caption).toBe(`${header}\n<i>Updated 1m ago</i>`);
  });

  test("shows the change only when it is a finite number", () => {
    const caption = buildWalletCaption(
      "ADDR",
      [
        { ticker: "UP", amount: "1", pnlPercent: 0.25 },
        { ticker: "BAD", amount: "2", pnlPercent: Number.NaN },
        { ticker: "NONE", amount: "3" },
      ],
      { explorerUrl: null },
    );

    expect(caption).toBe(
      `${header}\nUP: <code>1</code> +25%\nBAD: <code>2</code>\nNONE: <code>3</code>`,
    );
  });

  const tenLines: TokenDisplayLine[] = Array.from({ length: 10 }, (_unused, index) => ({
    ticker: `T${index + 1}`,
    amount: String(index + 1),
  }));
  const tickersOf = (caption: string) =>
    caption
      .split("\n")
      .filter((line) => line.includes(": <code>"))
      .map((line) => line.slice(0, line.indexOf(":")));

  test("shows the second page of tokens", () => {
    const caption = buildWalletCaption("ADDR", tenLines, {
      explorerUrl: null,
      page: 1,
      pageSize: 4,
    });

    expect(tickersOf(caption)).toEqual(["T5", "T6", "T7", "T8"]);
  });

  test("shows the last page when the page number is too high", () => {
    const caption = buildWalletCaption("ADDR", tenLines, {
      explorerUrl: null,
      page: 9,
      pageSize: 4,
    });

    expect(tickersOf(caption)).toEqual(["T9", "T10"]);
  });

  test("tells tokens with the same ticker apart on a later page", () => {
    const lines: TokenDisplayLine[] = [
      { ticker: "ONE", amount: "1" },
      { ticker: "TWO", amount: "2" },
      { ticker: "DUP", mint: "MintOne111", amount: "3" },
      { ticker: "DUP", mint: "MintTwo222", amount: "4" },
    ];

    const caption = buildWalletCaption("ADDR", lines, { explorerUrl: null, page: 1, pageSize: 2 });

    expect(caption).toBe(
      `${header}\nDUP (MintOne111): <code>3</code>\nDUP (MintTwo222): <code>4</code>`,
    );
  });

  test("keeps a token line that ends at the caption limit and drops one that passes it", () => {
    const limit = 1_024;
    const lineFor = (digits: number): TokenDisplayLine => ({
      ticker: "X",
      amount: "1".repeat(digits),
    });
    const emptyLength = buildWalletCaption("ADDR", [], { explorerUrl: null }).length;
    const fixedLength = emptyLength + "\nX: <code></code>".length;
    const digitsAtLimit = limit - fixedLength;

    const atLimit = buildWalletCaption("ADDR", [lineFor(digitsAtLimit)], { explorerUrl: null });
    const pastLimit = buildWalletCaption("ADDR", [lineFor(digitsAtLimit + 1)], {
      explorerUrl: null,
    });

    expect(atLimit).toHaveLength(limit);
    expect(atLimit).toEndWith(`X: <code>${"1".repeat(digitsAtLimit)}</code>`);
    expect(pastLimit).toBe(header);
  });
});

const buttonsOf = (keyboard: InlineKeyboard) =>
  keyboard.inline_keyboard.map((row) =>
    row.map((button) => [button.text, "callback_data" in button ? button.callback_data : null]),
  );

type ReplyCall = {
  text: string;
  options: { parse_mode?: string; reply_to_message_id?: number; reply_markup?: InlineKeyboard };
};

const makePromptContext = (
  members: Parameters<typeof fake<Context>>[0],
  replies: ReplyCall[],
  replyResult: object = { message_id: 700, chat: { id: 50 } },
): Context =>
  fake<Context>({
    reply: async (text: string, options: ReplyCall["options"]) => {
      replies.push({ text, options });
      return replyResult;
    },
    ...members,
  });

describe("showCustomAmountPrompt details", () => {
  test("sends the title, the instructions and the timeout hint as HTML", async () => {
    const replies: ReplyCall[] = [];
    const ctx = makePromptContext({ chat: { id: 50 } }, replies);

    await showCustomAmountPrompt({
      ctx,
      userId: "222",
      title: "<b>Title</b>",
      instructions: ["Send the amount."],
      examples: [],
      cancelCallback: "cancel_me",
      state: { type: "send_custom_amount" },
    });

    expect(replies).toHaveLength(1);
    const reply = itemAt(replies, 0);
    expect(reply.text).toBe(`<b>Title</b>\n\nSend the amount.\n\n${INPUT_TIMEOUT_HINT}`);
    expect(reply.options.parse_mode).toBe("HTML");
    expect(reply.options.reply_markup ? buttonsOf(reply.options.reply_markup) : []).toEqual([
      [["❌ Cancel", "cancel_me"]],
      [],
    ]);
  });

  test("lists the examples under their heading", async () => {
    const replies: ReplyCall[] = [];
    const ctx = makePromptContext({ chat: { id: 50 } }, replies);

    await showCustomAmountPrompt({
      ctx,
      userId: "222",
      title: "Title",
      instructions: ["Send the amount."],
      examples: ["• 1.5", "  ", "• MAX"],
      cancelCallback: "cancel_me",
      state: { type: "send_custom_amount" },
      footerLines: [],
    });

    expect(itemAt(replies, 0).text).toBe(
      "Title\n\nSend the amount.\n\n<b>Examples:</b>\n• 1.5\n• MAX",
    );
  });

  test("keeps the user that started the session as its owner", async () => {
    const replies: ReplyCall[] = [];
    const ctx = makePromptContext({ chat: { id: 50 } }, replies);

    await showCustomAmountPrompt({
      ctx,
      userId: "222",
      title: "Title",
      instructions: ["Send the amount."],
      cancelCallback: "cancel_me",
      state: { type: "send_custom_amount", initiatorId: "111" },
    });

    expect(getInputSession("50_700")).toEqual({
      type: "send_custom_amount",
      initiatorId: "111",
      chatId: 50,
      messageId: 700,
    });
  });

  test("stores no session when the user is unknown", async () => {
    const replies: ReplyCall[] = [];
    const ctx = makePromptContext({ chat: { id: 50 } }, replies);

    await showCustomAmountPrompt({
      ctx,
      userId: "",
      title: "Title",
      instructions: ["Send the amount."],
      cancelCallback: "cancel_me",
      state: { type: "send_custom_amount" },
    });

    expect(replies).toHaveLength(1);
    expect(getInputSession("50_700")).toBeUndefined();
  });

  test("names itself in the log when the old card cannot be edited", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const editError = new Error("Bad Request: message to edit not found");
    const replies: ReplyCall[] = [];
    const ctx = makePromptContext(
      {
        chat: { id: 50 },
        api: {
          editMessageCaption: async () => {
            throw editError;
          },
        },
      },
      replies,
    );

    await showCustomAmountPrompt({
      ctx,
      userId: "222",
      title: "Title",
      instructions: ["Send the amount."],
      cancelCallback: "cancel_me",
      state: { type: "send_custom_amount", chatId: 50, messageId: 9 },
    });

    expect(warn).toHaveBeenCalledWith(
      "showCustomAmountPrompt: editMessageCaption failed for explicit target, replying instead:",
      editError,
    );
    expect(replies).toHaveLength(1);
  });
});

describe("persistInputPrompt targets", () => {
  const promptOptions = {
    text: "Prompt",
    keyboard: new InlineKeyboard(),
    session: { type: "send_custom_amount" },
    logLabel: "test",
  };

  test("edits the stored card in its own chat, not in the chat of the update", async () => {
    const edits: Array<[number, number, string]> = [];
    const replies: ReplyCall[] = [];
    const ctx = makePromptContext(
      {
        chat: { id: 6 },
        api: {
          editMessageText: async (chatId: number, messageId: number, text: string) => {
            edits.push([chatId, messageId, text]);
          },
        },
      },
      replies,
    );

    const result = await persistInputPrompt({
      ctx,
      userState: { chatId: 5, messageId: 9 },
      ...promptOptions,
    });

    expect(edits).toEqual([[5, 9, "Prompt"]]);
    expect(replies).toHaveLength(0);
    expect(result).toEqual({ chatId: 5, messageId: 9 });
    expect(getInputSession("5_9")).toMatchObject({ chatId: 5, messageId: 9 });
  });

  test("keeps the stored chat and message when the new reply names neither", async () => {
    spyOn(console, "warn").mockImplementation(() => {});
    const replies: ReplyCall[] = [];
    const ctx = makePromptContext(
      {
        api: {
          editMessageText: async () => {
            throw new Error("Bad Request: message to edit not found");
          },
        },
      },
      replies,
      {},
    );

    const result = await persistInputPrompt({
      ctx,
      userState: { chatId: 5, messageId: 9 },
      ...promptOptions,
    });

    expect(replies).toHaveLength(1);
    expect(result).toEqual({ chatId: 5, messageId: 9 });
    expect(getInputSession("5_9")).toMatchObject({ chatId: 5, messageId: 9 });
  });

  test("stores no session when the reply has no message id and no card was stored", async () => {
    const replies: ReplyCall[] = [];
    const ctx = makePromptContext({ chat: { id: 50 } }, replies, { chat: { id: 50 } });

    const result = await persistInputPrompt({ ctx, userState: {}, ...promptOptions });

    expect(result).toEqual({ chatId: 50, messageId: undefined });
    expect(getInputSession("50_undefined")).toBeUndefined();
  });
});

describe("persistInputPromptFromContext", () => {
  test("edits the message of the pressed button by its chat and message id", async () => {
    const edits: Array<[number, number, string]> = [];
    const replies: ReplyCall[] = [];
    const ctx = makePromptContext(
      {
        chat: { id: 50 },
        from: { id: 77 },
        callbackQuery: { message: { message_id: 321, chat: { id: 50 } } },
        api: {
          editMessageText: async (chatId: number, messageId: number, text: string) => {
            edits.push([chatId, messageId, text]);
          },
        },
      },
      replies,
    );

    const result = await persistInputPromptFromContext({
      ctx,
      text: "Prompt",
      keyboard: new InlineKeyboard(),
      session: { type: "send_custom_amount" },
      logLabel: "test",
    });

    expect(edits).toEqual([[50, 321, "Prompt"]]);
    expect(replies).toEqual([]);
    expect(result).toEqual({ chatId: 50, messageId: 321 });
    expect(getInputSession("50_321")).toEqual({
      type: "send_custom_amount",
      chatId: 50,
      messageId: 321,
      initiatorId: "77",
    });
  });
});

describe("upsertWalletMenuMessage", () => {
  test("asks the user to try again when Telegram limits the edit of the card", async () => {
    const replies: ReplyCall[] = [];
    const ctx = makePromptContext(
      {
        chat: { id: 50 },
        api: {
          editMessageText: async () => {
            throw Object.assign(new Error("Too Many Requests: retry after 5"), {
              error_code: 429,
              description: "Too Many Requests: retry after 5",
            });
          },
        },
      },
      replies,
    );

    const attempt = upsertWalletMenuMessage({
      ctx,
      text: "Card",
      logLabel: "test",
      targetChatId: 50,
      targetMessageId: 9,
    });

    expect(attempt).rejects.toEqual(
      new PromptInputError(
        "Telegram could not show the wallet card. Please try your reply again in a moment.",
      ),
    );
    await attempt.catch(() => {});
    expect(replies).toEqual([]);
  });

  test("lets an error of the new message through as it is", async () => {
    const sendError = new Error("Forbidden: bot was blocked by the user");
    const ctx = fake<Context>({
      chat: { id: 50 },
      reply: async () => {
        throw sendError;
      },
    });

    const attempt = upsertWalletMenuMessage({ ctx, text: "Card", logLabel: "test" });

    expect(attempt).rejects.toBe(sendError);
    await attempt.catch(() => {});
  });

  test("sends a new message and leaves the message of the pressed button unless told to replace it", async () => {
    const edits: string[] = [];
    const replies: ReplyCall[] = [];
    const ctx = makePromptContext(
      {
        chat: { id: 50 },
        callbackQuery: { message: { message_id: 321, chat: { id: 50 } } },
        editMessageText: async (text: string) => {
          edits.push(text);
        },
      },
      replies,
    );

    const result = await upsertWalletMenuMessage({ ctx, text: "Card", logLabel: "test" });

    expect(edits).toEqual([]);
    expect(replies.map((reply) => reply.text)).toEqual(["Card"]);
    expect(result).toEqual({ messageId: 700, chatId: 50, respondedWithReply: true });
  });

  test("replaces the message of the pressed button when told to", async () => {
    const edits: string[] = [];
    const replies: ReplyCall[] = [];
    const ctx = makePromptContext(
      {
        chat: { id: 50 },
        callbackQuery: { message: { message_id: 321, chat: { id: 50 } } },
        editMessageText: async (text: string) => {
          edits.push(text);
        },
      },
      replies,
    );

    const result = await upsertWalletMenuMessage({
      ctx,
      text: "Card",
      logLabel: "test",
      allowContextEdit: true,
    });

    expect(edits).toEqual(["Card"]);
    expect(replies).toEqual([]);
    expect(result).toEqual({ messageId: 321, chatId: 50, respondedWithReply: false });
  });
});

describe("buildQuickAmountKeyboard defaults", () => {
  test("shows the four shares, the custom amount and the back button", () => {
    const keyboard = buildQuickAmountKeyboard({
      baseCallback: (value) => `amount_${value}`,
      backCallback: "back_here",
    });

    expect(buttonsOf(keyboard)).toEqual([
      [
        ["25%", "amount_25%"],
        ["50%", "amount_50%"],
      ],
      [
        ["75%", "amount_75%"],
        ["MAX", "amount_MAX"],
      ],
      [["✏️ Custom Amount", "amount_CUSTOM"]],
      [["← Back", "back_here"]],
      [],
    ]);
  });

  test("shows only the extra rows that have buttons when no share is given", () => {
    const keyboard = buildQuickAmountKeyboard({
      baseCallback: (value) => `amount_${value}`,
      backCallback: "back_here",
      percentages: [],
      includeCustom: false,
      extraRows: [[], [{ label: "0.1 SOL", value: "0.1" }]],
    });

    expect(buttonsOf(keyboard)).toEqual([
      [["0.1 SOL", "amount_0.1"]],
      [["← Back", "back_here"]],
      [],
    ]);
  });
});

describe("buildWalletActionMenu keyboards", () => {
  const formatters = {
    formatSolBalance: (lamports: number) => `${lamports} lamports`,
    formatTokenBalance: (balance: number, decimals: number) => `${balance}/${decimals}`,
  };
  const menuButtons = (
    quickActions: WalletActionQuickActions,
    balances: {
      solBalanceLamports: number;
      tokenBalances: Array<{ mint: string; ticker: string; balance: number }>;
    },
    backButton?: { label?: string; callback: string },
  ) =>
    buttonsOf(
      buildWalletActionMenu({
        title: "Title",
        walletAddress: "ADDR",
        bodyLines: [],
        balances: {
          solBalanceLamports: balances.solBalanceLamports,
          tokenBalances: balances.tokenBalances.map((token) => ({ ...token, decimals: 0 })),
        },
        formatters,
        quickActions,
        backButton,
      }).keyboard,
    );

  test("shows only the SOL button when the wallet holds no token", () => {
    const rows = menuButtons(
      { type: "token-select", actionPrefix: "pick_", includeSol: {}, emptyLabel: "Nothing here" },
      { solBalanceLamports: 5, tokenBalances: [] },
    );

    expect(rows).toEqual([[["SOL (5 lamports)", "pick_SOL"]]]);
  });

  test("shows the empty notice when the wallet has nothing to pick", () => {
    const rows = menuButtons(
      { type: "token-select", actionPrefix: "pick_", emptyLabel: "Nothing here" },
      { solBalanceLamports: 5, tokenBalances: [] },
    );

    expect(rows).toEqual([[["Nothing here", "noop"]]]);
  });

  test("uses the given SOL callback and label and gives the balance to the rule", () => {
    const seen: number[] = [];
    const rows = menuButtons(
      {
        type: "token-select",
        actionPrefix: "pick_",
        includeSol: {
          callback: "pick_native",
          label: (formatted, lamports) => `Native ${formatted} (${lamports})`,
          includeIf: (lamports) => {
            seen.push(lamports);
            return true;
          },
        },
      },
      { solBalanceLamports: 5, tokenBalances: [] },
    );

    expect(seen).toEqual([5]);
    expect(rows).toEqual([[["Native 5 lamports (5)", "pick_native"]]]);
  });

  test("leaves out the SOL button when its rule says no", () => {
    const rows = menuButtons(
      {
        type: "token-select",
        actionPrefix: "pick_",
        includeSol: { includeIf: () => false },
        emptyLabel: "Nothing here",
      },
      { solBalanceLamports: 5, tokenBalances: [] },
    );

    expect(rows).toEqual([[["Nothing here", "noop"]]]);
  });

  const threeTokens = [
    { mint: "MintOne111", ticker: "DUP", balance: 1 },
    { mint: "MintTwo222", ticker: "DUP", balance: 2 },
    { mint: "MintThree33", ticker: "LAST", balance: 3 },
  ];

  test("lists every token and tells tokens with the same ticker apart", () => {
    const rows = menuButtons(
      { type: "token-select", actionPrefix: "pick_", emptyLabel: "Nothing here" },
      { solBalanceLamports: 0, tokenBalances: threeTokens },
    );

    expect(rows).toEqual([
      [["DUP (MintOne111) (1/0)", "pick_DUP"]],
      [["DUP (MintTwo222) (2/0)", "pick_DUP"]],
      [["LAST (3/0)", "pick_LAST"]],
    ]);
  });

  test("lists no more tokens than the limit", () => {
    const rows = menuButtons(
      { type: "token-select", actionPrefix: "pick_", limit: 2 },
      { solBalanceLamports: 0, tokenBalances: threeTokens },
    );

    expect(rows).toHaveLength(2);
  });

  const wrapActions = {
    type: "wrap" as const,
    callbackPrefix: "wrap_",
    amounts: [
      { label: "0.1", value: "0.1" },
      { label: "MAX", value: "MAX" },
      { label: "1", value: "1" },
    ],
  };
  const wrapButtonRows = [
    [
      ["0.1", "wrap_0.1"],
      ["MAX", "wrap_MAX"],
    ],
    [["1", "wrap_1"]],
  ];

  test.each([
    ["at the default minimum", 10_000, undefined, false],
    ["one lamport above the default minimum", 10_001, undefined, true],
    ["below a higher minimum", 30_000, 50_000, false],
    ["above a lower minimum", 6_000, 5_000, true],
  ])("wrap buttons for a balance %s", (_name, lamports, minimumLamports, offered) => {
    const rows = menuButtons(
      { ...wrapActions, minimumLamports },
      { solBalanceLamports: lamports, tokenBalances: [] },
    );

    expect(rows).toEqual(offered ? wrapButtonRows : [[["❌ Insufficient balance", "noop"]]]);
  });

  test("adds the custom wrap action and uses the given notice", () => {
    const withCustom = menuButtons(
      { ...wrapActions, customAction: { label: "Custom", callback: "wrap_custom" } },
      { solBalanceLamports: 20_000, tokenBalances: [] },
    );
    const withNotice = menuButtons(
      { ...wrapActions, insufficientLabel: "Too little SOL" },
      { solBalanceLamports: 0, tokenBalances: [] },
    );

    expect(withCustom).toEqual([...wrapButtonRows, [["Custom", "wrap_custom"]]]);
    expect(withNotice).toEqual([[["Too little SOL", "noop"]]]);
  });

  test("names the back button when no label is given", () => {
    const rows = menuButtons(
      { type: "token-select", actionPrefix: "pick_" },
      { solBalanceLamports: 0, tokenBalances: [] },
      { callback: "go_back" },
    );

    expect(rows).toEqual([[["← Back", "go_back"]]]);
  });

  test("leaves a ready keyboard as it is when there is no back button", () => {
    const keyboard = new InlineKeyboard().text("Ready", "ready").row();
    const rows = menuButtons(
      { type: "prebuilt", keyboard },
      { solBalanceLamports: 0, tokenBalances: [] },
    );

    expect(rows).toEqual([[["Ready", "ready"]], []]);
  });

  test("ends a ready keyboard with the back button", () => {
    const keyboard = new InlineKeyboard().text("Ready", "ready").row();
    const rows = menuButtons(
      { type: "prebuilt", keyboard },
      { solBalanceLamports: 0, tokenBalances: [] },
      { label: "Home", callback: "go_home" },
    );

    expect(rows).toEqual([[["Ready", "ready"]], [["Home", "go_home"]]]);
  });
});

describe("buildWalletActionMenuForUser", () => {
  const deps = {
    requireTelegramId: () => 77n,
    getWalletAddress: () => "ADDR",
    getWalletBalances: () => ({
      solBalance: 5,
      tokenBalances: [{ mint: "MintA", ticker: "AAA", balance: 3, decimals: 0 }],
    }),
    formatSolBalance: (lamports: number) => `${lamports} lamports`,
    formatTokenBalance: (balance: number, decimals: number) => `${balance}/${decimals}`,
  };

  test("gives the wallet and its balances to the body builder and to the keyboard", async () => {
    const { menu } = await buildWalletActionMenuForUser(deps, {
      ctx: fake<Context>(),
      title: "Title",
      bodyLines: ({ walletAddress, solBalance, tokenBalances }) => [
        `${walletAddress} holds ${solBalance} and ${tokenBalances.map((token) => token.ticker).join(",")}`,
      ],
      quickActions: { type: "token-select", actionPrefix: "pick_", includeSol: {} },
    });

    expect(menu.text).toBe("Title\n\nADDR holds 5 and AAA");
    expect(buttonsOf(menu.keyboard)).toEqual([
      [["SOL (5 lamports)", "pick_SOL"]],
      [["AAA (3/0)", "pick_AAA"]],
      [["← Back to Wallet", "main_wallet"]],
    ]);
  });
});
