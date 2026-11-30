import {
  copyableHtml,
  escapeHtml,
  formatAmount,
  formatRate,
  formatSignedPercent,
  formatUsdValue,
  trimFixed,
} from "../utils/format-amount";
import { WALLET_RPC_CACHE_TTL_MS, WSOL_MINT } from "../utils/constants";
import {
  getBuiltinTokenMetadataByMint,
  getBuiltinTokenMetadataByTicker,
} from "../utils/token-registry";
import type { SwapStatRecord } from "../utils/transaction-history";
import { isMintDecimals } from "../utils/token-decimals";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

const QUOTE_MINTS = new Set([WSOL_MINT, USDC_MINT, USDT_MINT]);
const POSITION_SNAPSHOT_TTL_MS = WALLET_RPC_CACHE_TTL_MS;

export type PositionFill = {
  mint: string;
  ticker: string;
  side: "buy" | "sell";
  tokenAmount: number;
  quoteMint: string;
  quoteAmount: number;
  timestamp: number;
  source?: "cash" | "rotate";
  groupId?: string;
};

type LotCost = {
  costSol: number;
  costUsdc: number;
  costUsdt: number;
};

type TokenLot = LotCost & {
  ticker: string;
  qty: number;
  buyCount: number;
  sellCount: number;
};

export type TokenHolding = {
  mint: string;
  ticker: string;
  balance: number;
  decimals: number;
  rawBalance?: string;
};

export type TokenPosition = {
  mint: string;
  ticker: string;
  balance: number;
  trackedBalance: number;
  decimals: number;
  rawBalance?: string;
  avgEntrySol: number | null;
  avgEntryUsd: number | null;
  priceUsd: number | null;
  pnlPercent: number | null;
  unrealizedUsd: number | null;
  buyCount: number;
  sellCount: number;
  solSpent: number;
  usdcSpent: number;
  usdtSpent: number;
};

/** A token whose decimals are known, by `mint` or by `token_mint`. */
type KnownToken = { mint?: string; token_mint?: string; decimals: number };

export type DecimalResolver = (mint: string, ticker: string) => number | null;

export type PositionSnapshotLoader = {
  walletAddress: string;
  getHoldings: () => Promise<TokenHolding[]>;
  getSwaps: () => SwapStatRecord[];
  fetchPricesUSD: (mints: string[]) => Promise<Record<string, number>>;
  knownTokens?: KnownToken[];
};

type PositionWorkCache = {
  expiresAt: number;
  fills: PositionFill[];
  swapFingerprint: string;
  fillKnownMints: Set<string>;
  pricesUsd: Record<string, number>;
  pricedMints: Set<string>;
};

const positionWorkCache = new Map<string, PositionWorkCache>();
const pendingPositionWork = new Map<string, Promise<PositionWorkCache>>();

export function isQuoteMint(mint: string): boolean {
  return QUOTE_MINTS.has(mint);
}

export function resolveTokenDecimals(
  mint: string,
  ticker: string,
  knownByMint?: ReadonlyMap<string, number>,
): number | null {
  const known = knownByMint?.get(mint);
  if (known != null) {
    return known;
  }
  return (
    getBuiltinTokenMetadataByMint(mint)?.decimals ??
    getBuiltinTokenMetadataByTicker(ticker)?.decimals ??
    null
  );
}

export function createDecimalResolver(known: KnownToken[]): DecimalResolver {
  const byMint = new Map<string, number>();
  for (const token of known) {
    const mint = token.mint ?? token.token_mint;
    if (mint && Number.isInteger(token.decimals) && token.decimals >= 0 && token.decimals <= 18) {
      byMint.set(mint, token.decimals);
    }
  }
  return (mint, ticker) => resolveTokenDecimals(mint, ticker, byMint);
}

/** Gives 0 for a missing amount or unknown decimals. */
export function rawAmountToNumber(raw: string | undefined, decimals: number | null): number {
  if (!raw || !isMintDecimals(decimals)) {
    return 0;
  }

  try {
    const value = BigInt(raw);
    const base = 10n ** BigInt(decimals);
    const whole = value / base;
    const frac = value % base;
    const amount = Number(whole) + Number(frac) / Number(base);
    return Number.isFinite(amount) ? amount : 0;
  } catch {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      return 0;
    }
    return parsed / 10 ** decimals;
  }
}

