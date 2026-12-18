import { expect, test } from "bun:test";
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
  expect(stats.sums.TokenA).toEqual({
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
  expect(stats.created).toBe(2);
  expect(stats.played).toBe(4);
  expect(stats.coverage.creatorOnly).toBe(1);
  expect(stats.days).toBe(1);
});

test("skips unjoined player rows cleanly while still rejecting impossible unjoined wins", () => {
  const stats = annual([
    row("played"),
    row("unjoined-loss", { isPlayer: true, isJoined: false, won: false }),
    row("unjoined-giveaway-host", {
      gameType: "giveaway",
      isCreator: true,
      isPlayer: true,
      isJoined: false,
      won: false,
      ticketAmount: 0,
    }),
  ]);
  expect(stats.played).toBe(1);
  expect(stats.created).toBe(1);
  expect(stats.coverage.unjoined).toBe(2);
  expect(stats.coverage.rejected).toBe(0);

  const bad = annual([row("unjoined-win", { isPlayer: true, isJoined: false, won: true })]);
  expect(bad.played).toBe(0);
  expect(bad.coverage.rejected).toBe(1);
  expect(bad.warnings).toEqual({ uncertainMembership: 1 });
});

test("separates mints and handles integers beyond JS safe precision", () => {
  const a = row("a", { ticketAmount: "5000000000000000000", winnerAmount: "9999999999999999990" });
  const stats = annual([a, { ...a, id: "b" }, row("c", { tokenMint: "TokenB", won: false })]);
  expect(stats.sums.TokenA.net).toBe("9999999999999999980");
  expect(stats.sums.TokenB.net).toBe("-100");
  expect(() => JSON.stringify(stats)).not.toThrow();
});

test("UTC year, month and partial cutoff boundaries are exclusive at the end", () => {
  const rows = [cutoff - 1, start - 1, start, cutoff, start + 86400].map((timestamp, i) =>
    row(String(i), { timestamp }),
  );
  const full = annual(rows);
  expect(full.first).toBe("2026-01-01");
  expect(full.last).toBe("2026-12-31");
  expect(full.days).toBe(3);
  expect(full.months).toEqual([2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  expect(aggregate(rows, { year: 2026, cutoff: start + 86400 }).played).toBe(1);
  expect(annual([]).first).toBeNull();
  expect(() => aggregate(rows, { year: 2026, cutoff: cutoff * 1000 })).toThrow(RangeError);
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
  expect(r.played).toBe(1);
  expect(r.coverage.duplicates).toBe(2);
  expect(r.coverage.rejected).toBe(1);
  expect(r.warnings).toEqual({ duplicate: 2, conflictingId: 1 });
  expect(annual(rows.reverse())).toEqual(r);
});

test("rejects malformed, imprecise, uncertain or unbalanced rows", () => {
  const rows = [
    null,
    row("a", { ticketAmount: 2 ** 53 }),
    row("b", { winnerAmount: 191 }),
    row("c", { isPlayer: false, isJoined: true }),
    row("d", { tokenMint: "__proto__" }),
    row("e", { won: 1 }),
    row("f", { gameType: null }),
    row("g", { timestamp: start * 1000 }),
  ];
  const r = annual(rows);
  expect(r.played).toBe(0);
  expect(r.coverage.rejected).toBe(rows.length);
  expect(r.warnings).toEqual({
    missingId: 1,
    invalidAmounts: 1,
    unbalancedPot: 1,
    uncertainMembership: 2,
    badMint: 1,
    unknownType: 1,
    badTimestamp: 1,
  });
});
