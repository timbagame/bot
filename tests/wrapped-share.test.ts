import { test, expect } from "bun:test";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyInitData } from "../src/bot/wrapped-auth";
import {
  loadWrappedShareKey,
  prepareWrappedCard,
  resolveWrappedIdentity,
} from "../src/bot/wrapped-share";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const key = "1".repeat(64);
const origin = "https://wrapped.example";
const env = { WRAPPED_SHARE_KEY: key, WRAPPED_ORIGIN: origin };
const verify = (raw: string, id: string, now: number, ttl = 300) =>
  verifyInitData(raw, id, now, ttl, publicKey);

function signed(user: unknown) {
  const fields = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify(user),
  });
  const bytes = Buffer.from(
    "123:WebAppData\n" + [...fields].map(([k, v]) => k + "=" + v).join("\n"),
  );
  fields.set("signature", sign(null, bytes, privateKey).toString("base64url"));
  return fields.toString();
}

const photo = "/cards/" + "a".repeat(64) + ".jpg";

function signedRequest(
  pathname: string,
  payload: unknown,
  {
    secret = key,
    length,
    contentType = "application/json",
    authorization,
  }: { secret?: string; length?: number; contentType?: string; authorization?: string } = {},
) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return new Request("http://bot" + pathname, {
    method: "POST",
    headers: {
      authorization:
        authorization ?? "HMAC " + createHmac("sha256", secret).update(body).digest("hex"),
      "content-type": contentType,
      "content-length": String(length ?? Buffer.byteLength(body)),
    },
    body,
  });
}

function shareRequest(extra = {}, opts = {}) {
  return signedRequest(
    "/internal/wrapped/share",
    {
      photo,
      thumb: photo,
      showName: true,
      initData: signed({ id: 42, username: "pilot_user" }),
      ...extra,
    },
    opts,
  );
}

test("loadWrappedShareKey reads protected secret files and rejects insecure files", () => {
  const dir = mkdtempSync(join(tmpdir(), "wrapped-key-"));
  try {
    const file = join(dir, "share-key");
    writeFileSync(file, key + "\n", { mode: 0o600 });
    expect(loadWrappedShareKey({ WRAPPED_SHARE_KEY_FILE: file })).toBe(key);

    chmodSync(file, 0o644);
    expect(loadWrappedShareKey({ WRAPPED_SHARE_KEY_FILE: file })).toBeUndefined();
    expect(loadWrappedShareKey({ WRAPPED_SHARE_KEY_FILE: join(dir, "missing") })).toBeUndefined();
    expect(loadWrappedShareKey({ WRAPPED_SHARE_KEY: " " })).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("private share bridge authenticates caller and Telegram independently, pins origin and prepares share", async () => {
  const messages: Array<{ user: number; result: any; options: any }> = [];
  let expired = false;
  const bot = {
    botInfo: { id: 123, username: "pilot_bot" },
    api: {
      savePreparedInlineMessage: async (user: number, result: any, options: any) => {
        messages.push({ user, result, options });
        return {
          id: "prepared",
          expiration_date: expired ? 0 : Math.floor(Date.now() / 1000) + 120,
        };
      },
    },
  };
  const send = (r: Request) => prepareWrappedCard(r, bot, env, verify);

  expect((await prepareWrappedCard(shareRequest(), bot, {})).status).toBe(403);
  expect(
    (
      await prepareWrappedCard(shareRequest(), bot, {
        WRAPPED_SHARE_KEY: key,
        WRAPPED_ORIGIN: "http://bad",
      })
    ).status,
  ).toBe(403);
  expect((await prepareWrappedCard(shareRequest(), bot, env)).status).toBe(400);
  expect((await send(shareRequest({}, { authorization: "HMAC " + "0".repeat(64) }))).status).toBe(
    403,
  );
  expect((await send(shareRequest({}, { authorization: "Bearer bad" }))).status).toBe(403);
  expect((await send(shareRequest({}, { length: 25000 }))).status).toBe(400);
  expect((await send(shareRequest({}, { contentType: "text/plain" }))).status).toBe(400);
  expect(
    (await send(signedRequest("/internal/wrapped/share", "x".repeat(24001), { length: 10 })))
      .status,
  ).toBe(400);
  expect((await send(shareRequest({ photo: "https://other.example/" }))).status).toBe(400);
  expect((await send(shareRequest({ thumb: "/cards/not-hex.jpg" }))).status).toBe(400);
  expect((await send(shareRequest({ initData: "invalid" }))).status).toBe(400);
  expect(messages).toHaveLength(0);

  expect(await (await send(shareRequest({ userId: 77 }))).json()).toEqual({ id: "prepared" });
  expect(messages[0]?.user).toBe(42);
  expect(messages[0]?.result.caption).toContain("@pilot_user");
  expect(messages[0]?.result.photo_url).toBe(origin + photo);
  expect(messages[0]?.result.thumbnail_url).toBe(origin + photo);
  expect(messages[0]?.options).toEqual({
    allow_user_chats: true,
    allow_bot_chats: false,
    allow_group_chats: true,
    allow_channel_chats: true,
  });

  await send(shareRequest({ initData: signed({ id: 42, first_name: "<Ana & Bob>" }) }));
  expect(messages[1]?.result.caption).toContain("&lt;Ana &amp; Bob&gt;");
  await send(shareRequest({ showName: false }));
  expect(messages[2]?.result.caption).not.toContain("pilot_user");
  expect(messages[2]?.result.caption).toContain("My Timba Wrapped 2026");

  expired = true;
  expect((await send(shareRequest())).status).toBe(400);
});

test("private identity bridge authenticates caller and Telegram and validates cutoff bounds", async () => {
  const bot = { botInfo: { id: 123, username: "pilot_bot" } };
  const cutoff = Date.UTC(2026, 6, 1) / 1000;
  const lookup = (telegramId: string, seenCutoff: number) => {
    expect(seenCutoff).toBe(cutoff);
    return telegramId === "42"
      ? {
          wallet: "wallet-42",
          tips: { sent: 2, received: 1 },
          tokens: { mintA: ["TKA", 6] as [string, number] },
        }
      : null;
  };
  const send = (payload: unknown, opts = {}) =>
    resolveWrappedIdentity(
      signedRequest("/internal/wrapped/identity", payload, opts),
      bot,
      lookup,
      { WRAPPED_SHARE_KEY: key },
      verify,
    );

  expect(
    (await send({ initData: signed({ id: 42 }), cutoff }, { authorization: "bad" })).status,
  ).toBe(403);
  expect(
    (await send({ initData: signed({ id: 42 }), cutoff: Date.UTC(2026, 0, 1) / 1000 })).status,
  ).toBe(400);
  expect(
    (await send({ initData: signed({ id: 42 }), cutoff: Date.UTC(2027, 0, 1) / 1000 + 1 })).status,
  ).toBe(400);
  expect((await send({ initData: "invalid", cutoff })).status).toBe(400);

  const ok = await send({ initData: signed({ id: 42 }), cutoff });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({
    identity: {
      wallet: "wallet-42",
      tips: { sent: 2, received: 1 },
      tokens: { mintA: ["TKA", 6] },
    },
  });

  const missing = await send({ initData: signed({ id: 99 }), cutoff });
  expect(missing.status).toBe(200);
  expect(await missing.json()).toEqual({ identity: null });
});