export function quoteAmountToSol(quoteMint: string, quoteAmount: number): number {
  return quoteMint === WSOL_MINT && Number.isFinite(quoteAmount) ? Math.max(quoteAmount, 0) : 0;
}

export function fillsFromSwaps(
  swaps: SwapStatRecord[],
  resolveDecimals: DecimalResolver = resolveTokenDecimals,
): PositionFill[] {
  const fills: PositionFill[] = [];

  for (const swap of [...swaps].sort((left, right) => left.timestamp - right.timestamp)) {
    const inputMint = swap.input_mint;
    const outputMint = swap.output_mint;
    if (!inputMint || !outputMint || inputMint === outputMint) {
      continue;
    }
    if (isQuoteMint(inputMint) && isQuoteMint(outputMint)) {
      continue;
    }

    // An amount with unknown decimals reads as 0, so the check below skips the swap.
    const amountIn = rawAmountToNumber(
      swap.amount_in,
      resolveDecimals(inputMint, swap.input_ticker),
    );
    const amountOut = rawAmountToNumber(
      swap.amount_out,
      resolveDecimals(outputMint, swap.output_ticker),
    );
    if (amountIn <= 0 || amountOut <= 0) {
      continue;
    }

    if (isQuoteMint(inputMint) && !isQuoteMint(outputMint)) {
      fills.push({
        mint: outputMint,
        ticker: swap.output_ticker,
        side: "buy",
        tokenAmount: amountOut,
        quoteMint: inputMint,
        quoteAmount: amountIn,
        timestamp: swap.timestamp,
        source: "cash",
      });
      continue;
    }

    if (!isQuoteMint(inputMint) && isQuoteMint(outputMint)) {
      fills.push({
        mint: inputMint,
        ticker: swap.input_ticker,
        side: "sell",
        tokenAmount: amountIn,
        quoteMint: outputMint,
        quoteAmount: amountOut,
        timestamp: swap.timestamp,
        source: "cash",
      });
      continue;
    }

    const groupId = swap.signature || `${swap.timestamp}:${inputMint}:${outputMint}`;
    fills.push({
      mint: inputMint,
      ticker: swap.input_ticker,
      side: "sell",
      tokenAmount: amountIn,
      quoteMint: "",
      quoteAmount: 0,
      timestamp: swap.timestamp,
      source: "rotate",
      groupId,
    });
    fills.push({
      mint: outputMint,
      ticker: swap.output_ticker,
      side: "buy",
      tokenAmount: amountOut,
      quoteMint: "",
      quoteAmount: 0,
      timestamp: swap.timestamp,
      source: "rotate",
      groupId,
    });
  }

  return fills;
}

function compareFills(left: PositionFill, right: PositionFill): number {
  if (left.timestamp !== right.timestamp) {
    return left.timestamp - right.timestamp;
  }
  if (left.groupId && left.groupId === right.groupId) {
    if (left.side !== right.side) {
      return left.side === "sell" ? -1 : 1;
    }
  }
  return 0;
}

function getOrCreateLot(lots: Map<string, TokenLot>, mint: string, ticker: string): TokenLot {
  const existing = lots.get(mint);
  if (existing) {
    if (ticker) {
      existing.ticker = ticker;
    }
    return existing;
  }
  const created: TokenLot = {
    ticker,
    qty: 0,
    costSol: 0,
    costUsdc: 0,
    costUsdt: 0,
    buyCount: 0,
    sellCount: 0,
  };
  lots.set(mint, created);
  return created;
}

function lotHasCost(lot: LotCost): boolean {
  return lot.costSol > 0 || lot.costUsdc > 0 || lot.costUsdt > 0;
}

function aggregateTokenHoldings(holdings: TokenHolding[]): TokenHolding[] {
  const byMint = new Map<string, TokenHolding>();

  for (const holding of holdings) {
    const existing = byMint.get(holding.mint);
    if (!existing) {
      byMint.set(holding.mint, { ...holding });
      continue;
    }

    existing.balance += holding.balance;
    if (!existing.ticker && holding.ticker) {
      existing.ticker = holding.ticker;
    }

    const existingRaw = existing.rawBalance?.trim();
    const holdingRaw = holding.rawBalance?.trim();
    if (
      existing.decimals === holding.decimals &&
      existingRaw &&
      holdingRaw &&
      /^\d+$/.test(existingRaw) &&
      /^\d+$/.test(holdingRaw)
    ) {
      existing.rawBalance = (BigInt(existingRaw) + BigInt(holdingRaw)).toString();
    } else {
      existing.rawBalance = undefined;
    }
  }

  return [...byMint.values()];
}

