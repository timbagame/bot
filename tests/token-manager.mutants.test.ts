import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import { TokenManager } from "../src/utils/token-manager";
import { TokenDatabase } from "../src/utils/token-database";
import { contractCapabilities } from "../src/utils/contract-idl";
import { TOKEN_MANAGER_KNOWN_CACHE_TTL_MS, WSOL_MINT } from "../src/utils/constants";
import * as priceService from "../src/utils/price-service";
import { __test_clearPriceServiceCache } from "../src/utils/price-service";
import { createWalletStub, resetTokenManagerState } from "./helpers/fixtures";

// Fake but valid base58 mints that are not builtin or registry tokens.
const UNKNOWN_MINT = "FakeTokenMint1111111111111111111111111111111";
const OTHER_MINT = "FakeTokenMint2222222222222222222222222222222";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TIMBA_MINT = "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump";

type FullMetadata = { decimals: number; symbol: string; name: string };
const full = (overrides: Partial<Record<keyof FullMetadata, unknown>> = {}) =>
  ({ decimals: 6, symbol: "DISC", name: "Discovered", ...overrides }) as FullMetadata;
const rpcDown = async (): Promise<never> => {
  throw new Error("rpc down");
};

type WalletOverrides = Parameters<typeof createWalletStub>[0];
const makeManager = (
  walletOverrides: WalletOverrides = {},
  defaultMint = "DEFMINT",
  defaultTicker = "DEF",
): TokenManager =>
  TokenManager.getInstance(createWalletStub(walletOverrides), defaultMint, defaultTicker);

const tokenDb = () => TokenDatabase.getInstance();
const originalOracleTokenPolicy = contractCapabilities.oracleTokenPolicy;

let warn: ReturnType<typeof spyOn>;
let error: ReturnType<typeof spyOn>;
let log: ReturnType<typeof spyOn>;

beforeEach(() => {
  resetTokenManagerState();
  __test_clearPriceServiceCache();
  warn = spyOn(console, "warn").mockImplementation(() => {});
  error = spyOn(console, "error").mockImplementation(() => {});
  log = spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  contractCapabilities.oracleTokenPolicy = originalOracleTokenPolicy;
  vi.restoreAllMocks();
  resetTokenManagerState();
});

// The first argument of each console call that starts with `prefix` (databases log too).
const logLines = (spy: ReturnType<typeof spyOn>, prefix = "["): string[] =>
  spy.mock.calls
    .map((call: unknown[]) => String(call[0]))
    .filter((line: string) => line.startsWith(prefix));

describe("game token allowlist without the oracle token policy (contract 0.2.0)", () => {
  beforeEach(() => {
    contractCapabilities.oracleTokenPolicy = false;
  });

  test("rejects an unlisted chat token for games, by default, and allows it for tips", async () => {
    const tm = makeManager();
    tm.setChatDefaultToken(1, UNKNOWN_MINT, "unk", "admin");

    const unsupported = {
      success: false as const,
      error: "unsupported_token" as const,
      unknownToken: "UNK",
    };
    expect(await tm.resolveGameTokenContext(1)).toEqual(unsupported);
    expect(await tm.resolveGameTokenContext(1, undefined, "game")).toEqual(unsupported);
    expect(await tm.parseAmount(["1"], 0, 1)).toEqual(unsupported);
    expect(await tm.resolveGameTokenContext(1, undefined, "tip")).toMatchObject({
      success: true,
      tokenMint: UNKNOWN_MINT,
      tokenTicker: "UNK",
      isSol: false,
    });
  });

  test("allows registry tokens, wrapped SOL and the default token for games", async () => {
    const tm = makeManager();

    expect(await tm.resolveGameTokenContext()).toMatchObject({
      success: true,
      tokenMint: "DEFMINT",
    });

    tm.setChatDefaultToken(1, USDC_MINT, "usdc", "admin");
    expect(await tm.resolveGameTokenContext(1)).toMatchObject({
      success: true,
      tokenMint: USDC_MINT,
      tokenTicker: "USDC",
      decimals: 6,
    });

    tm.setChatDefaultToken(2, WSOL_MINT, "wsol", "admin");
    expect(await tm.resolveGameTokenContext(2)).toMatchObject({
      success: true,
      tokenMint: WSOL_MINT,
      tokenTicker: "WSOL",
      isSol: false,
    });

    expect(await tm.resolveGameTokenContext(undefined, "sol", "game")).toMatchObject({
      success: true,
      tokenMint: WSOL_MINT,
      tokenTicker: "SOL",
      decimals: 9,
      isSol: false,
      requestedNativeSol: true,
    });
  });

  test("compares a padded chat mint and a padded default mint by their trimmed value", async () => {
    const tm = makeManager({}, "  DEFMINT  ");
    expect(await tm.resolveGameTokenContext()).toMatchObject({
      success: true,
      tokenMint: "  DEFMINT  ",
    });

    tm.setChatDefaultToken(1, `  ${USDC_MINT}  `, "USDC", "admin");
    expect(await tm.resolveGameTokenContext(1)).toMatchObject({
      success: true,
      tokenMint: `  ${USDC_MINT}  `,
      decimals: 6,
    });
  });

  test("rejects a blank mint even when the default mint is blank too", async () => {
    const tm = makeManager({}, "   ");
    expect(await tm.resolveGameTokenContext()).toEqual({
      success: false,
      error: "unsupported_token",
      unknownToken: "DISC",
    });
  });

  test("allows a native SOL chat default whatever its mint", async () => {
    const tm = makeManager();
    tm.setChatDefaultToken(1, "SOL", "SOL", "admin");

    expect(await tm.resolveGameTokenContext(1)).toEqual({
      success: true,
      tokenMint: "SOL",
      tokenTicker: "SOL",
      decimals: 9,
      isSol: true,
      tokenWasSpecified: false,
      requestedNativeSol: false,
    });
  });
});

