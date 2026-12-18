import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mappings, liveLookup, oraclePages } from "./live.mjs";
const now = 1797606000;
const game = {
  gameKey: "one",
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
  tokenMint: "mint",
  winner: "a",
};
function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE player_mappings(telegram_id TEXT,public_key TEXT);INSERT INTO player_mappings VALUES ('1','a'),('2','b'),('3','c'),('3','d');CREATE TABLE wrapped_tips(sender TEXT,recipient TEXT,recorded_at INTEGER);INSERT INTO wrapped_tips VALUES ('1','2',1797605999000),('2','1',1797606000000)",
  );
  return db;
}
test("live identity, millisecond tips, pagination, coalescing and remapping", async (t) => {
  const db = fixture();
  t.after(() => db.close());
  let calls = 0;
  const read = liveLookup(
    mappings(db),
    async (_, offset) => {
      calls++;
      const games = offset
        ? [game]
        : Array.from({ length: 100 }, (_, i) => ({ ...game, gameKey: "g" + i }));
      return { games, limit: 100, offset, count: games.length };
    },
    () => now,
  );
  assert.equal(await read("3"), null);
  assert.equal(await read("4"), null);
  const [a, b] = await Promise.all([read("1"), read("1")]);
  assert.equal(a.won, 101);
  assert.equal(b.tips.sent, 1);
  assert.equal(a.tips.received, 0);
  assert.equal(calls, 2);
  assert.equal((await read("2")).lost, 101);
  db.exec("DELETE FROM player_mappings WHERE telegram_id='1'");
  assert.equal(await read("1"), null);
});
test("invalid pages are not cached and account changes fail closed", async (t) => {
  const db = fixture();
  t.after(() => db.close());
  let n = 0;
  const read = liveLookup(
    mappings(db),
    async () => {
      if (n++ === 0) return {};
      db.exec("DELETE FROM player_mappings");
      return { games: [game], offset: 0, count: 1, limit: 100 };
    },
    () => now,
  );
  await assert.rejects(read("1"), /Invalid history/);
  await assert.rejects(read("1"), /Mapping changed/);
});
test("private Oracle route uses its existing token with no redirects", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(
      url.href,
      "http://oracle:3001/indexer/api/player-games?player=a&limit=100&offset=0",
    );
    assert.equal(opts.headers.Authorization, "Bearer fixture");
    assert.equal(opts.redirect, "error");
    return Response.json({ games: [] });
  });
  await oraclePages("http://oracle:3001", "fixture")("a", 0);
});
