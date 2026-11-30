import { afterEach, expect, test } from "bun:test";
import { Bot, type Context } from "grammy";
import { formatTokenAmount } from "@timbagame/protocol/amounts";
import { EvmBotStore } from "./store";
import { registerEvmSetup, type Setup } from "./setup";

const stores: EvmBotStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.db.close();
});

function fixture(group = false, type: Setup["type"] = "coinflip", minPlayers = 2) {
  const store = new EvmBotStore(":memory:", "setup-test");
  stores.push(store);
  const submitted: Setup[] = [];
  let mode: "ok" | "fail" | "lost-response" = "ok";
  let editError: { error_code: number; description: string } | undefined;
  let visible: any;
  const answers: string[] = [];
  let sends = 0;
  let edits = 0;
  const sent: string[] = [];
  const sentPayloads: unknown[] = [];
  let updateId = 1;
  const chat = group
    ? { id: -10001, type: "supergroup" as const, title: "Setup Test Group" }
    : { id: 1, type: "private" as const, first_name: "Test" };
  const from = { id: 1, is_bot: false, first_name: "Test" };
  const command = type === "coinflip" ? "cf" : "ga";
  function createBot() {
    const bot = new Bot<Context>("123:test", {
      botInfo: {
        id: 123,
        is_bot: true,
        first_name: "Test",
        username: "TestBot",
        can_join_groups: true,
        can_read_all_group_messages: true,
        supports_inline_queries: false,
      } as any,
    });
    bot.api.config.use(async (_previous, method, payload) => {
      if (method === "editMessageText") {
        edits++;
        if (editError) return { ok: false, ...editError };
        if (mode === "fail") throw new Error("Telegram unavailable");
        if (JSON.stringify(visible) === JSON.stringify(payload))
          return {
            ok: false,
            error_code: 400,
            description: "Bad Request: message is not modified",
          };
        visible = payload;
        if (mode === "lost-response") throw new Error("Response lost");
      }
      if (method === "answerCallbackQuery") answers.push((payload as any).text ?? "");
      if (method === "sendMessage") {
        sends++;
        sent.push((payload as any).text);
        sentPayloads.push(payload);
      }
      return {
        ok: true,
        result: method === "sendMessage" ? { message_id: 100, date: 1, chat } : true,
      } as any;
    });
    const open = registerEvmSetup(bot, store, "Anvil", async (_ctx, setup) => {
      submitted.push(structuredClone(setup));
    });
    bot.command(command, (ctx) =>
      open(
        ctx,
        {
          address: `0x${"11".repeat(20)}`,
          symbol: "TEST",
          decimals: 18,
          minimumAmount: "1",
        },
        type,
        { maxPlayers: Math.max(2, minPlayers), minPlayers, timeout: 3600, isPrivate: false },
      ),
    );
    return bot;
  }
  let bot = createBot();
  return {
    store,
    submitted,
    answers,
    fail: (value: typeof mode) => {
      mode = value;
    },
    failEdit: (error?: typeof editError) => {
      editError = error;
    },
    restart: () => {
      bot = createBot();
    },
    visible: () => visible,
    sends: () => sends,
    edits: () => edits,
    sent,
    sentPayloads,
    labels: () => visible.reply_markup?.inline_keyboard.flat().map((b: any) => b.text) ?? [],
    buttonAt: (index: number) =>
      visible.reply_markup.inline_keyboard.flat()[index].callback_data as string,
    button: (predicate: (text: string) => boolean) => {
      const button = visible.reply_markup.inline_keyboard
        .flat()
        .find((b: any) => predicate(b.text));
      expect(button).toBeDefined();
      return button.callback_data as string;
    },
    open: (openingUpdateId = 1) => {
      updateId = Math.max(updateId, openingUpdateId);
      return bot.handleUpdate({
        update_id: openingUpdateId,
        message: {
          message_id: 1,
          date: 1,
          chat,
          from,
          text: `/${command}`,
          entities: [{ type: "bot_command", offset: 0, length: 3 }],
        },
      });
    },
    click: (
      data: string,
      location: { userId?: number; chatId?: number; messageId?: number; inline?: boolean } = {},
    ) =>
      bot.handleUpdate({
        update_id: ++updateId,
        callback_query: {
          id: String(updateId),
          chat_instance: "test",
          from: { ...from, id: location.userId ?? from.id },
          data,
          ...(location.inline
            ? { inline_message_id: "inline-setup" }
            : {
                message: {
                  message_id: location.messageId ?? 100,
                  date: 1,
                  chat: { ...chat, id: location.chatId ?? chat.id },
                  text: "menu",
                },
              }),
        },
      }),
    reply: (text: string) =>
      bot.handleUpdate({
        update_id: ++updateId,
        message: {
          message_id: updateId,
          date: 1,
          chat,
          from,
          text,
          reply_to_message: {
            message_id: 100,
            date: 1,
            chat,
            text: "prompt",
            reply_to_message: undefined,
          },
        },
      }),
  };
}