function reduceLot(lot: TokenLot, tokenAmount: number): LotCost {
  // sold is at most lot.qty, so an empty lot also stops here.
  const sold = Math.min(tokenAmount, lot.qty);
  if (sold <= 0) {
    return { costSol: 0, costUsdc: 0, costUsdt: 0 };
  }
  const fraction = sold / lot.qty;
  const costSol = lot.costSol * fraction;
  const costUsdc = lot.costUsdc * fraction;
  const costUsdt = lot.costUsdt * fraction;
  lot.costSol -= costSol;
  lot.costUsdc -= costUsdc;
  lot.costUsdt -= costUsdt;
  lot.qty -= sold;
  return { costSol, costUsdc, costUsdt };
}

function addCashCost(lot: TokenLot, quoteMint: string, quoteAmount: number): void {
  // Stryker disable next-line EqualityOperator: a zero amount adds zero cost, so `< 0` acts the same.
  if (quoteAmount <= 0) {
    return;
  }
  if (quoteMint === WSOL_MINT) {
    lot.costSol += quoteAmount;
    return;
  }
  if (quoteMint === USDC_MINT) {
    lot.costUsdc += quoteAmount;
    return;
  }
  if (quoteMint === USDT_MINT) {
    lot.costUsdt += quoteAmount;
  }
}

export function applyFillsToLots(fills: PositionFill[]): Map<string, TokenLot> {
  const lots = new Map<string, TokenLot>();
  const rotatedCost = new Map<string, LotCost>();

  for (const fill of [...fills].sort(compareFills)) {
    const lot = getOrCreateLot(lots, fill.mint, fill.ticker);
    // A fill without a source is a cash fill.
    const rotate = fill.source === "rotate";

    if (rotate && fill.side === "sell") {
      const moved = reduceLot(lot, fill.tokenAmount);
      // Stryker disable next-line ConditionalExpression: a rotate buy reads the map only by a non-empty group id, so an entry without one is never read.
      if (fill.groupId) {
        rotatedCost.set(fill.groupId, moved);
      }
      lot.sellCount += 1;
      continue;
    }

    // A rotate sell continued above, so this is a rotate buy.
    if (rotate) {
      const moved = (fill.groupId ? rotatedCost.get(fill.groupId) : undefined) ?? {
        costSol: 0,
        costUsdc: 0,
        costUsdt: 0,
      };
      lot.qty += fill.tokenAmount;
      lot.costSol += moved.costSol;
      lot.costUsdc += moved.costUsdc;
      lot.costUsdt += moved.costUsdt;
      continue;
    }

    if (fill.side === "buy") {
      lot.qty += fill.tokenAmount;
      addCashCost(lot, fill.quoteMint, fill.quoteAmount);
      lot.buyCount += 1;
      continue;
    }

    reduceLot(lot, fill.tokenAmount);
    lot.sellCount += 1;
  }

  return lots;
}

/** The lot of a held token that has a quantity and a cost to show, or null. */
function costedLotFor(lots: Map<string, TokenLot>, holding: TokenHolding): TokenLot | null {
  if (holding.balance <= 0 || isQuoteMint(holding.mint)) {
    return null;
  }
  const lot = lots.get(holding.mint);
  if (!lot || lot.qty <= 0 || !lotHasCost(lot)) {
    return null;
  }
  return lot;
}

function collectPositionPriceMints(fills: PositionFill[], holdings: TokenHolding[]): string[] {
  const lots = applyFillsToLots(fills);
  const tokenMints = new Set<string>();
  let needsSolPrice = false;

  for (const holding of aggregateTokenHoldings(holdings)) {
    const lot = costedLotFor(lots, holding);
    if (!lot) {
      continue;
    }
    tokenMints.add(holding.mint);
    needsSolPrice ||= lot.costSol > 0;
  }

  return [...(needsSolPrice ? [WSOL_MINT] : []), ...tokenMints];
}

