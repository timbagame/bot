import { JUPITER_PRICE_URL, PRICES_CACHE_TTL_MS, PRICES_TIMEOUT_MS, WSOL_MINT } from "./constants";
import { PublicKey } from "#solana";
import { z } from "zod";
import { createExpiringCache, type ExpiringCache } from "./expiring-cache";
import type { FetchLike } from "../types";

type PriceQuote = { value: number; requestOrder: number };

// A pending request has its own TTL. It keeps the expired quote only for
// recovery and request ordering. Readers can use only a published quote.
type PriceCacheEntry =
  | { quote: PriceQuote; inflight?: never; recoveryQuote?: never }
  | { inflight: Promise<number>; recoveryQuote?: PriceQuote; quote?: never };

const priceCache: ExpiringCache<PriceCacheEntry> = createExpiringCache(PRICES_CACHE_TTL_MS);
let requestOrder = 0;

// Single and batch requests publish to the same cache. A late response must
// not replace a quote from a request that started later.
function publishQuote(mint: string, value: number, order: number): number {
  const entry = priceCache.peek(mint);
  const previous = entry?.quote ?? entry?.recoveryQuote;
  // Stryker disable next-line EqualityOperator: each request has its own order and publishes a mint once, so a stored quote never has the same order.
  if (previous && previous.requestOrder > order) {
    return priceCache.get(mint)?.quote?.value ?? value;
  }
  priceCache.setWithTTL(mint, { quote: { value, requestOrder: order } });
  return value;
}

const JUPITER_PRICE_BATCH_SIZE = 50;

const PRICES_ENV_KEY = "PRICES_ENABLED";

const priceEntrySchema = z
  .object({
    price: z.union([z.number(), z.string()]).nullish(),
    usdPrice: z.union([z.number(), z.string()]).nullish(),
    usd_price: z.union([z.number(), z.string()]).nullish(),
  })
  .passthrough();
const priceEntriesSchema = z.record(z.string(), priceEntrySchema);
const wrappedJupiterPriceResponseSchema = z.object({ data: priceEntriesSchema }).passthrough();

function getPriceEntries(payload: unknown): Record<string, z.infer<typeof priceEntrySchema>> {
  const wrapped = wrappedJupiterPriceResponseSchema.safeParse(payload);
  return wrapped.success ? wrapped.data.data : priceEntriesSchema.parse(payload);
}

function isPricesEnabled(): boolean {
  return process.env[PRICES_ENV_KEY]?.toLowerCase() !== "false";
}

function normalizeKey(id: string): string {
  return id.trim();
}

function isValidMintAddress(value: string): boolean {
  let valid = false;
  try {
    valid = new PublicKey(value).toBase58() === value;
  } catch {
    // Text that is not a key is not a mint address.
  }
  return valid;
}

function pickValidPrice(candidates: Array<number | string | null | undefined>): number | null {
  for (const candidate of candidates) {
    const price = Number(candidate);
    if (Number.isFinite(price) && price > 0) {
      return price;
    }
  }
  return null;
}

function looksLikeNativeSolPrice(mint: string | undefined, price: number): boolean {
  return mint === WSOL_MINT && price >= 0.5 && price <= 2;
}

function pickUsdPrice(entry: z.infer<typeof priceEntrySchema>, mint?: string): number | null {
  const quotes = [pickValidPrice([entry.usdPrice, entry.usd_price]), pickValidPrice([entry.price])];
  return quotes.find((quote) => quote !== null && !looksLikeNativeSolPrice(mint, quote)) ?? null;
}

async function fetchJupiterEntries(
  ids: string,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<ReturnType<typeof getPriceEntries> | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let entries: ReturnType<typeof getPriceEntries> | null = null;
  try {
    const url = new URL(JUPITER_PRICE_URL);
    url.searchParams.set("ids", ids);
    const apiKey = process.env.JUPITER_API_KEY;

    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, timeoutMs);
    });
    const request = async () => {
      const response = await fetchImpl(url.toString(), {
        method: "GET",
        headers: apiKey ? { "x-api-key": apiKey } : undefined,
        signal: controller.signal,
      });
      return response.ok ? getPriceEntries(await response.json()) : null;
    };
    // Use one deadline for both headers and body, even when a transport ignores abort.
    entries = await Promise.race([deadline, request()]);
  } catch {
    // A failed request gives no entries.
  } finally {
    clearTimeout(timer);
  }
  return entries;
}

