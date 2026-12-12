import { describe, expect, spyOn, test } from "bun:test";
import type { Bot, Context } from "grammy";
import {
  createWalletMenuModule,
  type WalletActionMenuResolution,
} from "../src/handlers/wallet-menu";
import { clearPositionSnapshot, loadTokenPositionsForWallet } from "../src/services/positions";
import { USER_WALLET_RPC_MAX_CALLS, WSOL_MINT } from "../src/utils/constants";
import { RateLimitExceededError, type SlidingWindowRateLimiter } from "../src/utils/rate-limiter";
import type { TokenManager } from "../src/utils/token-manager";
import type {
  KnownTokenDefinition,
  WalletManager,
  WalletTokenBalance,
  WalletTokenBalancePage,
} from "../src/utils/wallet";
import { fake, findItem, type FakeMembers } from "./helpers/fakes";

const KNOWN: KnownTokenDefinition[] = [
  { token_mint: "MintB", token_ticker: "B", decimals: 0 },
  { token_mint: WSOL_MINT, token_ticker: "WSOL", decimals: 9 },
];

const balance = (mint: string, ticker: string, amount: number): WalletTokenBalance => ({
  mint,
  ticker,
  balance: amount,
  decimals: 0,
  rawBalance: String(amount),
  lamports: BigInt(amount),
  formattedBalance: String(amount),
  decimalBalance: amount,
});

const page = (overrides: Partial<WalletTokenBalancePage> = {}): WalletTokenBalancePage => ({
  tokenBalances: [],
  page: 0,
  pageCount: 1,
  heldMints: [],
  complete: true,
  ...overrides,
});

/** A wallet that counts its reads and records the options of each read. */
const makeWallet = (overrides: FakeMembers<WalletManager> = {}) => {
  const listeners: Array<(telegramId: bigint | number | string) => void> = [];
  const reads = { balance: [] as unknown[][], tokens: [] as unknown[][], pages: [] as unknown[][] };
  const seeds = { native: [] as unknown[][], tokens: [] as unknown[][] };
  const wallet = fake<WalletManager>({
    getConnection: () => ({ rpcEndpoint: "rpc" }),
    getBalance: async (...args: unknown[]) => {
      reads.balance.push(args);
      return 1_000;
    },
    getAllWalletTokenBalances: async (...args: unknown[]) => {
      reads.tokens.push(args);
      return [];
    },
    getWalletTokenBalancePage: async (...args: unknown[]) => {
      reads.pages.push(args);
      return page();
    },
    peekCachedNativeBalance: () => undefined,
    peekCachedWalletTokenBalances: () => undefined,
    setCachedNativeBalance: (...args: unknown[]) => {
      seeds.native.push(args);
    },
    setCachedWalletTokenBalances: (...args: unknown[]) => {
      seeds.tokens.push(args);
    },
    clearCachedWalletData: (telegramId: bigint) => {
      for (const listener of listeners) listener(telegramId);
    },
    onWalletCacheCleared: (listener: (telegramId: bigint | number | string) => void) => {
      listeners.push(listener);
      return () => {};
    },
    getKeyPair: async () => ({ publicKey: { toBase58: () => "W" } }),
    formatSolBalance: () => "sol",
    formatTokenBalance: () => "tok",
    ...overrides,
  });
  return { wallet, reads, seeds };
};

type Options = Parameters<typeof createWalletMenuModule>[0];
type Registered = [trigger: unknown, handler: (ctx: Context, next: () => Promise<void>) => unknown];

const makeModule = (wallet: WalletManager, overrides: Partial<Options> = {}) => {
  const registered: Registered[] = [];
  const consumed: unknown[][] = [];
  const wrapped: unknown[] = [];
  const module = createWalletMenuModule({
    bot: fake<Bot>({
      use: () => {},
      callbackQuery: (...args: Registered) => {
        registered.push(args);
      },
    }),
    wallet,
    getTokenManager: () => fake<TokenManager>({ getAllKnownTokensWithMetadata: () => KNOWN }),
    wrapCallbackHandler: (handler, options) => {
      wrapped.push(options);
      return async (ctx, next) => {
        await handler(ctx, next);
      };
    },
    rpcRateLimiter: {
      limiter: fake<SlidingWindowRateLimiter>({
        consume: (...args: unknown[]) => {
          consumed.push(args);
          return { allowed: true, remaining: 1, resetInMs: 0 };
        },
      }),
    },
    ...overrides,
  });
  return { module, registered, consumed, wrapped };
};

