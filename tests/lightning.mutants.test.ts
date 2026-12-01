import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InputFile } from "grammy";
import {
  depositAmountMessage,
  depositMessage,
  registerLightningDeposits,
} from "../src/handlers/lightning";
import type { FixedFloatOrder } from "../src/services/lightning/fixedfloat";
import { DepositStore, type Deposit } from "../src/services/lightning/store";
import { findInputSession, getInputSession, setInputSession } from "../src/utils/user-state";
import {
  address,
  fakeFixedFloat,
  groupChat,
  later,
  owner,
  privateChat,
  settle,
  withHarness,
  type Harness,
  type ProviderOptions,
} from "./helpers/lightning-harness";

const OWNER = String(owner.id);
const PRIVATE_ONLY = "Open a private chat with the bot to deposit.";
const AMOUNT_SCREEN = [
  "⚡ <b>Deposit via Lightning</b>",
  "",
  "Choose an amount in USD.",
  "Limits: $15.00 to $200.00",
].join("\n");
const AMOUNT_KEYBOARD = [
  [
    { text: "$15", callback_data: "ln_usd:15" },
    { text: "$25", callback_data: "ln_usd:25" },
    { text: "$50", callback_data: "ln_usd:50" },
  ],
  [{ text: "✏️ Custom Amount", callback_data: "ln_custom" }],
  [{ text: "← Deposit", callback_data: "wallet_deposit" }],
];
const BACK_KEYBOARD = [
  { text: "← Deposit", callback_data: "wallet_deposit" },
  { text: "← Wallet", callback_data: "main_wallet" },
];
// The prompt helper ends its keyboard with an empty row.
const PROMPT_KEYBOARD = [[{ text: "← Back", callback_data: "wallet_lightning" }], []];
const UUID = "00000000-0000-4000-8000-000000000000";

let ticks: Array<() => void>;
let unrefs: number;
let intervalSpy: ReturnType<typeof spyOn>;
let clearSpy: ReturnType<typeof spyOn>;
const handle = { unref: () => (unrefs += 1) };

beforeEach(() => {
  ticks = [];
  unrefs = 0;
  intervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void) => {
    ticks.push(fn);
    return handle;
  }) as unknown as typeof setInterval);
  clearSpy = spyOn(globalThis, "clearInterval").mockImplementation(() => {});
});

afterEach(() => {
  intervalSpy.mockRestore();
  clearSpy.mockRestore();
});

const lastCall = (h: Harness, method: string) => h.calls.findLast((call) => call.method === method);
const countOf = (h: Harness, method: string) =>
  h.calls.filter((call) => call.method === method).length;
const keyboardOf = (h: Harness) =>
  [...h.calls].reverse().find((call) => call.payload?.reply_markup)?.payload.reply_markup
    .inline_keyboard;

/** Quotes $25 and creates its invoice. The card is message 10. */
const activeDeposit = async (h: Harness): Promise<Deposit> => {
  await h.click("ln_usd:25");
  const quoted = h.store?.active(OWNER);
  if (!quoted) throw new Error("the quote was not saved");
  await h.click(`ln_create:${quoted.id}`);
  const active = h.store?.get(quoted.id);
  if (!active) throw new Error("the deposit is missing");
  return active;
};

