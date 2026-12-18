import { Database } from "bun:sqlite";
import { mappings } from "./live.mjs";
import { service } from "./server.mjs";
import { image } from "./image.mjs";
import { recap } from "./recap.mjs";
const db = new Database(":memory:");
db.exec(
  "CREATE TABLE player_mappings(telegram_id TEXT,public_key TEXT);CREATE TABLE wrapped_tips(sender TEXT,recipient TEXT,recorded_at INTEGER);INSERT INTO player_mappings VALUES ('1','a')",
);
if (mappings(db)("1", 1797606000).wallet !== "a") throw Error("SQLite");
db.close();
const card = recap(
  [
    {
      id: "one",
      status: "completed",
      timestamp: 1797605999,
      isPlayer: true,
      isJoined: true,
      isCreator: false,
      gameType: "coinflip",
      ticketAmount: 100,
      ticketsCount: 2,
      winnerAmount: 190,
      feeAmount: 10,
      tokenMint: "mint",
      won: true,
    },
  ],
  2026,
  1797606000,
);
if (!image(card, "png").length) throw Error("Rendering failed");
const server = service({
  botId: "123",
  origin: "https://wrapped.timba.cc",
  lookup: () => null,
  prepare: () => null,
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const r = await fetch("http://127.0.0.1:" + server.address().port + "/");
if (!(await r.text()).includes("app.mjs")) throw Error("Missing assets");
server.close();
console.log("Wrapped ready");
import { launch } from "./runtime.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "wrapped-"));
const temp = new Database(join(dir, "games.sqlite"));
temp.exec(
  "CREATE TABLE player_mappings(telegram_id TEXT,public_key TEXT);CREATE TABLE wrapped_tips(sender TEXT,recipient TEXT,recorded_at INTEGER)",
);
temp.close();
Object.assign(process.env, {
  BOT_DB_DIR: dir,
  TELEGRAM_TOKEN: "123:dummy",
  ORACLE_API_TOKEN: "dummy",
  ORACLE_API_URL: "http://127.0.0.1:9",
});
const child = launch(() => "dummy", false);
try {
  let ready = false;
  for (let i = 0; i < 50; i++) {
    await Bun.sleep(100);
    if (child.exitCode !== null) throw Error("Child exited");
    try {
      const r = await fetch("http://127.0.0.1:8787/api/open", {
        method: "POST",
        headers: { Origin: "https://wrapped.timba.cc", "Content-Type": "application/json" },
        body: "{}",
      });
      if (r.status === 401) {
        ready = true;
        break;
      }
    } catch {}
  }
  if (!ready) throw Error("No authentication check");
} finally {
  child.kill();
  await child.exited;
  await Bun.sleep(250);
  rmSync(dir, { recursive: true, force: true });
}
console.log("Wrapped child ready");