test("requires a complete callback and supports multi-digit setup IDs and generations", async () => {
  const f = fixture();
  await f.open(12_345);
  await f.click(f.button(() => true));
  await f.click(f.button((text) => text.includes("2")));
  await f.click(f.button((text) => text === "24h"));
  for (let edits = 0; edits < 6; edits += 1) {
    await f.click(f.button((text) => text === "🌐 Public" || text === "🔒 Private"));
  }
  const create = f.button((text) => text.includes("Create"));
  expect(create).toMatch(/^evs:12345:10:\d+$/);
  const answers = f.answers.length;
  await f.click(`x${create}`);
  await f.click(`${create}x`);
  expect(f.answers).toHaveLength(answers);
  expect(f.submitted).toEqual([]);

  await f.click(create);
  expect(f.submitted).toHaveLength(1);
  expect(f.submitted[0]).toMatchObject({
    id: "12345",
    timeoutSeconds: 86_400,
    isPrivate: false,
  });
});

test.each([
  ["other user", { userId: 2 }],
  ["other chat", { chatId: -10002 }],
  ["other message", { messageId: 101 }],
  ["inline message", { inline: true }],
] as const)("rejects a setup button from an %s", async (_case, location) => {
  const f = fixture(true);
  await toConfirm(f, "2");
  const create = f.button((text) => text === "✅ Create Game");
  const edits = f.edits();

  await f.click(create, location);

  expect(f.answers.at(-1)).toBe("This setup is unavailable.");
  expect(f.edits()).toBe(edits);
  expect(f.submitted).toEqual([]);
  await f.click(create);
  expect(f.submitted).toHaveLength(1);
});

test("opening the same update again only retries outstanding menu delivery", async () => {
  const f = fixture();
  await toConfirm(f, "2");
  const create = f.button((text) => text === "✅ Create Game");
  const edits = f.edits();
  const sends = f.sends();

  await f.open();
  await f.click(create);
  f.restart();
  await f.open();
  await f.click(create);

  expect(f.sends()).toBe(sends);
  expect(f.edits()).toBe(edits);
  expect(f.answers.at(-1)).toBe("This setup is unavailable.");
  expect(f.submitted).toHaveLength(1);
});

test("failed edits preserve visible buttons across restart and retire them after delivery", async () => {
  const f = fixture();
  await f.open();
  const amount = f.button(() => true);
  f.fail("fail");
  await f.click(amount);
  await f.click(amount);
  expect(f.answers).not.toContain("This setup is unavailable.");
  f.restart();
  f.fail("ok");
  await f.click(amount);
  const players = f.button((text) => text.includes("2"));
  expect(players).not.toBe(amount);
  await f.click(amount);
  expect(f.answers.at(-1)).toBe("This setup is unavailable.");
  await f.click(players);
  expect(f.visible().text).toContain("0.000000000000000001");
  expect(f.submitted).toHaveLength(0);
});

