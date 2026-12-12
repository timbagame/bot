import type { Bot } from "grammy";

import {
  WSOL_MINT,
  getStartVideoId,
  USER_WALLET_RPC_MAX_CALLS,
  WALLET_RPC_CACHE_TTL_MS,
  OFFICIAL_TELEGRAM_API_ROOT,
} from "../utils/constants";
import {
  buildWalletCaption,
  buildWalletActionMenuForUser,
  type BuildWalletActionMenuForUserOptions,
  type WalletMenuBalances,
} from "../utils/wallet-ui";
import {
  createPositionsKeyboard,
  createWalletKeyboard,
  createWalletSettingsKeyboard,
} from "../utils/keyboards";
import { getPricesUSD } from "../utils/prices";
import { TransactionHistory } from "../utils/transaction-history";
import { clearPositionSnapshot, type TokenHolding } from "../services/positions";
import { pruneHoldMarks, type HoldMarkStore } from "../services/hold-marks";
import { createHoldMarksDatabaseStore } from "../utils/hold-marks-database";
import { onWalletPositions } from "./wallet-positions";
import { respondWithMenu } from "../utils/menu-response";
import { safeAnswerCallbackQuery, requireTelegramId } from "../utils/context-helpers";
import type {
  WalletManager,
  WalletBalancesSnapshot,
  WalletTokenBalance,
  WalletTokenCensus,
} from "../utils/wallet";
import type { TokenManager } from "../utils/token-manager";
import {
  showWalletUI as showWalletUIHandler,
  onMainWallet,
  onWalletRefresh,
  onWalletSettings,
  type WalletHandlersDeps,
} from "./wallet";
import {
  createCallbackPrefixRegistrar,
  type RegisterCallbackPrefixHandler,
  type WrapCallbackHandler,
} from "../utils/callback-registry";
import { RateLimitExceededError, SlidingWindowRateLimiter } from "../utils/rate-limiter";
import { cancelWalletConversion } from "../bot/flows/wallet-conversion-confirmation";
import type { MenuResponseResult } from "../utils/menu-response";

export type WalletActionMenuResolution = {
  menuOptions: Omit<BuildWalletActionMenuForUserOptions, "ctx">;
  successAck?: string;
  onShown?: (target: MenuResponseResult) => void;
};

export type WalletActionMenuHandlerConfig = {
  callback: string;
  logLabel?: string;
  errorAck: string;
  resolve: (ctx: any) => Promise<WalletActionMenuResolution | null | undefined>;
};

export type WalletCacheSnapshot = WalletBalancesSnapshot;

export type WalletPageData = {
  solBalance: number;
  tokenBalances: WalletTokenBalance[];
  page: number;
  pageCount: number;
  heldMints: string[];
  complete: boolean;
  fetchedAt: number;
};

/** How long a rendered wallet page may be shown from cache while it refreshes. */
export const WALLET_PAGE_SNAPSHOT_MAX_AGE_MS = 10 * 60_000;
/** Upper bound on cached wallet pages (one entry per user/endpoint/page). */
const WALLET_PAGE_SNAPSHOT_MAX_ENTRIES = 5_000;
/** Upper bound on tracked message activity entries used to guard background edits. */
const MESSAGE_ACTIVITY_MAX_ENTRIES = 5_000;

/** Drops the entry that was set first. */
const evictOldest = (entries: Map<string, unknown>): void => {
  for (const key of entries.keys()) {
    entries.delete(key);
    return;
  }
};

type WalletSnapshotSeed = {
  solBalance: number;
  tokenBalances: Array<
    Partial<WalletTokenBalance> & {
      mint: string;
      ticker: string;
      balance: number;
      decimals: number;
      rawBalance?: string;
    }
  >;
  knownTokens?: WalletBalancesSnapshot["knownTokens"];
  nativeSolBalance?: number;
  wsolBalance?: number;
};

type WalletMenuModuleOptions = {
  bot: Bot;
  /** Bot API server the bot uses; the group copy of /balance needs the official one. */
  telegramApiRoot?: string;
  wallet: WalletManager;
  getTokenManager: () => TokenManager | undefined;
  wrapCallbackHandler: WrapCallbackHandler;
  rpcRateLimiter: {
    limiter: SlidingWindowRateLimiter;
    maxRequests?: number;
  };
  holdMarks?: HoldMarkStore;
};