describe("resolveGameTokenContext", () => {
  test.each(["7", "12", "1.25"])(
    "keeps the chat token when the explicit token %s is a number",
    async (numeric) => {
      const tm = makeManager();
      expect(await tm.resolveGameTokenContext(undefined, numeric)).toEqual({
        success: true,
        tokenMint: "DEFMINT",
        tokenTicker: "DISC",
        decimals: 6,
        isSol: false,
        tokenWasSpecified: false,
        requestedNativeSol: false,
      });
    },
  );

  test("treats a chat default with the SOL ticker as native SOL", async () => {
    const tm = makeManager();
    tm.setChatDefaultToken(1, WSOL_MINT, " sol ", "admin");

    expect(await tm.resolveGameTokenContext(1, undefined, "tip")).toEqual({
      success: true,
      tokenMint: "SOL",
      tokenTicker: "SOL",
      decimals: 9,
      isSol: true,
      tokenWasSpecified: false,
      requestedNativeSol: false,
    });
  });

  test("an explicit sol is native SOL for a tip and wrapped SOL for a game", async () => {
    const tm = makeManager();

    expect(await tm.resolveGameTokenContext(undefined, "sol", "tip")).toEqual({
      success: true,
      tokenMint: "SOL",
      tokenTicker: "SOL",
      decimals: 9,
      isSol: true,
      tokenWasSpecified: true,
      requestedNativeSol: true,
    });
    expect(await tm.resolveGameTokenContext(undefined, "sol", "game")).toEqual({
      success: true,
      tokenMint: WSOL_MINT,
      tokenTicker: "SOL",
      decimals: 9,
      isSol: false,
      tokenWasSpecified: true,
      requestedNativeSol: true,
    });
  });
});