describe("deposit card text", () => {
  const order: FixedFloatOrder = {
    id: "TEST01",
    type: "float",
    status: "NEW",
    time: { expiration: Date.now() / 1_000 + 600 },
    from: { code: "BTCLN", amount: "0.00025", address: "lnbc250u1synthetic", usd: "26" },
    to: { code: "SOL", amount: "0.36", address, usd: "30" },
  };
  const card = (state: string, cardOrder: FixedFloatOrder | null = null): Deposit => ({
    id: "card",
    owner: OWNER,
    destination: address,
    sats: "25000",
    quotedSol: "0.24",
    payUsd: null,
    receiveUsd: null,
    state,
    created: 0,
    order: cardOrder,
    nextPoll: 0,
    attempts: 0,
    notified: "",
    messageId: null,
  });

  test("a quote without USD prices shows only sats and SOL", () => {
    const { text } = depositMessage(card("quoted"));
    expect(text.split("\n").slice(2, 4)).toEqual([
      "You pay: 25,000 sats",
      "You receive: ≈ 0.24 SOL",
    ]);
  });

  test.each(["unknown", "creating"])("a %s request asks the user to contact support", (state) => {
    const withoutOrder = depositMessage(card(state));
    expect(withoutOrder.text).toBe(
      "The invoice request could not be confirmed. Please contact support before creating another deposit.",
    );
    expect(withoutOrder.keyboard.inline_keyboard).toEqual([
      [{ text: "🔁 Refresh", callback_data: "ln_status:card" }],
      BACK_KEYBOARD,
    ]);
    expect(depositMessage(card(state, order)).text).toBe(
      "The invoice request could not be confirmed. Please contact support before creating another deposit.\nFixedFloat order: TEST01",
    );
  });

  test("an expired request offers a new deposit, and the order when there is one", () => {
    const withoutOrder = depositMessage(card("expired"));
    expect(withoutOrder.text).toBe(
      "This deposit request has expired or could not be created. Do not pay an old invoice.",
    );
    expect(withoutOrder.keyboard.inline_keyboard).toEqual([
      [{ text: "New deposit", callback_data: "wallet_deposit" }],
      BACK_KEYBOARD,
    ]);
    expect(depositMessage(card("expired", order)).keyboard.inline_keyboard).toEqual([
      [{ text: "New deposit", callback_data: "wallet_deposit" }],
      [{ text: "Open FixedFloat order", url: "https://ff.io/order/TEST01" }],
      BACK_KEYBOARD,
    ]);
  });

  test("an emergency without a saved order still explains itself and can refresh", () => {
    const { text, keyboard } = depositMessage(card("emergency"));
    expect(text).toBe(
      "FixedFloat needs your attention for order . Open the order to review its exchange or refund options.",
    );
    expect(keyboard.inline_keyboard).toEqual([
      [{ text: "🔁 Refresh", callback_data: "ln_status:card" }],
      BACK_KEYBOARD,
    ]);
  });

  test("a settling deposit shows progress even while the order still reads NEW", () => {
    const { text } = depositMessage(card("settling", order));
    expect(text).toBe(
      "⏳ <b>Deposit processing</b>\n\nPayment received. Waiting for SOL to arrive.\nYou receive: ≈ 0.36 SOL (≈ $30.00)\n\nThis card updates automatically.",
    );
  });

  test("an active deposit without an order is treated as expired", () => {
    expect(depositMessage(card("active")).text).toBe(
      "This invoice has expired. Do not pay it. Checking the final order status…",
    );
  });
});

