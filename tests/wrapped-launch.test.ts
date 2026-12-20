import { Database } from "bun:sqlite";
import { resolveDatabaseFilename } from "../src/utils/base-database";
import { test, expect, spyOn } from "bun:test";
import { type Context, InputFile } from "grammy";
import { wrappedLaunch } from "../src/bot/wrapped-launch";
import { GameDatabase } from "../src/utils/game-database";

function fixture() {
  const sent: number[] = [];
  const edits: string[] = [];
  const replies: string[] = [];
  const markups: unknown[] = [];
  const published: unknown[] = [];
  const answers: unknown[] = [];
  const lookups: number[] = [];
  const previews: unknown[] = [];
  const hooks: {
    lookup?: () => void | Promise<void>;
    preview?: () => void | Promise<void>;
    confirm?: () => void;
  } = {};
  let request = 0,
    button = "",
    cancelButton = "",
    id = 42,
    active = true,
    group = -555,
    title = "Test",
    inaccessible = false,
    fail = false;
  const chat = { type: "group", id: group };
  const missing = new Set<"from" | "chat" | "message" | "callbackQuery">();
  const source = { type: "private", id };
  const ctx = {
    get message() {
      if (missing.has("message")) return undefined;
      return { chat_shared: { request_id: request, chat_id: group } };
    },
    get from() {
      return missing.has("from") ? undefined : { id };
    },
    get chat() {
      return missing.has("chat") ? undefined : source;
    },
    me: { username: "pilot_bot" },
    get callbackQuery() {
      return missing.has("callbackQuery") ? undefined : { data: button };
    },
    replyWithPhoto: async (_photo: InputFile, options: unknown) => {
      previews.push(options);
      await hooks.preview?.();
    },
    reply: async (text: string, opts: any) => {
      replies.push(text);
      markups.push(opts?.reply_markup);
      if (opts?.reply_markup?.keyboard) {
        request = opts.reply_markup.keyboard[0][0].request_chat.request_id;
        return;
      }
      if (!opts) return;
      button = opts.reply_markup.inline_keyboard[0][0].callback_data;
      cancelButton = opts.reply_markup.inline_keyboard[0][1].callback_data;
      hooks.confirm?.();
    },
    editMessageText: async (text: string) => {
      edits.push(text);
    },
    answerCallbackQuery: async (options?: unknown) => {
      answers.push(options);
    },
    api: {
      getChat: async (dest: number) => {
        lookups.push(dest);
        await hooks.lookup?.();
        if (inaccessible) throw Error("No access");
        return { ...chat, title };
      },
      sendPhoto: async (dest: number, _photo: InputFile, options: unknown) => {
        published.push(options);
        sent.push(dest);
        if (fail) throw Error();
      },
    },
  } as unknown as Context;
  const handler = wrappedLaunch({
    admins: () => new Set(active ? ["42"] : []),
    photo: () => new InputFile(new Uint8Array()),
    reserve: (g) => GameDatabase.getInstance().reserveWrappedAnnouncement(g),
  });
  return {
    ctx,
    handler: {
      ...handler,
      preview: async (c: Context) => {
        await handler.preview(c);
        await handler.selected(c);
      },
    },
    choose: () => handler.preview(ctx),
    stale: () => {
      request = -1;
    },
    sent,
    edits,
    replies,
    markups,
    published,
    answers,
    previews,
    lookups,
    hooks,
    chat,
    source,
    missing,
    changeId: (n: number) => {
      id = n;
      source.id = n;
    },
    wrongKey: () => (button += "-other"),
    revoke: () => {
      active = false;
    },
    rename: () => (title = "Changed"),
    cancel: () => (button = cancelButton),
    denyAccess: () => (inaccessible = true),
    fail: () => (fail = true),
    group: (n: number) => {
      group = n;
      chat.id = n;
    },
  };
}