type WalletMenuModule = {
  registerWalletMenuHandlers: () => void;
  registerCallbackPrefixHandler: RegisterCallbackPrefixHandler;
  registerWalletActionMenuHandler: (config: WalletActionMenuHandlerConfig) => void;
  getCachedWalletData: (telegramId: bigint) => Promise<WalletBalancesSnapshot>;
  getWalletPageData: (
    telegramId: bigint,
    page: number,
    pageSize: number,
  ) => Promise<WalletPageData>;
  peekWalletPageData: (
    telegramId: bigint,
    page: number,
    pageSize: number,
  ) => { data: WalletPageData; fetchedAt: number } | undefined;
  clearWalletCache: (telegramId: bigint) => void | Promise<void>;
  captureMessageView: (chatId: number | string, messageId: number) => () => boolean;
  defaultWalletActionMenuDeps: {
    requireTelegramId: typeof requireTelegramId;
    getWalletAddress: (telegramId: bigint) => string | Promise<string>;
    getWalletBalances: (telegramId: bigint) => Promise<WalletMenuBalances>;
    formatSolBalance: (lamports: number) => string;
    formatTokenBalance: (balance: number, decimals: number) => string;
  };
  showWalletUI: (ctx: any) => Promise<void>;
  __test_setWalletCache: (
    telegramId: bigint | number | string,
    data: WalletSnapshotSeed,
    ttlOverrideMs?: number,
  ) => void;
  __test_getWalletSnapshotCacheKeys: () => string[];
  __test_clearWalletSnapshotCache: () => void;
  __test_getPendingWalletFetchCount: () => number;
  __test_setWalletRpcCacheTtlMs: (value: number) => void;
  __test_resetWalletRpcCacheTtlMs: () => void;
};

