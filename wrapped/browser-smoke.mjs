import { chromium } from "playwright-core";
import { createHmac } from "node:crypto";
import { service } from "./server.mjs";
import { recap } from "./data.mjs";
import assert from "node:assert/strict";
let origin = "https://wrapped.example",
  botToken = "123:fixture",
  now = 1797600000;
const fakeInit = (id) => {
  const u = JSON.stringify({ id, username: "pilot_" + id });
  const hash = createHmac("sha256", createHmac("sha256", "WebAppData").update(botToken).digest())
    .update("auth_date=" + now + "\nuser=" + u)
    .digest("hex");
  return new URLSearchParams({ auth_date: now, user: u, hash }).toString();
};
let call,
  uid = 42;
const srv = service({
  allowed: new Set(["42", "43"]),
  origin,
  botToken,
  clock: () => now,
  lookup: (id) =>
    recap(
      [
        {
          id: "demo",
          timestamp: now - 100,
          status: "completed",
          isPlayer: true,
          isJoined: true,
          isCreator: false,
          won: id === "42",
          tokenMint: "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump",
          gameType: "coinflip",
          ticketAmount: 1000000,
          winnerAmount: 1900000,
          feeAmount: 100000,
          ticketsCount: 2,
        },
      ],
      2026,
      now,
    ),
  prepare: async (args) => {
    call = args;
    return "mock-" + args.userId;
  },
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + srv.address().port;
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE, headless: true });
try {
  for (uid of [42, 43, 44]) {
    const p = await browser.newPage({
      viewport: { width: 375, height: 740 },
      reducedMotion: "reduce",
    });
    p.on("pageerror", (e) => console.log(e.message));
    await p.route("**/*", async (r) => {
      const request = r.request(),
        url = new URL(request.url());
      if (url.origin === "https://telegram.org")
        return r.fulfill({
          contentType: "text/javascript",
          body:
            "window.Telegram={WebApp:{ready(){},expand(){},isVersionAtLeast(){return true},initData:" +
            JSON.stringify(fakeInit(uid)) +
            ",shareMessage(id,cb){window.sent=id;cb(true)},downloadFile(options,cb){window.received=options;cb(true)}}}",
        });
      if (url.origin !== origin) return r.abort();
      const res = await fetch(base + url.pathname, {
        method: request.method(),
        headers: request.headers(),
        body: request.postData() ?? undefined,
      });
      await r.fulfill({
        status: res.status,
        headers: Object.fromEntries(res.headers),
        body: Buffer.from(await res.arrayBuffer()),
      });
    });
    await p.goto(origin);
    if (uid === 44) {
      await p.getByText("Reopen Wrapped from the bot.").waitFor({ timeout: 3000 });
      await p.close();
      continue;
    }
    await p.waitForSelector("main", { timeout: 4000 });
    for (let i = 0; i < 10 && !(await p.isVisible("#share")); i++) await p.click("#next");
    assert(await p.isVisible("#share"));
    assert(await p.isHidden("#alias"));
    assert(await p.isChecked("#nameOn"));
    await p.click("#share");
    await p.waitForFunction(() => window.sent, null, { timeout: 4000 });
    assert.equal(await p.evaluate(() => window.sent), "mock-" + uid);
    assert.equal(call.userId, String(uid));
    assert.equal(call.displayName, "@pilot_" + uid);
    await p.uncheck("#nameOn");
    await p.evaluate(() => {
      window.sent = null;
    });
    await p.click("#share");
    await p.waitForFunction(() => window.sent, null, { timeout: 4000 });
    assert.equal(call.displayName, undefined);
    const jpeg = await fetch(base + new URL(call.photoUrl).pathname);
    assert.equal(jpeg.headers.get("content-type"), "image/jpeg");
    await p.click("#save");
    await p.waitForFunction(() => window.received, null, { timeout: 4000 });
    const dl = await p.evaluate(() => window.received);
    assert.equal(dl.file_name, "Timba-Wrapped-2026.png");
    assert.equal(
      (await fetch(base + new URL(dl.url).pathname)).headers.get("content-type"),
      "image/png",
    );
    await p.close();
  }
  console.log(
    "PASS: two authenticated sessions, one denied session, private alias controls, prepared share and download",
  );
} finally {
  await browser.close();
  srv.close();
}
