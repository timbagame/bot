import { expect, test } from "bun:test";
import { publicKey, signed } from "./telegram/fixture.mjs";
import { service } from "./server.mjs";
import { summary } from "./public/story.mjs";
import { image } from "./image.mjs";

const origin = "https://pilot.example";
const time = 1797600000;
const sign = (id) => signed({ id, username: "pilot_" + id }, time);

test("same link, distinct users, cached rendering, HEAD handling, replay and expiry checks", async () => {
  let now = time;
  let prepared;
  let renderCalls = 0;
  const lookup = (id) =>
    id === "44"
      ? null
      : {
          year: 2026,
          asOf: "DEC 18, 2026",
          played: 5,
          won: id === "42" ? 5 : 0,
          lost: id === "42" ? 0 : 5,
          days: 1,
          gifts: 0,
          sums: {},
          months: Array(12).fill(0),
        };
  const s = service({
    botId: "123",
    verificationKey: publicKey,
    origin,
    lookup,
    render: (data, format) => {
      renderCalls++;
      return image(data, format);
    },
    clock: () => now,
    prepare: async (arg) => {
      prepared = arg;
      return "fixture";
    },
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  try {
    const base = "http://127.0.0.1:" + s.address().port;
    const post = (route, initData, session) =>
      fetch(base + "/api/" + route, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          authorization: "Bearer " + session,
        },
        body: JSON.stringify({
          initData,
          showName: true,
          displayName: "@impostor",
          wallet: "override",
          id: 43,
        }),
      });

    expect((await fetch(base + "/health")).status).toBe(200);
    expect((await post("open", sign(44))).status).toBe(404);
    expect((await post("open", sign(42).replace("pilot_42", "other"))).status).toBe(401);

    const a = await (await post("open", sign(42))).json();
    const b = await (await post("open", sign(43))).json();
    expect((await post("open", sign(987654321))).status).toBe(200);
    expect(a.data.won).toBe(5);
    expect(b.data.won).toBe(0);
    expect(a.session).not.toBe(b.session);
    expect((await post("open", sign(42))).status).toBe(401);

    expect((await post("share", "", "bad")).status).toBe(401);
    expect((await post("share", "", a.session)).status).toBe(200);
    expect(prepared.userId).toBe("42");
    expect(prepared.displayName).toBe("@pilot_42");
    expect(renderCalls).toBe(2);

    const path = new URL(prepared.photoUrl).pathname;
    const photo = await fetch(base + path);
    expect(photo.headers.get("content-type")).toBe("image/jpeg");
    const bytes = new Uint8Array(await photo.arrayBuffer());
    expect(
      Buffer.from(bytes).equals(
        image({ ...a.data, showName: true, displayName: "@pilot_42" }, "jpg"),
      ),
    ).toBe(true);
    expect(
      Buffer.from(bytes).equals(
        image({ ...a.data, showName: true, displayName: "@impostor" }, "jpg"),
      ),
    ).toBe(false);
    expect(bytes[0]).toBe(255);
    expect(bytes.length).toBeLessThan(5000000);

    // Repeated GET and HEAD must serve cached bytes without re-rendering.
    const head = await fetch(base + path, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(Number(head.headers.get("content-length"))).toBe(bytes.length);
    expect((await head.arrayBuffer()).byteLength).toBe(0);
    await fetch(base + path);
    expect(renderCalls).toBe(2);

    const dl = await (await post("download", "", a.session)).json();
    expect(renderCalls).toBe(3);
    const pngRes = await fetch(base + new URL(dl.url).pathname);
    expect(pngRes.headers.get("content-type")).toBe("image/png");
    expect(renderCalls).toBe(3);

    now += 901;
    expect((await fetch(base + path)).status).toBe(404);
    now += 300;
    expect((await post("share", "", a.session)).status).toBe(401);
  } finally {
    s.close();
  }
});

test("private values cannot change a shared card", () => {
  const d = { year: 2026, asOf: "DEC 18, 2026", days: 1, won: 0, lost: 1, gifts: 0 };
  const extra = {
    ...d,
    wallet: "hidden",
    sums: { TIMBA: { net: "-200" } },
    id: "42",
    tips: { verified: true, sent: 50 },
  };
  expect(summary(extra)).toEqual(d);
  expect(image(extra, "png").equals(image(d, "png"))).toBe(true);
});