describe("the wallet read budget", () => {
  test.each([
    [4, 4],
    [0, 1],
    [undefined, USER_WALLET_RPC_MAX_CALLS],
  ])("a limit of %p spends from a budget of %p reads", async (maxRequests, budget) => {
    const { wallet } = makeWallet();
    const consumed: unknown[][] = [];
    const { module } = makeModule(wallet, {
      rpcRateLimiter: {
        limiter: fake<SlidingWindowRateLimiter>({
          consume: (...args: unknown[]) => {
            consumed.push(args);
            return { allowed: true, remaining: 1, resetInMs: 0 };
          },
        }),
        maxRequests,
      },
    });

    await module.getCachedWalletData(1n);
    await module.getWalletPageData(1n, 0, 8);

    expect(consumed).toEqual([
      [1n, budget],
      [1n, budget],
    ]);
  });

  test("a full wallet read is refused once the budget is spent", async () => {
    const { wallet, reads } = makeWallet();
    const { module } = makeModule(wallet, {
      rpcRateLimiter: {
        limiter: fake<SlidingWindowRateLimiter>({
          consume: () => ({ allowed: false, remaining: 0, resetInMs: 2_100 }),
        }),
      },
    });

    const refusal = await module.getCachedWalletData(1n).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(RateLimitExceededError);
    expect(refusal).toMatchObject({
      message: "⏳ Too many wallet refreshes. Try again in 3s.",
      retryAfterMs: 2_100,
    });
    expect(reads.balance).toEqual([]);
  });
});

describe("the tokens the wallet reads look for", () => {
  test("are the known tokens of the token manager", async () => {
    const { wallet, reads } = makeWallet();
    const { module } = makeModule(wallet);

    expect((await module.getCachedWalletData(1n)).knownTokens).toEqual(KNOWN);
    await module.getWalletPageData(1n, 2, 8);

    expect(reads.tokens.map(([id, known]) => [id, known])).toEqual([[1n, KNOWN]]);
    expect(reads.pages).toEqual([[1n, KNOWN, 2, 8]]);
  });

  test("give the wrapped SOL balance of a full read", async () => {
    const { wallet } = makeWallet({
      getAllWalletTokenBalances: async () => [
        balance("MintB", "B", 5),
        balance(WSOL_MINT, "WSOL", 9),
      ],
    });
    const { module } = makeModule(wallet);

    expect((await module.getCachedWalletData(1n)).wsolBalance).toBe(9);
    expect((await module.getCachedWalletData(2n)).solBalance).toBe(1_000);
  });

  test("a full read without wrapped SOL has a wrapped SOL balance of zero", async () => {
    const { wallet } = makeWallet({
      getAllWalletTokenBalances: async () => [balance("MintB", "B", 5)],
    });
    const { module } = makeModule(wallet);

    expect((await module.getCachedWalletData(1n)).wsolBalance).toBe(0);
  });

  test("are none before the token manager exists", async () => {
    const { wallet, reads } = makeWallet();
    const { module } = makeModule(wallet, { getTokenManager: () => undefined });

    expect((await module.getCachedWalletData(1n)).knownTokens).toEqual([]);
    await module.getWalletPageData(1n, 0, 8);

    expect(reads.tokens.map(([, known]) => known)).toEqual([[]]);
    expect(reads.pages.map(([, known]) => known)).toEqual([[]]);
  });
});

