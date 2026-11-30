import { z } from "zod";
import { createExpiringCache } from "../../utils/expiring-cache";
import type { FetchLike } from "../../types";
import type { PairStats } from "./types";

const DEXSCREENER_TOKEN_URL = "https://api.dexscreener.com/latest/dex/tokens";
const PAIR_CACHE_TTL_MS = 30_000;
const PAIR_FETCH_TIMEOUT_MS = 5_000;

const tokenSchema = z
  .object({
    address: z.string().optional(),
    name: z.string().optional(),
    symbol: z.string().optional(),
  })
  .passthrough();

const pairSchema = z
  .object({
    chainId: z.string().optional(),
    dexId: z.string().optional(),
    url: z.string().optional(),
    priceUsd: z.union([z.number(), z.string()]).optional(),
    marketCap: z.union([z.number(), z.string()]).optional(),
    fdv: z.union([z.number(), z.string()]).optional(),
    liquidity: z
      .object({
        usd: z.union([z.number(), z.string()]).optional(),
      })
      .passthrough()
      .optional(),
    priceChange: z
      .object({
        h24: z.union([z.number(), z.string()]).optional(),
      })
      .passthrough()
      .optional(),
    pairAddress: z.string().optional(),
    quoteToken: tokenSchema.optional(),
    baseToken: tokenSchema.optional(),
  })
  .passthrough();

const tokenResponseSchema = z
  .object({
    pairs: z.array(pairSchema).nullable().optional(),
  })
  .passthrough();

const pairCache = createExpiringCache<PairStats[]>(PAIR_CACHE_TTL_MS);

function toFiniteNumber(value: number | string | null | undefined): number | null {
  const numeric = Number(value ?? NaN);
  return Number.isFinite(numeric) ? numeric : null;
}

function liquidityUsd(pair: z.infer<typeof pairSchema>): number {
  return toFiniteNumber(pair.liquidity?.usd) ?? 0;
}

function mapPairStats(pair: z.infer<typeof pairSchema>, targetIsQuote: boolean): PairStats {
  const token = targetIsQuote ? pair.quoteToken : pair.baseToken;
  const counterToken = targetIsQuote ? pair.baseToken : pair.quoteToken;

  return {
    // DEX Screener's price, market cap, and change fields describe the base token.
    // Keep them unknown when the watched token is the quote side instead of
    // attributing the base token's statistics to it.
    priceUsd: targetIsQuote ? null : toFiniteNumber(pair.priceUsd),
    marketCapUsd: targetIsQuote
      ? null
      : (toFiniteNumber(pair.marketCap) ?? toFiniteNumber(pair.fdv)),
    priceChangeH24: targetIsQuote ? null : toFiniteNumber(pair.priceChange?.h24),
    url: pair.url?.trim() || null,
    dexId: pair.dexId?.trim() || null,
    quoteSymbol: counterToken?.symbol?.trim() || null,
    pairAddress: pair.pairAddress?.trim() || null,
    tokenName: token?.name?.trim() || token?.symbol?.trim() || null,
  };
}

export function selectSolanaPairs(
  pairs: Array<z.infer<typeof pairSchema>> | null | undefined,
  mint?: string,
): PairStats[] {
  if (pairs == null) return [];
  const target = mint?.trim();
  const ranked: Array<{ pair: z.infer<typeof pairSchema>; base: boolean; quote: boolean }> = [];
  for (const pair of pairs) {
    if (pair.chainId?.toLowerCase() !== "solana") continue;
    const base = !target || pair.baseToken?.address?.trim() === target;
    const quote = Boolean(target) && pair.quoteToken?.address?.trim() === target;
    if (base || quote) ranked.push({ pair, base, quote });
  }

  ranked.sort(
    (a, b) => Number(b.base) - Number(a.base) || liquidityUsd(b.pair) - liquidityUsd(a.pair),
  );
  return ranked.map(({ pair, quote }) => mapPairStats(pair, quote));
}

export function selectSolanaPair(
  pairs: Array<z.infer<typeof pairSchema>> | null | undefined,
  mint?: string,
): PairStats | null {
  return selectSolanaPairs(pairs, mint)[0] ?? null;
}

export async function fetchDexScreenerPoolStats(
  mint: string,
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<PairStats[]> {
  const normalizedMint = mint.trim();
  if (!normalizedMint) {
    return [];
  }

  const cached = pairCache.get(normalizedMint);
  if (cached !== undefined) {
    return cached;
  }

  try {
    const response = await fetchImpl(
      `${DEXSCREENER_TOKEN_URL}/${encodeURIComponent(normalizedMint)}`,
      {
        method: "GET",
        signal: AbortSignal.timeout(PAIR_FETCH_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      pairCache.setWithTTL(normalizedMint, []);
      return [];
    }

    const payload = tokenResponseSchema.parse(await response.json());
    const stats = selectSolanaPairs(payload.pairs, normalizedMint);
    pairCache.setWithTTL(normalizedMint, stats);
    return stats;
  } catch {
    const stale = pairCache.peek(normalizedMint);
    return stale ?? [];
  }
}

export async function fetchDexScreenerPairStats(
  mint: string,
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<PairStats | null> {
  return (await fetchDexScreenerPoolStats(mint, fetchImpl))[0] ?? null;
}

export const __test_clearDexScreenerCache = (): void => {
  pairCache.clear();
};
