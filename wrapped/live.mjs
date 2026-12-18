import { recap } from "./recap.mjs";

const YEAR = 2026;
const start = Date.UTC(YEAR, 0, 1) / 1000;
const end = Date.UTC(YEAR + 1, 0, 1) / 1000;
const MAX_CONCURRENT_LOOKUPS = 3;
const DEFAULT_PAGE_DELAY_MS = 25;

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? Error("Aborted"));
      },
      { once: true },
    );
  });
}

async function fetchJsonWithBackoff(url, token, signal, sleepFn = sleep) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(url, {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal,
    });
    if (response.status === 429 && attempt < 2) {
      const retryHeader = Number(response.headers.get("retry-after"));
      const delayMs =
        Number.isFinite(retryHeader) && retryHeader > 0
          ? Math.min(Math.max(retryHeader * 1000, 250), 3000)
          : 500 * (attempt + 1);
      await sleepFn(delayMs, signal);
      continue;
    }
    if (!response.ok) throw Error(`Oracle request failed (${response.status})`);
    return response.json();
  }
  throw Error("Oracle rate limited");
}

export function oracleClient(origin, token, { sleepFn = sleep } = {}) {
  return {
    async profile(wallet, signal) {
      const url = new URL("/indexer/api/player-profile", origin);
      url.search = new URLSearchParams({ player: wallet });
      return fetchJsonWithBackoff(url, token, signal, sleepFn);
    },
    async page(wallet, offset, signal) {
      const url = new URL("/indexer/api/player-games", origin);
      url.search = new URLSearchParams({ player: wallet, limit: "100", offset: String(offset) });
      return fetchJsonWithBackoff(url, token, signal, sleepFn);
    },
  };
}

export function liveLookup(
  resolve,
  oracle,
  now = () => Math.floor(Date.now() / 1000),
  { pageDelayMs = DEFAULT_PAGE_DELAY_MS, sleepFn = sleep } = {},
) {
  const cache = new Map();
  let running = 0;

  async function scanPages(wallet, signal) {
    const rows = [];
    const seen = new Set();
    const prices = Object.create(null);
    let sawDuplicate = false;
    for (let offset = 0; ; offset += 100) {
      if (signal.aborted || offset >= 100000) throw Error("Incomplete history");
      if (offset > 0 && pageDelayMs > 0) await sleepFn(pageDelayMs, signal);
      const r = await oracle.page(wallet, offset, signal);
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
        if (seen.has(g.gameKey)) sawDuplicate = true;
        else seen.add(g.gameKey);
        rows.push({ ...g, id: g.gameKey, won: g.winner === wallet });
      }
      if (r.count < 100 || r.games.at(-1)?.timestamp < start) break;
    }
    return { rows, prices, sawDuplicate };
  }

  async function load(wallet, at, tokens) {
    const signal = AbortSignal.timeout(45000);
    const cutoff = Math.min(at, end);
    const profile = await oracle.profile(wallet, signal);
    if (!profile || profile.historyComplete !== true) {
      throw Error("Incomplete Oracle backfill");
    }
    if (profile.summary?.completedGames === 0) {
      return recap([], YEAR, cutoff, { at, prices: Object.create(null) }, tokens);
    }
    let scan = await scanPages(wallet, signal);
    if (scan.sawDuplicate) {
      scan = await scanPages(wallet, signal);
    }
    return recap(scan.rows, YEAR, cutoff, { at, prices: scan.prices }, tokens);
  }

  return async (id, initData) => {
    const at = now();
    const user = await resolve(id, Math.min(at, end), initData);
    if (!user) return null;
    const { wallet } = user;
    for (const [k, v] of cache) if (v.until <= at) cache.delete(k);
    let item = cache.get(wallet);
    if (!item) {
      if (running >= MAX_CONCURRENT_LOOKUPS) throw Error("Busy");
      if (cache.size >= 1024) cache.delete(cache.keys().next().value);
      running++;
      item = {
        until: at + 300,
        task: load(wallet, at, user.tokens)
          .catch((e) => {
            cache.delete(wallet);
            throw e;
          })
          .finally(() => running--),
      };
      cache.set(wallet, item);
    }
    const data = await item.task;
    const current = await resolve(id, data.cutoff, initData);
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
