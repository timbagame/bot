import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Bot, Context } from "grammy";
import type { Chat, Update, User } from "grammy/types";
import { PublicKey } from "#solana";
import { createFaucetModule, type FaucetModuleDeps } from "../src/handlers/faucet";
import type { ParsedAmount } from "../src/types";
import { inferMaxPlayers } from "../src/utils/arg-parsing";
import { FaucetDatabase } from "../src/utils/faucet-database";
import { cyclicRpcError } from "./helpers/cyclic-rpc-error";
import { getTestDatabasePath, resetTestDatabase } from "./helpers/database";
import { itemAt } from "./helpers/fakes";
import { testBotInfo } from "./helpers/grammy";

// These tests drive the faucet through real grammY updates and the real faucet
// database. They check what Telegram receives and what the database keeps.

const GROUP: Chat.SupergroupChat = { id: -100, type: "supergroup", title: "Group" };
const OTHER_GROUP: Chat.SupergroupChat = { id: -200, type: "supergroup", title: "Other" };
const CREATOR: User = { id: 10, is_bot: false, first_name: "Carol", username: "creator" };
const collector = (id: number, firstName = `Collector ${id}`): User => ({
  id,
  is_bot: false,
  first_name: firstName,
});
const publicKey = new PublicKey("11111111111111111111111111111111");

const tokenAmount: ParsedAmount = {
  amount: 100,
  isSol: false,
  formattedAmount: "1 TOK",
  tokenMint: "mint",
  tokenTicker: "TOK",
  decimals: 2,
  tokenWasSpecified: false,
  requestedNativeSol: false,
};

const solAmount: ParsedAmount = {
  amount: 100_000_000,
  isSol: true,
  formattedAmount: "0.1 SOL",
  tokenMint: "So11111111111111111111111111111111111111112",
  tokenTicker: "SOL",
  decimals: 9,
  tokenWasSpecified: true,
  requestedNativeSol: true,
};

const EMPTY_TEXT = "🚰 This faucet is empty. The creator no longer has enough TOK.";
const PAYMENT_FAILED = "❌ Payment failed. Your faucet slot was released; please try again.";

type ApiCall = { method: string; payload: Record<string, unknown> };

/** Runs SQL on a second connection, as another process sharing the file would. */
const runSql = (sql: string, ...params: Array<string | number | null>): void => {
  const other = new Database(getTestDatabasePath("faucets.sqlite"));
  try {
    other.query(sql).run(...params);
  } finally {
    other.close();
  }
};