export const createWalletMenuModule = (options: WalletMenuModuleOptions): WalletMenuModule => {
  const { bot, telegramApiRoot, wallet, getTokenManager, wrapCallbackHandler, rpcRateLimiter } =
    options;

  const walletRpcLimiter = rpcRateLimiter.limiter;
  const walletRpcMax = Math.max(1, rpcRateLimiter.maxRequests ?? USER_WALLET_RPC_MAX_CALLS);
  let walletRpcCacheTtlMs = WALLET_RPC_CACHE_TTL_MS;
  const walletSnapshotCache = new Map<
    string,
    { expiresAt: number; snapshot: WalletBalancesSnapshot }
  >();
  const pendingWalletFetches = new Map<string, Promise<WalletBalancesSnapshot>>();
  // A clear starts a new generation even when the clock has not moved.
  const cacheGenerations = new Map<string, symbol>();
  // Last fetched wallet page per user/endpoint, served instantly on the next
  // open while a background fetch refreshes it (stale-while-revalidate).
  const walletPageSnapshots = new Map<string, { data: WalletPageData; fetchedAt: number }>();
  // The latest button press seen per message. A background wallet edit only
  // lands while no newer button press has claimed the message.
  const messageActivity = new Map<string, symbol>();
  const getMessageKey = (chatId: number | string, messageId: number) => `${chatId}:${messageId}`;
  const markMessageActivity = (chatId: number | string, messageId: number) => {
    const key = getMessageKey(chatId, messageId);
    messageActivity.delete(key);
    messageActivity.set(key, Symbol());
    if (messageActivity.size > MESSAGE_ACTIVITY_MAX_ENTRIES) evictOldest(messageActivity);
  };
  const captureMessageView = (chatId: number | string, messageId: number) => {
    const key = getMessageKey(chatId, messageId);
    const press = messageActivity.get(key);
    return () => messageActivity.get(key) === press;
  };

  const testKnownTokenOverrides = new Map<string, WalletBalancesSnapshot["knownTokens"]>();
  const holdMarks = options.holdMarks ?? createHoldMarksDatabaseStore();

  const pruneSoldHoldMarks = async (
    telegramId: bigint,
    census: Pick<WalletTokenCensus, "complete" | "heldMints"> & { scannedMints?: string[] },
  ) => {
    try {
      const walletAddress = (await wallet.getKeyPair(telegramId)).publicKey.toBase58();
      pruneHoldMarks(walletAddress, census.heldMints, holdMarks, {
        complete: census.complete,
        scannedMints: census.scannedMints,
      });
    } catch {
      // No keypair yet; marks stay until the next successful wallet fetch.
    }
  };

  const getPageSnapshotKey = (cacheKey: string, page: number, pageSize: number) =>
    `${cacheKey}|${page}|${pageSize}`;
  const deleteWalletPageSnapshots = (cacheKey: string) => {
    const prefix = `${cacheKey}|`;
    for (const key of walletPageSnapshots.keys()) {
      if (key.startsWith(prefix)) walletPageSnapshots.delete(key);
    }
  };

  const normalizeTelegramId = (value: bigint | number | string): bigint => BigInt(value);

  const invalidateWalletSnapshot = (telegramId: bigint) => {
    const cacheKey = getCacheKey(telegramId);
    walletSnapshotCache.delete(cacheKey);
    deleteWalletPageSnapshots(cacheKey);
    pendingWalletFetches.delete(cacheKey);
    testKnownTokenOverrides.delete(telegramId.toString());
    cacheGenerations.set(cacheKey, Symbol());
  };

  wallet.onWalletCacheCleared((telegramId) => {
    invalidateWalletSnapshot(normalizeTelegramId(telegramId));
  });

  const coerceWalletTokenBalances = (
    entries: WalletSnapshotSeed["tokenBalances"],
  ): WalletTokenBalance[] =>
    entries.map((entry) => {
      const rawBalance =
        entry.rawBalance ?? (Number.isFinite(entry.balance) ? String(entry.balance) : "0");

      let lamports: bigint;
      try {
        lamports = BigInt(rawBalance);
      } catch {
        lamports = BigInt(Math.max(0, Math.trunc(entry.balance)));
      }

      return {
        mint: entry.mint,
        ticker: entry.ticker,
        balance: entry.balance,
        decimals: entry.decimals,
        rawBalance,
        lamports,
        formattedBalance: entry.formattedBalance ?? String(entry.balance),
        decimalBalance: entry.decimalBalance ?? entry.balance,
        truncated: entry.truncated === true,
      };
    });

  const enforceWalletBudget = (telegramId: bigint) => {
    const result = walletRpcLimiter.consume(telegramId, walletRpcMax);
    if (!result.allowed) {
      const retryAfterMs = result.resetInMs;
      const waitSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
      throw new RateLimitExceededError(
        `⏳ Too many wallet refreshes. Try again in ${waitSeconds}s.`,
        retryAfterMs,
      );
    }
  };

  const getCacheKey = (telegramId: bigint) =>
    `${telegramId.toString()}:${wallet.getConnection().rpcEndpoint}`;

  const getKnownTokens = (): WalletBalancesSnapshot["knownTokens"] =>
    getTokenManager()?.getAllKnownTokensWithMetadata() ?? [];

  const getCachedWalletData = async (telegramId: bigint): Promise<WalletBalancesSnapshot> => {
    const cacheKey = getCacheKey(telegramId);
    const now = Date.now();
    const cachedSnapshot = walletSnapshotCache.get(cacheKey);
    if (cachedSnapshot && cachedSnapshot.expiresAt > now) {
      return cachedSnapshot.snapshot;
    }

    const pending = pendingWalletFetches.get(cacheKey);
    if (pending) {
      return pending;
    }

    const knownTokens = testKnownTokenOverrides.get(telegramId.toString()) ?? getKnownTokens();

    const staleNative = wallet.peekCachedNativeBalance(telegramId);
    const staleTokens = wallet.peekCachedWalletTokenBalances(telegramId);
    const allowStaleOnError = staleNative !== undefined || (staleTokens?.length ?? 0) > 0;

    const fetchPromise = (async () => {
      const generation = cacheGenerations.get(cacheKey);
      enforceWalletBudget(telegramId);
      try {
        let tokenCensus: WalletTokenCensus = {
          complete: false,
          heldMints: [],
          scannedMints: [],
        };
        // Independent RPC reads: run them together instead of paying two round trips.
        const [nativeSolBalance, tokenBalances] = await Promise.all([
          wallet.getBalance(telegramId, {
            allowStaleOnError,
          }),
          wallet.getAllWalletTokenBalances(telegramId, knownTokens, {
            allowStaleOnError,
            onCensus: (census) => {
              tokenCensus = census;
            },
          }),
        ]);

        const wsolToken = tokenBalances.find((token) => token.mint === WSOL_MINT);
        const wsolBalance = wsolToken?.balance ?? 0;

        const snapshot: WalletBalancesSnapshot = {
          solBalance: nativeSolBalance,
          nativeSolBalance,
          wsolBalance,
          tokenBalances,
          knownTokens,
        };
        await pruneSoldHoldMarks(telegramId, tokenCensus);
        if (cacheGenerations.get(cacheKey) === generation) {
          walletSnapshotCache.set(cacheKey, {
            snapshot,
            expiresAt: Date.now() + walletRpcCacheTtlMs,
          });
        }
        return snapshot;
      } catch (error) {
        // allowStaleOnError means a cached native balance or token list existed.
        if (allowStaleOnError) {
          const fallbackNative = wallet.peekCachedNativeBalance(telegramId) ?? staleNative;
          const fallbackTokens = wallet.peekCachedWalletTokenBalances(telegramId) ?? staleTokens;
          console.warn(
            `⚠️ Falling back to stale wallet cache for user ${telegramId.toString()} due to RPC error:`,
            error,
          );

          const resolvedNative = fallbackNative ?? 0;
          const resolvedTokens: WalletTokenBalance[] = (fallbackTokens ?? []).map((token) => ({
            ...token,
          }));
          const wsolToken = resolvedTokens.find((token) => token.mint === WSOL_MINT);
          const wsolBalance = wsolToken?.balance ?? 0;

          const snapshot: WalletBalancesSnapshot = {
            solBalance: resolvedNative,
            nativeSolBalance: resolvedNative,
            wsolBalance,
            tokenBalances: resolvedTokens,
            knownTokens,
          };
          if (cacheGenerations.get(cacheKey) === generation) {
            walletSnapshotCache.set(cacheKey, {
              snapshot,
              expiresAt: Date.now() + walletRpcCacheTtlMs,
            });
          }
          return snapshot;
        }

        throw error;
      }
    })();

    pendingWalletFetches.set(cacheKey, fetchPromise);
    try {
      return await fetchPromise;
    } finally {
      if (pendingWalletFetches.get(cacheKey) === fetchPromise) {
        pendingWalletFetches.delete(cacheKey);
      }
    }
  };

  const holdingsFromTokenBalances = (
    tokenBalances: WalletBalancesSnapshot["tokenBalances"],
  ): TokenHolding[] =>
    tokenBalances.map((token) => ({
      mint: token.mint,
      ticker: token.ticker,
      balance: token.decimalBalance,
      decimals: token.decimals,
      rawBalance: token.rawBalance,
    }));

  const clearWalletCache = async (telegramId: bigint) => {
    wallet.clearCachedWalletData(telegramId);
    invalidateWalletSnapshot(telegramId);
    try {
      clearPositionSnapshot((await wallet.getKeyPair(telegramId)).publicKey.toBase58());
    } catch {
      // Wallet may not exist yet; the snapshot is keyed by address when it does.
    }
    console.log(`🗑️ Cleared wallet cache for user: ${telegramId}`);
  };

  const getWalletSnapshotCacheKeys = () => Array.from(walletSnapshotCache.keys());
  const clearWalletSnapshotCache = () => walletSnapshotCache.clear();
  const getPendingWalletFetchCount = () => pendingWalletFetches.size;
  const setWalletRpcCacheTtlMs = (value: number) => {
    walletRpcCacheTtlMs = value;
  };
  const resetWalletRpcCacheTtlMs = () => {
    walletRpcCacheTtlMs = WALLET_RPC_CACHE_TTL_MS;
  };

  /**
   * When one wallet page already holds every token (all known to the bot), store it
   * as the full snapshot so an action menu opened right after reuses it instead
   * of reading the same balances again.
   */
  const seedSnapshotFromPage = (
    cacheKey: string,
    generation: symbol | undefined,
    solBalance: number,
    tokenPage: Awaited<ReturnType<WalletManager["getWalletTokenBalancePage"]>>,
    knownTokens: WalletBalancesSnapshot["knownTokens"],
  ) => {
    const knownMints = new Set(knownTokens.map((token) => token.token_mint));
    const coversWholeWallet =
      tokenPage.complete &&
      tokenPage.pageCount <= 1 &&
      tokenPage.tokenBalances.length === tokenPage.heldMints.length &&
      tokenPage.tokenBalances.every((token) => knownMints.has(token.mint));
    if (!coversWholeWallet) {
      return;
    }

    if (cacheGenerations.get(cacheKey) !== generation) {
      return;
    }
    // Match getAllWalletTokenBalances ordering.
    const tokenBalances = tokenPage.tokenBalances
      .map((token) => ({ ...token }))
      .sort((left, right) => left.ticker.localeCompare(right.ticker));
    const wsolBalance = tokenBalances.find((token) => token.mint === WSOL_MINT)?.balance ?? 0;
    walletSnapshotCache.set(cacheKey, {
      snapshot: {
        solBalance,
        nativeSolBalance: solBalance,
        wsolBalance,
        tokenBalances,
        knownTokens,
      },
      expiresAt: Date.now() + walletRpcCacheTtlMs,
    });
  };

  const peekWalletPageData = (telegramId: bigint, page: number, pageSize: number) => {
    const key = getPageSnapshotKey(getCacheKey(telegramId), page, pageSize);
    const entry = walletPageSnapshots.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.fetchedAt > WALLET_PAGE_SNAPSHOT_MAX_AGE_MS) {
      walletPageSnapshots.delete(key);
      return undefined;
    }
    return entry;
  };

  const storeWalletPageSnapshot = (
    cacheKey: string,
    requestedPage: number,
    pageSize: number,
    data: WalletPageData,
    generation: symbol | undefined,
  ) => {
    if (cacheGenerations.get(cacheKey) !== generation) return;
    const key = getPageSnapshotKey(cacheKey, requestedPage, pageSize);
    walletPageSnapshots.delete(key);
    walletPageSnapshots.set(key, { data, fetchedAt: data.fetchedAt });
    if (walletPageSnapshots.size > WALLET_PAGE_SNAPSHOT_MAX_ENTRIES) {
      evictOldest(walletPageSnapshots);
    }
  };

  const getWalletPageData = async (
    telegramId: bigint,
    page: number,
    pageSize: number,
  ): Promise<WalletPageData> => {
    const cacheKey = getCacheKey(telegramId);
    const generation = cacheGenerations.get(cacheKey);
    enforceWalletBudget(telegramId);
    const knownTokens = getKnownTokens();
    const [solBalance, tokenPage] = await Promise.all([
      wallet.getBalance(telegramId, { allowStaleOnError: true }),
      wallet.getWalletTokenBalancePage(telegramId, knownTokens, page, pageSize),
    ]);
    // The page scan names every held mint, so only a complete scan can show a sale.
    await pruneSoldHoldMarks(telegramId, tokenPage);
    seedSnapshotFromPage(cacheKey, generation, solBalance, tokenPage, knownTokens);
    const data: WalletPageData = { solBalance, ...tokenPage, fetchedAt: Date.now() };
    storeWalletPageSnapshot(cacheKey, page, pageSize, data, generation);
    return data;
  };

  const showWalletUI = async (ctx: any) => {
    await showWalletUIHandler(ctx, {
      wallet,
      getCachedWalletData,
      getWalletPageData,
      peekWalletPageData,
      captureMessageView,
      fetchPricesUSD: getPricesUSD,
      buildWalletCaption,
      createWalletKeyboard,
      WINNER_VIDEO_ID: getStartVideoId(),
      holdMarks,
      showGroupSummary: telegramApiRoot === OFFICIAL_TELEGRAM_API_ROOT,
    });
  };

  const walletHandlerDeps: WalletHandlersDeps = Object.freeze({
    showWalletUI,
    clearWalletCache: (id: bigint | string | number) => clearWalletCache(normalizeTelegramId(id)),
    createSettingsKeyboard: createWalletSettingsKeyboard,
  });

  const registerWalletMenuHandlers = () => {
    bot.use(async (ctx, next) => {
      const message = ctx.callbackQuery?.message;
      if (message) markMessageActivity(message.chat.id, message.message_id);
      await next();
    });

    bot.callbackQuery("main_wallet", async (ctx) => {
      await onMainWallet(ctx as any, walletHandlerDeps);
    });

    bot.callbackQuery("wallet_refresh", async (ctx) => {
      await onWalletRefresh(ctx as any, walletHandlerDeps);
    });

    bot.callbackQuery(/^wallet_page_\d+$/, async (ctx) => {
      await onMainWallet(ctx as any, walletHandlerDeps);
    });

    bot.callbackQuery("wallet_settings", async (ctx) => {
      cancelWalletConversion(ctx);
      await onWalletSettings(ctx as any, walletHandlerDeps);
    });

    const positionDeps = {
      getWalletAddress: async (telegramId: bigint) =>
        (await wallet.getKeyPair(telegramId)).publicKey.toBase58(),
      getHoldings: async (telegramId: bigint) => {
        const { tokenBalances } = await getCachedWalletData(telegramId);
        return holdingsFromTokenBalances(tokenBalances);
      },
      getSwapsByWallet: (walletAddress: string) =>
        TransactionHistory.getInstance().getSwapsByWallet(walletAddress),
      fetchPricesUSD: getPricesUSD,
      getKnownTokens,
      createKeyboard: createPositionsKeyboard,
      refreshCaches: clearWalletCache,
    };

    bot.callbackQuery("wallet_positions", async (ctx) => {
      await onWalletPositions(ctx as any, positionDeps);
    });

    bot.callbackQuery(/^wallet_pos_(?:r_)?\d+$/, async (ctx) => {
      await onWalletPositions(ctx as any, positionDeps);
    });
  };

  const registerCallbackPrefixHandler = createCallbackPrefixRegistrar({
    bot,
    wrapCallbackHandler,
  });

  const defaultWalletActionMenuDeps = {
    requireTelegramId,
    getWalletAddress: async (telegramId: bigint) =>
      (await wallet.getKeyPair(telegramId)).publicKey.toBase58(),
    getWalletBalances: async (telegramId: bigint): Promise<WalletMenuBalances> => {
      const { solBalance, tokenBalances } = await getCachedWalletData(telegramId);
      return { solBalance, tokenBalances };
    },
    formatSolBalance: (lamports: number) => wallet.formatSolBalance(lamports),
    formatTokenBalance: (balance: number, decimals: number) =>
      wallet.formatTokenBalance(balance, decimals),
  } as const;

  const registerWalletActionMenuHandler = ({
    callback,
    logLabel,
    errorAck,
    resolve,
  }: WalletActionMenuHandlerConfig) => {
    bot.callbackQuery(
      callback,
      wrapCallbackHandler(
        async (ctx) => {
          const resolution = await resolve(ctx);
          if (!resolution) {
            return;
          }

          const { menu } = await buildWalletActionMenuForUser(defaultWalletActionMenuDeps, {
            ctx,
            ...resolution.menuOptions,
          });

          const shown = await respondWithMenu(ctx, menu, {
            requireDelivery: Boolean(resolution.onShown),
          });
          resolution.onShown?.(shown);

          if (resolution.successAck) {
            await safeAnswerCallbackQuery(ctx, resolution.successAck);
          }
        },
        { action: logLabel ?? callback, errorAck },
      ),
    );
  };

  const __test_setWalletCache = (
    telegramId: bigint | number | string,
    data: WalletSnapshotSeed,
    ttlOverrideMs?: number,
  ) => {
    const normalizedId = normalizeTelegramId(telegramId);
    const nativeBalance = data.nativeSolBalance ?? data.solBalance;
    const coercedTokenBalances = coerceWalletTokenBalances(data.tokenBalances);

    wallet.setCachedNativeBalance(normalizedId, nativeBalance, ttlOverrideMs);
    wallet.setCachedWalletTokenBalances(normalizedId, coercedTokenBalances, ttlOverrideMs);

    if (data.knownTokens) {
      testKnownTokenOverrides.set(normalizedId.toString(), data.knownTokens);
    }
  };

  return {
    registerWalletMenuHandlers,
    registerCallbackPrefixHandler,
    registerWalletActionMenuHandler,
    getCachedWalletData,
    getWalletPageData,
    peekWalletPageData,
    clearWalletCache,
    captureMessageView,
    defaultWalletActionMenuDeps,
    showWalletUI,
    __test_getWalletSnapshotCacheKeys: getWalletSnapshotCacheKeys,
    __test_clearWalletSnapshotCache: clearWalletSnapshotCache,
    __test_getPendingWalletFetchCount: getPendingWalletFetchCount,
    __test_setWalletRpcCacheTtlMs: setWalletRpcCacheTtlMs,
    __test_resetWalletRpcCacheTtlMs: resetWalletRpcCacheTtlMs,
    __test_setWalletCache,
  };
};