test("only the initiating bot admin can confirm and SQLite prevents repeat announcements", async () => {
  const f = fixture();
  f.changeId(7);
  await f.handler.preview(f.ctx);
  await f.handler.confirm(f.ctx);
  f.changeId(42);
  await f.handler.preview(f.ctx);
  expect(f.replies).toEqual([
    "Choose a group where this bot is already a member. You’ll see a preview before anything is posted.",
    "Publish once to Test (-555)? No private invitations will be sent. This preview expires in 5 minutes.",
  ]);
  expect(f.markups).toEqual([
    {
      keyboard: [
        [
          {
            text: "Choose group",
            request_chat: {
              request_id: expect.any(Number),
              chat_is_channel: false,
              bot_is_member: true,
            },
          },
        ],
      ],
      resize_keyboard: true,
      one_time_keyboard: true,
    },
    {
      inline_keyboard: [
        [
          { text: "Publish to group", callback_data: expect.stringMatching(/^wrapped:post:.+/) },
          { text: "Cancel", callback_data: expect.stringMatching(/^wrapped:cancel:.+/) },
        ],
      ],
    },
  ]);
  expect(f.previews).toEqual([
    {
      caption:
        "<b>Timba Wrapped 2026</b>\n\nWho in this chat played the most coinflips this year?\n\n" +
        "<i>Make your pick before anyone posts a card.</i>\n\n" +
        "Open your Wrapped, reveal your title and drop your card below. Let’s see who called it.",
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "Open my Wrapped",
              url: "https://t.me/pilot_bot/wrapped?startapp=wrapped_2026",
            },
          ],
        ],
      },
    },
  ]);
  f.changeId(7);
  await f.handler.confirm(f.ctx);
  expect(f.sent).toEqual([]);
  f.changeId(42);
  await Promise.all([f.handler.confirm(f.ctx), f.handler.confirm(f.ctx)]);
  expect(f.sent).toEqual([-555]);
  expect(f.published).toEqual(f.previews);
  expect(f.edits).toEqual(["Published to Test. No private invitations were sent."]);
  const reopened = new Database(resolveDatabaseFilename("games.sqlite"), { readonly: true });
  try {
    expect(
      reopened.query("SELECT year FROM wrapped_announcements WHERE chat_id=-555").get(),
    ).toEqual({ year: 2026 });
  } finally {
    reopened.close();
  }
  const next = fixture();
  await next.handler.preview(next.ctx);
  await next.handler.confirm(next.ctx);
  expect(next.sent).toEqual([]);
  expect(next.edits[0]).toContain("Already submitted");
});

test("cancel, revoked privileges, changed group and public command cannot post", async () => {
  for (const action of ["cancel", "revoke", "rename", "group"] as const) {
    const f = fixture();
    f.group(-600);
    await f.handler.preview(f.ctx);
    f[action](-601);
    await f.handler.confirm(f.ctx);
    expect(f.sent).toEqual([]);
  }
  const f = fixture();
  f.group(-602);
  f.source.type = "group";
  f.source.id = -602;
  await f.handler.preview(f.ctx);
  await f.handler.confirm(f.ctx);
  expect(f.sent).toEqual([]);
});

test("uncertain delivery stays reserved", async () => {
  const f = fixture();
  f.group(-603);
  f.fail();
  for (let i = 0; i < 2; i++) {
    await f.handler.preview(f.ctx);
    await f.handler.confirm(f.ctx);
  }
  expect(f.sent).toEqual([-603]);
  expect(f.edits[0]).toContain("Could not confirm");
});

test("expired confirmation cannot post", async () => {
  const f = fixture();
  f.group(-606);
  await f.handler.preview(f.ctx);
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 301000);
  try {
    await f.handler.confirm(f.ctx);
  } finally {
    clock.mockRestore();
  }
  expect(f.sent).toEqual([]);
});

test("a stale Telegram group selection cannot post", async () => {
  const f = fixture();
  f.group(-607);
  await f.choose();
  f.stale();
  await f.handler.selected(f.ctx);
  await f.handler.confirm(f.ctx);
  expect(f.sent).toEqual([]);
});

test("a group that becomes inaccessible cannot be published to", async () => {
  const f = fixture();
  f.group(-608);
  f.denyAccess();
  await f.handler.preview(f.ctx);
  expect(f.replies.at(-1)).toBe(
    "Cannot access that group. Check bot membership and send /wrappedlaunch again.",
  );
  await f.handler.confirm(f.ctx);
  expect(f.sent).toEqual([]);
});

test("access loss between preview and confirm edits cleanly instead of throwing", async () => {
  const f = fixture();
  f.group(-609);
  await f.handler.preview(f.ctx);
  f.denyAccess();
  await f.handler.confirm(f.ctx);
  expect(f.sent).toEqual([]);
  expect(f.edits[0]).toContain("Destination or permissions changed");
});

test("non-negative chat IDs never trigger a group lookup", async () => {
  for (const id of [0, 123]) {
    const f = fixture();
    f.group(id);
    await f.handler.preview(f.ctx);
    await f.handler.confirm(f.ctx);
    expect(f.lookups).toEqual([]);
    expect(f.sent).toEqual([]);
  }
});

const unavailable = { text: "Unavailable or expired. Open /wrappedlaunch again." };
const expired = "Selection expired. Send /wrappedlaunch again.";
const changed = "Destination or permissions changed. Nothing was posted.";

test("a failed confirmation reply invalidates even a button that reached Telegram", async () => {
  const f = fixture();
  await f.choose();
  f.hooks.confirm = () => {
    throw new Error("Telegram reply failed");
  };
  await expect(f.handler.selected(f.ctx)).rejects.toThrow("Telegram reply failed");
  await f.handler.confirm(f.ctx);
  expect(f.answers).toEqual([unavailable]);
  expect(f.sent).toEqual([]);
});

