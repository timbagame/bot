import { service } from "./server.mjs";
import { image } from "./image.mjs";
import { recap } from "./recap.mjs";
import { publicKey, signed } from "./telegram/fixture.mjs";

const now = 1797606000;
const card = recap(
  [
    {
      id: "one",
      status: "completed",
      timestamp: now - 1,
      isPlayer: true,
      isJoined: true,
      isCreator: false,
      gameType: "coinflip",
      ticketAmount: 100,
      ticketsCount: 2,
      winnerAmount: 190,
      feeAmount: 10,
      tokenMint: "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump",
      won: true,
    },
  ],
  2026,
  now,
);

const png = image(card, "png");
if (!png.length) throw Error("Rendering failed");

const origin = "https://wrapped.timba.cc";
const server = service({
  botId: "123",
  origin,
  verificationKey: publicKey,
  clock: () => now,
  lookup: () => card,
  prepare: async () => "prepared-smoke",
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
  const base = "http://127.0.0.1:" + server.address().port;
  const health = await fetch(base + "/health");
  if (health.status !== 200) throw Error("Health check failed");

  const home = await fetch(base + "/");
  if (!(await home.text()).includes("app.mjs")) throw Error("Missing assets");

  const unsigned = await fetch(base + "/api/open", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: "{}",
  });
  if (unsigned.status !== 401) throw Error("No authentication check");

  const opened = await fetch(base + "/api/open", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ initData: signed({ id: 42, username: "smoke" }, now) }),
  });
  if (opened.status !== 200) throw Error("Authenticated open failed");
  const { session } = await opened.json();

  const download = await fetch(base + "/api/download", {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      Authorization: "Bearer " + session,
    },
    body: JSON.stringify({ showName: true, showVolume: false }),
  });
  if (download.status !== 200) throw Error("Download failed");
  const { url } = await download.json();
  const cardHead = await fetch(base + new URL(url).pathname, { method: "HEAD" });
  if (cardHead.status !== 200 || cardHead.headers.get("content-type") !== "image/png") {
    throw Error("Card HEAD failed");
  }
} finally {
  server.close();
}

console.log("Wrapped ready");