export function buildTokenPositions(args: {
  fills: PositionFill[];
  holdings: TokenHolding[];
  pricesUsd: Record<string, number>;
}): TokenPosition[] {
  const solPriceUsd = args.pricesUsd[WSOL_MINT] ?? 0;
  const lots = applyFillsToLots(args.fills);
  const positions: TokenPosition[] = [];

  for (const holding of aggregateTokenHoldings(args.holdings)) {
    const lot = costedLotFor(lots, holding);
    if (!lot) {
      continue;
    }

    const { qty, costSol, costUsdc, costUsdt, buyCount, sellCount } = lot;
    const costUsd = costUsdc + costUsdt;
    // A USD average must include all costs. A missing SOL price is not zero cost:
    // NaN marks it, so the marked cost is NaN and fails the finite check below.
    const solCostUsd =
      costSol > 0
        ? solPriceUsd > 0 && Number.isFinite(solPriceUsd)
          ? costSol * solPriceUsd
          : Number.NaN
        : 0;
    const markedUsd = costUsd + solCostUsd;
    const avgEntrySol = costSol > 0 ? costSol / qty : null;
    const priceUsd = args.pricesUsd[holding.mint] ?? 0;
    const avgEntryUsd = Number.isFinite(markedUsd) && markedUsd > 0 ? markedUsd / qty : null;
    // avgEntryUsd is null or at least zero. A zero average (an underflow) has no percent.
    const pnlPercent = avgEntryUsd && priceUsd > 0 ? (priceUsd - avgEntryUsd) / avgEntryUsd : null;
    const markedQty = Math.min(holding.balance, qty);
    const unrealizedUsd =
      avgEntryUsd != null && priceUsd > 0 ? (priceUsd - avgEntryUsd) * markedQty : null;

    positions.push({
      mint: holding.mint,
      ticker: holding.ticker || lot.ticker,
      balance: holding.balance,
      trackedBalance: qty,
      decimals: holding.decimals,
      rawBalance: holding.rawBalance,
      avgEntrySol,
      avgEntryUsd,
      priceUsd: priceUsd > 0 ? priceUsd : null,
      pnlPercent,
      unrealizedUsd,
      buyCount,
      sellCount,
      solSpent: costSol,
      usdcSpent: costUsdc,
      usdtSpent: costUsdt,
    });
  }

  return sortTokenPositions(positions);
}

export function positionUsdValue(position: TokenPosition): number {
  const priceUsd = position.priceUsd ?? 0;
  if (priceUsd <= 0 || position.balance <= 0) {
    return 0;
  }
  return position.balance * priceUsd;
}

export function sortTokenPositions(positions: TokenPosition[]): TokenPosition[] {
  return [...positions].sort((left, right) => {
    const valueDiff = positionUsdValue(right) - positionUsdValue(left);
    if (valueDiff !== 0) {
      return valueDiff;
    }
    const pnlDiff = Math.abs(right.pnlPercent ?? 0) - Math.abs(left.pnlPercent ?? 0);
    if (pnlDiff !== 0) {
      return pnlDiff;
    }
    return left.ticker.localeCompare(right.ticker);
  });
}

export { formatSignedPercent };

export function buildDexScreenerTokenUrl(mint: string): string {
  return `https://dexscreener.com/solana/${encodeURIComponent(mint)}`;
}

function formatQuoteSpent(amount: number, ticker: string): string | null {
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }
  const text = trimFixed(amount.toFixed(4));
  return `${text} ${ticker}`;
}

export function formatSolSpent(sol: number): string {
  return formatQuoteSpent(sol, "SOL") ?? "0 SOL";
}

export function formatPositionSpent(position: {
  solSpent?: number;
  usdcSpent?: number;
  usdtSpent?: number;
}): string {
  const parts = [
    formatQuoteSpent(position.solSpent ?? 0, "SOL"),
    formatQuoteSpent(position.usdcSpent ?? 0, "USDC"),
    formatQuoteSpent(position.usdtSpent ?? 0, "USDT"),
  ].filter((part): part is string => part != null);
  return parts.length > 0 ? parts.join(" + ") : "-";
}

function formatExactTokenAmount(value: number, decimals: number): string {
  if (!Number.isFinite(value)) {
    return "0";
  }
  const places = Math.min(Math.max(0, Math.trunc(decimals)), 18);
  return trimFixed(value.toFixed(places));
}

