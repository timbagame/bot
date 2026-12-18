import { test } from "node:test";
import assert from "node:assert/strict";
import { signed, publicKey } from "./fixture.mjs";
import { verifyInitData } from "../../src/bot/wrapped-auth.ts";
import { shareClient } from "./telegram.mjs";
import { prepareWrappedCard } from "../../src/bot/wrapped-share.ts";
const now = 1797600000;
const raw = signed({ id: 42, first_name: "A + B" }, now);
const read = (v, id = "123", time = now) => verifyInitData(v, id, time, 300, publicKey);
test("Telegram signs the bot, user and timestamp. Unsigned hash cannot bypass replay checks", () => {
  const actual = read(raw);
  assert.equal(actual.id, "42");
  assert.equal(actual.displayName, "A + B");
  assert.deepEqual(read(raw.split("&").reverse().join("&")), actual);
  assert.deepEqual(read(raw.replace("a".repeat(64), "b".repeat(64))), actual);
  assert.throws(() => read(raw, "321"));
  assert.throws(() => read(raw, "123", now + 301));
  assert.throws(() => read(raw, "123", now - 31));
  for (const bad of [
    raw.replace("42", "43"),
    raw + "&user=1",
    raw + "&hash=x",
    "",
    signed({ id: 0 }, now),
    signed({ id: 1, is_bot: true }, now),
    raw.replace("signature=", "wrong="),
  ])
    assert.throws(() => read(bad));
  assert.throws(() => verifyInitData(raw, "123", now));
});
test("web service submits signed data and relative paths to one internal operation", async (t) => {
  const key = "1".repeat(64),
    origin = "https://wrapped.example";
  const calls = [];
  const bot = {
    botInfo: { id: 123, username: "pilot_bot" },
    api: {
      savePreparedInlineMessage: async (...args) => {
        calls.push(args);
        return { id: "prepared", expiration_date: Math.floor(Date.now() / 1000) + 60 };
      },
    },
  };
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(url, "http://127.0.0.1:3002/internal/wrapped/share");
    assert.equal(opts.redirect, "error");
    const req = new Request(url, opts);
    req.headers.set("content-length", String(Buffer.byteLength(opts.body)));
    return prepareWrappedCard(
      req,
      bot,
      { WRAPPED_ORIGIN: origin, WRAPPED_SHARE_KEY: key },
      (s, b, n, ttl) => verifyInitData(s, b, n, ttl, publicKey),
    );
  });
  const payload = {
    initData: signed({ id: 42, username: "verified" }, Math.floor(Date.now() / 1000)),
    displayName: "fake",
    userId: 99,
    photoUrl: origin + "/cards/" + "b".repeat(64) + ".jpg",
    thumbnailUrl: origin + "/cards/" + "c".repeat(64) + ".jpg",
  };
  assert.equal(await shareClient(key)(payload), "prepared");
  assert.equal(calls[0][0], 42);
  assert.match(calls[0][1].caption, /@verified/);
  assert.equal(calls[0][1].photo_url, payload.photoUrl);
  assert.equal(
    calls[0][1].reply_markup.inline_keyboard[0][0].url,
    "https://t.me/pilot_bot/wrapped?startapp=wrapped_2026",
  );
  await assert.rejects(shareClient("2".repeat(64))(payload));
  await assert.rejects(shareClient(key)({ ...payload, photoUrl: origin + "/private" }));
  await assert.rejects(shareClient(key)({ ...payload, initData: "unsigned" }));
  assert.equal(calls.length, 1);
});