test("lost edit responses recover through either visible generation without duplicate transitions", async () => {
  for (const useOld of [true, false]) {
    const f = fixture();
    await f.open();
    const amount = f.button(() => true);
    f.fail("lost-response");
    await f.click(amount);
    const players = f.button((text) => text.includes("2"));
    f.restart();
    f.fail("ok");
    if (useOld) {
      // Telegram reports not modified when the exact saved edit is retried.
      await f.click(amount);
      expect(f.answers.at(-1)).toBe("");
      expect(f.button((text) => text.includes("2"))).toBe(players);
    }
    await f.click(players);
    await f.click(f.button((text) => text.includes("Create")));
    expect(f.submitted).toHaveLength(1);
    expect(f.submitted[0]?.amount).toBe("0.000000000000000001");
  }
});

test.each([
  ["other bad request", 400, "Bad Request: message to edit not found"],
  ["not modified with the wrong status", 500, "message is not modified"],
] as const)("keeps the old setup available after %s", async (_case, error_code, description) => {
  const f = fixture();
  await f.open();
  const amount = f.buttonAt(0);
  f.failEdit({ error_code, description });

  await f.click(amount);

  expect(f.answers).toEqual(["Unable to continue. Check the amount, players and wallet balance."]);
  expect(f.buttonAt(0)).toBe(amount);
  f.failEdit();
  await f.click(amount);
  expect(f.answers.at(-1)).toBe("");
  expect(f.labels()).toContain("👥 2");
});

test("selecting the already active hour does not edit or open another prompt", async () => {
  const f = fixture();
  await toConfirm(f, "2");
  const menu = f.visible();
  const edits = f.edits();
  const sends = f.sends();

  await f.click(f.button((text) => text === "1h"));

  expect(f.visible()).toEqual(menu);
  expect(f.edits()).toBe(edits);
  expect(f.sends()).toBe(sends);
  expect(f.answers.at(-1)).toBe("");
  await f.click(f.button((text) => text === "✅ Create Game"));
  expect(f.submitted[0]).toMatchObject({ screen: "confirm", timeoutSeconds: 3_600 });
});

test("initial failed menu delivery retries the saved message on update replay", async () => {
  const f = fixture();
  f.fail("fail");
  await expect(f.open()).rejects.toThrow();
  f.restart();
  f.fail("ok");
  await f.open();
  expect(f.sends()).toBe(1);
  expect(f.button(() => true)).toMatch(/^evs:1:1:/);
});

test("large valid uint256 stakes retain exact amounts and usable short confirmation callbacks", async () => {
  const f = fixture();
  await f.open();
  await f.click(f.button((text) => text.includes("Custom")));
  const amount = formatTokenAmount(((1n << 256n) - 1n) / 2n, 18);
  await f.reply(amount);
  await f.click(f.button((text) => text.includes("2")));
  expect(f.visible().text).toContain(amount);
  for (const button of f.visible().reply_markup.inline_keyboard.flat()) {
    expect(button.text).not.toContain("Unable to render");
    if (button.callback_data)
      expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(64);
  }
  await f.click(f.button((text) => text.includes("Create")));
  expect(f.submitted).toHaveLength(1);
  expect(f.submitted[0]?.amount).toBe(amount);
});

test("retrying a failed timeout edit applies its delta only once", async () => {
  const f = fixture();
  await f.open();
  await f.click(f.button(() => true));
  await f.click(f.button((text) => text.includes("2")));
  const increase = f.button((text) => text === "+100%");
  f.fail("fail");
  await f.click(increase);
  f.fail("ok");
  await f.click(increase);
  await f.click(f.button((text) => text.includes("Create")));
  expect(f.submitted[0]?.timeoutSeconds).toBe(7200);
});

const CONFIRM = {
  create: 0,
  visibility: 10,
  minMinus50: 11,
  minPlus50: 14,
  minMax: 15,
  back: 16,
};

async function toConfirm(f: ReturnType<typeof fixture>, players: string) {
  await f.open();
  await f.click(f.button(() => true));
  await f.click(f.button((text) => text === `👥 ${players}`));
  expect(f.visible().text).toContain("Network: Anvil");
  expect(f.labels()[0]).toBe("✅ Create Game");
}

function storedSetup(f: ReturnType<typeof fixture>): Setup {
  const row = f.store.db
    .query<{ body: string }, [string]>("SELECT body FROM setups WHERE id=?")
    .get("1");
  if (!row) throw new Error("Expected a saved setup");
  return JSON.parse(row.body) as Setup;
}