function formatPositionBag(position: TokenPosition): string {
  const raw = position.rawBalance?.trim();
  const decimals = position.decimals;
  if (raw && /^-?\d+$/.test(raw) && Number.isInteger(decimals) && decimals >= 0) {
    // formatAmount trims trailing zeros by default.
    return formatAmount(raw, decimals);
  }
  if (Number.isInteger(decimals) && decimals >= 0) {
    return formatExactTokenAmount(position.balance, decimals);
  }
  return formatExactTokenAmount(position.balance, 18);
}

function formatPositionTracked(position: TokenPosition): string {
  const decimals = Number.isInteger(position.decimals) ? position.decimals : 18;
  return formatExactTokenAmount(position.trackedBalance, decimals);
}

export const POSITIONS_PAGE_SIZE = 3;

export function formatPositionMessage(position: TokenPosition): string {
  const dexLink = `<a href="${buildDexScreenerTokenUrl(position.mint)}">📈</a>`;
  const title = `📊 ${escapeHtml(position.ticker)} ${dexLink}`;
  const mark = position.priceUsd != null ? `$${formatRate(position.priceUsd)}` : "-";
  const avgEntry = position.avgEntryUsd != null ? `$${formatRate(position.avgEntryUsd)}` : "-";
  const valueUsd =
    position.priceUsd != null && position.balance > 0
      ? ` ($${formatUsdValue(position.balance * position.priceUsd)})`
      : "";
  const pnl =
    position.pnlPercent == null
      ? "-"
      : `${formatSignedPercent(position.pnlPercent)}${
          position.unrealizedUsd != null
            ? ` (${position.unrealizedUsd >= 0 ? "+" : "-"}$${formatUsdValue(Math.abs(position.unrealizedUsd))})`
            : ""
        }${position.pnlPercent > 0 ? " 🟢" : position.pnlPercent < 0 ? " 🟥" : ""}`;
  const spent =
    position.buyCount > 0
      ? `${formatPositionSpent(position)}, ${position.buyCount} buy${
          position.buyCount === 1 ? "" : "s"
        }`
      : formatPositionSpent(position);

  const lines = [
    title,
    "",
    `<code>${position.mint}</code> (Tap to copy)`,
    "",
    `Mark: ${mark}`,
    `Avg entry: ${avgEntry}`,
    `Balance: ${copyableHtml(formatPositionBag(position))}${valueUsd}`,
  ];

  const pnlScope = formatUnrealizedScopeLine(position);
  if (pnlScope) {
    lines.push(pnlScope);
  }

  lines.push("", `Unrealized: ${pnl}`, `Spent: ${spent}`);
  return lines.join("\n");
}

export function formatUnrealizedScopeLine(position: TokenPosition): string | null {
  const tracked = position.trackedBalance;
  const balance = position.balance;
  if (!(tracked > 0 && Number.isFinite(tracked))) {
    return null;
  }

  const swapQty = formatPositionTracked(position);
  if (!(tracked < balance * 0.99)) {
    return null;
  }

  const priceUsd = position.priceUsd ?? 0;
  const swapUsd = priceUsd > 0 ? ` ($${formatUsdValue(tracked * priceUsd)})` : "";
  return `on ${swapQty}${swapUsd}`;
}

export function formatPositionsPage(
  positions: TokenPosition[],
  options: { page?: number; pageCount?: number } = {},
): string {
  const cards = positions.map((position) => formatPositionMessage(position));
  const pageCount = options.pageCount ?? 1;
  const page = options.page ?? 0;
  if (pageCount > 1) {
    return [`📊 Positions (${page + 1}/${pageCount})`, "", cards.join("\n\n")].join("\n");
  }
  return cards.join("\n\n");
}

function mergePricedMints(
  pricesUsd: Record<string, number>,
  pricedMints: Set<string>,
  fetched: Record<string, number>,
  missingPrices: string[],
): void {
  for (const mint of missingPrices) {
    const price = fetched[mint] ?? 0;
    if (Number.isFinite(price) && price > 0) {
      pricesUsd[mint] = price;
      pricedMints.add(mint);
    }
  }
}

