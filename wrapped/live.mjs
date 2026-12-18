import { recap } from "./recap.mjs";
const start = Date.UTC(2026, 0, 1) / 1000,
  end = Date.UTC(2027, 0, 1) / 1000;
export function mappings(db) {
  const keys = db.prepare(
    "SELECT DISTINCT public_key FROM player_mappings WHERE telegram_id=? LIMIT 2",
  );
  const tips = db.prepare(
    "SELECT (SELECT count(*) FROM wrapped_tips WHERE sender=? AND recorded_at>=? AND recorded_at<?) sent,(SELECT count(*) FROM wrapped_tips WHERE recipient=? AND recorded_at>=? AND recorded_at<?) received",
  );
  const resolve = (id, cutoff) => {
    const rows = keys.all(id),
      args = [id, start * 1000, cutoff * 1000];
    return rows.length === 1
      ? { wallet: rows[0].public_key, tips: tips.get(...args, ...args) }
      : null;
  };
  resolve.close = () => {
    keys.finalize();
    tips.finalize();
  };
  return resolve;
}
export function oraclePages(origin, token) {
  return async (wallet, offset, signal) => {
    const url = new URL("/indexer/api/player-games", origin);
    url.search = new URLSearchParams({ player: wallet, limit: "100", offset: String(offset) });
    const r = await fetch(url, {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal,
    });
    if (!r.ok) throw Error("History unavailable");
    return r.json();
  };
}
export function liveLookup(resolve, page, now = () => Math.floor(Date.now() / 1000)) {
  const cache = new Map();
  let running = 0;
  async function load(wallet, at) {
    const rows = [],
      prices = Object.create(null),
      signal = AbortSignal.timeout(45000);
    for (let offset = 0; ; offset += 100) {
      if (signal.aborted || offset >= 100000) throw Error("Incomplete history");
      const r = await page(wallet, offset, signal);
      if (
        !Array.isArray(r.games) ||
        r.offset !== offset ||
        r.limit !== 100 ||
        r.count !== r.games.length ||
        r.count > 100
      )
        throw Error("Invalid history page");
      for (const g of r.games) {
        if (g.status === "completed" && !g.winner) throw Error("Missing settlement");
        if (g.priceUsd > 0) prices[g.tokenMint] = g.priceUsd;
        rows.push({ ...g, id: g.gameKey, won: g.winner === wallet });
      }
      if (r.count < 100 || r.games.at(-1)?.timestamp < start) break;
    }
    return recap(rows, 2026, Math.min(at, end), { at, prices });
  }
  return async (id) => {
    const at = now(),
      user = resolve(id, Math.min(at, end));
    if (!user) return null;
    const { wallet } = user;
    for (const [k, v] of cache) if (v.until <= at) cache.delete(k);
    let item = cache.get(wallet);
    if (!item) {
      if (running >= 6) throw Error("Busy");
      if (cache.size >= 1024) cache.delete(cache.keys().next().value);
      running++;
      item = {
        until: at + 300,
        task: load(wallet, at)
          .catch((e) => {
            cache.delete(wallet);
            throw e;
          })
          .finally(() => running--),
      };
      cache.set(wallet, item);
    }
    const data = await item.task,
      current = resolve(id, data.cutoff);
    if (current?.wallet !== wallet) throw Error("Mapping changed");
    const { tips } = current;
    return tips.sent || tips.received
      ? {
          ...data,
          tips: { ...tips, verified: true, label: "Only tips recorded by the bot this year." },
        }
      : data;
  };
}