const createHarness = (overrides: Partial<FaucetModuleDeps> = {}) => {
  const database = FaucetDatabase.getInstance();
  const calls: ApiCall[] = [];
  const failures = new Map<string, Array<() => unknown>>();
  const beforeReply = new Map<string, (payload: Record<string, unknown>) => void>();
  const bot = new Bot("42:test-token", { botInfo: testBotInfo });
  let nextMessageId = 55;
  bot.api.config.use(async (_prev, method, payload) => {
    const recorded: Record<string, unknown> = JSON.parse(JSON.stringify(payload));
    calls.push({ method, payload: recorded });
    beforeReply.get(method)?.(recorded);
    const failure = failures.get(method)?.shift();
    if (failure) throw failure();
    if (method === "sendMessage") {
      return {
        ok: true,
        result: { message_id: nextMessageId++, date: 0, chat: GROUP, text: recorded["text"] },
      } as never;
    }
    return { ok: true, result: true } as never;
  });

  const state = { amount: tokenAmount, balance: 10_000, now: 1_000 };
  const parseCalls: Array<{ args: string[]; argIndex: number; chatId?: number; context?: string }> =
    [];
  const identityChecks: unknown[] = [];
  const balanceCalls: Array<{ telegramId: bigint; parsed: ParsedAmount }> = [];
  const transfers: Array<{ creatorId: bigint; parsed: object }> = [];
  const outcomeCalls: string[] = [];
  const hooks: { transfer?: (onPrepared: (signature: string) => void) => Promise<string> } = {};

  const module = createFaucetModule({
    bot,
    database,
    parseAmount: async (args, argIndex, chatId, context) => {
      parseCalls.push({ args: [...args], argIndex, chatId, context });
      return { success: true, data: state.amount };
    },
    inferMaxPlayers,
    getRequiredTelegramId: async (ctx) => {
      identityChecks.push(ctx);
      return 10n;
    },
    getBalance: async (telegramId, parsed) => {
      balanceCalls.push({ telegramId, parsed });
      return state.balance;
    },
    getRecipientPublicKey: () => publicKey,
    transfer: async (creatorId, _recipient, parsed, onPrepared) => {
      transfers.push({ creatorId, parsed });
      if (hooks.transfer) return hooks.transfer(onPrepared);
      onPrepared("signature");
      return "signature";
    },
    getTransactionOutcome: async (signature) => {
      outcomeCalls.push(signature);
      return "unknown";
    },
    isTransactionOutcomeUnknown: (error) =>
      error instanceof Error && error.message.includes("confirmation timeout"),
    formatAmountError: () => "invalid amount",
    now: () => state.now,
    ...overrides,
  });
  module.registerCallbacks();
  bot.command("faucet", (ctx) => module.handleCommand(ctx));

  let updateId = 0;
  const faucetMessageId = (id = 1): number => database.getFaucet(id)?.message_id ?? 0;
  const command = (text: string, from: User = CREATOR) =>
    bot.handleUpdate({
      update_id: ++updateId,
      message: {
        message_id: 50,
        date: 0,
        chat: GROUP,
        text,
        entities: [{ type: "bot_command", offset: 0, length: "/faucet".length }],
        from,
      },
    });
  const click = (data: string, from: User, chat: Chat.SupergroupChat = GROUP) =>
    bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: `callback-${updateId}`,
        chat_instance: "instance",
        from,
        data,
        message: { message_id: faucetMessageId(), date: 0, chat, text: "faucet" },
      },
    });
  const context = (update: Omit<Update, "update_id">) =>
    new Context({ update_id: ++updateId, ...update }, bot.api, testBotInfo);
  const callsTo = (method: string) =>
    calls.filter((call) => call.method === method).map((call) => call.payload);

  return {
    bot,
    module,
    database,
    calls,
    failures,
    beforeReply,
    state,
    parseCalls,
    identityChecks,
    balanceCalls,
    transfers,
    outcomeCalls,
    hooks,
    command,
    click,
    context,
    callsTo,
    faucetMessageId,
  };
};

let warnSpy: ReturnType<typeof spyOn>;
let logSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  resetTestDatabase("faucets.sqlite");
  FaucetDatabase.resetForTesting();
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
  FaucetDatabase.resetForTesting();
  resetTestDatabase("faucets.sqlite");
});

const lastAnswer = (h: ReturnType<typeof createHarness>) =>
  itemAt(h.callsTo("answerCallbackQuery"), -1);