/** Changes when the swap list changes. Only compared with an earlier fingerprint. */
function fingerprintSwaps(swaps: SwapStatRecord[]): string {
  const first = swaps[0];
  const last = swaps.at(-1);
  return `${swaps.length}:${first?.signature}:${last?.signature}:${last?.timestamp}`;
}

function knownMintsGrew(previous: Set<string>, next: Set<string>): boolean {
  for (const mint of next) {
    if (!previous.has(mint)) {
      return true;
    }
  }
  return false;
}

async function resolvePositionWork(
  args: PositionSnapshotLoader,
  holdings: TokenHolding[],
  swaps: SwapStatRecord[],
): Promise<PositionWorkCache> {
  const swapFingerprint = fingerprintSwaps(swaps);
  // Stryker disable next-line ArrayDeclaration: a text entry has no mint, so it adds no decimals and no known mint.
  const knownTokens: KnownToken[] = [...(args.knownTokens ?? []), ...holdings];
  const fillKnownMints = new Set(
    // Stryker disable next-line ArrayDeclaration: a filler mint matches no swap. It can only force one more rebuild from the same swaps.
    knownTokens.flatMap((token) => (token.mint ?? token.token_mint) || []),
  );
  const cached = positionWorkCache.get(args.walletAddress);
  const now = Date.now();
  const cacheFresh = cached !== undefined && cached.expiresAt > now;

  // Reuse fills only when they were built from the same swaps and at least these mints.
  const reusable =
    cacheFresh &&
    cached.swapFingerprint === swapFingerprint &&
    !knownMintsGrew(cached.fillKnownMints, fillKnownMints)
      ? cached
      : undefined;
  // Fills stay paired with the mints they were built with: a rebuild knows only the current ones.
  const fillWork = reusable ?? {
    fills: fillsFromSwaps(swaps, createDecimalResolver(knownTokens)),
    fillKnownMints,
  };
  const { fills } = fillWork;

  const neededPrices = collectPositionPriceMints(fills, holdings);

  const pricesUsd = { ...(cacheFresh ? cached.pricesUsd : {}) };
  // A Set built from null is empty, like one built from an empty list.
  const pricedMints = new Set(cacheFresh ? cached.pricedMints : null);
  const missingPrices = neededPrices.filter((mint) => !pricedMints.has(mint));
  if (missingPrices.length > 0) {
    mergePricedMints(
      pricesUsd,
      pricedMints,
      await args.fetchPricesUSD(missingPrices),
      missingPrices,
    );
  }

  return {
    expiresAt: now + POSITION_SNAPSHOT_TTL_MS,
    fills,
    swapFingerprint,
    fillKnownMints: fillWork.fillKnownMints,
    pricesUsd,
    pricedMints,
  };
}

export function clearPositionSnapshot(walletAddress?: string): void {
  if (walletAddress) {
    positionWorkCache.delete(walletAddress);
    pendingPositionWork.delete(walletAddress);
    return;
  }
  positionWorkCache.clear();
  pendingPositionWork.clear();
}

export async function loadTokenPositionsForWallet(
  args: PositionSnapshotLoader,
): Promise<TokenPosition[]> {
  const holdings = await args.getHoldings();
  const swaps = args.getSwaps();
  const cacheKey = args.walletAddress;
  const pending = pendingPositionWork.get(cacheKey);
  if (pending) {
    const work = await pending;
    const neededPrices = collectPositionPriceMints(work.fills, holdings);
    const missingPrices = neededPrices.filter((mint) => !work.pricedMints.has(mint));
    if (missingPrices.length > 0) {
      mergePricedMints(
        work.pricesUsd,
        work.pricedMints,
        await args.fetchPricesUSD(missingPrices),
        missingPrices,
      );
    }
    return buildTokenPositions({ fills: work.fills, holdings, pricesUsd: work.pricesUsd });
  }

  const workPromise = resolvePositionWork(args, holdings, swaps);
  pendingPositionWork.set(cacheKey, workPromise);
  try {
    const work = await workPromise;
    // Refresh can replace this request while prices are loading.
    if (pendingPositionWork.get(cacheKey) === workPromise) {
      positionWorkCache.set(cacheKey, work);
    }
    return buildTokenPositions({ fills: work.fills, holdings, pricesUsd: work.pricesUsd });
  } finally {
    if (pendingPositionWork.get(cacheKey) === workPromise) pendingPositionWork.delete(cacheKey);
  }
}