describe("parseAmount", () => {
  const priceLookup = { price: 1, identifier: "DISC", resolvedAt: 1_000 };

  test("rejects a marker-only USD amount before it looks up the token", async () => {
    const tm = makeManager();
    const resolveSwap = spyOn(tm, "resolveSwapToken");

    for (const amount of ["$", " $ ", "$$", "$ $"]) {
      expect(await tm.parseAmount([amount, "NOPE"], 0)).toEqual({
        success: false,
        error: "invalid_amount",
      });
    }
    expect(resolveSwap).not.toHaveBeenCalled();
  });

  test("reads a USD amount with spaces around the marker", async () => {
    const tm = makeManager();
    spyOn(priceService, "getUsdPrice").mockResolvedValue(priceLookup);

    expect(await tm.parseAmount([" $2 "], 0)).toMatchObject({
      success: true,
      data: { amount: 2_000_000, formattedAmount: "2 DISC", priceLookup },
    });
  });

  test("strips only one leading and one trailing USD marker", async () => {
    const tm = makeManager();
    spyOn(priceService, "getUsdPrice").mockResolvedValue(priceLookup);

    expect(await tm.parseAmount(["$5$"], 0)).toMatchObject({
      success: true,
      data: { amount: 5_000_000 },
    });
    for (const amount of ["5$$", "$5$5", "$$5"]) {
      expect(await tm.parseAmount([amount], 0)).toEqual({
        success: false,
        error: "invalid_amount",
      });
    }
  });

  test("uses the chat token when the token argument is missing or blank", async () => {
    const tm = makeManager();
    const expected = {
      success: true as const,
      data: {
        amount: 1_500_000,
        isSol: false,
        formattedAmount: "1.5 DISC",
        tokenMint: "DEFMINT",
        tokenTicker: "DISC",
        decimals: 6,
        tokenWasSpecified: false,
        requestedNativeSol: false,
      },
    };

    expect(await tm.parseAmount(["1.5"], 0)).toEqual(expected);
    expect(await tm.parseAmount(["1.5", "   "], 0)).toEqual(expected);
  });

  test("reads a token mint that starts with a digit as a token, not as a number", async () => {
    const tm = makeManager();
    const digitMint = "9FakeTokenMintAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

    expect(await tm.parseAmount(["2", digitMint], 0, undefined, "tip")).toMatchObject({
      success: true,
      data: { amount: 2_000_000, tokenMint: digitMint, tokenWasSpecified: true },
    });
  });

  test("formats a native SOL amount with nine decimals and the SOL ticker", async () => {
    const tm = makeManager();

    expect(await tm.parseAmount(["1.5", "sol"], 0, undefined, "tip")).toEqual({
      success: true,
      data: {
        amount: 1_500_000_000,
        isSol: true,
        formattedAmount: "1.5 SOL",
        tokenMint: "SOL",
        tokenTicker: "SOL",
        decimals: 9,
        tokenWasSpecified: true,
        requestedNativeSol: true,
      },
    });
  });
});

describe("token metadata resolution", () => {
  test("rejects non-number decimals from full metadata and falls back to the mint decimals", async () => {
    const tm = makeManager({
      getFullTokenMetadata: async () => full({ decimals: 6n }),
      getTokenMetadata: async () => ({ decimals: 7 }),
    });

    expect(await tm.autoDiscoverTokenInfo(UNKNOWN_MINT)).toEqual({ ticker: "DISC", decimals: 7 });
  });

  test("keeps a builtin ticker and decimals without reading full metadata", async () => {
    const getFull = vi.fn(async (_mint: string) => full({ symbol: "OTHER", decimals: 9 }));
    const tm = makeManager({ getFullTokenMetadata: getFull });

    expect(await tm.autoDiscoverTokenInfo(USDC_MINT)).toEqual({ ticker: "USDC", decimals: 6 });
    expect(getFull).not.toHaveBeenCalled();
  });

  test("a registry ticker hint is replaced by the on-chain symbol, but builtin decimals stay", async () => {
    const tm = makeManager({
      getFullTokenMetadata: async () => full({ symbol: "usdc.e", decimals: 9 }),
    });

    expect(await tm.resolveSwapToken(USDC_MINT)).toEqual({
      token_mint: USDC_MINT,
      token_ticker: "USDC.E",
      decimals: 6,
      added_at: expect.any(Number),
      newlyDiscovered: true,
      isNativeSol: false,
    });
    expect(tm.getKnownTokenByMint(USDC_MINT)).toMatchObject({
      token_ticker: "USDC.E",
      decimals: 6,
    });
  });

  test("does not persist a registry token when persistDiscovered is false", async () => {
    const tm = makeManager();

    expect(await tm.resolveSwapToken(TIMBA_MINT, { persistDiscovered: false })).toMatchObject({
      token_mint: TIMBA_MINT,
      token_ticker: "DISC",
      newlyDiscovered: true,
    });
    expect(tm.getKnownTokenByMint(TIMBA_MINT)).toBeNull();
  });

  test("keeps the default ticker hint when full metadata is unavailable", async () => {
    const tm = makeManager({ getFullTokenMetadata: rpcDown }, "DEFMINT", "def");

    expect(await tm.resolveTokenForChat()).toEqual({
      tokenMint: "DEFMINT",
      tokenTicker: "DEF",
      decimals: 6,
    });
  });

  test("never renames native SOL from metadata", async () => {
    const tm = makeManager(
      { getFullTokenMetadata: async () => full({ symbol: "WRAPPED", decimals: 9 }) },
      WSOL_MINT,
      "sol",
    );

    expect(await tm.resolveTokenForChat()).toEqual({
      tokenMint: WSOL_MINT,
      tokenTicker: "SOL",
      decimals: 9,
    });
  });

  test("logs a failed mint decimals lookup", async () => {
    const tm = makeManager({ getFullTokenMetadata: rpcDown, getTokenMetadata: rpcDown });

    expect(await tm.autoDiscoverTokenInfo(UNKNOWN_MINT)).toBeNull();
    expect(logLines(error)).toContain(
      `[TokenManager] Failed to fetch token metadata for ${UNKNOWN_MINT}:`,
    );
  });

  test("stops at the first resolver set that gives both a ticker and decimals", async () => {
    const getFull = vi.fn(async (_mint: string) => full());
    const tm = makeManager({ getFullTokenMetadata: getFull });
    const late = vi.fn(async () => ({ symbol: "late", decimals: 2 }));

    const result = await tm.registerTokenIfNeeded({
      mint: OTHER_MINT,
      metadataResolvers: [
        async () => null,
        async () => ({ symbol: "one" }),
        async () => ({ decimals: 5 }),
        late,
      ],
    });

    expect(result).toMatchObject({ status: "registered", resolvedTicker: "ONE" });
    expect(tm.getKnownTokenByMint(OTHER_MINT)).toMatchObject({ token_ticker: "ONE", decimals: 5 });
    expect(late).not.toHaveBeenCalled();
    expect(getFull).not.toHaveBeenCalled();
    // A resolver that has no data is not a failure.
    expect(warn).not.toHaveBeenCalled();
  });

  test("reads full metadata for the ticker when resolvers give only decimals", async () => {
    const tm = makeManager({
      getFullTokenMetadata: async () => full({ symbol: "fullsym", decimals: 9 }),
    });

    const result = await tm.registerTokenIfNeeded({
      mint: OTHER_MINT,
      metadataResolvers: [async () => ({ decimals: 5 })],
    });

    expect(result).toMatchObject({ status: "registered", resolvedTicker: "FULLSYM" });
    expect(tm.getKnownTokenByMint(OTHER_MINT)).toMatchObject({
      token_ticker: "FULLSYM",
      decimals: 5,
    });
    expect(logLines(log, "[TokenManager]")).toEqual([
      `[TokenManager] Auto-registering token FULLSYM (${OTHER_MINT})`,
      `[TokenManager] Registered token FULLSYM (${OTHER_MINT})`,
    ]);
  });
});