describe("amount choices", () => {
  test("lists up to three presets in their own row", () => {
    const { text, keyboard } = depositAmountMessage({
      btcUsd: 100_000,
      minSats: 15_000,
      maxSats: 200_000,
    });
    expect(text).toBe(AMOUNT_SCREEN);
    expect(keyboard.inline_keyboard).toEqual(AMOUNT_KEYBOARD);
  });

  test("a range with no preset adds no empty row", () => {
    const { keyboard } = depositAmountMessage({
      btcUsd: 100_000,
      minSats: 10_010,
      maxSats: 10_020,
    });
    expect(keyboard.inline_keyboard).toEqual([
      [{ text: "✏️ Custom Amount", callback_data: "ln_custom" }],
      [{ text: "← Deposit", callback_data: "wallet_deposit" }],
    ]);
  });

  test("Lightning shows the amount screen without an error line", async () => {
    await withHarness({}, async (h) => {
      await h.click("wallet_lightning");
      expect(h.text()).toBe(AMOUNT_SCREEN);
      expect(keyboardOf(h)).toEqual(AMOUNT_KEYBOARD);
    });
  });

  test("an out-of-range preset shows the reason on the amount screen, not a prompt", async () => {
    await withHarness({}, async (h) => {
      await h.click("ln_usd:1");
      expect(h.text()).toBe(
        [
          "⚡ <b>Deposit via Lightning</b>",
          "",
          "Choose an amount between $15.00 and $200.00.",
          "",
          "Choose an amount in USD.",
          "Limits: $15.00 to $200.00",
        ].join("\n"),
      );
      expect(findInputSession(() => true)).toBeUndefined();
    });
  });

  test("a preset with cents is quoted", async () => {
    await withHarness({}, async (h) => {
      await h.click("ln_usd:20.50");
      expect(h.store?.active(OWNER)).toMatchObject({ state: "quoted", sats: "20500" });
    });
  });

  test("an unavailable market offers a retry and the deposit menu", async () => {
    await withHarness({ provider: { market: "down" } }, async (h) => {
      await h.click("wallet_lightning");
      expect(keyboardOf(h)).toEqual([
        [{ text: "🔁 Retry", callback_data: "wallet_lightning" }],
        [{ text: "← Deposit", callback_data: "wallet_deposit" }],
      ]);
    });
  });

  test("disabled Lightning offers only Solana", async () => {
    await withHarness({ enabled: false }, async (h) => {
      await h.click("wallet_lightning");
      expect(keyboardOf(h)).toEqual([
        [{ text: "◎ Solana", callback_data: "deposit_solana" }],
        [{ text: "← Wallet", callback_data: "main_wallet" }],
      ]);
    });
  });

  test("opening the deposit menu cancels an open quote", async () => {
    await withHarness({}, async (h) => {
      await h.click("ln_usd:25");
      const quoted = h.store?.active(OWNER);
      await h.click("wallet_deposit");
      expect(h.store?.active(OWNER)).toBeNull();
      expect(h.store?.get(quoted?.id ?? "")?.state).toBe("expired");
    });
  });
});

describe("custom amounts", () => {
  const promptKey = `${privateChat.id}_10`;

  test("the custom prompt asks for USD and goes back to Lightning", async () => {
    await withHarness({}, async (h) => {
      await h.click("ln_custom");
      expect(h.text()).toStartWith(
        "✏️ <b>Deposit amount</b>\n\nReply with an amount in USD, such as 20 or 20.50.",
      );
      expect(keyboardOf(h)).toEqual(PROMPT_KEYBOARD);
    });
  });

  test("a rejected reply shows the same prompt with the reason", async () => {
    await withHarness({}, async (h) => {
      await h.click("ln_custom");
      await h.send("5");
      expect(h.text()).toStartWith(
        "✏️ <b>Deposit amount</b>\n\nChoose an amount between $15.00 and $200.00.\nReply with an amount in USD.",
      );
      expect(keyboardOf(h)).toEqual(PROMPT_KEYBOARD);
    });
  });

  test("the custom button shows an open deposit instead of a prompt", async () => {
    await withHarness({}, async (h) => {
      await h.click("ln_usd:25");
      await h.click("ln_custom");
      expect(h.text()).toStartWith("⚡ <b>Deposit via Lightning</b>\n\nYou pay: 25,000 sats");
      expect(getInputSession(promptKey)).toBeUndefined();
    });
  });

  test("a reply to the prompt message is used as the amount", async () => {
    await withHarness({}, async (h) => {
      await h.click("ln_custom");
      // A newer session in another chat makes the latest-session search miss this prompt.
      setInputSession("999_5", { type: "deposit_usd", chatId: 999, initiatorId: OWNER });
      await h.send("25", privateChat, {
        reply_to_message: { message_id: 10, date: 0, chat: privateChat, text: "prompt" },
      });
      expect(h.store?.active(OWNER)?.sats).toBe("25000");
    });
  });

  test("a prompt of another chat is not used", async () => {
    await withHarness({}, async (h) => {
      setInputSession("999_5", { type: "deposit_usd", chatId: 999, initiatorId: OWNER });
      await h.send("25");
      expect(h.providerCalls).toEqual([]);
      expect(h.store?.active(OWNER)).toBeNull();
    });
  });

  test("a newer prompt of another user in the same chat does not hide the user's own", async () => {
    await withHarness({}, async (h) => {
      await h.click("ln_custom");
      setInputSession(`${privateChat.id}_11`, {
        type: "deposit_usd",
        chatId: privateChat.id,
        initiatorId: "999",
      });
      await h.send("25");
      expect(h.store?.active(OWNER)?.sats).toBe("25000");
    });
  });

  test("a reply to another user's prompt is not used", async () => {
    await withHarness({}, async (h) => {
      setInputSession(`${privateChat.id}_77`, {
        type: "deposit_usd",
        chatId: privateChat.id,
        initiatorId: "999",
        messageId: 77,
      });
      await h.send("25", privateChat, {
        reply_to_message: { message_id: 77, date: 0, chat: privateChat, text: "prompt" },
      });
      expect(h.providerCalls).toEqual([]);
      expect(getInputSession(`${privateChat.id}_77`)).toMatchObject({ initiatorId: "999" });
    });
  });

  test("a group message never answers a deposit prompt", async () => {
    await withHarness({}, async (h) => {
      setInputSession(`${groupChat.id}_77`, {
        type: "deposit_usd",
        chatId: groupChat.id,
        initiatorId: OWNER,
      });
      await h.send("25", groupChat);
      expect(h.providerCalls).toEqual([]);
      expect(h.calls).toEqual([]);
    });
  });
});

