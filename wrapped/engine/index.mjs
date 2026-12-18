import { isDeepStrictEqual } from "node:util";

const fields = [
  "status",
  "timestamp",
  "gameType",
  "isJoined",
  "isPlayer",
  "isCreator",
  "ticketAmount",
  "ticketsCount",
  "winnerAmount",
  "feeAmount",
  "tokenMint",
  "won",
];

function units(value) {
  if (Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value)) {
    const n = BigInt(value);
    if (n <= 18446744073709551615n) return n;
  }
  return null;
}
const identifier = (value) =>
  typeof value === "string" && value.length <= 256 && /^[A-Za-z0-9:_-]+$/.test(value);

// One verified wallet, one Solana network. Both bounds are UTC epoch seconds.
export function aggregate(rows, { year, cutoff }) {
  if (!Array.isArray(rows)) throw new TypeError("Expected a flat array of game rows");
  if (!Number.isInteger(year) || year < 1970 || year > 9998) throw new RangeError("Invalid year");
  const start = Date.UTC(year, 0, 1) / 1000;
  const end = Date.UTC(year + 1, 0, 1) / 1000;
  if (!Number.isSafeInteger(cutoff) || cutoff < start || cutoff > end)
    throw new RangeError("Exclusive cutoff must lie within the requested year or at its end");
  const warnings = {};
  const warn = (k) => {
    warnings[k] = (warnings[k] ?? 0) + 1;
  };
  const coverage = {
    input: rows.length,
    duplicates: 0,
    unique: 0,
    rejected: 0,
    outside: 0,
    active: 0,
    cancelled: 0,
    unjoined: 0,
    creatorOnly: 0,
    included: 0,
  };
  const reject = (code) => {
    coverage.rejected++;
    warn(code);
  };
  const seen = new Map();
  for (const row of rows) {
    if (!identifier(row?.id)) {
      reject("missingId");
      continue;
    }
    if (!seen.has(row.id)) {
      seen.set(row.id, row);
      continue;
    }
    coverage.duplicates++;
    const prev = seen.get(row.id);
    if (prev && fields.some((key) => !isDeepStrictEqual(prev[key], row[key]))) {
      seen.set(row.id, null);
    }
  }
  coverage.unique = seen.size;
  if (coverage.duplicates) warnings.duplicate = coverage.duplicates;
  const dates = new Set(),
    months = Array(12).fill(0),
    tokens = new Map();
  let first = null,
    last = null,
    created = 0,
    won = 0,
    lost = 0,
    gifts = 0,
    entered = 0;
  for (const row of seen.values()) {
    if (!row) {
      reject("conflictingId");
      continue;
    }
    const { status, timestamp, gameType, isPlayer, isJoined, isCreator, tokenMint, ticketsCount } =
      row;
    if (status === "active" || status === "cancelled") {
      coverage[status]++;
      continue;
    }
    if (status !== "completed") {
      reject("unknownStatus");
      continue;
    }
    if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp > 253402300799) {
      reject("badTimestamp");
      continue;
    }
    if (timestamp < start || timestamp >= cutoff) {
      coverage.outside++;
      continue;
    }
    if (gameType !== "coinflip" && gameType !== "giveaway") {
      reject("unknownType");
      continue;
    }
    if (
      ![isCreator, isPlayer, isJoined, row.won].every((v) => typeof v === "boolean") ||
      (!isPlayer && isJoined) ||
      (!isJoined && row.won) ||
      (!isPlayer && !isCreator)
    ) {
      reject("uncertainMembership");
      continue;
    }
    if (!identifier(tokenMint) || ["__proto__", "constructor", "prototype"].includes(tokenMint)) {
      reject("badMint");
      continue;
    }
    const ticket = units(row.ticketAmount),
      payout = units(row.winnerAmount),
      fee = units(row.feeAmount);
    if (
      ticket === null ||
      payout === null ||
      fee === null ||
      payout === 0n ||
      !Number.isSafeInteger(ticketsCount) ||
      ticketsCount < 1
    ) {
      reject("invalidAmounts");
      continue;
    }
    if (
      gameType === "coinflip" &&
      (ticket === 0n ||
        ticketsCount < 2 ||
        ticket * BigInt(ticketsCount) !== payout + fee ||
        payout < ticket)
    ) {
      reject("unbalancedPot");
      continue;
    }
    if (gameType === "giveaway" && isCreator) created++;
    if (!isJoined) {
      if (isPlayer) coverage.unjoined++;
      else coverage.creatorOnly++;
      continue;
    }
    coverage.included++;
    const date = new Date(timestamp * 1000),
      day = date.toISOString().slice(0, 10);
    dates.add(day);
    months[date.getUTCMonth()]++;
    if (first === null || day < first) first = day;
    if (last === null || day > last) last = day;
    const t = tokens.get(tokenMint) ?? {
      won: 0,
      lost: 0,
      gifts: 0,
      entered: 0,
      volume: 0n,
      gain: 0n,
      loss: 0n,
      prize: 0n,
    };
    tokens.set(tokenMint, t);
    if (gameType === "coinflip") t.volume += ticket;
    if (gameType === "giveaway") {
      entered++;
      t.entered++;
      if (row.won) {
        gifts++;
        t.gifts++;
        t.prize += payout;
      }
    } else if (row.won) {
      won++;
      t.won++;
      t.gain += payout - ticket;
    } else {
      lost++;
      t.lost++;
      t.loss += ticket;
    }
  }
  const sums = Object.fromEntries(
    [...tokens]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([mint, t]) => [
        mint,
        {
          ...t,
          volume: String(t.volume),
          gain: String(t.gain),
          loss: String(t.loss),
          net: String(t.gain - t.loss),
          prize: String(t.prize),
        },
      ]),
  );
  return {
    year,
    cutoff,
    days: dates.size,
    months,
    first,
    last,
    created,
    played: coverage.included,
    won,
    lost,
    gifts,
    entered,
    sums,
    warnings,
    coverage,
  };
}
