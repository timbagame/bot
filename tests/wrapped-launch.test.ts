import { Database } from "bun:sqlite";
import { resolveDatabaseFilename } from "../src/utils/base-database";
import { test, expect } from "bun:test";
import type { Context, InputFile } from "grammy";
import { wrappedLaunch } from "../src/bot/wrapped-launch";
import { GameDatabase } from "../src/utils/game-database";

function fixture() {
  const sent: number[] = [];
  const edits: string[] = [];
  let request = 0,
    button = "",
    id = 42,
    active = true,
    group = -555,
    title = "Test",
    inaccessible = false,
    fail = false;
  const chat = () => ({ type: "group", title, id: group });
  const ctx = {
    get message() {
      return { chat_shared: { request_id: request, chat_id: group } };
    },
    get from() {
      return { id };
    },
    get chat() {
      return { id, type: "private" };
    },
    me: { username: "pilot_bot" },
    get callbackQuery() {
      return { data: button };
    },
    replyWithPhoto: async () => {},
    reply: async (_text: string, opts: any) => {
      if (opts?.reply_markup?.keyboard) {
        request = opts.reply_markup.keyboard[0][0].request_chat.request_id;
        return;
      }
      if (!opts) return;
      button = opts.reply_markup.inline_keyboard[0][0].callback_data;
    },
    editMessageText: async (text: string) => {
      edits.push(text);
    },
    answerCallbackQuery: async () => {},
    api: {
      getChat: async () => {
        if (inaccessible) throw Error("No access");
        return chat();
      },
      sendPhoto: async (dest: number, _photo: unknown, opts: any) => {
        sent.push(dest);
        expect(opts.reply_markup.inline_keyboard[0][0].url).toBe(
          "https://t.me/pilot_bot/wrapped?startapp=wrapped_2026",
        );
        if (fail) throw Error();
      },
    },
  } as unknown as Context;
  const handler = wrappedLaunch({
    admins: () => new Set(active ? ["42"] : []),

    photo: () => ({}) as InputFile,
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
    changeId: (n: number) => (id = n),
    revoke: () => (active = false),
    rename: () => (title = "Changed"),
    cancel: () => (button = button.replace(":post:", ":cancel:")),
    denyAccess: () => (inaccessible = true),
    fail: () => (fail = true),
    group: (n: number) => (group = n),
  };
}
test("only the initiating bot admin can confirm and SQLite prevents repeat announcements", async () => {
  const f = fixture();
  f.changeId(7);
  await f.handler.preview(f.ctx);
  await f.handler.confirm(f.ctx);
  f.changeId(42);
  await f.handler.preview(f.ctx);
  f.changeId(7);
  await f.handler.confirm(f.ctx);
  expect(f.sent).toEqual([]);
  f.changeId(42);
  await Promise.all([f.handler.confirm(f.ctx), f.handler.confirm(f.ctx)]);
  expect(f.sent).toEqual([-555]);
  expect(f.edits[0]).toContain("Published");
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
  await f.handler.preview({
    ...f.ctx,
    chat: { type: "group", id: -602, title: "Test" },
  } as unknown as Context);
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
  const now = Date.now;
  try {
    const expired = now() + 301000;
    Date.now = () => expired;
    await f.handler.confirm(f.ctx);
  } finally {
    Date.now = now;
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
test("non-negative chat_id and failed confirmation reply leave no pending confirmation", async () => {
  const f = fixture();
  f.group(123);
  await f.choose();
  await f.handler.selected(f.ctx);
  await f.handler.confirm(f.ctx);
  expect(f.sent).toEqual([]);

  const f2 = fixture();
  f2.group(-610);
  await f2.choose();
  const originalReply = f2.ctx.reply;
  (f2.ctx as any).reply = async () => {
    throw new Error("Telegram reply failed");
  };
  await expect(f2.handler.selected(f2.ctx)).rejects.toThrow("Telegram reply failed");
  (f2.ctx as any).reply = originalReply;
  await f2.handler.confirm(f2.ctx);
  expect(f2.sent).toEqual([]);
});