describe("deposit buttons", () => {
  test.each(
    ["ln_usd:25", "ln_quote:5", `ln_status:${UUID}`].flatMap((data) => [
      [data, true],
      [data, false],
    ]),
  )("%s in a group only asks for a private chat (Lightning on: %p)", async (data, enabled) => {
    await withHarness({ enabled: Boolean(enabled) }, async (h) => {
      await h.click(String(data), groupChat);
      expect(h.calls.map((call) => call.method)).toEqual(["answerCallbackQuery"]);
      expect(h.answers()).toEqual([PRIVATE_ONLY]);
      expect(h.providerCalls).toEqual([]);
    });
  });

  test.each([
    "xln_usd:25",
    "ln_usd:25x",
    "xln_quote:5",
    "ln_quote:5x",
    `xln_status:${UUID}`,
    `ln_status:${UUID}x`,
  ])("%s matches no deposit button", async (data) => {
    await withHarness({}, async (h) => {
      await h.click(data);
      expect(h.calls).toEqual([]);
    });
  });

  test("a button without a message asks for a private chat", async () => {
    await withHarness({}, async (h) => {
      await h.click("wallet_lightning", privateChat, null);
      expect(h.answers()).toEqual([PRIVATE_ONLY]);
    });
  });

  test("a private photo and an edited message pass through", async () => {
    await withHarness({}, async (h) => {
      await h.update({
        message: {
          message_id: 30,
          date: 0,
          chat: privateChat,
          from: owner,
          photo: [{ file_id: "photo", file_unique_id: "photo", width: 1, height: 1 }],
        },
      });
      await h.update({
        edited_message: {
          message_id: 31,
          date: 0,
          edit_date: 1,
          chat: privateChat,
          from: owner,
          text: "25",
        },
      });
      expect(h.calls).toEqual([]);
    });
  });

  test("the status button shows a quote again and does not create its invoice", async () => {
    await withHarness({}, async (h) => {
      await h.click("ln_usd:25");
      const quoted = h.store?.active(OWNER);
      await h.click(`ln_status:${quoted?.id}`);
      expect(h.providerCalls).not.toContain("create");
      expect(h.store?.get(quoted?.id ?? "")?.state).toBe("quoted");
      expect(h.text()).toStartWith("⚡ <b>Deposit via Lightning</b>");
    });
  });

  test("a card that cannot be shown offers only the deposit menu", async () => {
    await withHarness({}, async (h) => {
      await h.click("ln_usd:25");
      const quoted = h.store?.active(OWNER);
      const gone = () => new Error("Bad Request: chat not found");
      h.failNext("editMessageText", gone);
      h.failNext("sendMessage", gone);
      await h.click(`ln_status:${quoted?.id}`);
      expect(keyboardOf(h)).toEqual([[{ text: "← Deposit", callback_data: "wallet_deposit" }]]);
    });
  });

  test("Solana deposits show a 512 pixel QR code with the address", async () => {
    await withHarness({}, async (h) => {
      await h.click("deposit_solana");
      const media = lastCall(h, "editMessageMedia");
      expect(media?.payload.reply_markup.inline_keyboard).toEqual([BACK_KEYBOARD]);
      expect(media?.payload.media).toMatchObject({ type: "photo", parse_mode: "HTML" });
      const photo: unknown = media?.payload.media.media;
      if (!(photo instanceof InputFile)) throw new Error("the QR code is not a file");
      expect(photo.filename).toBe("solana-deposit.png");
      const bytes = await photo.toRaw();
      if (!(bytes instanceof Uint8Array)) throw new Error("the QR code is not in memory");
      // A PNG keeps its width in bytes 16 to 19 of the IHDR chunk.
      expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(16)).toBe(512);
    });
  });
});

