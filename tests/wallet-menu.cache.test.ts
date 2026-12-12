import { describe, expect, mock, spyOn, test } from "bun:test";
import { createWalletMenuModule } from "../src/handlers/wallet-menu";
import { applyHoldMarks, createMemoryHoldMarkStore } from "../src/services/hold-marks";
import type { WalletTokenCensus } from "../src/utils/wallet";

const stubBot = { callbackQuery: () => undefined };
const stubLimiter = { consume: () => ({ allowed: true, resetInMs: 0 }) };
const stubTokenManager = { getAllKnownTokensWithMetadata: () => [] };

type WalletState = {
  balanceCalls: number;
  balanceValue: number;
  fail: boolean;
  delayMs: number;
  staleNative?: number;
  staleTokens?: Array<any>;
};

const TIMBA = "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump";

const createStubWallet = (
  options: Partial<WalletState> & {
    endpoint?: string;
    beforeBalance?: () => void;
    getAllWalletTokenBalances?: (...args: any[]) => Promise<any>;
    getWalletTokenBalancePage?: (...args: any[]) => Promise<any>;
  } = {},
) => {
  const state: WalletState = {
    balanceCalls: 0,
    balanceValue: options.balanceValue ?? 1000,
    fail: options.fail ?? false,
    delayMs: options.delayMs ?? 0,
    staleNative: options.staleNative,
    staleTokens: options.staleTokens,
  };
  const listeners: Array<(telegramId: bigint | number | string) => void> = [];
  const wallet = {
    connection: { rpcEndpoint: options.endpoint ?? "rpc" },
    getConnection() {
      return this.connection;
    },
    async getBalance() {
      state.balanceCalls++;
      if (options.beforeBalance) {
        options.beforeBalance();
      }
      if (state.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, state.delayMs));
      }
      if (state.fail) {
        throw new Error("rpc fail");
      }
      return state.balanceValue;
    },
    peekCachedNativeBalance: () => state.staleNative,
    getAllWalletTokenBalances: options.getAllWalletTokenBalances ?? (async () => []),
    getWalletTokenBalancePage: options.getWalletTokenBalancePage,
    peekCachedWalletTokenBalances: () => state.staleTokens,
    setCachedNativeBalance: () => {},
    setCachedWalletTokenBalances: () => {},
    clearCachedWalletData: (telegramId: bigint | number | string) => {
      for (const listener of listeners) {
        listener(telegramId);
      }
    },
    onWalletCacheCleared: (listener: (telegramId: bigint | number | string) => void) => {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) {
          listeners.splice(index, 1);
        }
      };
    },
    getKeyPair: () => ({ publicKey: { toBase58: () => "W" } }),
    formatSolBalance: () => "sol",
    formatTokenBalance: () => "tok",
  } as any;

  return { wallet, state };
};

const createModule = (wallet: any, extras: { holdMarks?: any } = {}) =>
  createWalletMenuModule({
    bot: stubBot as any,
    wallet,
    getTokenManager: () => stubTokenManager as any,
    wrapCallbackHandler: (fn: any) => fn,
    rpcRateLimiter: { limiter: stubLimiter as any },
    ...extras,
  });

const ensureBalanceCalled = (state: WalletState, expected: number) =>
  expect(state.balanceCalls).toBe(expected);

