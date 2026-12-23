import { createHmac, createPublicKey } from "node:crypto";
import { expect, spyOn, test } from "bun:test";
import bridge from "../../crates/timba-bot/fixtures/wrapped/bridge.json";
import { signed, publicKey } from "./fixture.mjs";
import { verifyInitData } from "../auth.mjs";
import { identityClient, shareClient } from "./telegram.mjs";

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

// The tests of the bot in crates/timba-bot/src/wrapped/share.rs read and answer the same bytes.
test("web service and bot agree on the launch, both requests and both answers", async () => {
  const { key, botId, launch, identity, share } = bridge;
  const telegramKey = createPublicKey({
    key: Buffer.from(bridge.telegramKey, "hex"),
    format: "der",
    type: "spki",
  });
  const visitor = verifyInitData(launch.initData, String(botId), launch.at, 300, telegramKey);
  expect(visitor).toMatchObject({ id: String(launch.id), displayName: launch.name });

  const sent = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (url, opts) => {
    const { pathname } = new URL(url);
    expect(opts.headers["Content-Type"]).toBe(bridge.contentType);
    sent.push({ path: pathname, body: opts.body, authorization: opts.headers.Authorization });
    return new Response([identity, share].find((call) => call.path === pathname).answer);
  });
  try {
    const { cutoff } = JSON.parse(identity.body);
    const { photo, thumb } = JSON.parse(share.body);
    // `live.mjs` and `recap.mjs` read these names.
    expect(await identityClient(key)(String(launch.id), cutoff, launch.initData)).toEqual({
      wallet: "w",
      tips: { sent: 1, received: 2 },
      tokens: { mint: ["TIMBA", 6] },
    });
    const card = {
      initData: launch.initData,
      photoUrl: "https://wrapped.example" + photo,
      thumbnailUrl: "https://wrapped.example" + thumb,
      displayName: launch.name,
    };
    expect(await shareClient(key)(card)).toBe(JSON.parse(share.answer).id);
    expect(sent).toEqual(
      [identity, share].map(({ path, body, authorization }) => ({ path, body, authorization })),
    );
  } finally {
    fetchSpy.mockRestore();
  }
});

test("web service submits signed share and identity requests to bot internal bridge", async () => {
  const key = "1".repeat(64);
  const origin = "https://wrapped.example";
  const calls = [];
  let answer;
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (url, opts) => {
    expect(opts).toMatchObject({ method: "POST", redirect: "error" });
    expect(opts.headers).toEqual({
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(opts.body)),
      Authorization: "HMAC " + createHmac("sha256", key).update(opts.body).digest("hex"),
    });
    calls.push([url, JSON.parse(opts.body)]);
    return answer instanceof Response ? answer : Response.json(answer);
  });

  try {
    const lookup = identityClient(key, "http://bot:3002");
    const identity = {
      wallet: "wallet-42",
      tips: { sent: 2, received: 1 },
      tokens: { mintA: ["TKA", 6] },
    };
    answer = { identity };
    expect(await lookup("42", now, raw)).toEqual(identity);
    expect(calls.pop()).toEqual([
      "http://bot:3002/internal/wrapped/identity",
      { initData: raw, cutoff: now },
    ]);
    answer = { identity: null };
    expect(await lookup("99", now, raw)).toBeNull();
    for (const bad of [
      { identity: { ...identity, wallet: "" } },
      { identity: { ...identity, tips: { sent: 2 } } },
      new Response(null, { status: 403 }),
    ]) {
      answer = bad;
      await expect(lookup("42", now, raw)).rejects.toThrow();
    }

    const share = shareClient(key, "http://bot:3002");
    const [photo, thumb] = ["b", "c"].map((name) => "/cards/" + name.repeat(64) + ".jpg");
    const payload = {
      initData: raw,
      displayName: "fake",
      userId: 99,
      photoUrl: origin + photo,
      thumbnailUrl: origin + thumb,
    };
    answer = { id: "prepared" };
    expect(await share(payload)).toBe("prepared");
    expect(calls.pop()).toEqual([
      "http://bot:3002/internal/wrapped/share",
      { initData: raw, photo, thumb, showName: true },
    ]);
    await share({ ...payload, displayName: "" });
    expect(calls.pop()[1].showName).toBe(false);
    for (const bad of [{ id: "" }, {}, new Response(null, { status: 400 })]) {
      answer = bad;
      await expect(share(payload)).rejects.toThrow();
    }
    for (const client of [identityClient, shareClient])
      expect(() => client("2".repeat(63))).toThrow("Invalid Wrapped share key");
  } finally {
    fetchSpy.mockRestore();
  }
});
