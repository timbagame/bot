import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregate } from "./index.mjs";

const start = Date.UTC(2026, 0) / 1000;
const cutoff = Date.UTC(2027, 0) / 1000;
const annual = (rows) => aggregate(rows, { year: 2026, cutoff });
const row = (id, data = {}) => ({
  id,
  gameType: "coinflip",
  status: "completed",
  timestamp: start,
  isJoined: true,
  isPlayer: true,
  isCreator: false,
  ticketAmount: 100,
  ticketsCount: 2,
  winnerAmount: 190,
  feeAmount: 10,
  tokenMint: "TokenA",
  won: true,
  ...data,
});
test("counts participation once and separates prizes from net coinflip results", () => {
  const giveaway = { gameType: "giveaway", isCreator: true, ticketAmount: 0 };
  const stats = annual([
    row("a"),
    row("b", { won: false }),
    row("c", giveaway),
    row("d", { ...giveaway, isJoined: false, isPlayer: false, won: false }),
    row("e", { ...giveaway, isCreator: false, won: false }),
  ]);
  assert.deepEqual(stats.sums.TokenA, {
    won: 1,
    lost: 1,
    gifts: 1,
    entered: 2,
    volume: "200",
    gain: "90",
    loss: "100",
    net: "-10",
    prize: "190",
  });
  assert.equal(stats.created, 2);
  assert.equal(stats.played, 4);
  assert.equal(stats.coverage.creatorOnly, 1);
  assert.equal(stats.days, 1);
});
test("separates mints and handles integers beyond JS safe precision", () => {
  const a = row("a", { ticketAmount: "5000000000000000000", winnerAmount: "9999999999999999990" });
  const stats = annual([a, { ...a, id: "b" }, row("c", { tokenMint: "TokenB", won: false })]);
  assert.equal(stats.sums.TokenA.net, "9999999999999999980");
  assert.equal(stats.sums.TokenB.net, "-100");
  assert.doesNotThrow(() => JSON.stringify(stats));
});
test("UTC year, month and partial cutoff boundaries are exclusive at the end", () => {
  const rows = [cutoff - 1, start - 1, start, cutoff, start + 86400].map((timestamp, i) =>
    row(String(i), { timestamp }),
  );
  const full = annual(rows);
  assert.equal(full.first, "2026-01-01");
  assert.equal(full.last, "2026-12-31");
  assert.equal(full.days, 3);
  assert.deepEqual(full.months, [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  assert.equal(aggregate(rows, { year: 2026, cutoff: start + 86400 }).played, 1);
  assert.equal(annual([]).first, null);
  assert.throws(() => aggregate(rows, { year: 2026, cutoff: cutoff * 1000 }), RangeError);
});
test("excludes open and cancelled games and quarantines conflicting duplicates", () => {
  const rows = [
    row("a"),
    row("a"),
    row("b"),
    row("b", { won: false }),
    row("c", { status: "active" }),
    row("d", { status: "cancelled" }),
  ];
  const r = annual(rows);
  assert.equal(r.played, 1);
  assert.equal(r.coverage.duplicates, 2);
  assert.equal(r.coverage.rejected, 1);
  assert.deepEqual(r.warnings, { duplicate: 2, conflictingId: 1 });
  assert.deepEqual(annual(rows.reverse()), r);
});
test("rejects malformed, imprecise, uncertain or unbalanced rows", () => {
  const rows = [
    null,
    row("a", { ticketAmount: 2 ** 53 }),
    row("b", { winnerAmount: 191 }),
    row("c", { isJoined: false }),
    row("d", { tokenMint: "__proto__" }),
    row("e", { won: 1 }),
    row("f", { gameType: null }),
    row("g", { timestamp: start * 1000 }),
  ];
  const r = annual(rows);
  assert.equal(r.played, 0);
  assert.equal(r.coverage.rejected, rows.length);
  assert.deepEqual(r.warnings, {
    missingId: 1,
    invalidAmounts: 1,
    unbalancedPot: 1,
    uncertainMembership: 2,
    badMint: 1,
    unknownType: 1,
    badTimestamp: 1,
  });
});