describe("wallet menu cache guards", () => {
  test("only the fresh read can refill the cache when a clear and both reads share one millisecond", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(1_730_000_000_000);
    const { wallet } = createStubWallet();
    const module = createModule(wallet);
    const oldResult = Promise.withResolvers<number>();
    const getBalance = mock(async () => 333);
    getBalance.mockReturnValueOnce(oldResult.promise).mockResolvedValueOnce(222);
    wallet.getBalance = getBalance;
    const old = module.getCachedWalletData(1n);
    try {
      wallet.clearCachedWalletData(1n);
      const freshRead = module.getCachedWalletData(1n);
      // A read that joined the old one would wait for it: fail here instead of waiting.
      expect(getBalance).toHaveBeenCalledTimes(2);
      const fresh = await freshRead;
      expect(fresh.nativeSolBalance).toBe(222);
      oldResult.resolve(111);
      expect((await old).nativeSolBalance).toBe(111);
      expect(await module.getCachedWalletData(1n)).toBe(fresh);
      expect(getBalance).toHaveBeenCalledTimes(2);
    } finally {
      oldResult.resolve(111);
      await Promise.allSettled([old]);
      clock.mockRestore();
    }
  });

  test("a superseded fetch cannot drop the newer fetch from the pending cache", async () => {
    const { wallet } = createStubWallet();
    const module = createModule(wallet);
    const firstResult = Promise.withResolvers<number>();
    const freshResult = Promise.withResolvers<number>();
    const getBalance = mock(async () => 333);
    getBalance.mockReturnValueOnce(firstResult.promise).mockReturnValueOnce(freshResult.promise);
    wallet.getBalance = getBalance;
    const first = module.getCachedWalletData(1n);
    wallet.clearCachedWalletData("1");
    const fresh = module.getCachedWalletData(1n);
    firstResult.resolve(100);
    expect((await first).nativeSolBalance).toBe(100);

    const concurrent = module.getCachedWalletData(1n);
    freshResult.resolve(222);
    expect((await fresh).nativeSolBalance).toBe(222);
    expect((await concurrent).nativeSolBalance).toBe(222);
    expect(getBalance).toHaveBeenCalledTimes(2);
  });

  test("zero TTL forces repeated RPC calls", async () => {
    const { wallet, state } = createStubWallet();
    const module = createModule(wallet);
    module.__test_clearWalletSnapshotCache();
    module.__test_setWalletRpcCacheTtlMs(0);

    await module.getCachedWalletData(1n);
    await module.getCachedWalletData(1n);

    ensureBalanceCalled(state, 2);
    module.__test_resetWalletRpcCacheTtlMs();
  });

  test("clearWalletCache causes a fresh RPC", async () => {
    const { wallet, state } = createStubWallet();
    const module = createModule(wallet);
    module.__test_clearWalletSnapshotCache();
    module.__test_resetWalletRpcCacheTtlMs();

    await module.getCachedWalletData(1n);
    await module.clearWalletCache(1n);
    await module.getCachedWalletData(1n);

    ensureBalanceCalled(state, 2);
  });

  test("wallet.clearCachedWalletData invalidates snapshot cache", async () => {
    const { wallet, state } = createStubWallet();
    const module = createModule(wallet);
    module.__test_clearWalletSnapshotCache();
    module.__test_resetWalletRpcCacheTtlMs();

    await module.getCachedWalletData(3n);
    wallet.clearCachedWalletData(3n);
    await module.getCachedWalletData(3n);

    ensureBalanceCalled(state, 2);
  });

  test("RPC failure without fallback leaves cache empty", async () => {
    const { wallet, state } = createStubWallet({ fail: true });
    const module = createModule(wallet);
    module.__test_clearWalletSnapshotCache();

    await expect(module.getCachedWalletData(5n)).rejects.toThrow("rpc fail");
    expect(module.__test_getWalletSnapshotCacheKeys()).toEqual([]);
    ensureBalanceCalled(state, 1);
  });

  test("cache keys include RPC endpoint", async () => {
    const { wallet, state } = createStubWallet({ endpoint: "foo" });
    const module = createModule(wallet);
    module.__test_clearWalletSnapshotCache();

    await module.getCachedWalletData(7n);
    wallet.connection.rpcEndpoint = "bar";
    await module.getCachedWalletData(7n);

    expect(module.__test_getWalletSnapshotCacheKeys()).toEqual(["7:foo", "7:bar"]);
    ensureBalanceCalled(state, 2);
  });

  test("concurrent fetches dedupe via pending map", async () => {
    const { wallet, state } = createStubWallet({ delayMs: 30 });
    const module = createModule(wallet);
    module.__test_clearWalletSnapshotCache();

    const [first, second] = await Promise.all([
      module.getCachedWalletData(9n),
      module.getCachedWalletData(9n),
    ]);

    expect(first).toBe(second);
    expect(module.__test_getPendingWalletFetchCount()).toBe(0);
    ensureBalanceCalled(state, 1);
  });

  test("clearing during in-flight fetch prevents stale snapshot insertion", async () => {
    let moduleRef: ReturnType<typeof createModule> | null = null;
    const { wallet } = createStubWallet({
      delayMs: 100,
      beforeBalance: async () => await moduleRef?.clearWalletCache(11n),
    });
    const module = createModule(wallet);
    moduleRef = module;
    module.__test_clearWalletSnapshotCache();

    const firstFetch = module.getCachedWalletData(11n);

    await firstFetch;
    expect(module.__test_getWalletSnapshotCacheKeys()).toEqual([]);
  });

  test("a stale fallback is cached for the TTL and is not read again", async () => {
    const { wallet, state } = createStubWallet({ fail: true, staleNative: 42 });
    const module = createModule(wallet);
    module.__test_clearWalletSnapshotCache();

    const first = await module.getCachedWalletData(14n);
    const second = await module.getCachedWalletData(14n);

    expect(first).toMatchObject({ solBalance: 42, nativeSolBalance: 42, tokenBalances: [] });
    expect(second).toBe(first);
    expect(module.__test_getWalletSnapshotCacheKeys()).toEqual(["14:rpc"]);
    ensureBalanceCalled(state, 1);
  });

  test("a clear during a failed fetch keeps the stale fallback out of the cache", async () => {
    let moduleRef: ReturnType<typeof createModule> | null = null;
    const { wallet, state } = createStubWallet({
      fail: true,
      staleNative: 42,
      beforeBalance: () => moduleRef?.clearWalletCache(15n),
    });
    const module = createModule(wallet);
    moduleRef = module;
    module.__test_clearWalletSnapshotCache();

    expect(await module.getCachedWalletData(15n)).toMatchObject({ solBalance: 42 });
    expect(module.__test_getWalletSnapshotCacheKeys()).toEqual([]);
    ensureBalanceCalled(state, 1);
  });

  test("TTL expiration triggers new RPC", async () => {
    const { wallet, state } = createStubWallet();
    const module = createModule(wallet);
    module.__test_clearWalletSnapshotCache();
    module.__test_setWalletRpcCacheTtlMs(10);

    await module.getCachedWalletData(13n);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await module.getCachedWalletData(13n);

    ensureBalanceCalled(state, 2);
    module.__test_resetWalletRpcCacheTtlMs();
  });
});

