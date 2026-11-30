import { TOKEN_PRICE_CACHE_TTL_MS } from "./constants";
import { createExpiringCache } from "./expiring-cache";
import { resolveTokenPriceUSD, type PriceLookupOptions, type PriceLookupResult } from "./prices";

export type PriceLookupRequest = PriceLookupOptions;

export type CachedPriceLookup = PriceLookupResult & {
  tokenMint?: string;
  resolvedAt: number;
};

const priceCache = createExpiringCache<CachedPriceLookup>(TOKEN_PRICE_CACHE_TTL_MS);

const normalize = (value?: string | null): string | null => {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed;
};

// A request without a mint maps to "", and nothing is ever stored under "".
const cacheKey = (mint?: string | null): string => normalize(mint) ?? "";

const isHintFresh = (hint: CachedPriceLookup): boolean => {
  const now = Date.now();
  return now - hint.resolvedAt <= TOKEN_PRICE_CACHE_TTL_MS;
};

const matchesRequest = (hint: CachedPriceLookup, request: PriceLookupRequest): boolean => {
  const requestMint = normalize(request.tokenMint);
  const hintMint = normalize(hint.tokenMint);
  return hintMint !== null && (requestMint === null || requestMint === hintMint);
};

export function rememberPriceLookup(
  lookup: PriceLookupResult | CachedPriceLookup,
  request: PriceLookupRequest,
): CachedPriceLookup {
  const entry: CachedPriceLookup = {
    ...lookup,
    tokenMint: request.tokenMint?.trim() || (lookup as CachedPriceLookup).tokenMint,
    resolvedAt: (lookup as CachedPriceLookup).resolvedAt ?? Date.now(),
  };

  const key = cacheKey(request.tokenMint);
  if (key) priceCache.setWithTTL(key, entry);

  return entry;
}

export function getCachedPriceLookup(request: PriceLookupRequest): CachedPriceLookup | null {
  return priceCache.get(cacheKey(request.tokenMint)) ?? null;
}

const maybeUseHint = (
  hint: CachedPriceLookup | null | undefined,
  request: PriceLookupRequest,
): CachedPriceLookup | null => {
  if (!hint) return null;
  if (!matchesRequest(hint, request)) return null;
  if (!isHintFresh(hint)) return null;

  return rememberPriceLookup(hint, request);
};

export async function getUsdPrice(
  input: PriceLookupRequest & { hint?: CachedPriceLookup | null },
): Promise<CachedPriceLookup | null> {
  const request: PriceLookupRequest = {
    tokenMint: input.tokenMint,
    fetchImpl: input.fetchImpl,
  };

  const hintResult = maybeUseHint(input.hint, request);
  if (hintResult) {
    return hintResult;
  }

  const cached = getCachedPriceLookup(request);
  if (cached) {
    return cached;
  }

  const live = await resolveTokenPriceUSD(request);
  if (!live) {
    return null;
  }

  return rememberPriceLookup(live, request);
}

export function __test_clearPriceServiceCache(): void {
  priceCache.clear();
}