async function fetchBatchFromJupiter(
  ids: string[],
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<Record<string, number | null>> {
  const entries = await fetchJupiterEntries(ids.join(","), fetchImpl, timeoutMs);
  if (!entries) return {};
  return ids.reduce<Record<string, number | null>>((acc, id) => {
    const entry = entries[id];
    acc[id] = entry ? pickUsdPrice(entry, id) : null;
    return acc;
  }, {});
}

export async function getPriceUSD(
  mintAddress: string,
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<number> {
  if (!isPricesEnabled()) return 0;
  const key = normalizeKey(mintAddress);
  if (!key || !isValidMintAddress(key)) return 0;

  const liveEntry = priceCache.get(key);
  const cachedOrPending = liveEntry ?? priceCache.peek(key);
  // A refresh keeps the old value for recovery, not as a fresh quote.
  if (cachedOrPending?.inflight) {
    return cachedOrPending.inflight;
  }

  if (liveEntry?.quote) {
    return liveEntry.quote.value;
  }

  const order = ++requestOrder;

  const inflightRef: { current?: Promise<number> } = {};

  const pendingPromise = (async () => {
    try {
      // 1) Jupiter price endpoint
      const entries = await fetchJupiterEntries(key, fetchImpl, PRICES_TIMEOUT_MS);
      const entry = entries?.[key];
      const fromJup = entry ? pickUsdPrice(entry, key) : null;
      // pickUsdPrice returns null or a positive finite price.
      if (fromJup) {
        return publishQuote(key, fromJup, order);
      }

      // 2) Give up
      return 0;
    } finally {
      // A successful fetch already replaced the in-flight entry above.
      const latest = priceCache.peek(key);
      if (latest?.inflight === inflightRef.current) {
        // Stryker disable next-line OptionalChaining: the check above passes only for an existing entry.
        if (latest?.recoveryQuote) {
          priceCache.setWithTTL(key, { quote: latest.recoveryQuote });
        } else {
          priceCache.delete(key);
        }
      }
    }
  })();

  inflightRef.current = pendingPromise;

  priceCache.setWithTTL(key, { recoveryQuote: cachedOrPending?.quote, inflight: pendingPromise });
  return pendingPromise;
}

export async function getPricesUSD(
  ids: string[],
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<Record<string, number>> {
  if (!isPricesEnabled()) {
    return Object.fromEntries(ids.map((id) => [id, 0]));
  }

  const batchTargets = new Set<string>();
  for (const id of ids) {
    const normalizedKey = normalizeKey(id);
    if (normalizedKey && isValidMintAddress(normalizedKey)) {
      batchTargets.add(normalizedKey);
    }
  }

  const batchQuotes = new Map<string, number>();
  const requests = Array.from(batchTargets);
  for (const offset of requests.keys()) {
    if (offset % JUPITER_PRICE_BATCH_SIZE !== 0) continue;
    const batch = requests.slice(offset, offset + JUPITER_PRICE_BATCH_SIZE);
    const order = ++requestOrder;
    const fetched = await fetchBatchFromJupiter(batch, fetchImpl, PRICES_TIMEOUT_MS);

    for (const mint of batch) {
      const price = fetched[mint];
      // pickUsdPrice returns null or a positive finite price.
      if (!price) continue;
      publishQuote(mint, price, order);
      batchQuotes.set(mint, price);
    }
  }

  const entries = await Promise.all(
    ids.map(async (id) => {
      const mint = normalizeKey(id);
      const batchQuote = batchQuotes.get(mint);
      // A successful batch answers this lookup even if a later request's
      // cached quote expired while another part of the batch was in flight.
      const price =
        batchQuote === undefined
          ? await getPriceUSD(id, fetchImpl)
          : (priceCache.get(mint)?.quote?.value ?? batchQuote);
      return [id, price] as const;
    }),
  );
  return Object.fromEntries(entries);
}

export type PriceLookupOptions = {
  tokenMint?: string;
  fetchImpl?: FetchLike;
};

export type PriceLookupResult = {
  price: number;
  identifier: string;
};

export async function resolveTokenPriceUSD({
  tokenMint,
  fetchImpl,
}: PriceLookupOptions): Promise<PriceLookupResult | null> {
  const candidate = tokenMint?.trim();
  if (!candidate) return null;
  // getPriceUSD returns 0 or a positive finite price.
  const price = await getPriceUSD(candidate, fetchImpl);
  return price ? { price, identifier: candidate } : null;
}

export function __test_resetPriceCache(): void {
  priceCache.clear();
}