describe("registerTokenIfNeeded", () => {
  test("registers the WSOL mint as WSOL, not as native SOL", async () => {
    const tm = makeManager();

    expect(await tm.registerTokenIfNeeded({ mint: WSOL_MINT, tickerHint: "sol" })).toMatchObject({
      status: "registered",
      resolvedTicker: "WSOL",
    });
    expect(tm.getKnownTokenByMint(WSOL_MINT)).toMatchObject({ token_ticker: "WSOL", decimals: 9 });
  });

  test("fails without a ticker when there is no hint and no metadata", async () => {
    const tm = makeManager({ getFullTokenMetadata: rpcDown, getTokenMetadata: rpcDown });

    const result = await tm.registerTokenIfNeeded({ mint: UNKNOWN_MINT });
    expect(result.status).toBe("failed");
    expect(result.resolvedTicker).toBeUndefined();
  });

  test("reports a registration without a token when the row is not stored", async () => {
    const tm = makeManager();
    spyOn(tm, "addToken").mockResolvedValue(true);

    expect(await tm.registerTokenIfNeeded({ mint: UNKNOWN_MINT, source: "Test" })).toEqual({
      status: "registered",
      token: null,
      resolvedTicker: "DISC",
    });
    expect(logLines(log, "[Test]")).toEqual([
      `[Test] Auto-registering token DISC (${UNKNOWN_MINT})`,
    ]);
  });
});