describe("/faucet command", () => {
  test("posts the full faucet message with its two buttons", async () => {
    const h = createHarness();
    h.state.amount = {
      ...tokenAmount,
      amount: 1_234_567,
      decimals: 6,
      formattedAmount: "1.234567 TOK",
    };
    h.state.balance = 4_938_268;

    await h.command("/faucet 1.234567 4");

    expect(h.identityChecks).toHaveLength(1);
    expect(h.parseCalls).toEqual([
      { args: ["/faucet", "1.234567", "4"], argIndex: 1, chatId: -100, context: "tip" },
    ]);
    expect(h.callsTo("sendMessage")).toEqual([
      {
        chat_id: -100,
        text: [
          "🚰 <b>Collect 1.234567 TOK</b>",
          "",
          "Remaining: <b>4.938268/4.938268 TOK</b>",
          "Collected by: <b>0/4 users</b>",
          "⬜⬜⬜⬜",
        ].join("\n"),
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Collect", callback_data: "faucet:claim:1" },
              { text: "🚫 Cancel", callback_data: "faucet:cancel:1" },
            ],
          ],
        },
      },
    ]);
    expect(h.database.getFaucet(1)).toMatchObject({
      creator_display_name: "@creator",
      message_id: 55,
      max_claims: 4,
    });
  });

  test("a cancelled faucet shows its status line and no buttons", async () => {
    const h = createHarness();
    await h.command("/faucet 1 4");

    await h.click("faucet:cancel:1", CREATOR);

    expect(lastAnswer(h)).toEqual({ callback_query_id: "callback-2", text: "Faucet cancelled." });
    expect(h.callsTo("editMessageText")).toEqual([
      {
        chat_id: -100,
        message_id: 55,
        text: [
          "🚰 <b>Collect 1 TOK</b>",
          "",
          "Remaining: <b>4/4 TOK</b>",
          "Collected by: <b>0/4 users</b>",
          "⬜⬜⬜⬜",
          "",
          "🚫 Cancelled",
        ].join("\n"),
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [[]] },
      },
    ]);
  });

  test.each(["/faucet   2   4", "/faucet 2 4  "])(
    "extra spaces in %p do not add empty arguments",
    async (text) => {
      const h = createHarness();

      await h.command(text);

      expect(h.parseCalls.map((call) => call.args)).toEqual([["/faucet", "2", "4"]]);
      expect(h.database.getFaucet(1)?.max_claims).toBe(4);
    },
  );

  test.each([
    ["/faucet 1 $ 4", "$1 worth of TOK"],
    ["/faucet $1$5 4", "$1$5 worth of TOK"],
    ["/faucet 1$5$ 4", "$1$5 worth of TOK"],
    ["/faucet 5", "1 TOK"],
    ["/faucet $ 4", "1 TOK"],
  ])("%s shows %s", async (text, display) => {
    const h = createHarness();

    await h.command(text);

    expect(h.database.getFaucet(1)?.display_amount).toBe(display);
  });

  test("without an amount it shows the usage only to the sender", async () => {
    const h = createHarness();

    await h.command("/faucet");

    expect(h.parseCalls).toEqual([]);
    expect(h.callsTo("sendMessage")).toEqual([
      {
        chat_id: -100,
        text:
          "Usage: <code>/faucet &lt;amount&gt; [USD|TOKEN] [users]</code>\n" +
          "Examples: <code>/faucet $1 4</code>, <code>/faucet 1 USD 4</code>, " +
          "<code>/faucet 1 TIMBA 4</code>",
        parse_mode: "HTML",
        ephemeral_message_parameters: { receiver_user_id: 10 },
      },
    ]);
  });

  test("an update without message text gets the usage", async () => {
    const h = createHarness();
    const ctx = h.context({
      callback_query: {
        id: "no-text",
        chat_instance: "instance",
        from: CREATOR,
        data: "faucet",
        message: { message_id: 7, date: 0, chat: GROUP, text: "menu" },
      },
    });

    await h.module.handleCommand(ctx);

    expect(h.parseCalls).toEqual([]);
    expect(String(itemAt(h.callsTo("sendMessage"), 0)["text"])).toStartWith("Usage:");
  });

  test("does nothing when the sender has no Telegram id", async () => {
    const h = createHarness({ getRequiredTelegramId: async () => null });

    await h.command("/faucet 1 4");

    expect(h.calls).toEqual([]);
    expect(h.parseCalls).toEqual([]);
    expect(h.database.getFaucet(1)).toBeNull();
  });

  test("refuses a faucet whose total is zero", async () => {
    const h = createHarness();
    h.state.amount = { ...tokenAmount, amount: 0 };

    await h.command("/faucet 0 4");

    expect(h.database.getFaucet(1)).toBeNull();
    expect(h.balanceCalls).toEqual([]);
    expect(itemAt(h.callsTo("sendMessage"), 0)["text"]).toBe(
      "❌ The total faucet amount is too large.",
    );
  });

  test("names the creator by id when the Telegram name is blank", async () => {
    const h = createHarness();

    await h.command("/faucet 1 4", { id: 10, is_bot: false, first_name: " " });

    expect(h.database.getFaucet(1)?.creator_display_name).toBe("User 10");
  });
});

describe("faucet rendering", () => {
  test("render skips an unknown faucet and a faucet without a message", async () => {
    const h = createHarness();
    const ctx = h.context({
      message: { message_id: 1, date: 0, chat: GROUP, from: CREATOR, text: "x" },
    });
    h.database.createFaucet({
      creatorId: 10n,
      chatId: -100,
      creatorDisplayName: "@creator",
      tokenMint: "mint",
      tokenTicker: "TOK",
      decimals: 2,
      isSol: false,
      amountPerClaim: 100,
      maxClaims: 4,
      displayAmount: "1 TOK",
      createdAt: 1_000,
      expiresAt: 100_000,
    });

    await h.module.render(ctx, 999);
    await h.module.render(ctx, 1);

    expect(h.calls).toEqual([]);
  });
});

