import { z } from "zod";
import { WSOL_MINT } from "../../utils/constants";
import { MAX_TIMER_DELAY_MS } from "../../utils/retry-delay";
import { fetchDexScreenerPoolStats } from "./dexscreener";
import { mapDexFromPool } from "./parser";
import type { BuyEvent, BuyFeed, PairStats } from "./types";

const GECKO_POOL_TRADES_URL = "https://api.geckoterminal.com/api/v2/networks/solana/pools";
const TRADE_FETCH_TIMEOUT_MS = 5_000;
// The keyless limit is dynamic and shared by source IP. Leave headroom and
// honor server-directed cooldowns when the public pool is saturated.
const GECKO_MIN_REQUEST_INTERVAL_MS = 10_000;
const GECKO_DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const GECKO_MAX_RATE_LIMIT_COOLDOWN_MS = 15 * 60_000;
const GECKO_RATE_LIMIT_LOG_INTERVAL_MS = 60_000;
export const POOL_TRADE_POLL_MS = GECKO_MIN_REQUEST_INTERVAL_MS;
export const MAX_SEEN_SIGNATURES_PER_MINT = 400;

export class GeckoRateLimitError extends Error {
  readonly retryAfterMs: number | null;

  constructor(retryAfterMs: number | null) {
    super("GeckoTerminal trades request failed with status 429");
    this.name = "GeckoRateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

export function parseRetryAfterMs(value: string | null, nowMs = Date.now()): number | null {
  const normalized = value?.trim();
  if (!normalized) return null;

  const seconds = Number(normalized);
  if (Number.isFinite(seconds)) {
    const delayMs = Math.round(seconds * 1_000);
    return seconds >= 0 && Number.isSafeInteger(delayMs) ? delayMs : null;
  }

  const retryAt = Date.parse(normalized);
  if (!Number.isFinite(retryAt)) return null;
  return Math.max(0, retryAt - nowMs);
}

function rateLimitCooldownMs(error: GeckoRateLimitError, failures = 1): number {
  const backoffMs = Math.min(
    GECKO_DEFAULT_RATE_LIMIT_COOLDOWN_MS * 2 ** Math.min(Math.max(0, failures - 1), 4),
    GECKO_MAX_RATE_LIMIT_COOLDOWN_MS,
  );
  // A zero or expired Retry-After must not disable backoff. Never shorten a
  // longer server-directed cooldown to our local exponential-backoff cap.
  return Math.max(error.retryAfterMs ?? 0, backoffMs);
}

export function rememberSignature(
  known: Set<string>,
  signature: string,
  max = MAX_SEEN_SIGNATURES_PER_MINT,
): boolean {
  if (known.has(signature)) {
    return false;
  }
  known.add(signature);
  for (const oldest of known) {
    if (!(known.size > max)) break;
    known.delete(oldest);
  }
  return true;
}

const numericSchema = z.union([z.number(), z.string()]);

const geckoTradeSchema = z
  .object({
    attributes: z
      .object({
        tx_hash: z.string().min(1),
        tx_from_address: z.string().optional(),
        from_token_amount: numericSchema.optional(),
        to_token_amount: numericSchema.optional(),
        kind: z.string().optional(),
        from_token_address: z.string().optional(),
        to_token_address: z.string().optional(),
        block_timestamp: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();

const geckoTradesResponseSchema = z
  .object({
    data: z.array(geckoTradeSchema),
  })
  .passthrough();

function parseFiniteNumber(value: number | string | undefined): number | null {
  if (typeof value === "string" && value.trim() === "") return null;
  const numeric = Number(value ?? NaN);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return null;
  }
  return numeric;
}

export function parseGeckoPoolTrade(
  mint: string,
  payload: unknown,
  dexId?: string | null,
  inputSymbol?: string | null,
): BuyEvent | null {
  const parsed = geckoTradeSchema.safeParse(payload);
  if (!parsed.success) {
    return null;
  }

  const attrs = parsed.data.attributes;
  const signature = attrs.tx_hash.trim();
  if (attrs.to_token_address?.trim() !== mint) {
    return null;
  }
  const paidInSol = attrs.from_token_address?.trim() === WSOL_MINT;

  const trader = (attrs.tx_from_address ?? "").trim();
  const tokenAmount = parseFiniteNumber(attrs.to_token_amount);
  const fromAmount = parseFiniteNumber(attrs.from_token_amount);
  // parseFiniteNumber gives null or a number of at least zero, so zero and null are both falsy.
  if (!signature || !trader || !tokenAmount) {
    return null;
  }

  const solAmount = paidInSol && fromAmount ? fromAmount : null;
  const symbol = inputSymbol?.trim() || (paidInSol ? "SOL" : null);

  return {
    signature,
    mint,
    trader,
    solAmount,
    inputAmount: fromAmount,
    inputSymbol: symbol,
    tokenAmount,
    dex: mapDexFromPool(dexId),
    dexId: dexId?.trim() || null,
    quoteSymbol: symbol,
  };
}

export type PoolTradePollerOptions = {
  fetchPairStats?: (mint: string) => Promise<PairStats | null>;
  fetchPoolStats?: (mint: string) => Promise<PairStats[]>;
  fetchTrades?: (pairAddress: string) => Promise<unknown>;
  intervalMs?: number;
  minRequestIntervalMs?: number;
  poolsPerCycle?: number;
  onError?: (error: unknown) => void;
  now?: () => number;
  wait?: (delayMs: number) => Promise<void>;
};

async function fetchGeckoTrades(pairAddress: string): Promise<unknown> {
  const response = await fetch(
    `${GECKO_POOL_TRADES_URL}/${encodeURIComponent(pairAddress)}/trades`,
    {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(TRADE_FETCH_TIMEOUT_MS),
    },
  );
  if (response.status === 429) {
    throw new GeckoRateLimitError(parseRetryAfterMs(response.headers.get("retry-after")));
  }
  if (!response.ok) {
    throw new Error(`GeckoTerminal trades request failed with status ${response.status}`);
  }
  return response.json();
}

export type PoolTradePoller = BuyFeed & {
  pollNow: () => Promise<void>;
};

/** One watch of a mint. A mint removed and added again gets a new watch with no history. */
type MintWatch = {
  since: number;
  /** Signatures already handled, by pool address. */
  seen: Map<string, Set<string>>;
  /** Pools that had one complete snapshot. */
  primed: Set<string>;
};
type PollTarget = { mint: string; pairAddress: string; pair: PairStats; watch: MintWatch };

export function createPoolTradePoller(options: PoolTradePollerOptions = {}): PoolTradePoller {
  const { fetchPairStats } = options;
  const fetchPoolStats =
    options.fetchPoolStats ??
    (fetchPairStats
      ? async (mint: string) => {
          const pair = await fetchPairStats(mint);
          if (!pair) {
            // Stryker disable next-line ArrayDeclaration: discovery skips a text entry, which has no pool address, just as it skips an empty list.
            return [];
          }
          return [pair];
        }
      : fetchDexScreenerPoolStats);
  const fetchTrades = options.fetchTrades ?? fetchGeckoTrades;
  const intervalMs = options.intervalMs ?? POOL_TRADE_POLL_MS;
  const minRequestIntervalMs = Math.max(
    0,
    options.minRequestIntervalMs ?? GECKO_MIN_REQUEST_INTERVAL_MS,
  );
  const poolsPerCycle = Math.max(
    1,
    Math.trunc(
      options.poolsPerCycle ??
        (minRequestIntervalMs === 0
          ? Number.MAX_SAFE_INTEGER
          : Math.floor(intervalMs / minRequestIntervalMs)),
    ),
  );
  const onError =
    options.onError ??
    ((error: unknown) => {
      if (error instanceof GeckoRateLimitError) {
        console.warn(
          `GeckoTerminal rate limited buy alerts; retrying in ${Math.ceil(Math.max(0, nextTradeFetchAt - now()) / 1_000)}s`,
        );
      } else {
        console.error(error);
      }
    });
  const now = options.now ?? Date.now;
  const wait =
    options.wait ??
    ((delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs)));

  let timer: ReturnType<typeof setInterval> | null = null;
  const handlers = new Set<(event: BuyEvent) => void>();
  // The watched mints, in the order setMints gave them.
  let watches = new Map<string, MintWatch>();
  const stillWatching = (mint: string, watch: MintWatch) => watches.get(mint) === watch;
  // Stryker disable next-line ArrayDeclaration: each read keeps only entries with a live target or mint, and a text entry has neither.
  let poolQueue: PollTarget[] = [];
  let nextTradeFetchAt = 0;
  let consecutiveTradeFailures = 0;
  let rateLimitFailures = 0;
  let healthySince: number | null = null;
  let nextRateLimitReportAt = 0;

  const emit = (event: BuyEvent) => {
    for (const handler of handlers) {
      handler(event);
    }
  };

  const reportError = (error: unknown) => {
    if (error instanceof GeckoRateLimitError) {
      const current = now();
      if (current < nextRateLimitReportAt) {
        return;
      }
      nextRateLimitReportAt =
        current +
        Math.max(GECKO_RATE_LIMIT_LOG_INTERVAL_MS, rateLimitCooldownMs(error, rateLimitFailures));
    }
    try {
      onError(error);
    } catch (reportingError) {
      console.error("Buy-alert error handler failed:", reportingError);
    }
  };

  const waitForTradeSlot = async () => {
    if (minRequestIntervalMs <= 0) return true;
    const current = now();
    const scheduled = Math.max(current, nextTradeFetchAt);
    const delayMs = scheduled - current;
    // Longer timers can fire almost immediately. Keep the deadline and retry on a later cycle.
    if (delayMs > MAX_TIMER_DELAY_MS) return false;
    nextTradeFetchAt = scheduled + minRequestIntervalMs;
    if (delayMs > 0) {
      await wait(delayMs);
    }
    return true;
  };

  const deferAfterTradeFailure = (error: unknown) => {
    consecutiveTradeFailures += 1;
    if (error instanceof GeckoRateLimitError) {
      rateLimitFailures += 1;
      healthySince = null;
    }
    if (minRequestIntervalMs <= 0) return;
    const multiplier = 2 ** Math.min(consecutiveTradeFailures - 1, 4);
    const exponentialDelayMs = minRequestIntervalMs * multiplier;
    const serverDelayMs =
      error instanceof GeckoRateLimitError ? rateLimitCooldownMs(error, rateLimitFailures) : 0;
    nextTradeFetchAt = Math.max(
      nextTradeFetchAt,
      now() + Math.max(exponentialDelayMs, serverDelayMs),
    );
  };

  const pollPool = async ({ mint, pairAddress, pair, watch }: PollTarget): Promise<void> => {
    let payload: unknown;
    try {
      if (!(await waitForTradeSlot())) return;
      if (!stillWatching(mint, watch)) {
        return;
      }
      payload = await fetchTrades(pairAddress);
    } catch (error) {
      deferAfterTradeFailure(error);
      reportError(error);
      return;
    }
    if (!stillWatching(mint, watch)) return;

    const parsed = geckoTradesResponseSchema.safeParse(payload);
    if (!parsed.success) {
      const error = new Error("GeckoTerminal trades response was malformed");
      deferAfterTradeFailure(error);
      reportError(error);
      return;
    }
    consecutiveTradeFailures = 0;
    healthySince ??= now();
    if (now() - healthySince >= 5 * 60_000) rateLimitFailures = 0;
    const trades = parsed.data.data;
    const known = watch.seen.get(pairAddress) ?? new Set<string>();
    // Until a pool has one complete snapshot, skip trades from before the watch started.
    const isFirstPass = !watch.primed.has(pairAddress);

    // GeckoTerminal returns newest trades first. Process the snapshot oldest-first
    // so bounded insertion-order eviction removes signatures that cannot appear
    // later in this same snapshot.
    for (const trade of [...trades].reverse()) {
      const event = parseGeckoPoolTrade(mint, trade, pair.dexId, pair.quoteSymbol);
      if (!event) continue;
      if (!rememberSignature(known, event.signature)) continue;
      // An undated trade parses "undefined" to NaN, and NaN >= since is false.
      const tradeTimestamp = Date.parse(String(trade.attributes.block_timestamp));
      const occurredAfterWatchStarted = tradeTimestamp >= watch.since;
      if (!isFirstPass || occurredAfterWatchStarted) {
        emit(event);
        if (!stillWatching(mint, watch)) return;
      }
    }

    watch.seen.set(pairAddress, known);
    watch.primed.add(pairAddress);
  };

  const discoverMintPools = async (mint: string, watch: MintWatch): Promise<PollTarget[]> => {
    let pools: PairStats[];
    try {
      pools = await fetchPoolStats(mint);
    } catch (error) {
      reportError(error);
      return [];
    }
    const targets = new Map<string, PollTarget>();
    for (const pair of pools) {
      const pairAddress = pair.pairAddress?.trim();
      if (pairAddress && !targets.has(pairAddress)) {
        targets.set(pairAddress, { mint, pairAddress, pair, watch });
      }
    }
    return Array.from(targets.values());
  };

  let pollChain = Promise.resolve();
  let queuedPolls = 0;

  const targetKey = (mint: string, pairAddress: string): string => `${mint}:${pairAddress}`;

  const refreshPoolQueue = (targets: PollTarget[]): void => {
    const targetByKey = new Map<string, PollTarget>();
    for (const target of targets) {
      // A watch that restarted during discovery has newer targets.
      if (!stillWatching(target.mint, target.watch)) continue;
      targetByKey.set(targetKey(target.mint, target.pairAddress), target);
    }

    // Keep the queue order of known pools, with their newest discovery.
    poolQueue = poolQueue.flatMap(({ mint, pairAddress }) => {
      const target = targetByKey.get(targetKey(mint, pairAddress));
      return target ? [target] : [];
    });
    const queued = new Set(poolQueue.map(({ mint, pairAddress }) => targetKey(mint, pairAddress)));
    for (const [key, target] of targetByKey) {
      if (!queued.has(key)) {
        poolQueue.push(target);
      }
    }
  };

  const pollNow = async () => {
    queuedPolls += 1;
    const run = async () => {
      const targetsByMint = await Promise.all(
        Array.from(watches, ([mint, watch]) => discoverMintPools(mint, watch)),
      );
      refreshPoolQueue(targetsByMint.flat());

      // Use the initial queue only to bound the cycle. Awaited requests can change the live queue.
      for (const _ of poolQueue.slice(0, poolsPerCycle)) {
        const target = poolQueue.shift();
        if (!target) break;
        poolQueue.push(target);
        await pollPool(target);
      }
    };
    const next = pollChain.then(run, run);
    pollChain = next.then(
      () => undefined,
      () => undefined,
    );
    try {
      await next;
    } finally {
      queuedPolls -= 1;
    }
  };

  const startTimer = () => {
    // setMints starts the timer only with at least one mint.
    if (timer) return;
    timer = setInterval(() => {
      if (queuedPolls === 0) {
        void pollNow().catch(reportError);
      }
    }, intervalMs);
    if (typeof (timer as NodeJS.Timeout).unref === "function") {
      (timer as NodeJS.Timeout).unref();
    }
    if (queuedPolls === 0) {
      void pollNow().catch(reportError);
    }
  };

  const stopTimer = () => {
    clearInterval(timer ?? undefined);
    timer = null;
  };

  return {
    setMints: (nextMints) => {
      const normalized = nextMints.map((mint) => mint.trim()).filter((mint) => mint.length > 0);
      const nextSet = new Set(normalized);
      // A mint that stays keeps its watch. A new mint starts one now.
      watches = new Map(
        Array.from(
          nextSet,
          (mint) =>
            [
              mint,
              watches.get(mint) ?? { since: now(), seen: new Map(), primed: new Set<string>() },
            ] as const,
        ),
      );
      poolQueue = poolQueue.filter(({ mint }) => nextSet.has(mint));
      if (watches.size === 0) {
        stopTimer();
        return;
      }
      startTimer();
    },
    onTrade: (handler) => {
      handlers.add(handler);
    },
    stop: () => {
      stopTimer();
      watches.clear();
      // Stryker disable next-line ArrayDeclaration: each read keeps only entries with a live target or mint, and a text entry has neither.
      poolQueue = [];
      nextTradeFetchAt = 0;
      consecutiveTradeFailures = 0;
      rateLimitFailures = 0;
      healthySince = null;
      nextRateLimitReportAt = 0;
    },
    pollNow,
  };
}
