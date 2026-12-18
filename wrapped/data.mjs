import { usd } from "./usd.mjs";
import { DatabaseSync } from "node:sqlite";
import { aggregate } from "./engine/index.mjs";
export function recap(rows, year, cutoff, snapshot) {
  const { coverage, warnings, ...data } = aggregate(rows, { year, cutoff });
  if (coverage.rejected || coverage.duplicates) throw Error("Incomplete game records");
  data.asOf = new Date((cutoff - 1) * 1000)
    .toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    })
    .toUpperCase();
  data.usd = usd(data.sums, snapshot, cutoff);
  return data;
}
// Read from consistent, operator-provided snapshots. Never open wallet files.
export function fromSqlite(botPath, oraclePath, year, cutoff, snapshot) {
  const bot = new DatabaseSync(botPath, { readOnly: true }),
    oracle = new DatabaseSync(oraclePath, { readOnly: true });
  if (
    oracle
      .prepare("SELECT complete FROM historical_backfill WHERE name=?")
      .get("game-lifecycle-v3-player-history")?.complete !== 1
  )
    throw Error("Incomplete backfill");
  const wallet = bot.prepare(
    "SELECT DISTINCT public_key FROM player_mappings WHERE telegram_id=? LIMIT 2",
  );
  const games = oracle.prepare(`WITH relevant AS (
 SELECT game_key FROM game_players WHERE player=$wallet
 UNION SELECT game_key FROM games WHERE winner=$wallet
 UNION SELECT game_key FROM game_lifecycle WHERE creator=$wallet)
 SELECT g.game_key id,g.timestamp,g.token_mint tokenMint,l.game_type gameType,l.ticket_amount ticketAmount,
 g.tickets_count ticketsCount,g.winner_amount winnerAmount,g.fee_amount feeAmount,
 (g.winner=$wallet) won,coalesce(l.creator=$wallet,0) isCreator,(p.player IS NOT NULL) isPlayer,
 coalesce(p.is_joined,0) isJoined,
 CASE WHEN l.token_mint=g.token_mint THEN l.status ELSE 'invalid' END status
 FROM relevant r JOIN games g ON g.game_key=r.game_key
 LEFT JOIN game_lifecycle l ON l.game_key=g.game_key
 LEFT JOIN game_players p ON p.game_key=g.game_key AND p.player=$wallet
 WHERE g.timestamp>=$start AND g.timestamp<$end ORDER BY g.timestamp,g.slot`);
  games.setReadBigInts(true);
  const tipCounts = bot
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wrapped_tips'")
    .get()
    ? bot.prepare(`SELECT
  (SELECT count(*) FROM wrapped_tips WHERE sender=$id AND recorded_at >= $start AND recorded_at < $end) sent,
  (SELECT count(*) FROM wrapped_tips WHERE recipient=$id AND recorded_at >= $start AND recorded_at < $end) received`)
    : null;
  const lookup = (id) => {
    const keys = wallet.all(id);
    if (keys.length !== 1) return null;
    const rows = games.all({
      wallet: keys[0].public_key,
      start: Date.UTC(year, 0, 1) / 1000,
      end: cutoff,
    });
    for (const g of rows) {
      if (g.status !== "completed") throw Error("Unmatched settlement");
      for (const k of ["won", "isCreator", "isJoined", "isPlayer"]) g[k] = !!g[k];
      for (const k of ["ticketAmount", "winnerAmount", "feeAmount"]) g[k] = g[k]?.toString();
      g.timestamp = Number(g.timestamp);
      g.ticketsCount = Number(g.ticketsCount);
    }
    const data = recap(rows, year, cutoff, snapshot);
    const counts = tipCounts?.get({
      id: String(id),
      start: Date.UTC(year, 0, 1) / 1000,
      end: cutoff,
    });
    if (counts && (counts.sent || counts.received))
      data.tips = { ...counts, verified: true, label: "Only tips recorded by the bot this year." };
    return data;
  };
  lookup.ids = () =>
    bot
      .prepare("SELECT DISTINCT telegram_id FROM player_mappings")
      .all()
      .map((row) => String(row.telegram_id))
      .filter((id) => /^[1-9]\d{0,15}$/.test(id));
  lookup.close = () => {
    bot.close();
    oracle.close();
  };
  return lookup;
}