describe("faucet claims", () => {
  test("a claim pays, edits the faucet message and sends the claimant a message", async () => {
    const h = createHarness();
    await h.command("/faucet 1 4");

    await h.click("faucet:claim:1", collector(20));

    expect(lastAnswer(h)).toEqual({ callback_query_id: "callback-2" });
    expect(itemAt(h.balanceCalls, 1)).toEqual({
      telegramId: 10n,
      parsed: {
        amount: 100,
        isSol: false,
        formattedAmount: "1 TOK",
        tokenMint: "mint",
        tokenTicker: "TOK",
        decimals: 2,
        tokenWasSpecified: true,
        requestedNativeSol: false,
      },
    });
    expect(h.transfers).toEqual([
      { creatorId: 10n, parsed: { amount: 100, isSol: false, tokenMint: "mint", decimals: 2 } },
    ]);
    expect(h.callsTo("editMessageText")).toEqual([
      {
        chat_id: -100,
        message_id: 55,
        text: [
          "🚰 <b>Collect 1 TOK</b>",
          "",
          "Remaining: <b>3/4 TOK</b>",
          "Collected by: <b>1/4 users</b>",
          'Collectors: <a href="tg://user?id=20">Collector 20</a>',
          "🟩⬜⬜⬜",
        ].join("\n"),
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Collect", callback_data: "faucet:claim:1" },
              { text: "🚫 Cancel", callback_data: "faucet:cancel:1" },
            ],
          ],
        },
      },
    ]);
    expect(itemAt(h.callsTo("sendMessage"), -1)).toEqual({
      chat_id: 20,
      text: "🚰 You collected <b>1 TOK</b> from <b>@creator</b>.",
      parse_mode: "HTML",
    });
    expect(h.database.getClaim(1, 20n)).toMatchObject({
      status: "paid",
      notification_status: "sent",
    });
  });

  test("a SOL faucet checks and pays native SOL", async () => {
    const h = createHarness();
    h.state.amount = solAmount;
    h.state.balance = 10_000_000_000;
    await h.command("/faucet 0.1 SOL 4");

    await h.click("faucet:claim:1", collector(20));

    expect(itemAt(h.balanceCalls, 1).parsed).toEqual({
      amount: 100_000_000,
      isSol: true,
      formattedAmount: "0.1 SOL",
      tokenMint: "So11111111111111111111111111111111111111112",
      tokenTicker: "SOL",
      decimals: 9,
      tokenWasSpecified: true,
      requestedNativeSol: true,
    });
    expect(h.transfers).toEqual([
      {
        creatorId: 10n,
        parsed: {
          amount: 100_000_000,
          isSol: true,
          tokenMint: "So11111111111111111111111111111111111111112",
          decimals: 9,
        },
      },
    ]);
  });

  test("names the claimant by id when the Telegram name is blank", async () => {
    const h = createHarness();
    await h.command("/faucet 1 4");

    await h.click("faucet:claim:1", collector(20, " "));

    expect(h.database.getClaim(1, 20n)?.claimant_display_name).toBe("User 20");
  });

  test("names the creator generically when the faucet has no stored name", async () => {
    const h = createHarness();
    await h.command("/faucet 1 4");
    runSql("UPDATE faucets SET creator_display_name = NULL WHERE id = 1");

    await h.click("faucet:claim:1", collector(20));

    expect(itemAt(h.callsTo("sendMessage"), -1)["text"]).toBe(
      "🚰 You collected <b>1 TOK</b> from <b>the faucet creator</b>.",
    );
  });

  test("a balance equal to one claim still pays", async () => {
    const h = createHarness();
    await h.command("/faucet 1 4");
    h.state.balance = 100;

    await h.click("faucet:claim:1", collector(20));

    expect(h.database.getClaim(1, 20n)?.status).toBe("paid");
    expect(h.database.getFaucet(1)?.status).toBe("active");
  });

  test("a balance below one claim empties the faucet", async () => {
    const h = createHarness();
    await h.command("/faucet 1 4");
    h.state.balance = 99;

    await h.click("faucet:claim:1", collector(20));

    expect(h.transfers).toEqual([]);
    expect(h.database.getClaim(1, 20n)).toMatchObject({
      status: "failed",
      last_error: "faucet creator balance is insufficient",
    });
    expect(h.database.getFaucet(1)?.status).toBe("empty");
    expect(itemAt(h.callsTo("sendMessage"), -1)).toEqual({
      chat_id: -100,
      text: EMPTY_TEXT,
      parse_mode: "HTML",
      reply_to_message_id: 55,
    });
  });

  const loggedFunction = Object.assign(() => {}, { logs: ["insufficient lamports"] });

  test.each<[string, unknown, "empty" | "failed"]>([
    ["an Error whose message names the missing funds", new Error("Insufficient funds"), "empty"],
    ["an Error with a null cause", Object.assign(new Error("boom"), { cause: null }), "failed"],
    ["an Error that is its own cause", cyclicRpcError("boom"), "failed"],
    ["a thrown number", 5, "failed"],
    ["a thrown function with funds logs", loggedFunction, "failed"],
  ])("a transfer that throws %s leaves the faucet %s", async (_name, thrown, outcome) => {
    const h = createHarness();
    await h.command("/faucet 1 4");
    h.hooks.transfer = async () => {
      throw thrown;
    };

    await h.click("faucet:claim:1", collector(20));

    expect(h.database.getClaim(1, 20n)?.status).toBe("failed");
    if (outcome === "empty") {
      expect(h.database.getFaucet(1)?.status).toBe("empty");
      expect(itemAt(h.callsTo("sendMessage"), -1)).toEqual({
        chat_id: -100,
        text: EMPTY_TEXT,
        parse_mode: "HTML",
        reply_to_message_id: 55,
      });
    } else {
      expect(h.database.getFaucet(1)?.status).toBe("active");
      expect(itemAt(h.callsTo("sendMessage"), -1)["text"]).toBe(PAYMENT_FAILED);
    }
  });

  test("a confirmation timeout before the transfer was submitted releases the claim", async () => {
    const h = createHarness();
    await h.command("/faucet 1 4");
    h.hooks.transfer = async () => {
      throw new Error("confirmation timeout");
    };

    await h.click("faucet:claim:1", collector(20));

    expect(h.database.getClaim(1, 20n)?.status).toBe("failed");
    expect(itemAt(h.callsTo("sendMessage"), -1)["text"]).toBe(PAYMENT_FAILED);
  });

  test("a claim row removed during the transfer still ends with the failure reply", async () => {
    const h = createHarness();
    await h.command("/faucet 1 4");
    h.hooks.transfer = async () => {
      runSql("DELETE FROM faucet_claims WHERE faucet_id = 1 AND telegram_id = '20'");
      throw new Error("boom");
    };

    await h.click("faucet:claim:1", collector(20));

    expect(h.database.getClaim(1, 20n)).toBeNull();
    expect(itemAt(h.callsTo("sendMessage"), -1)["text"]).toBe(PAYMENT_FAILED);
  });

  test("reconciliation leaves a claim alone while its own transfer is still running", async () => {
    const h = createHarness();
    await h.command("/faucet 1 4");
    let reconciled = -1;
    h.hooks.transfer = async (onPrepared) => {
      onPrepared("signature");
      reconciled = await h.module.reconcile();
      return "signature";
    };

    await h.click("faucet:claim:1", collector(20));

    expect(reconciled).toBe(0);
    expect(h.outcomeCalls).toEqual([]);
    expect(h.database.getClaim(1, 20n)?.status).toBe("paid");
  });

  test("reconciliation edits the faucet after a submitted transfer failed", async () => {
    const h = createHarness({ getTransactionOutcome: async () => "failed" });
    await h.command("/faucet 1 4");
    h.database.reserveClaim(1, 20n, 1_000, "Collector 20");
    h.database.recordClaimSignature(1, 20n, "signature", 1_000);

    expect(await h.module.reconcile()).toBe(1);

    expect(h.database.getClaim(1, 20n)?.status).toBe("failed");
    expect(h.callsTo("editMessageText")).toHaveLength(1);
    expect(itemAt(h.callsTo("editMessageText"), 0)["text"]).toContain(
      "Collected by: <b>0/4 users</b>",
    );
  });
});

