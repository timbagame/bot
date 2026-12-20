import { test, expect, spyOn } from "bun:test";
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
    expect(loadWrappedShareKey({ WRAPPED_SHARE_KEY_FILE: " " + file + " " })).toBe(key);

    chmodSync(file, 0o644);
    expect(
      loadWrappedShareKey({ WRAPPED_SHARE_KEY_FILE: file, WRAPPED_SHARE_KEY: key }),
    ).toBeUndefined();
    expect(loadWrappedShareKey({ WRAPPED_SHARE_KEY_FILE: join(dir, "missing") })).toBeUndefined();
    expect(loadWrappedShareKey({ WRAPPED_SHARE_KEY: " " })).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("private share bridge authenticates caller and Telegram independently, pins origin and prepares share", async () => {
  const messages: Array<{ user: number; result: any; options: any }> = [];
  let remaining = 120;
  const bot = {
    botInfo: { id: 123, username: "pilot_bot" },
    api: {
      savePreparedInlineMessage: async (user: number, result: any, options: any) => {
        messages.push({ user, result, options });
        return {
          id: "prepared",
          expiration_date: Math.floor(Date.now() / 1000) + remaining,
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
  for (const invalid of ["prefix" + origin, origin + "/extra"]) {
    const result = await prepareWrappedCard(
      shareRequest(),
      bot,
      { ...env, WRAPPED_ORIGIN: invalid },
      verify,
    );
    expect(result.status).toBe(403);
  }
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
  for (const invalid of ["/other" + photo, photo + "?query", [photo]]) {
    expect((await send(shareRequest({ photo: invalid }))).status).toBe(400);
  }
  expect((await send(shareRequest({ initData: "invalid" }))).status).toBe(400);
  expect(messages).toHaveLength(0);

  expect(await (await send(shareRequest({ userId: 77 }))).json()).toEqual({ id: "prepared" });
  expect(messages[0]?.user).toBe(42);
  expect(messages[0]?.result).toEqual({
    type: "photo",
    id: expect.any(String),
    photo_url: origin + photo,
    thumbnail_url: origin + photo,
    caption: "<b>@pilot_user · Timba Wrapped 2026</b>\n\n<i>Think you can beat me?</i>",
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: "Get your Wrapped",
            url: "https://t.me/pilot_bot/wrapped?startapp=wrapped_2026",
          },
        ],
      ],
    },
  });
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

  const clock = spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 1));
  try {
    remaining = 0;
    expect((await send(shareRequest())).status).toBe(400);
    remaining = -1;
    expect((await send(shareRequest())).status).toBe(400);
  } finally {
    clock.mockRestore();
  }
});

const identityBot = { botInfo: { id: 123, username: "pilot_bot" } };
const identityPath = "/internal/wrapped/identity";

test("private identity bridge authenticates caller and Telegram and validates cutoff bounds", async () => {
  const cutoff = Date.UTC(2026, 6, 1) / 1000;
  const lookups: [string, number][] = [];
  const lookup = (telegramId: string, seenCutoff: number) => {
    lookups.push([telegramId, seenCutoff]);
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
      signedRequest(identityPath, payload, opts),
      identityBot,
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

  expect((await send({ initData: signed({ id: 42 }), cutoff: cutoff + 0.5 })).status).toBe(400);
  expect(lookups).toEqual([]);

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
  const end = Date.UTC(2027, 0, 1) / 1000;
  expect((await send({ initData: signed({ id: 42 }), cutoff: end })).status).toBe(200);
  expect(lookups).toEqual([
    ["42", cutoff],
    ["99", cutoff],
    ["42", end],
  ]);
});

test("the bridge rejects malformed credentials before reading the body", async () => {
  const send = (request: Request, secret: string) =>
    resolveWrappedIdentity(request, identityBot, () => null, { WRAPPED_SHARE_KEY: secret }, verify);
  for (const secret of ["", key + "x", "x" + key]) {
    const request = signedRequest(identityPath, {}, { secret });
    expect((await send(request, secret)).status).toBe(403);
    expect(request.bodyUsed).toBe(false);
  }
  for (const authorization of ["HMAC " + key + "x", "xHMAC " + key]) {
    const request = signedRequest(identityPath, {}, { authorization });
    expect((await send(request, key)).status).toBe(403);
    expect(request.bodyUsed).toBe(false);
  }
});

test("both the declared and actual body sizes are limited to 24000 bytes", async () => {
  const body = JSON.stringify({
    cutoff: Date.UTC(2026, 6, 1) / 1000,
    initData: signed({ id: 42 }),
  }).padEnd(24000, " ");
  const send = (payload: string, length: number) =>
    resolveWrappedIdentity(
      signedRequest(identityPath, payload, { length }),
      identityBot,
      () => null,
      env,
      verify,
    );
  expect((await send(body, 24000)).status).toBe(200);
  // A parse failure also returns 400. Oversized requests must stop before the parser.
  const parse = spyOn(JSON, "parse");
  try {
    expect((await send(body, 24001)).status).toBe(400);
    expect((await send(body + " ", 24000)).status).toBe(400);
    expect(parse).not.toHaveBeenCalled();
  } finally {
    parse.mockRestore();
  }
});