describe("known token cache", () => {
  test("addToken refreshes the cache when it replaces a token", async () => {
    const tm = makeManager();
    await tm.addToken(UNKNOWN_MINT, "one", 6);
    expect(tm.getAllKnownTokensWithMetadata()).toMatchObject([{ token_ticker: "ONE" }]);

    await tm.addToken(UNKNOWN_MINT, "two", 6);
    expect(tm.getAllKnownTokensWithMetadata()).toMatchObject([{ token_ticker: "TWO" }]);
  });

  test("removeToken refreshes the cache even when another writer keeps the count", async () => {
    const tm = makeManager();
    await tm.addToken(UNKNOWN_MINT, "one", 6);
    expect(tm.getAllKnownTokensWithMetadata()).toMatchObject([{ token_mint: UNKNOWN_MINT }]);

    tm.removeToken(UNKNOWN_MINT);
    tokenDb().addKnownToken(OTHER_MINT, "OTHER", 6);
    expect(tm.getAllKnownTokensWithMetadata()).toMatchObject([{ token_mint: OTHER_MINT }]);
  });

  test.each([
    ["a registry token", TIMBA_MINT],
    ["an auto-discovered token", UNKNOWN_MINT],
  ])("persisting %s refreshes the cache", async (_label, mint) => {
    const tm = makeManager();
    tokenDb().addKnownToken(OTHER_MINT, "OTHER", 6);
    expect(tm.getAllKnownTokensWithMetadata()).toMatchObject([{ token_mint: OTHER_MINT }]);

    tokenDb().removeKnownToken(OTHER_MINT);
    expect(await tm.resolveSwapToken(mint)).toMatchObject({ token_mint: mint });
    expect(tm.getAllKnownTokensWithMetadata()).toEqual([
      { token_mint: mint, token_ticker: "DISC", decimals: 6, token_program_id: null },
    ]);
  });

  test("serves the cache until its expiry time and reloads at that time", async () => {
    const now = spyOn(Date, "now").mockReturnValue(1_000);
    const tm = makeManager();
    tokenDb().addKnownToken(UNKNOWN_MINT, "ONE", 6);
    expect(tm.getAllKnownTokensWithMetadata()).toMatchObject([{ token_ticker: "ONE" }]);

    tokenDb().addKnownToken(UNKNOWN_MINT, "TWO", 6);
    now.mockReturnValue(1_000 + TOKEN_MANAGER_KNOWN_CACHE_TTL_MS - 1);
    expect(tm.getAllKnownTokensWithMetadata()).toMatchObject([{ token_ticker: "ONE" }]);

    now.mockReturnValue(1_000 + TOKEN_MANAGER_KNOWN_CACHE_TTL_MS);
    expect(tm.getAllKnownTokensWithMetadata()).toMatchObject([{ token_ticker: "TWO" }]);
  });

  test("includes the stored token program id", async () => {
    const tm = makeManager();
    tokenDb().addKnownToken(UNKNOWN_MINT, "ONE", 6);
    tokenDb().addKnownToken(OTHER_MINT, "TWO", 6);
    tokenDb().setTokenProgramId(UNKNOWN_MINT, "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

    expect(tm.getAllKnownTokensWithMetadata()).toEqual([
      {
        token_mint: UNKNOWN_MINT,
        token_ticker: "ONE",
        decimals: 6,
        token_program_id: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
      },
      { token_mint: OTHER_MINT, token_ticker: "TWO", decimals: 6, token_program_id: null },
    ]);
  });
});

describe("getSupportedGameTokens", () => {
  test("lists a registry default token once, first", () => {
    const tm = makeManager({}, USDC_MINT, "USDC");
    const tokens = tm.getSupportedGameTokens();

    expect(tokens[0]).toEqual({ mint: USDC_MINT, ticker: "USDC" });
    expect(tokens.filter((token) => token.mint === USDC_MINT)).toHaveLength(1);
    expect(tokens.map((token) => token.mint)).toContain(WSOL_MINT);
  });
});

describe("resolveMintForTicker", () => {
  test("matches the default ticker after trimming both sides", async () => {
    expect(await makeManager().resolveMintForTicker(" def ")).toBe("DEFMINT");
    resetTokenManagerState();
    expect(await makeManager({}, "DEFMINT", " DEF ").resolveMintForTicker("def")).toBe("DEFMINT");
  });

  test("returns undefined for an unknown ticker", async () => {
    expect(await makeManager().resolveMintForTicker("NOPE")).toBeUndefined();
  });

  test("never matches blank input, even with a blank default ticker", async () => {
    const tm = makeManager({}, "DEFMINT", "   ");
    expect(await tm.resolveMintForTicker("")).toBeUndefined();
    expect(await tm.resolveMintForTicker("  ")).toBeUndefined();
  });
});

describe("resolveSwapToken", () => {
  test("finds a known ticker from padded or accented input", async () => {
    const tm = makeManager();
    await tm.addToken(UNKNOWN_MINT, "known", 6);
    await tm.addToken(OTHER_MINT, "café", 6);

    expect(await tm.resolveSwapToken(" known ")).toMatchObject({ token_mint: UNKNOWN_MINT });
    expect(await tm.resolveSwapToken("café")).toMatchObject({
      token_mint: OTHER_MINT,
      token_ticker: "CAFÉ",
    });
  });

  test("blank input matches no token, even one stored with an empty ticker", async () => {
    const tm = makeManager();
    await tm.addToken(UNKNOWN_MINT, "", 6);

    expect(await tm.resolveSwapToken("   ")).toBeNull();
  });

  test("finds a stored token by a key that is not a mint address", async () => {
    const tm = makeManager();
    await tm.addToken("not-a-mint", "KEY", 6);

    expect(await tm.resolveSwapToken("not-a-mint")).toMatchObject({ token_ticker: "KEY" });
    expect(await tm.resolveSwapToken("also-not-a-mint")).toBeNull();
  });

  test("resolves the manager's default token as a registry token with its ticker", async () => {
    const tm = makeManager({ getFullTokenMetadata: rpcDown }, OTHER_MINT, "oth");

    expect(await tm.resolveSwapToken(OTHER_MINT)).toEqual({
      token_mint: OTHER_MINT,
      token_ticker: "OTH",
      decimals: 6,
      added_at: expect.any(Number),
      newlyDiscovered: true,
      isNativeSol: false,
    });
  });

  type Failure = { reason: "invalid_decimals"; mint: string };
  const timbaFailure: Failure = { reason: "invalid_decimals", mint: TIMBA_MINT };

  test("keeps this lookup's decimals failure when another lookup runs at the same time", async () => {
    let reachedDecimals: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
      reachedDecimals = resolve;
    });
    let failDecimals: (reason: Error) => void = () => {};
    const tm = makeManager({
      getFullTokenMetadata: async (mint: string) =>
        mint === TIMBA_MINT ? full({ decimals: 99, symbol: "TIMBA" }) : full({ symbol: "USDC" }),
      getTokenMetadata: (mint: string) =>
        mint === TIMBA_MINT
          ? new Promise<never>((_resolve, reject) => {
              failDecimals = reject;
              reachedDecimals();
            })
          : Promise.resolve({ decimals: 6 }),
    });
    const sink: { value: Failure | null } = { value: null };

    const first = tm.resolveSwapToken(TIMBA_MINT, {
      allowAutoDiscover: false,
      metadataFailureSink: sink,
    });
    await reached;
    // This lookup succeeds while the first one waits.
    expect(await tm.resolveSwapToken(USDC_MINT)).toMatchObject({ token_mint: USDC_MINT });
    failDecimals(new Error("rpc down"));

    expect(await first).toBeNull();
    expect(sink.value).toEqual(timbaFailure);
  });

  // Holds the TIMBA lookups at full metadata until `release`, so a second lookup can run in
  // between. TIMBA has no valid metadata anywhere; every other mint has 99 decimals.
  const overlappingLookups = () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reachedGate: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
      reachedGate = resolve;
    });
    const tm = makeManager({
      getFullTokenMetadata: async (mint: string) => {
        if (mint !== TIMBA_MINT) {
          return full({ decimals: 99, symbol: "BAD" });
        }
        reachedGate();
        await gate;
        throw new Error("rpc down");
      },
      getTokenMetadata: async (mint: string) => {
        if (mint === TIMBA_MINT) {
          throw new Error("rpc down");
        }
        return { decimals: 99 };
      },
    });
    return { tm, reached, release };
  };

  test("an overlapping lookup's decimals failure does not change this lookup's error", async () => {
    const { tm, reached, release } = overlappingLookups();
    const unknown = {
      success: false as const,
      error: "unknown_token" as const,
      unknownToken: TIMBA_MINT.toUpperCase(),
    };

    const first = tm.parseAmount(["1", TIMBA_MINT], 0, undefined, "tip");
    await reached;
    expect(await tm.parseAmount(["1", OTHER_MINT], 0, undefined, "tip")).toEqual({
      success: false,
      error: "unsupported_token",
      unknownToken: OTHER_MINT.toUpperCase(),
    });
    release();

    expect(await first).toEqual(unknown);
    // The same lookup alone gives the same error.
    expect(await tm.parseAmount(["1", TIMBA_MINT], 0, undefined, "tip")).toEqual(unknown);
  });

  test("an overlapping lookup's failure does not replace the failure in the caller's sink", async () => {
    const { tm, reached, release } = overlappingLookups();
    const earlier: Failure = { reason: "invalid_decimals", mint: USDC_MINT };
    const sink: { value: Failure | null } = { value: earlier };

    const first = tm.resolveSwapToken(TIMBA_MINT, { metadataFailureSink: sink });
    await reached;
    const otherSink: { value: Failure | null } = { value: null };
    expect(await tm.resolveSwapToken(OTHER_MINT, { metadataFailureSink: otherSink })).toBeNull();
    expect(otherSink.value).toEqual({ reason: "invalid_decimals", mint: OTHER_MINT });
    release();

    expect(await first).toBeNull();
    expect(sink.value).toBe(earlier);
  });

  test("leaves the caller's sink empty when auto-discovery fails without a decimals failure", async () => {
    const tm = makeManager({ getFullTokenMetadata: rpcDown, getTokenMetadata: rpcDown });
    const sink: { value: Failure | null } = { value: null };

    expect(await tm.resolveSwapToken(UNKNOWN_MINT, { metadataFailureSink: sink })).toBeNull();
    expect(sink.value).toBeNull();
  });

  test("autoDiscoverTokenInfo clears an old failure from the caller's sink", async () => {
    const tm = makeManager({ getFullTokenMetadata: rpcDown, getTokenMetadata: rpcDown });
    const sink: { value: Failure | null } = {
      value: { reason: "invalid_decimals", mint: OTHER_MINT },
    };

    expect(await tm.autoDiscoverTokenInfo(UNKNOWN_MINT, { metadataFailureSink: sink })).toBeNull();
    // The sink reports only this lookup, which had no decimals failure.
    expect(sink.value).toBeNull();
  });

  test("clears the caller's sink when a later source gives valid decimals", async () => {
    const tm = makeManager({
      getFullTokenMetadata: async () => full({ decimals: 99, symbol: "TIMBA" }),
      getTokenMetadata: async () => ({ decimals: 6 }),
    });
    const sink: { value: Failure | null } = { value: null };

    expect(await tm.resolveSwapToken(TIMBA_MINT, { metadataFailureSink: sink })).toMatchObject({
      token_mint: TIMBA_MINT,
      token_ticker: "TIMBA",
      decimals: 6,
    });
    expect(sink.value).toBeNull();
  });

  test("keeps a failure already in the caller's sink after a registry lookup adds none", async () => {
    const tm = makeManager({ getFullTokenMetadata: rpcDown, getTokenMetadata: rpcDown });
    const earlier: Failure = { reason: "invalid_decimals", mint: OTHER_MINT };
    const sink: { value: Failure | null } = { value: earlier };

    expect(
      await tm.resolveSwapToken(TIMBA_MINT, {
        allowAutoDiscover: false,
        metadataFailureSink: sink,
      }),
    ).toBeNull();
    expect(sink.value).toBe(earlier);
  });

  test("keeps the sink's earlier failure over a new one from auto-discovery", async () => {
    let fullCalls = 0;
    const tm = makeManager({
      getFullTokenMetadata: async () => {
        fullCalls += 1;
        if (fullCalls === 1) {
          throw new Error("rpc down");
        }
        return full({ decimals: 99, symbol: "TIMBA" });
      },
      getTokenMetadata: rpcDown,
    });
    const earlier: Failure = { reason: "invalid_decimals", mint: OTHER_MINT };
    const sink: { value: Failure | null } = { value: earlier };

    expect(await tm.resolveSwapToken(TIMBA_MINT, { metadataFailureSink: sink })).toBeNull();
    // The registry lookup and auto-discovery each read full metadata once.
    expect(fullCalls).toBe(2);
    expect(sink.value).toBe(earlier);
  });

  test("keeps a failure already in the caller's sink when the lookup adds none", async () => {
    const tm = makeManager();
    const earlier = { reason: "invalid_decimals" as const, mint: OTHER_MINT };
    const sink = { value: earlier };

    expect(
      await tm.resolveSwapToken(UNKNOWN_MINT, {
        allowAutoDiscover: false,
        metadataFailureSink: sink,
      }),
    ).toBeNull();
    expect(sink.value).toBe(earlier);
  });
});