describe("faucet claim refusals", () => {
  type Setup = (h: ReturnType<typeof createHarness>) => Promise<unknown> | void;
  test.each<[string, Setup, string, User, string, number]>([
    [
      "an unknown faucet",
      () => {},
      "faucet:claim:999",
      collector(20),
      "This faucet no longer exists.",
      0,
    ],
    [
      "a cancelled faucet",
      (h) => h.click("faucet:cancel:1", CREATOR),
      "faucet:claim:1",
      collector(20),
      "This faucet is no longer active.",
      1,
    ],
    [
      "an expired faucet",
      (h) => {
        h.state.now = 10_000_000_000;
      },
      "faucet:claim:1",
      collector(20),
      "This faucet has expired.",
      0,
    ],
    [
      "a faucet with every slot taken",
      (h) => {
        h.database.reserveClaim(1, 20n, 1_000);
        h.database.reserveClaim(1, 21n, 1_000);
        h.database.reserveClaim(1, 22n, 1_000);
        h.database.reserveClaim(1, 23n, 1_000);
      },
      "faucet:claim:1",
      collector(24),
      "This faucet has already been fully collected.",
      0,
    ],
    [
      "the creator's own faucet",
      () => {},
      "faucet:claim:1",
      CREATOR,
      "You cannot collect your own faucet.",
      0,
    ],
    [
      "a second claim by the same user",
      (h) => h.click("faucet:claim:1", collector(20)),
      "faucet:claim:1",
      collector(20),
      "You already collected from this faucet.",
      1,
    ],
  ])("%s is refused with an alert", async (_name, setup, data, from, text, editsBefore) => {
    const h = createHarness();
    await h.command("/faucet 1 4");
    await setup(h);
    expect(h.callsTo("editMessageText")).toHaveLength(editsBefore);

    await h.click(data, from);

    expect(lastAnswer(h)).toMatchObject({ text, show_alert: true });
    const edits = h.callsTo("editMessageText");
    if (text === "This faucet has expired.") {
      expect(edits).toHaveLength(editsBefore + 1);
      expect(String(itemAt(edits, -1)["text"])).toEndWith("\n\n⌛ Expired");
    } else {
      expect(edits).toHaveLength(editsBefore);
    }
  });

  test("a button from another chat with the same message id is refused", async () => {
    const h = createHarness();
    await h.command("/faucet 1 4");

    await h.click("faucet:claim:1", collector(20), OTHER_GROUP);

    expect(lastAnswer(h)).toMatchObject({
      text: "This faucet button is no longer valid.",
      show_alert: true,
    });
    expect(h.database.getClaim(1, 20n)).toBeNull();
  });

  test("a claim that is still processing gets a silent answer", async () => {
    const answers: unknown[][] = [];
    const h = createHarness({
      answerCallback: async (_ctx, ...rest) => {
        answers.push(rest);
      },
    });
    await h.command("/faucet 1 4");
    h.database.reserveClaim(1, 20n, 1_000);

    await h.click("faucet:claim:1", collector(20));

    expect(answers).toEqual([[]]);
    expect(h.callsTo("answerCallbackQuery")).toEqual([]);
    expect(h.transfers).toEqual([]);
  });

  test("a claim from a plain message checks the faucet without a button", async () => {
    const answers: unknown[][] = [];
    const h = createHarness({
      answerCallback: async (_ctx, ...rest) => {
        answers.push(rest);
      },
    });
    const ctx = h.context({
      message: { message_id: 1, date: 0, chat: GROUP, from: collector(20), text: "claim" },
    });

    await h.module.handleClaim(ctx, 999);

    expect(answers).toEqual([["This faucet no longer exists.", true]]);
  });

  test("claim and cancel ignore an update without a sender", async () => {
    const h = createHarness();
    await h.command("/faucet 1 4");
    const before = h.calls.length;
    const ctx = h.context({
      channel_post: {
        message_id: 1,
        date: 0,
        chat: { id: -300, type: "channel", title: "Channel" },
        text: "post",
      },
    });

    await h.module.handleClaim(ctx, 1);
    await h.module.handleCancel(ctx, 1);

    expect(h.calls).toHaveLength(before);
    expect(h.database.getFaucet(1)?.status).toBe("active");
  });
});