describe("wallet menu hold-mark prune", () => {
  const seedTimbaMark = (store: ReturnType<typeof createMemoryHoldMarkStore>) => {
    applyHoldMarks({
      walletAddress: "W",
      marks: [{ mint: TIMBA, priceUsd: 0.00000551069 }],
      store,
    });
  };

  test("a successful empty token list does not re-anchor a hold mark", async () => {
    const store = createMemoryHoldMarkStore();
    seedTimbaMark(store);
    const { wallet } = createStubWallet();
    const module = createModule(wallet, { holdMarks: store });

    await module.getCachedWalletData(1n);

    expect(store.get("W", TIMBA)).toBeCloseTo(0.00000551069, 12);
  });

  test("an ATA-only list missing a token does not drop that mark", async () => {
    const store = createMemoryHoldMarkStore();
    seedTimbaMark(store);
    const { wallet } = createStubWallet({
      getAllWalletTokenBalances: async (_id, _known, options) => {
        const census: WalletTokenCensus = {
          complete: false,
          heldMints: ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"],
          scannedMints: ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"],
        };
        options?.onCensus?.(census);
        return [];
      },
    });
    const module = createModule(wallet, { holdMarks: store });

    await module.getCachedWalletData(1n);

    expect(store.get("W", TIMBA)).toBeCloseTo(0.00000551069, 12);
  });

  test("a complete empty census drops the mark so the next hold starts fresh", async () => {
    const store = createMemoryHoldMarkStore();
    seedTimbaMark(store);
    const { wallet } = createStubWallet({
      getAllWalletTokenBalances: async (_id, _known, options) => {
        options?.onCensus?.({
          complete: true,
          heldMints: [],
          scannedMints: [TIMBA],
        });
        return [];
      },
    });
    const module = createModule(wallet, { holdMarks: store });

    await module.getCachedWalletData(1n);

    expect(store.get("W", TIMBA)).toBeUndefined();
  });

  test("/start page scan prunes sold marks using the full owner list, not the page slice", async () => {
    const store = createMemoryHoldMarkStore();
    seedTimbaMark(store);
    applyHoldMarks({
      walletAddress: "W",
      marks: [{ mint: "other-mint", priceUsd: 1 }],
      store,
    });
    const { wallet } = createStubWallet({
      getWalletTokenBalancePage: async () => ({
        tokenBalances: [],
        page: 0,
        pageCount: 2,
        heldMints: ["other-mint"],
        complete: true,
      }),
    });
    const module = createModule(wallet, { holdMarks: store });

    await module.getWalletPageData(1n, 0, 8);

    expect(store.get("W", TIMBA)).toBeUndefined();
    expect(store.get("W", "other-mint")).toBe(1);
  });

  test("/start does not prune when the page scan is incomplete", async () => {
    const store = createMemoryHoldMarkStore();
    seedTimbaMark(store);
    const { wallet } = createStubWallet({
      getWalletTokenBalancePage: async () => ({
        tokenBalances: [],
        page: 0,
        pageCount: 1,
        heldMints: [],
        complete: false,
      }),
    });
    const module = createModule(wallet, { holdMarks: store });

    await module.getWalletPageData(1n, 0, 8);

    expect(store.get("W", TIMBA)).toBeCloseTo(0.00000551069, 12);
  });
});

