import { test, expect } from "bun:test";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { verifyInitData } from "../src/bot/wrapped-auth";
import { prepareWrappedCard } from "../src/bot/wrapped-share";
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
function request(extra = {}, length?: number) {
  const body = JSON.stringify({
    photo,
    thumb: photo,
    showName: true,
    initData: signed({ id: 42, username: "pilot_user" }),
    ...extra,
  });
  return new Request("http://bot/internal/wrapped/share", {
    method: "POST",
    headers: {
      authorization: "HMAC " + createHmac("sha256", key).update(body).digest("hex"),
      "content-type": "application/json",
      "content-length": String(length ?? body.length),
    },
    body,
  });
}
test("private bridge authenticates caller and Telegram independently, pins the origin and only prepares a share", async () => {
  const messages: any[] = [];
  let expired = false;
  const bot = {
    botInfo: { id: 123, username: "pilot_bot" },
    api: {
      savePreparedInlineMessage: async (user: number, result: any) => {
        messages.push({ user, result });
        return {
          id: "prepared",
          expiration_date: expired ? 0 : Math.floor(Date.now() / 1000) + 120,
        };
      },
    },
  };
  const send = (r: Request) => prepareWrappedCard(r, bot, env, verify);
  expect((await prepareWrappedCard(request(), bot, {})).status).toBe(403);
  expect((await prepareWrappedCard(request(), bot, env)).status).toBe(400);
  const altered = request();
  altered.headers.set("authorization", "HMAC " + "0".repeat(64));
  expect((await send(altered)).status).toBe(403);
  expect((await send(request({}, 25000))).status).toBe(400);
  expect((await send(request({ photo: "https://other.example/" }))).status).toBe(400);
  expect((await send(request({ initData: "invalid" }))).status).toBe(400);
  expect(messages).toHaveLength(0);
  expect(await (await send(request({ userId: 77 }))).json()).toEqual({ id: "prepared" });
  expect(messages[0].user).toBe(42);
  expect(messages[0].result.caption).toContain("@pilot_user");
  expect(messages[0].result.photo_url).toBe(origin + photo);
  await send(request({ initData: signed({ id: 42, first_name: "<Ana>" }) }));
  expect(messages[1].result.caption).toContain("&lt;Ana&gt;");
  await send(request({ showName: false }));
  expect(messages[2].result.caption).not.toContain("pilot_user");
  expired = true;
  expect((await send(request())).status).toBe(400);
});