describe("faucet cancel refusals", () => {
  type Setup = (h: ReturnType<typeof createHarness>) => Promise<unknown> | void;
  test.each<[string, Setup, string, User, string]>([
    ["an unknown faucet", () => {}, "faucet:cancel:999", CREATOR, "This faucet no longer exists."],
    [
      "a cancelled faucet",
      (h) => h.click("faucet:cancel:1", CREATOR),
      "faucet:cancel:1",
      CREATOR,
      "This faucet is no longer active.",
    ],
    [
      "a faucet with a claim in progress",
      (h) => {
        h.database.reserveClaim(1, 20n, 1_000);
      },
      "faucet:cancel:1",
      CREATOR,
      "A claim is processing. Try cancelling again in a moment.",
    ],
    [
      "another user's faucet",
      () => {},
      "faucet:cancel:1",
      collector(20),
      "Only the faucet creator can cancel it.",
    ],
  ])("%s is refused with an alert", async (_name, setup, data, from, text) => {
    const h = createHarness();
    await h.command("/faucet 1 4");
    await setup(h);

    await h.click(data, from);

    expect(lastAnswer(h)).toMatchObject({ text, show_alert: true });
  });
});

describe("faucet claim notifications", () => {
  const createRow = (h: ReturnType<typeof createHarness>) =>
    h.database.createFaucet({
      creatorId: 10n,
      chatId: -100,
      creatorDisplayName: "@creator",
      tokenMint: "mint",
      tokenTicker: "TOK",
      decimals: 2,
      isSol: false,
      amountPerClaim: 100,
      maxClaims: 4,
      displayAmount: "1 TOK",
      createdAt: 1_000,
      expiresAt: 100_000,
    });
  const paidClaim = (
    h: ReturnType<typeof createHarness>,
    faucetId: number,
    telegramId: bigint,
    at: number,
  ) => {
    h.database.reserveClaim(faucetId, telegramId, at);
    h.database.completeClaim(faucetId, telegramId, `signature-${telegramId}`, at);
  };

  test.each<[string, (h: ReturnType<typeof createHarness>) => void]>([
    ["already notified elsewhere", (h) => h.database.markNotificationSent(2, 21n)],
    [
      "removed",
      () => runSql("DELETE FROM faucet_claims WHERE faucet_id = 2 AND telegram_id = '21'"),
    ],
    ["in a removed faucet", () => runSql("DELETE FROM faucets WHERE id = 2")],
  ])(
    "a pending claim %s while an earlier message is sending gets no message",
    async (_name, change) => {
      const h = createHarness();
      createRow(h);
      createRow(h);
      paidClaim(h, 1, 20n, 1_000);
      paidClaim(h, 2, 21n, 1_001);
      h.beforeReply.set("sendMessage", (payload) => {
        if (payload["chat_id"] === 20) change(h);
      });

      await h.module.reconcile();

      expect(h.callsTo("sendMessage").map((payload) => payload["chat_id"])).toEqual([20]);
      expect(h.database.getClaim(1, 20n)?.notification_status).toBe("sent");
      // The skipped claim records no failed attempt.
      expect(warnSpy).not.toHaveBeenCalled();
    },
  );

  const refusalFunction = Object.assign(() => {}, { error_code: 403 });
  test.each<[string, unknown, "pending" | "failed", number | null, string]>([
    ["null", null, "pending", 61_000, "null"],
    ["a string", "network down", "pending", 61_000, "network down"],
    [
      "a function with a Telegram refusal code",
      refusalFunction,
      "pending",
      61_000,
      String(refusalFunction),
    ],
    ["a Telegram refusal", { error_code: 403 }, "failed", null, "[object Object]"],
  ])(
    "a claimant message that fails with %s is recorded",
    async (_name, thrown, status, nextAttempt, message) => {
      const h = createHarness();
      await h.command("/faucet 1 4");
      h.failures.set("sendMessage", [() => thrown]);

      await h.click("faucet:claim:1", collector(20));

      expect(h.database.getClaim(1, 20n)).toMatchObject({
        status: "paid",
        notification_status: status,
        notification_next_attempt_at: nextAttempt,
        notification_error: message,
        notification_attempts: 1,
      });
      expect(warnSpy).toHaveBeenCalledWith("Failed to notify faucet claimant 20:", thrown);
    },
  );
});
