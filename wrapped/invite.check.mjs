import { invite, deliver, launch, launchPlans } from "./invite.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
const c = {
  botUsername: "timba_game_bot",
  year: 2026,
  origin: "https://pilot.example",
  allowlist: new Set(["42", "-100"]),
};
const dm = {
  kind: "private",
  startedBot: true,
  consented: true,
  canSend: true,
  hasRecap: true,
  chatId: "42",
  optedOut: false,
};
const channel = {
  kind: "channel",
  adminApproved: true,
  canSend: true,
  chatId: "-100",
  optedOut: false,
};
const button = (p) => p.message.reply_markup.inline_keyboard[0][0];
test("DM opens web app, channel uses generic link, fallback never identifies a recipient", () => {
  assert.equal(button(invite(c, dm)).web_app.url, c.origin + "/");
  assert.equal(button(invite(c, channel)).url, "https://t.me/timba_game_bot?start=wrapped_2026");
  assert.equal(
    button(invite({ ...c, shortName: "wrapped" }, { ...channel, kind: "supergroup" })).url,
    "https://t.me/timba_game_bot/wrapped?startapp=wrapped_2026",
  );
  for (const edit of [
    { optedOut: true },
    { startedBot: false },
    { chatId: "48" },
    { consented: false },
  ])
    assert.equal(invite(c, { ...dm, ...edit }).status, "ineligible");
  assert.equal(invite(c, { ...channel, adminApproved: false }).status, "ineligible");
});
test("uncertain sends are never auto-replayed, 429 pauses subsequent invitations", async () => {
  const db = new DatabaseSync(":memory:");
  const send = async () => ({ ok: true });
  assert.equal(
    await deliver(invite(c, dm), db, async () => {
      throw Error();
    }),
    "uncertain",
  );
  assert.equal(await deliver(invite(c, dm), db, send), "duplicate");
  assert.equal(await deliver(invite(c, channel), db, send), "deferred");
  assert.equal(
    await deliver(
      invite(c, channel),
      db,
      async () => ({ error_code: 429, parameters: { retry_after: 20 } }),
      Date.now() + 2000,
    ),
    "deferred",
  );
  assert.equal(await deliver(invite(c, channel), db, send, Date.now() + 5000), "deferred");
  assert.equal(await deliver(invite(c, channel), db, send, Date.now() + 30000), "sent");
  db.close();
});
test("one photo with one shared button per group per year", async () => {
  const { invitationPhoto } = await import("./invite.mjs");
  const p = invite({ ...c, shortName: "recap" }, { ...channel, kind: "group" });
  const db = new DatabaseSync(":memory:");
  let calls = 0,
    form;
  const send = async (payload) => {
    calls++;
    form = invitationPhoto(payload);
    return { ok: true };
  };
  await deliver(p, db, send);
  await deliver(p, db, send);
  db.close();
  assert.equal(calls, 1);
  assert.equal(form.get("photo").type, "image/png");
  assert.equal(form.get("caption"), p.message.text);
  assert.equal(
    JSON.parse(form.get("reply_markup")).inline_keyboard[0][0].url,
    "https://t.me/timba_game_bot/recap?startapp=wrapped_2026",
  );
});

test("announcement first, eligible DMs second, durable deduplication and last-minute opt out", async () => {
  const cfg = { ...c, allowlist: new Set(["-100", "42", "43", "44", "45"]) };
  const { plans, skipped } = launchPlans(
    cfg,
    [
      dm,
      channel,
      { ...dm, chatId: "43" },
      { ...dm, chatId: "44" },
      { ...dm, chatId: "45", optedOut: true },
    ],
    (id) => id !== "44",
  );
  assert.equal(skipped, 2);
  const db = new DatabaseSync(":memory:");
  const sent = [];
  const run = () =>
    launch(
      plans,
      db,
      async (p) => {
        sent.push(p.chat_id);
        return { ok: true };
      },
      (p) => p.chatId !== "43",
      async () => {
        db.exec("UPDATE throttle SET until_ms=0");
      },
    );
  assert.deepEqual((await run()).counts, { sent: 2, skipped: 1 });
  assert.deepEqual((await run()).counts, { duplicate: 2, skipped: 1 });
  assert.deepEqual(sent, ["-100", "42"]);
  assert.throws(() => launchPlans(cfg, [dm, dm], () => true));
  db.close();
});
test("uncertain announcement stops DMs even after restart", async () => {
  const { plans } = launchPlans(c, [dm, channel], () => true);
  const db = new DatabaseSync(":memory:");
  let calls = 0;
  for (let i = 0; i < 2; i++)
    assert.equal(
      (
        await launch(
          plans,
          db,
          async () => {
            calls++;
            throw Error();
          },
          () => true,
        )
      ).paused,
      true,
    );
  assert.equal(calls, 1);
  db.close();
});
test("private launch and direct invitation share one styled banner", async () => {
  const { privateWrappedCaption } = await import("../src/bot/wrapped-caption.ts");
  const { invitationPhoto } = await import("./invite.mjs");
  const form = invitationPhoto({ chat_id: dm.chatId, ...invite(c, dm).message });
  assert.equal(form.get("caption"), privateWrappedCaption(2026));
  assert.equal(form.get("parse_mode"), "HTML");
  assert.match(form.get("caption"), /<b>Your Timba Wrapped 2026<\/b>/);
  assert.match(invite(c, { ...channel, kind: "supergroup" }).message.text, /<i>Make your pick/);
});
