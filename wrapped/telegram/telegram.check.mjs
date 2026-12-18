import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifyInitData, prepareShare } from "./telegram.mjs";

const token = "123:fixture",
  now = 1797600000;
function sign(user = { id: 1234567890123, first_name: "Ana + ⭐" }) {
  const fields = [
    "auth_date=" + now,
    "signature=abc_def-",
    "start_param=wrapped_2026",
    "user=" + JSON.stringify(user),
  ];
  const key = createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", key).update(fields.join("\n")).digest("hex");
  const raw = fields
    .reverse()
    .map((s) => s.slice(0, s.indexOf("=") + 1) + encodeURIComponent(s.slice(s.indexOf("=") + 1)))
    .join("&");
  return raw + "&hash=" + hash;
}
test("signed user with no query_id, Unicode and signature", () => {
  const raw = sign();
  const a = verifyInitData(raw, token, now + 300);
  assert.equal(a.id, "1234567890123");
  assert.equal(a.authDate, now);
  assert.equal(a.displayName, "Ana + ⭐");
  assert.equal(
    verifyInitData(sign({ id: 100, username: "flip_fan", first_name: "Ana" }), token, now)
      .displayName,
    "@flip_fan",
  );
  assert.deepEqual(verifyInitData(raw.split("&").reverse().join("&"), token, now), a);
  assert.deepEqual(Object.keys(a), ["id", "authDate", "replayKey", "displayName"]);
});
test("reject modified, stale, ambiguous or invalid inputs", () => {
  const raw = sign();
  for (const str of [
    raw.replace("Ana", "Alice"),
    raw.replace("abc_def-", "AAA"),
    raw + "&user=123",
    raw + "&hash=a",
    raw.slice(0, -1),
    sign({ id: 0 }),
    sign({ id: 2 ** 53 }),
    sign({ id: 1, is_bot: true }),
    sign(null),
    "",
    null,
  ]) {
    assert.throws(() => verifyInitData(str, token, now));
  }
  assert.throws(() => verifyInitData(raw, "456:other", now));
  assert.throws(() => verifyInitData(raw, token, now + 301));
  assert.throws(() => verifyInitData(raw, token, now - 31));
});
const request = {
  botToken: token,
  userId: "1234567890123",
  year: 2026,
  launchUrl: "https://t.me/playtimbabot/wrapped?startapp=wrapped_2026",
  photoUrl: "https://cards.example/abcdef.jpg",
  thumbnailUrl: "https://cards.example/thumb.jpg",
};
test("creates a user-bound prepared message and never sends it", async (t) => {
  const spy = t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      ok: true,
      result: { id: "share01", expiration_date: Math.floor(Date.now() / 1000) + 90 },
    }),
  );
  assert.equal(
    await prepareShare({
      ...request,
      displayName: "@flip_fan",
      wallet: "IGNORE",
      amount: "IGNORE",
    }),
    "share01",
  );
  assert.equal(spy.mock.callCount(), 1);
  const [url, options] = spy.mock.calls[0].arguments;
  assert.equal(url, "https://api.telegram.org/bot" + token + "/savePreparedInlineMessage");
  assert.equal(options.redirect, "error");
  assert(!options.body.includes("IGNORE"));
  const msg = JSON.parse(options.body);
  assert.equal(msg.user_id, 1234567890123);
  assert(
    msg.allow_channel_chats &&
      msg.allow_group_chats &&
      msg.allow_user_chats &&
      !msg.allow_bot_chats,
  );
  assert.equal(msg.result.type, "photo");
  assert.equal(msg.result.reply_markup.inline_keyboard[0][0].text, "Get your Wrapped");
  assert.equal(
    msg.result.caption,
    "<b>@flip_fan · Timba Wrapped 2026</b>\n\n<i>Think you can beat me?</i>",
  );
  assert.equal(msg.result.reply_markup.inline_keyboard[0][0].url, request.launchUrl);
});
test("rejects leaks and unsupported photo formats before network calls", async (t) => {
  const spy = t.mock.method(globalThis, "fetch", async () => {
    throw Error(token);
  });
  for (const args of [
    { userId: "1x" },
    { photoUrl: "http://x.test/card.jpg" },
    { photoUrl: request.photoUrl + "?id=123" },
    { photoUrl: request.photoUrl + ".png" },
    { launchUrl: "https://example.net" },
  ])
    await assert.rejects(prepareShare({ ...request, ...args }));
  assert.equal(spy.mock.callCount(), 0);
  await assert.rejects(prepareShare(request), { message: "Telegram sharing unavailable" });
});
test("expired preparation fails safely", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ok: true, result: { id: "old", expiration_date: 1 } }),
  );
  await assert.rejects(prepareShare(request), /unavailable/);
});