test.each([
  ["cancel_game_setup_1", "cancelled"],
  ["back_to_players_coinflip_1", "players"],
  ["custom_players_coinflip_1_1", "prompted"],
  ["", "rejected"],
] as const)("restores a saved setup with action %p", async (action, outcome) => {
  const f = fixture();
  await toConfirm(f, "2");
  const original = storedSetup(f);
  const callback = f.buttonAt(CONFIRM.create);
  const updated = { ...original, actions: [action, ...original.actions.slice(1)] };
  f.store.db.query("UPDATE setups SET body=? WHERE id=?").run(JSON.stringify(updated), updated.id);
  f.restart();

  await f.click(callback);

  expect(f.submitted).toEqual([]);
  if (outcome === "cancelled") {
    expect(f.visible().text).toBe("Game setup cancelled.");
    await f.click(callback);
    expect(f.answers.at(-1)).toBe("This setup is unavailable.");
  } else if (outcome === "players") {
    expect(f.labels()).toContain("📊 Custom Players");
    expect(storedSetup(f).screen).toBe("players");
  } else if (outcome === "prompted") {
    expect(f.sent.at(-1)).toBe("Reply with the maximum number of players (up to 100).");
    expect(storedSetup(f).input).toBe("players");
  } else {
    expect(f.answers.at(-1)).toBe(
      "Unable to continue. Check the amount, players and wallet balance.",
    );
    expect(storedSetup(f)).toEqual(updated);
  }
});

test("cancel closes the setup and retires its buttons", async () => {
  const f = fixture();
  await f.open();
  const amount = f.button(() => true);

  await f.click(f.button((text) => text.includes("Cancel")));

  expect(f.visible().text).toBe("Game setup cancelled.");
  await f.click(amount);
  expect(f.answers.at(-1)).toBe("This setup is unavailable.");
  expect(f.submitted).toHaveLength(0);
});

test("back buttons return to the previous screens", async () => {
  const f = fixture();
  await toConfirm(f, "10");

  await f.click(f.buttonAt(CONFIRM.back));
  expect(f.labels()).toContain("📊 Custom Players");

  await f.click(f.button((text) => text === "← Back to Amount"));
  expect(f.labels()).toContain("✏️ Custom Amount");
});

test("minimum players can be raised but never above the maximum", async () => {
  const f = fixture();
  await toConfirm(f, "10");

  await f.click(f.buttonAt(CONFIRM.minPlus50));
  expect(f.labels()).toContain("Min 3");

  await f.click(f.buttonAt(CONFIRM.minMax));
  expect(f.labels()).toContain("Min 10");

  await f.click(f.buttonAt(CONFIRM.create));
  expect(f.submitted[0]).toMatchObject({ players: 10, minPlayers: 10 });
});

test("a giveaway can lower its minimum to one player", async () => {
  const f = fixture(false, "giveaway");
  await toConfirm(f, "5");
  await f.click(f.buttonAt(CONFIRM.minMinus50));
  expect(f.labels()).toContain("Min 1");
  await f.click(f.buttonAt(CONFIRM.create));
  expect(f.submitted[0]).toMatchObject({ type: "giveaway", minPlayers: 1, players: 5 });
});

test("a saved coinflip decrement cannot lower the minimum below two players", async () => {
  const f = fixture(false, "coinflip", 3);
  await toConfirm(f, "5");
  expect(f.labels()).toContain("Min 3");
  const decrease = f.buttonAt(CONFIRM.minMinus50);

  // Model a durable setup restored with an older menu for the same generation.
  const setup = storedSetup(f);
  f.store.db
    .query("UPDATE setups SET body=? WHERE id=?")
    .run(JSON.stringify({ ...setup, minPlayers: 2 }), "1");
  f.restart();

  await f.click(decrease);
  await f.click(f.buttonAt(CONFIRM.create));
  expect(f.submitted[0]).toMatchObject({ type: "coinflip", minPlayers: 2, players: 5 });
});