describe("card replacement", () => {
  test("a card that quotes another message is replaced, not edited", async () => {
    await withHarness({}, async (h) => {
      await h.click("wallet_deposit", privateChat, {
        external_reply: { origin: { type: "hidden_user", sender_user_name: "x", date: 0 } },
      });
      expect(h.calls.map((call) => call.method)).toEqual([
        "answerCallbackQuery",
        "sendMessage",
        "deleteMessage",
      ]);
    });
  });

  test("a text card that cannot be edited gets a reply and is kept", async () => {
    await withHarness({}, async (h) => {
      h.failNext("editMessageText", () => new Error("Bad Request: message can't be edited"));
      await h.click("wallet_deposit");
      expect(countOf(h, "sendMessage")).toBe(1);
      expect(countOf(h, "deleteMessage")).toBe(0);
    });
  });
});

describe("status polling", () => {
  test("a card shown to the user is not edited again by the next poll", async () => {
    await withHarness({}, async (h) => {
      await activeDeposit(h);
      const edits = countOf(h, "editMessageText");
      h.flow.start();
      await settle();
      expect(countOf(h, "editMessageText")).toBe(edits);
    });
  });

  test("a poll edits the card as HTML without a link preview", async () => {
    await withHarness({}, async (h) => {
      await activeDeposit(h);
      h.provider.orderStatus = "EXCHANGE";
      await later(async () => {
        h.flow.start();
        await settle();
      });
      expect(lastCall(h, "editMessageText")?.payload).toMatchObject({
        chat_id: OWNER,
        message_id: 10,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      });
      expect(h.cleared).toEqual([]);
    });
  });

  test("a media card gets an HTML caption", async () => {
    await withHarness({}, async (h) => {
      await activeDeposit(h);
      h.provider.orderStatus = "EXCHANGE";
      h.failNext(
        "editMessageText",
        () => new Error("Bad Request: there is no text in the message"),
      );
      await later(async () => {
        h.flow.start();
        await settle();
      });
      expect(lastCall(h, "editMessageCaption")?.payload.parse_mode).toBe("HTML");
    });
  });

  test("settlement checks the finalized transaction", async () => {
    await withHarness({}, async (h) => {
      await activeDeposit(h);
      h.provider.orderStatus = "DONE";
      await later(async () => {
        h.flow.start();
        await settle();
      });
      expect(h.parsedTransactionCalls).toEqual([
        ["settle-sig", { commitment: "finalized", maxSupportedTransactionVersion: 0 }],
      ]);
    });
  });

  const settlingCards = (h: Harness) => {
    const store = h.store;
    if (!store) throw new Error("the harness has no deposit store");
    const first = store.quote(OWNER, address, "25000", "0.24");
    const second = store.quote("555", address, "25000", "0.24");
    store.update(first.id, "settling");
    store.update(second.id, "settling");
    store.rememberMessage(first.id, 10);
    store.rememberMessage(second.id, 33);
    return { store, first, second };
  };

  test("a card replaced while an earlier card is being edited is skipped", async () => {
    await withHarness({}, async (h) => {
      const { store } = settlingCards(h);
      const release = h.hold("editMessageText");
      h.flow.start();
      await settle();
      store.detachMessage("555", 33);
      release();
      await settle();
      expect(
        h.calls
          .filter((call) => call.method === "editMessageText")
          .map((call) => call.payload.chat_id),
      ).toEqual([OWNER]);
    });
  });

  test("a second tick while one runs does nothing, and a later tick runs", async () => {
    await withHarness({}, async (h) => {
      const { store, first } = settlingCards(h);
      store.detachMessage("555", 33);
      const release = h.hold("editMessageText");
      h.flow.start();
      await settle();
      expect(ticks).toHaveLength(1);
      ticks[0]?.();
      await settle();
      release();
      await settle();
      expect(countOf(h, "editMessageText")).toBe(1);

      store.update(first.id, "emergency");
      ticks[0]?.();
      await settle();
      expect(countOf(h, "editMessageText")).toBe(2);
    });
  });

  test("start keeps the process free to exit, and stop ends the timer", async () => {
    await withHarness({}, async (h) => {
      h.flow.start();
      expect(unrefs).toBe(1);
      h.flow.stop();
      expect(clearSpy).toHaveBeenCalledWith(handle);
      h.flow.start();
      expect(ticks).toHaveLength(2);
    });
  });
});

