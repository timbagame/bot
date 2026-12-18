import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fromSqlite } from "./data.mjs";
import { service } from "./server.mjs";
import { summary, stories } from "./public/story.mjs";
import { image } from "./image.mjs";
const token = "123:fixture",
  origin = "https://pilot.example",
  time = 1797600000;
function sign(id) {
  const q = new URLSearchParams({
    auth_date: String(time),
    user: JSON.stringify({ id, username: "pilot_" + id }),
  });
  const hash = createHmac("sha256", createHmac("sha256", "WebAppData").update(token).digest())
    .update("auth_date=" + time + "\nuser=" + q.get("user"))
    .digest("hex");
  q.append("hash", hash);
  return q.toString();
}
test("same link, distinct users, no wallet override, replay and expiry checks", async (t) => {
  let now = time,
    prepared;
  const lookup = (id) => ({
    year: 2026,
    asOf: "DEC 18, 2026",
    played: 5,
    won: id === "42" ? 5 : 0,
    lost: id === "42" ? 0 : 5,
    days: 1,
    gifts: 0,
    sums: {},
    months: Array(12).fill(0),
  });
  const s = service({
    botToken: token,
    origin,
    lookup,
    allowed: new Set(["42", "43"]),
    clock: () => now,
    prepare: async (arg) => {
      prepared = arg;
      return "fixture";
    },
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  t.after(() => s.close());
  const base = "http://127.0.0.1:" + s.address().port;
  const post = (route, initData, session) =>
    fetch(base + "/api/" + route, {
      method: "POST",
      headers: { origin, "content-type": "application/json", authorization: "Bearer " + session },
      body: JSON.stringify({
        initData,
        showName: true,
        displayName: "@impostor",
        wallet: "override",
        id: 43,
      }),
    });
  assert.equal((await post("open", sign(44))).status, 401);
  assert.equal((await post("open", sign(42) + "x")).status, 401);
  const a = await (await post("open", sign(42))).json(),
    b = await (await post("open", sign(43))).json();
  assert.equal(a.data.won, 5);
  assert.equal(b.data.won, 0);
  assert.notEqual(a.session, b.session);
  assert.equal((await post("open", sign(42))).status, 401);
  assert.equal((await post("share", "", "bad")).status, 401);
  assert.equal((await post("share", "", a.session)).status, 200);
  assert.equal(prepared.userId, "42");
  assert.equal(prepared.displayName, "@pilot_42");
  const path = new URL(prepared.photoUrl).pathname;
  const photo = await fetch(base + path);
  assert.equal(photo.headers.get("content-type"), "image/jpeg");
  const bytes = new Uint8Array(await photo.arrayBuffer());
  assert.ok(
    Buffer.from(bytes).equals(
      image({ ...a.data, showName: true, displayName: "@pilot_42" }, "jpg"),
    ),
  );
  assert.ok(
    !Buffer.from(bytes).equals(
      image({ ...a.data, showName: true, displayName: "@impostor" }, "jpg"),
    ),
  );
  assert.equal(bytes[0], 255);
  assert.ok(bytes.length < 5000000);
  const dl = await (await post("download", "", a.session)).json();
  assert.equal(
    (await fetch(base + new URL(dl.url).pathname)).headers.get("content-type"),
    "image/png",
  );
  now += 901;
  assert.equal((await fetch(base + path)).status, 404);
  now += 300;
  assert.equal((await post("share", "", a.session)).status, 401);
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
  assert.deepEqual(summary(extra), d);
  assert.deepEqual(image(extra, "png"), image(d, "png"));
});
test("read-only bot and Oracle snapshots, two wallets, missing mapping and ambiguous identity", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "recap-"));
  const f = join(tmp, "test.sqlite");
  const db = new DatabaseSync(f);
  db.exec(`CREATE TABLE player_mappings(telegram_id TEXT,public_key TEXT PRIMARY KEY);
 INSERT INTO player_mappings VALUES ('42','a'),('43','b'),('44','c'),('44','d');
 CREATE TABLE historical_backfill(name TEXT,complete INTEGER);
 INSERT INTO historical_backfill VALUES ('game-lifecycle-v3-player-history',1);
 CREATE TABLE games(game_key TEXT,timestamp INTEGER,slot INTEGER,winner TEXT,winner_amount INTEGER,fee_amount INTEGER,tickets_count INTEGER,token_mint TEXT);
 INSERT INTO games VALUES ('x',1797500000,1,'a',190,10,2,'mint');
 CREATE TABLE game_players(game_key TEXT,player TEXT,is_joined INTEGER);
 INSERT INTO game_players VALUES ('x','a',1),('x','b',1);
 CREATE TABLE game_lifecycle(game_key TEXT,creator TEXT,ticket_amount INTEGER,game_type TEXT,status TEXT,token_mint TEXT);
 INSERT INTO game_lifecycle VALUES ('x','a',100,'coinflip','completed','mint');`);
  db.exec(
    "CREATE TABLE wrapped_tips(signature TEXT PRIMARY KEY,sender TEXT,recipient TEXT,recorded_at INTEGER)",
  );
  const record = db.prepare("INSERT OR IGNORE INTO wrapped_tips VALUES(?,?,?,?)");
  record.run("sig", "42", "43", time - 1);
  record.run("sig", "42", "43", time - 1);
  record.run("later", "43", "42", time);
  record.run("old", "43", "42", 1);
  db.close();
  const lookup = fromSqlite(f, f, 2026, time);
  try {
    assert.equal(lookup("42").tips.sent, 1);
    assert.equal(lookup("43").tips.received, 1);
    assert.equal(lookup("42").tips.received, 0);
    assert.ok(stories(lookup("43")).some((x) => x[6] === "tips"));
    assert.equal(lookup("42").sums.mint.net, "90");
    assert.equal(lookup("43").sums.mint.net, "-100");
    assert.equal(lookup("44"), null);
    assert.equal(lookup("45"), null);
    assert.ok(stories(lookup("42")).some((x) => x[6] === "flips"));
  } finally {
    lookup.close();
    rmSync(f);
  }
});
import { check } from "./preflight.mjs";
test("pilot audit counts distinct accounts and discloses no identifiers", () => {
  const good = {
    months: [1],
    year: 2026,
    played: 1,
    won: 1,
    lost: 0,
    gifts: 0,
    days: 1,
    entered: 0,
    sums: {},
    usd: { volume: 20, gain: 10, loss: 0, prize: 0 },
  };
  const rows = [good, null, { played: 0 }, { played: 1 }];
  assert.deepEqual(
    check(["0", "0", "1", "2", "3", "4"], (id) => {
      if (id === "4") throw Error("private");
      return rows[id];
    }),
    { ready: 1, inactive: 1, unmappedOrAmbiguous: 1, missingUsd: 1, invalid: 1 },
  );
});
import { snapshotLookup } from "./snapshot.mjs";
test("export is bound to the exact pilot, year and cutoff", () => {
  const data = { year: 2026, cutoff: time, played: 4, usd: { volume: 42 } };
  const snapshot = { year: 2026, cutoff: time, records: { 42: data } };
  const select = (ids = ["42"], end = time) => snapshotLookup(snapshot, new Set(ids), 2026, end);
  assert.equal(select()("42"), data);
  assert.equal(select()("43"), null);
  assert.throws(() => select(["43"]));
  assert.throws(() => select(["42"], time - 1));
});