describe("stale balances", () => {
  test("a first read may not fall back to stale data, since there is none", async () => {
    const { wallet, reads } = makeWallet();
    const { module } = makeModule(wallet);

    await module.getCachedWalletData(1n);

    expect(reads.balance).toEqual([[1n, { allowStaleOnError: false }]]);
    expect(reads.tokens.map(([, , options]) => options)).toEqual([
      { allowStaleOnError: false, onCensus: expect.any(Function) },
    ]);
  });

  test("a read with a cached native balance may fall back to it", async () => {
    const { wallet, reads } = makeWallet({ peekCachedNativeBalance: () => 5 });
    const { module } = makeModule(wallet);

    await module.getCachedWalletData(1n);

    expect(reads.balance).toEqual([[1n, { allowStaleOnError: true }]]);
    expect(reads.tokens.map(([, , options]) => options)).toEqual([
      { allowStaleOnError: true, onCensus: expect.any(Function) },
    ]);
  });

  test("a page read may always fall back to the stale native balance", async () => {
    const { wallet, reads } = makeWallet();
    const { module } = makeModule(wallet);

    await module.getWalletPageData(1n, 0, 8);

    expect(reads.balance).toEqual([[1n, { allowStaleOnError: true }]]);
  });

  test("a failed read serves the balances cached during the read, not the older ones", async () => {
    const native = [5, 7];
    const tokens = [
      [balance("MintA", "A", 1)],
      [balance("MintB", "B", 3), balance(WSOL_MINT, "WSOL", 9)],
    ];
    const { wallet } = makeWallet({
      getBalance: async () => {
        throw new Error("rpc down");
      },
      peekCachedNativeBalance: () => native.shift(),
      peekCachedWalletTokenBalances: () => tokens.shift(),
    });
    const { module } = makeModule(wallet);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const snapshot = await module.getCachedWalletData(1n);

      expect(snapshot).toMatchObject({ solBalance: 7, nativeSolBalance: 7, wsolBalance: 9 });
      expect(snapshot.tokenBalances.map((token) => token.mint)).toEqual(["MintB", WSOL_MINT]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("the action menu snapshot that a wallet page seeds", () => {
  const held = [balance(WSOL_MINT, "WSOL", 9), balance("MintB", "B", 5)];
  const seedWith = async (tokenPage: WalletTokenBalancePage) => {
    const { wallet, reads } = makeWallet({ getWalletTokenBalancePage: async () => tokenPage });
    const { module } = makeModule(wallet);
    await module.getWalletPageData(1n, 0, 8);
    const snapshot = await module.getCachedWalletData(1n);
    return { snapshot, fullReads: reads.tokens.length };
  };

  test("holds the page tokens by ticker, with the wrapped SOL balance", async () => {
    const { snapshot, fullReads } = await seedWith(
      page({ tokenBalances: held, heldMints: [WSOL_MINT, "MintB"] }),
    );

    expect(fullReads).toBe(0);
    expect(snapshot.tokenBalances.map((token) => token.ticker)).toEqual(["B", "WSOL"]);
    expect(snapshot).toMatchObject({ solBalance: 1_000, nativeSolBalance: 1_000, wsolBalance: 9 });
  });

  test("has no wrapped SOL when the page has none", async () => {
    const { snapshot, fullReads } = await seedWith(
      page({ tokenBalances: [balance("MintB", "B", 5)], heldMints: ["MintB"] }),
    );

    expect(fullReads).toBe(0);
    expect(snapshot.wsolBalance).toBe(0);
  });

  test("is not seeded by one page of several", async () => {
    const { fullReads } = await seedWith(
      page({ tokenBalances: held, heldMints: [WSOL_MINT, "MintB"], pageCount: 2 }),
    );

    expect(fullReads).toBe(1);
  });

  test("is not seeded by a page that lacks a held token", async () => {
    const { fullReads } = await seedWith(
      page({ tokenBalances: [balance("MintB", "B", 5)], heldMints: [WSOL_MINT, "MintB"] }),
    );

    expect(fullReads).toBe(1);
  });
});

describe("the cache hooks for tests", () => {
  test("a seed stores the native balance and each token with its derived fields", () => {
    const { wallet, seeds } = makeWallet();
    const { module } = makeModule(wallet);

    module.__test_setWalletCache(
      "7",
      {
        solBalance: 9,
        nativeSolBalance: 7,
        tokenBalances: [
          { mint: "MintA", ticker: "A", balance: 5, decimals: 0 },
          {
            mint: "MintB",
            ticker: "B",
            balance: 5,
            decimals: 1,
            formattedBalance: "half",
            decimalBalance: 0.5,
            truncated: true,
          },
        ],
      },
      50,
    );

    expect(seeds.native).toEqual([[7n, 7, 50]]);
    expect(seeds.tokens).toEqual([
      [
        7n,
        [
          {
            mint: "MintA",
            ticker: "A",
            balance: 5,
            decimals: 0,
            rawBalance: "5",
            lamports: 5n,
            formattedBalance: "5",
            decimalBalance: 5,
            truncated: false,
          },
          {
            mint: "MintB",
            ticker: "B",
            balance: 5,
            decimals: 1,
            rawBalance: "5",
            lamports: 5n,
            formattedBalance: "half",
            decimalBalance: 0.5,
            truncated: true,
          },
        ],
        50,
      ],
    ]);
  });

  test("a seed without a native balance uses the SOL balance", () => {
    const { wallet, seeds } = makeWallet();
    const { module } = makeModule(wallet);

    module.__test_setWalletCache(7n, { solBalance: 9, tokenBalances: [] });

    expect(seeds.native).toEqual([[7n, 9, undefined]]);
  });

  test("seeded known tokens replace those of the token manager until the cache is cleared", async () => {
    const { wallet } = makeWallet();
    const { module } = makeModule(wallet);
    const seeded: KnownTokenDefinition[] = [
      { token_mint: "Seeded", token_ticker: "S", decimals: 0 },
    ];
    module.__test_setWalletRpcCacheTtlMs(0);

    module.__test_setWalletCache(1n, { solBalance: 1, tokenBalances: [], knownTokens: seeded });
    expect((await module.getCachedWalletData(1n)).knownTokens).toEqual(seeded);

    module.__test_setWalletCache(1n, { solBalance: 1, tokenBalances: [] });
    expect((await module.getCachedWalletData(1n)).knownTokens).toEqual(seeded);
    expect((await module.getCachedWalletData(2n)).knownTokens).toEqual(KNOWN);

    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await module.clearWalletCache(1n);
    } finally {
      log.mockRestore();
    }
    expect((await module.getCachedWalletData(1n)).knownTokens).toEqual(KNOWN);
  });

  test("the cache lifetime can be set to zero and back to the default", async () => {
    const { wallet, reads } = makeWallet();
    const { module } = makeModule(wallet);

    module.__test_setWalletRpcCacheTtlMs(0);
    await module.getCachedWalletData(1n);
    await module.getCachedWalletData(1n);
    expect(reads.balance).toHaveLength(2);

    module.__test_resetWalletRpcCacheTtlMs();
    await module.getCachedWalletData(1n);
    await module.getCachedWalletData(1n);
    expect(reads.balance).toHaveLength(3);
  });

  test("an emptied snapshot cache makes the next read fetch again", async () => {
    const { wallet, reads } = makeWallet();
    const { module } = makeModule(wallet);
    await module.getCachedWalletData(1n);
    expect(module.__test_getWalletSnapshotCacheKeys()).toEqual(["1:rpc"]);

    module.__test_clearWalletSnapshotCache();

    expect(module.__test_getWalletSnapshotCacheKeys()).toEqual([]);
    await module.getCachedWalletData(1n);
    expect(reads.balance).toHaveLength(2);
  });
});

describe("a wallet cache clear", () => {
  test("drops the cached positions of the wallet of that user", async () => {
    const address = "WalletOfDetailsTest";
    const priceReads: string[][] = [];
    const loader = {
      walletAddress: address,
      getHoldings: async () => [
        { mint: "MintB", ticker: "B", balance: 1, decimals: 0, rawBalance: "1" },
      ],
      getSwaps: () => [
        {
          signature: "buy-1",
          wallet: address,
          input_mint: WSOL_MINT,
          output_mint: "MintB",
          input_ticker: "SOL",
          output_ticker: "B",
          amount_in: "1000000000",
          amount_out: "1",
          referral_applied: false,
          timestamp: 1,
        },
      ],
      fetchPricesUSD: async (mints: string[]) => {
        priceReads.push(mints);
        return { MintB: 1, [WSOL_MINT]: 100 };
      },
    };
    const { wallet } = makeWallet({
      getKeyPair: async () => ({ publicKey: { toBase58: () => address } }),
    });
    const { module } = makeModule(wallet);
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await loadTokenPositionsForWallet(loader);
      await loadTokenPositionsForWallet(loader);
      expect(priceReads).toHaveLength(1);

      await module.clearWalletCache(1n);

      await loadTokenPositionsForWallet(loader);
      expect(priceReads).toHaveLength(2);
      expect(log.mock.calls).toEqual([["🗑️ Cleared wallet cache for user: 1"]]);
    } finally {
      log.mockRestore();
      clearPositionSnapshot(address);
    }
  });
});

describe("the wallet page cache", () => {
  test("keeps a page that was read again and drops the page read least recently", async () => {
    const { wallet } = makeWallet();
    const { module } = makeModule(wallet);

    for (let user = 1; user <= 5_000; user += 1) {
      await module.getWalletPageData(BigInt(user), 0, 8);
    }
    await module.getWalletPageData(1n, 0, 8);
    await module.getWalletPageData(5_001n, 0, 8);

    expect(module.peekWalletPageData(1n, 0, 8)).toBeDefined();
    expect(module.peekWalletPageData(2n, 0, 8)).toBeUndefined();
    expect(module.peekWalletPageData(3n, 0, 8)).toBeDefined();
  });
});

describe("the wallet buttons", () => {
  const routes = (data: string): number => {
    const { wallet } = makeWallet();
    const { module, registered } = makeModule(wallet);
    module.registerWalletMenuHandlers();
    return registered.filter(([trigger]) =>
      trigger instanceof RegExp ? trigger.test(data) : trigger === data,
    ).length;
  };

  test.each([
    ["wallet_page_0", 1],
    ["wallet_page_12", 1],
    ["wallet_page_", 0],
    ["xwallet_page_1", 0],
    ["wallet_page_1x", 0],
    ["wallet_pos_3", 1],
    ["wallet_pos_34", 1],
    ["wallet_pos_r_34", 1],
    ["wallet_pos_", 0],
    ["xwallet_pos_3", 0],
    ["wallet_pos_3x", 0],
    ["wallet_pos_r_r_3", 0],
    ["main_wallet", 1],
    ["wallet_refresh", 1],
    ["wallet_settings", 1],
    ["wallet_positions", 1],
  ])("%s reaches %i handler", (data, handlers) => {
    expect(routes(data)).toBe(handlers);
  });
});

describe("a wallet action menu button", () => {
  const ctxWithCalls = () => {
    const calls: unknown[][] = [];
    const ctx = fake<Context>({
      from: { id: 1 },
      chat: { id: 1, type: "private" },
      reply: async (...args: unknown[]) => {
        calls.push(["reply", ...args]);
        return { message_id: 5, chat: { id: 1 } };
      },
      answerCallbackQuery: async (...args: unknown[]) => {
        calls.push(["answer", ...args]);
        return true;
      },
    });
    return { ctx, calls };
  };
  const menuOptions: WalletActionMenuResolution["menuOptions"] = {
    title: "Send",
    bodyLines: ["Pick a token"],
    quickActions: { type: "token-select", actionPrefix: "send_token" },
  };

  const register = (config: { logLabel?: string; successAck?: string }) => {
    const { wallet } = makeWallet();
    const { module, registered, wrapped } = makeModule(wallet);
    module.registerWalletActionMenuHandler({
      callback: "wallet_send",
      logLabel: config.logLabel,
      errorAck: "❌ Error",
      resolve: async () => ({ menuOptions, successAck: config.successAck }),
    });
    const [, handler] = findItem(registered, ([trigger]) => trigger === "wallet_send");
    return { handler, wrapped };
  };

  test("is logged under its label", () => {
    expect(register({ logLabel: "send menu" }).wrapped).toEqual([
      { action: "send menu", errorAck: "❌ Error" },
    ]);
  });

  test("is logged under its callback when it has no label", () => {
    expect(register({}).wrapped).toEqual([{ action: "wallet_send", errorAck: "❌ Error" }]);
  });

  test("answers the button with the given text", async () => {
    const { ctx, calls } = ctxWithCalls();

    await register({ successAck: "📤 Send" }).handler(ctx, async () => {});

    expect(calls.map(([kind, text]) => [kind, text])).toEqual([
      ["reply", expect.stringContaining("Send")],
      ["answer", "📤 Send"],
    ]);
  });

  test("shows nothing when the button resolves to no menu", async () => {
    const { wallet } = makeWallet();
    const { module, registered } = makeModule(wallet);
    module.registerWalletActionMenuHandler({
      callback: "wallet_send",
      errorAck: "❌ Error",
      resolve: async () => null,
    });
    const [, handler] = findItem(registered, ([trigger]) => trigger === "wallet_send");
    const { ctx, calls } = ctxWithCalls();

    await handler(ctx, async () => {});

    expect(calls).toEqual([]);
  });

  test("leaves the button answer to the caller when it gives no text", async () => {
    const { ctx, calls } = ctxWithCalls();

    await register({}).handler(ctx, async () => {});

    expect(calls.map(([kind]) => kind)).toEqual(["reply"]);
  });
});