describe("wallet page seeds the action-menu snapshot", () => {
  const token = (mint: string, ticker: string, balance = 5) => ({
    mint,
    ticker,
    balance,
    decimals: 0,
    rawBalance: String(balance),
    lamports: BigInt(balance),
    formattedBalance: String(balance),
    decimalBalance: balance,
    truncated: false,
  });
  const knownTokens = [
    { token_mint: "mint-b", token_ticker: "BBB", decimals: 0 },
    { token_mint: "mint-a", token_ticker: "AAA", decimals: 0 },
  ];
  const createPageModule = (page: any) => {
    let fullFetches = 0;
    const { wallet, state } = createStubWallet({
      getWalletTokenBalancePage: async () => page,
      getAllWalletTokenBalances: async () => {
        fullFetches += 1;
        return [];
      },
    });
    const module = createWalletMenuModule({
      bot: stubBot as any,
      wallet,
      getTokenManager: () => ({ getAllKnownTokensWithMetadata: () => knownTokens }) as any,
      wrapCallbackHandler: (fn: any) => fn,
      rpcRateLimiter: { limiter: stubLimiter as any },
      holdMarks: createMemoryHoldMarkStore(),
    });
    return { module, state, getFullFetches: () => fullFetches };
  };

  test("a single complete page of known tokens is reused by the next action menu", async () => {
    const { module, state, getFullFetches } = createPageModule({
      tokenBalances: [token("mint-b", "BBB"), token("mint-a", "AAA")],
      page: 0,
      pageCount: 1,
      heldMints: ["mint-b", "mint-a"],
      complete: true,
    });

    await module.getWalletPageData(1n, 0, 8);
    const snapshot = await module.getCachedWalletData(1n);

    expect(getFullFetches()).toBe(0);
    expect(state.balanceCalls).toBe(1);
    expect(snapshot.solBalance).toBe(1000);
    expect(snapshot.tokenBalances.map((entry) => entry.ticker)).toEqual(["AAA", "BBB"]);
  });

  test("a page read that starts right after a clear can fill both caches in the same millisecond", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(1_730_000_000_000);
    const { module, state, getFullFetches } = createPageModule({
      tokenBalances: [],
      heldMints: [],
      complete: true,
      page: 0,
      pageCount: 1,
    });
    try {
      await module.clearWalletCache(1n);
      const fresh = await module.getWalletPageData(1n, 0, 8);
      expect(module.peekWalletPageData(1n, 0, 8)?.data).toBe(fresh);
      expect((await module.getCachedWalletData(1n)).nativeSolBalance).toBe(1_000);
      expect(getFullFetches()).toBe(0);
      expect(state.balanceCalls).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  test("a completed page cannot seed a cached wallet snapshot for a different RPC endpoint", async () => {
    const page = { tokenBalances: [], heldMints: [], complete: true, page: 0, pageCount: 1 };
    const reply = Promise.withResolvers<typeof page>();
    const { wallet, state } = createStubWallet({
      endpoint: "rpc-a",
      balanceValue: 111,
      getWalletTokenBalancePage: () => reply.promise,
    });
    const module = createModule(wallet, { holdMarks: createMemoryHoldMarkStore() });
    const previous = module.getWalletPageData(1n, 0, 8);
    wallet.connection.rpcEndpoint = "rpc-b";
    state.balanceValue = 222;
    reply.resolve(page);
    expect((await previous).solBalance).toBe(111);
    expect(module.peekWalletPageData(1n, 0, 8)).toBeUndefined();
    expect((await module.getCachedWalletData(1n)).nativeSolBalance).toBe(222);
    expect(module.__test_getWalletSnapshotCacheKeys().sort()).toEqual(["1:rpc-a", "1:rpc-b"]);
  });

  test("multi-page, incomplete or unknown-token pages still trigger a full fetch", async () => {
    const pages = [
      {
        tokenBalances: [token("mint-a", "AAA")],
        page: 0,
        pageCount: 2,
        heldMints: ["mint-a", "mint-b"],
        complete: true,
      },
      {
        tokenBalances: [token("mint-a", "AAA")],
        page: 0,
        pageCount: 1,
        heldMints: ["mint-a"],
        complete: false,
      },
      {
        tokenBalances: [token("mint-x", "NEW")],
        page: 0,
        pageCount: 1,
        heldMints: ["mint-x"],
        complete: true,
      },
    ];
    for (const page of pages) {
      const { module, getFullFetches } = createPageModule(page);
      await module.getWalletPageData(1n, 0, 8);
      await module.getCachedWalletData(1n);
      expect(getFullFetches()).toBe(1);
    }
  });

  test("a cache clear during the page fetch prevents seeding", async () => {
    const holder: { module?: any } = {};
    const { wallet } = createStubWallet({
      getWalletTokenBalancePage: async () => {
        await holder.module.clearWalletCache(1n);
        return { tokenBalances: [], page: 0, pageCount: 1, heldMints: [], complete: true };
      },
    });
    const module = createModule(wallet, { holdMarks: createMemoryHoldMarkStore() });
    holder.module = module;
    const originalNow = Date.now;
    let tick = originalNow();
    Date.now = () => tick++;
    try {
      await module.getWalletPageData(1n, 0, 8);
    } finally {
      Date.now = originalNow;
    }
    expect(module.__test_getWalletSnapshotCacheKeys()).toEqual([]);
  });
});