test("visibility toggles to private and is submitted", async () => {
  const f = fixture();
  await toConfirm(f, "2");
  expect(f.labels()).toContain("🌐 Public");

  await f.click(f.buttonAt(CONFIRM.visibility));

  expect(f.labels()).toContain("🔒 Private");
  await f.click(f.buttonAt(CONFIRM.create));
  expect(f.submitted[0]?.isPrivate).toBe(true);
});

test("custom player counts are validated and applied", async () => {
  const f = fixture();
  await f.open();
  await f.click(f.button(() => true));
  await f.click(f.button((text) => text.includes("Custom Players")));
  expect(f.sent.at(-1)).toBe("Reply with the maximum number of players (up to 100).");

  for (const invalid of ["1", "101", "2.5", "many"]) {
    await f.reply(invalid);
    expect(f.sent.at(-1)).toBe("Invalid value. Reply to the prompt again.");
  }

  await f.reply("7");
  expect(f.visible().text).toContain("Network: Anvil");
  expect(storedSetup(f)).toMatchObject({ screen: "confirm", players: 7 });
  f.restart();
  await f.click(f.buttonAt(CONFIRM.create));
  expect(f.submitted[0]).toMatchObject({ players: 7, minPlayers: 2 });
});

test.each([
  ["coinflip", "1", null],
  ["coinflip", "2", 2],
  ["coinflip", "100", 100],
  ["giveaway", "0", null],
  ["giveaway", "1", 1],
  ["giveaway", "100", 100],
] as const)(
  "a %s accepts a typed player count of %p only inside its limits",
  async (type, typed, players) => {
    const f = fixture(false, type, 1);
    await f.open();
    await f.click(f.button(() => true));
    await f.click(f.button((text) => text.includes("Custom Players")));

    await f.reply(typed);

    if (players === null) {
      expect(f.sent.at(-1)).toBe("Invalid value. Reply to the prompt again.");
      expect(storedSetup(f).input).toBe("players");
    } else {
      expect(storedSetup(f)).toMatchObject({ screen: "confirm", players });
    }
  },
);

test("custom amounts below the token minimum are rejected", async () => {
  const f = fixture();
  await f.open();
  await f.click(f.button((text) => text.includes("Custom")));
  expect(f.sent.at(-1)).toBe("Reply with the amount in TEST.");

  await f.reply("0");

  expect(f.sent.at(-1)).toBe("Invalid value. Reply to the prompt again.");
  expect(f.labels()).toContain("✏️ Custom Amount");
});

test("renders stake presets from the exact token minimum in the HTML setup menu", async () => {
  const f = fixture();
  await f.open();

  expect(f.sentPayloads[0]).toMatchObject({ parse_mode: "HTML" });
  expect(f.visible()).toMatchObject({ parse_mode: "HTML" });
  expect(f.labels()).toEqual([
    "0.000000000000000001",
    "0.000000000000000002",
    "0.000000000000000005",
    "0.00000000000000001",
    "✏️ Custom Amount",
    "❌ Cancel",
  ]);
});

test("the custom stake prompt uses force reply and accepts the exact minimum", async () => {
  const f = fixture();
  await f.open();
  await f.click(f.button((text) => text === "✏️ Custom Amount"));

  expect(f.sentPayloads.at(-1)).toMatchObject({
    text: "Reply with the amount in TEST.",
    reply_markup: { force_reply: true },
  });
  await f.reply("0.000000000000000001");
  await f.click(f.button((text) => text === "👥 2"));
  await f.click(f.button((text) => text === "✅ Create Game"));

  expect(f.submitted).toHaveLength(1);
  expect(f.submitted[0]).toMatchObject({ amount: "0.000000000000000001", players: 2 });
});

test("an unknown action index is refused", async () => {
  const f = fixture();
  await f.open();
  const [prefix] = f.button(() => true).match(/^evs:[^:]+:\d+:/)!;

  await f.click(`${prefix}99`);

  expect(f.answers.at(-1)).toBe(
    "Unable to continue. Check the amount, players and wallet balance.",
  );
});

test("replies that do not answer a setup prompt pass through", async () => {
  const f = fixture();
  await f.open();

  await f.reply("hello");

  expect(f.sent).toHaveLength(1);
});
