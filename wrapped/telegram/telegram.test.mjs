import { expect, spyOn, test } from "bun:test";
import { signed, publicKey } from "./fixture.mjs";
import { verifyInitData } from "../../src/bot/wrapped-auth.ts";
import { identityClient, shareClient } from "./telegram.mjs";
import { prepareWrappedCard, resolveWrappedIdentity } from "../../src/bot/wrapped-share.ts";

const now = 1797600000;
const raw = signed({ id: 42, first_name: "A + B" }, now);
const read = (v, id = "123", time = now) => verifyInitData(v, id, time, 300, publicKey);

test("Telegram signs the bot, user and timestamp. Unsigned hash cannot bypass replay checks", () => {
  const actual = read(raw);
  expect(actual.id).toBe("42");
  expect(actual.displayName).toBe("A + B");
  expect(read(raw.split("&").reverse().join("&"))).toEqual(actual);
  expect(read(raw.replace("a".repeat(64), "b".repeat(64)))).toEqual(actual);
  expect(() => read(raw, "321")).toThrow();
  expect(() => read(raw, "123", now + 301)).toThrow();
  expect(() => read(raw, "123", now - 31)).toThrow();
  for (const bad of [
    raw.replace("42", "43"),
    raw + "&user=1",
    raw + "&hash=x",
    "",
    signed({ id: 0 }, now),
    signed({ id: 1, is_bot: true }, now),
    raw.replace("signature=", "wrong="),
  ]) {
    expect(() => read(bad)).toThrow();
  }
  expect(() => verifyInitData(raw, "123", now)).toThrow();
});

test("web service submits signed share and identity requests to bot internal bridge", async () => {
  const key = "1".repeat(64);
  const origin = "https://wrapped.example";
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
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (url, opts) => {
    expect(opts?.redirect).toBe("error");
    const req = new Request(String(url), opts);
    if (String(url).endsWith("/internal/wrapped/identity")) {
      return resolveWrappedIdentity(
        req,
        bot,
        (telegramId) =>
          telegramId === "42"
            ? {
                wallet: "wallet-42",
                tips: { sent: 2, received: 1 },
                tokens: { mintA: ["TKA", 6] },
              }
            : null,
        { WRAPPED_SHARE_KEY: key },
        (s, b, n, ttl) => verifyInitData(s, b, n, ttl, publicKey),
      );
    }
    expect(String(url)).toBe("http://bot:3002/internal/wrapped/share");
    return prepareWrappedCard(
      req,
      bot,
      { WRAPPED_ORIGIN: origin, WRAPPED_SHARE_KEY: key },
      (s, b, n, ttl) => verifyInitData(s, b, n, ttl, publicKey),
    );
  });

  try {
    const validInit = signed({ id: 42, username: "verified" }, Math.floor(Date.now() / 1000));
    const lookup = identityClient(key, "http://bot:3002");
    expect(await lookup("42", now, validInit)).toEqual({
      wallet: "wallet-42",
      tips: { sent: 2, received: 1 },
      tokens: { mintA: ["TKA", 6] },
    });
    const unknownInit = signed({ id: 99, username: "other" }, Math.floor(Date.now() / 1000));
    expect(await lookup("99", now, unknownInit)).toBeNull();
    await expect(
      identityClient("2".repeat(64), "http://bot:3002")("42", now, validInit),
    ).rejects.toThrow();

    const payload = {
      initData: validInit,
      displayName: "fake",
      userId: 99,
      photoUrl: origin + "/cards/" + "b".repeat(64) + ".jpg",
      thumbnailUrl: origin + "/cards/" + "c".repeat(64) + ".jpg",
    };
    expect(await shareClient(key, "http://bot:3002")(payload)).toBe("prepared");
    expect(calls[0][0]).toBe(42);
    expect(calls[0][1].caption).toMatch(/@verified/);
    expect(calls[0][1].photo_url).toBe(payload.photoUrl);
    expect(calls[0][1].reply_markup.inline_keyboard[0][0].url).toBe(
      "https://t.me/pilot_bot/wrapped?startapp=wrapped_2026",
    );
    await expect(shareClient("2".repeat(64), "http://bot:3002")(payload)).rejects.toThrow();
    await expect(
      shareClient(key, "http://bot:3002")({ ...payload, photoUrl: origin + "/private" }),
    ).rejects.toThrow();
    await expect(
      shareClient(key, "http://bot:3002")({ ...payload, initData: "unsigned" }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(1);
  } finally {
    fetchSpy.mockRestore();
  }
});