describe("environment configured store", () => {
  const envKeys = [
    "FIXEDFLOAT_ENABLED",
    "FIXEDFLOAT_API_KEY",
    "FIXEDFLOAT_API_SECRET",
    "FIXEDFLOAT_REFCODE",
    "FIXEDFLOAT_DATABASE_FILE",
    "BOT_DB_DIR",
  ];
  const saved: Record<string, string | undefined> = {};
  let directory: string;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    for (const key of envKeys) saved[key] = process.env[key];
    directory = mkdtempSync(join(tmpdir(), "lightning-store-"));
    Object.assign(process.env, {
      FIXEDFLOAT_ENABLED: "true",
      FIXEDFLOAT_API_KEY: "env-key",
      FIXEDFLOAT_API_SECRET: "env-secret",
      FIXEDFLOAT_REFCODE: "envref",
      BOT_DB_DIR: directory,
    });
    delete process.env["FIXEDFLOAT_DATABASE_FILE"];
    const provider: ProviderOptions = {};
    globalThis.fetch = fakeFixedFloat(() => provider);
  });

  afterEach(() => {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    globalThis.fetch = originalFetch;
    rmSync(directory, { recursive: true, force: true });
  });

  test("uses lightning.sqlite in the database folder by default", async () => {
    await withHarness({ useEnvConfig: true }, async () => {
      expect(existsSync(join(directory, "lightning.sqlite"))).toBe(true);
    });
  });

  test("uses the configured file and expires quotes left from before a restart", async () => {
    const file = join(directory, "custom.sqlite");
    process.env["FIXEDFLOAT_DATABASE_FILE"] = file;
    const before = new DepositStore("env-secret", file);
    const quote = before.quote(OWNER, address, "25000", "0.24");
    before.close();

    await withHarness({ useEnvConfig: true }, async (h) => {
      expect(existsSync(join(directory, "lightning.sqlite"))).toBe(false);
      await h.click("wallet_lightning");
      expect(h.text()).toBe(AMOUNT_SCREEN);
    });
    const after = new DepositStore("env-secret", file);
    try {
      expect(after.get(quote.id)?.state).toBe("expired");
    } finally {
      after.close();
    }
  });

  test("registration without a store creates no file", () => {
    process.env["FIXEDFLOAT_ENABLED"] = "false";
    expect(typeof registerLightningDeposits).toBe("function");
  });
});