test("only an admin in their own private chat receives a group picker", async () => {
  const f = fixture();
  for (const field of ["from", "chat"] as const) {
    f.missing.add(field);
    await f.choose();
    f.missing.clear();
  }
  f.source.type = "group";
  await f.choose();
  f.source.type = "private";
  f.source.id = 7;
  await f.choose();
  f.source.id = 42;
  f.revoke();
  await f.choose();
  await f.handler.selected(f.ctx);
  expect(f.replies).toEqual([]);
});

test("the picker only accepts a shared group once and checks the returned chat ID", async () => {
  const f = fixture();
  await f.choose();
  f.missing.add("message");
  await f.handler.selected(f.ctx);
  expect(f.replies).toHaveLength(1);
  f.missing.clear();
  f.chat.id = -601;
  await f.handler.selected(f.ctx);
  expect(f.replies.at(-1)).toBe("The configured destination is not a group.");
  expect(f.previews).toHaveLength(0);
  f.chat.id = -555;
  await f.handler.selected(f.ctx);
  await f.handler.selected(f.ctx);
  expect(f.replies.at(-1)).toBe(expired);
  expect(f.previews).toHaveLength(1);
});

test("a new request invalidates the previous confirmation", async () => {
  const f = fixture();
  await f.handler.preview(f.ctx);
  await f.choose();
  await f.handler.confirm(f.ctx);
  expect(f.answers).toEqual([unavailable]);
  expect(f.sent).toEqual([]);
});

test("a missing or unrelated callback cannot consume a pending confirmation", async () => {
  const f = fixture();
  await f.handler.preview(f.ctx);
  f.missing.add("callbackQuery");
  await f.handler.confirm(f.ctx);
  f.missing.clear();
  f.wrongKey();
  await f.handler.confirm(f.ctx);
  f.cancel();
  await f.handler.confirm(f.ctx);
  expect(f.answers).toEqual([unavailable, unavailable, undefined]);
  expect(f.edits).toEqual(["Canceled. Nothing was posted."]);
  expect(f.sent).toEqual([]);
});

test("cancel acknowledges the button and removes the pending post", async () => {
  const f = fixture();
  await f.handler.preview(f.ctx);
  f.cancel();
  await f.handler.confirm(f.ctx);
  await f.handler.confirm(f.ctx);
  expect(f.answers).toEqual([undefined, unavailable]);
  expect(f.edits).toEqual(["Canceled. Nothing was posted."]);
  expect(f.sent).toEqual([]);
});

test("restarting during group lookup or preview prevents a stale confirmation", async () => {
  for (const step of ["lookup", "preview"] as const) {
    const f = fixture();
    f.hooks[step] = f.choose;
    await f.handler.preview(f.ctx);
    expect(f.previews).toHaveLength(step === "lookup" ? 0 : 1);
    expect(f.replies).toHaveLength(2);
    await f.handler.confirm(f.ctx);
    expect(f.answers).toEqual([unavailable]);
  }
});

test("an admin removed during preview does not get confirmation buttons", async () => {
  const f = fixture();
  f.hooks.preview = f.revoke;
  await f.handler.preview(f.ctx);
  expect(f.replies).toHaveLength(1);
});

test("a channel or revoked permissions during the final check prevents publication", async () => {
  for (const change of ["channel", "revoke"]) {
    const f = fixture();
    await f.handler.preview(f.ctx);
    f.hooks.lookup = () => {
      if (change === "channel") f.chat.type = "channel";
      else f.revoke();
    };
    await f.handler.confirm(f.ctx);
    expect(f.edits).toEqual([changed]);
    expect(f.sent).toEqual([]);
  }
});

test.each(["selection", "preview", "confirmation", "lookup"])(
  "the five-minute deadline applies at the exact boundary during %s",
  async (stage) => {
    const clock = spyOn(Date, "now").mockReturnValue(1000);
    const expire = () => {
      clock.mockReturnValue(301000);
    };
    try {
      const f = fixture();
      await f.choose();
      if (stage === "selection") expire();
      if (stage === "preview") f.hooks.preview = expire;
      await f.handler.selected(f.ctx);
      if (stage === "selection") expect(f.replies.at(-1)).toBe(expired);
      if (stage === "preview") expect(f.replies).toHaveLength(1);
      if (stage === "confirmation") expire();
      if (stage === "lookup") f.hooks.lookup = expire;
      await f.handler.confirm(f.ctx);
      if (stage === "lookup") expect(f.edits).toEqual([changed]);
      else expect(f.answers).toEqual([unavailable]);
      expect(f.sent).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  },
);
