import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { type Connection, PublicKey } from "#solana";
import { getAssociatedTokenAddress, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "#token";
import { type KnownTokenDefinition, WalletManager } from "../src/utils/wallet";
import type { TokenDatabase } from "../src/utils/token-database";
import { TokenManager } from "../src/utils/token-manager";
import { fake } from "./helpers/fakes";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const TELEGRAM_ID = 7n;
const SPL = TOKEN_PROGRAM_ID.toBase58();
const TOKEN_2022 = TOKEN_2022_PROGRAM_ID.toBase58();

const keyFromSeed = (seed: number) => {
  const bytes = new Uint8Array(32);
  bytes[0] = seed;
  bytes[31] = seed;
  return new PublicKey(bytes);
};
const mintFromSeed = (seed: number) => keyFromSeed(seed).toBase58();

const offCurveKey = () => {
  for (let seed = 1; seed < 255; seed += 1) {
    const candidate = new PublicKey(new Uint8Array(32).fill(seed));
    if (!PublicKey.isOnCurve(candidate.toBytes())) return candidate;
  }
  throw new Error("No off-curve key found");
};

const parsedAccount = (mint: string, amount: unknown, decimals: unknown = 6) => ({
  account: { data: { parsed: { info: { mint, tokenAmount: { amount, decimals } } } } },
});

const noTokenDb = fake<TokenDatabase>({ setTokenProgramId: () => {} });

const walletWith = (rpc: Record<string, unknown>, timeNow?: () => number) =>
  WalletManager.createForTest(MNEMONIC, {
    connection: fake<Connection>(rpc),
    tokenDb: noTokenDb,
    ...(timeNow ? { timeNow } : {}),
  });

/** Discovery RPC that returns `spl` for the SPL program and `token2022` for Token-2022. */
const discoveryRpc = (spl: unknown, token2022: unknown) => ({
  getParsedTokenAccountsByOwner: async (_owner: PublicKey, filter: { programId: PublicKey }) => ({
    value: filter.programId.equals(TOKEN_PROGRAM_ID) ? spl : token2022,
  }),
});

const lines = (spy: ReturnType<typeof spyOn>): string[] =>
  spy.mock.calls.map((call: unknown[]) => call.map(String).join(" "));

let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

describe("token discovery cooldown", () => {
  const LAST_DISCOVERY = 1_000_000;

  const discoverAt = async (now: number) => {
    let reads = 0;
    const wallet = walletWith(
      {
        getParsedTokenAccountsByOwner: async () => {
          reads += 1;
          return { value: [] };
        },
      },
      () => now,
    );
    wallet["lastTokenDiscoveryByUser"].set(TELEGRAM_ID.toString(), LAST_DISCOVERY);
    const result = await wallet["discoverAdditionalTokenAccounts"](
      PublicKey.default,
      TELEGRAM_ID,
      1,
      new Set(),
    );
    return { result, reads };
  };

  test("skips discovery one millisecond before the cooldown ends", async () => {
    const { result, reads } = await discoverAt(LAST_DISCOVERY + 119_999);

    expect(result.ran).toBe(false);
    expect(reads).toBe(0);
    expect(lines(logSpy)).toEqual(["⏭️ Skipping token discovery (cooldown 120000ms active)"]);
  });

  test("runs discovery when the cooldown ends", async () => {
    const { result, reads } = await discoverAt(LAST_DISCOVERY + 120_000);

    expect(result.ran).toBe(true);
    expect(reads).toBe(2);
  });
});

describe("token discovery results", () => {
  const discover = (wallet: WalletManager, seen = new Set<string>()) =>
    wallet["discoverAdditionalTokenAccounts"](PublicKey.default, TELEGRAM_ID, 0, seen);

  test("logs the SPL, Token-2022 and total account counts and keeps Token-2022 accounts", async () => {
    const [spl, first2022, second2022] = [1, 2, 3].map(mintFromSeed);
    if (!spl || !first2022 || !second2022) throw new Error("mints");
    const wallet = walletWith(
      discoveryRpc(
        [parsedAccount(spl, "1")],
        [parsedAccount(first2022, "2"), parsedAccount(second2022, "3")],
      ),
    );

    const result = await discover(wallet);

    expect(result.accounts.map((account) => account.mint)).toEqual([spl, first2022, second2022]);
    expect(lines(logSpy)).toEqual([
      "📡 Token discovery fetched 1 SPL and 2 Token-2022 accounts (3 total)",
    ]);
  });

  test("treats a missing account list as empty", async () => {
    const wallet = walletWith(discoveryRpc(undefined, undefined));

    const result = await discover(wallet);

    expect(result).toEqual({ accounts: [], metadataPrefetchMints: new Set(), ran: true });
    expect(lines(logSpy)).toEqual([
      "📡 Token discovery fetched 0 SPL and 0 Token-2022 accounts (0 total)",
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("keeps an account whose pubkey cannot be read", async () => {
    const mint = mintFromSeed(4);
    const wallet = walletWith(discoveryRpc([{ ...parsedAccount(mint, "1"), pubkey: {} }], []));
    const seen = new Set<string>();

    const result = await discover(wallet, seen);

    expect(result.accounts.map((account) => account.mint)).toEqual([mint]);
    expect(seen.size).toBe(0);
  });

  test("skips malformed amounts and decimals and prefetches only funded mints", async () => {
    const [noAmount, numeric, negative, zeroDecimals, tooPrecise, maxPrecision, badAmount, empty] =
      [10, 11, 12, 13, 14, 15, 16, 17].map(mintFromSeed);
    if (
      !noAmount ||
      !numeric ||
      !negative ||
      !zeroDecimals ||
      !tooPrecise ||
      !maxPrecision ||
      !badAmount ||
      !empty
    ) {
      throw new Error("mints");
    }
    const wallet = walletWith(
      discoveryRpc(
        [
          { account: { data: { parsed: { info: { mint: noAmount } } } } },
          parsedAccount(numeric, 5),
          parsedAccount(negative, "1", -1),
          parsedAccount(zeroDecimals, "1", 0),
          parsedAccount(tooPrecise, "1", 256),
          parsedAccount(maxPrecision, "1", 255),
          parsedAccount(badAmount, "abc"),
          parsedAccount(empty, "0"),
        ],
        [],
      ),
    );

    const result = await discover(wallet);

    expect(result.accounts.map((account) => account.mint)).toEqual([
      zeroDecimals,
      maxPrecision,
      empty,
    ]);
    expect(result.metadataPrefetchMints).toEqual(new Set([zeroDecimals, maxPrecision]));
    const malformed = `Skipping malformed token account for user ${TELEGRAM_ID}`;
    expect(lines(warnSpy)).toEqual([malformed, malformed, malformed, malformed]);
    expect(errorSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      `❌ Invalid lamport amount for ${badAmount}: abc`,
    ]);
  });
});

describe("ATA lookups for known tokens", () => {
  const lookupFor = (wallet: WalletManager, owner: PublicKey, tokens: KnownTokenDefinition[]) =>
    wallet["buildAtaLookupForKnownTokens"](
      owner,
      tokens,
      new Map(tokens.map((token) => [token.token_mint, token])),
    );

  test("a Token-2022 hint derives the Token-2022 address and caches the program", async () => {
    const mint = keyFromSeed(20);
    const owner = keyFromSeed(21);
    const wallet = walletWith({});

    const lookup = await lookupFor(wallet, owner, [
      {
        token_mint: mint.toBase58(),
        token_ticker: "T22",
        decimals: 6,
        token_program_id: TOKEN_2022,
      },
    ]);

    const address = await getAssociatedTokenAddress(mint, owner, false, TOKEN_2022_PROGRAM_ID);
    expect([...lookup.keys()]).toEqual([address.toBase58()]);
    expect(wallet["mintProgramCache"].get(mint.toBase58())).toEqual({
      programId: TOKEN_2022_PROGRAM_ID,
      isToken2022: true,
    });
  });

  test("a mint that does not exist gets no lookup and no derivation error", async () => {
    const wallet = walletWith({ getAccountInfo: async () => null });

    const lookup = await lookupFor(wallet, keyFromSeed(22), [
      { token_mint: mintFromSeed(23), token_ticker: "GONE", decimals: 6 },
    ]);

    expect(lookup.size).toBe(0);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("a detected program replaces a stale hint on the shared known-token entry", async () => {
    const mint = mintFromSeed(24);
    const wallet = walletWith({ getAccountInfo: async () => ({ owner: TOKEN_PROGRAM_ID }) });
    const unhinted: KnownTokenDefinition = { token_mint: mint, token_ticker: "DUP", decimals: 6 };
    const hinted: KnownTokenDefinition = { ...unhinted, token_program_id: TOKEN_2022 };

    await lookupFor(wallet, keyFromSeed(25), [unhinted, hinted]);

    expect(unhinted.token_program_id).toBe(SPL);
    expect(hinted.token_program_id).toBe(SPL);
  });

  test("an off-curve owner gets no lookup", async () => {
    const mint = mintFromSeed(26);
    const wallet = walletWith({});

    const lookup = await lookupFor(wallet, offCurveKey(), [
      { token_mint: mint, token_ticker: "PDA", decimals: 6, token_program_id: SPL },
    ]);

    expect(lookup.size).toBe(0);
    expect(lines(errorSpy)[0]).toStartWith(
      `❌ Failed to derive associated token address for ${mint}:`,
    );
  });

  test("an empty lookup returns at once without a load log", async () => {
    const wallet = walletWith({});

    const result = await wallet["loadKnownTokenAccounts"](new Map(), new Set());

    expect(result).toEqual({ accounts: [], metadataPrefetchMints: new Set() });
    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe("metadata loader", () => {
  test("shares one lookup between concurrent loads of a mint", async () => {
    const wallet = walletWith({});
    const release = Promise.withResolvers<{ decimals: number }>();
    const metadata = spyOn(wallet, "getFullTokenMetadata").mockReturnValue(release.promise);
    const loader = wallet["createMetadataLoader"]();

    const loads = Promise.all([loader.load("M"), loader.load("M")]);
    release.resolve({ decimals: 6 });

    expect(await loads).toEqual([{ decimals: 6 }, { decimals: 6 }]);
    expect(metadata).toHaveBeenCalledTimes(1);
  });

  test("a failed lookup resolves to null, is logged, and is tried again later", async () => {
    const wallet = walletWith({});
    const failure = new Error("metadata offline");
    const metadata = spyOn(wallet, "getFullTokenMetadata").mockRejectedValue(failure);
    const loader = wallet["createMetadataLoader"]();

    expect(await loader.load("M")).toBeNull();
    expect(errorSpy.mock.calls).toEqual([["❌ Error fetching metadata for M:", failure]]);
    expect(await loader.load("M")).toBeNull();
    expect(metadata).toHaveBeenCalledTimes(2);
  });
});

describe("unknown token registration", () => {
  test("registers the mint with the wallet:auto source", async () => {
    const requests: Array<{ mint: string; source?: string }> = [];
    const manager = spyOn(TokenManager, "getInstance").mockReturnValue(
      fake<TokenManager>({
        registerTokenIfNeeded: async (request: { mint: string; source?: string }) => {
          requests.push({ mint: request.mint, source: request.source });
          return { token: null };
        },
      }),
    );
    try {
      const wallet = walletWith({});
      await wallet["autoRegisterTokenForBalance"]("M", new Map(), wallet["createMetadataLoader"]());

      expect(requests).toEqual([{ mint: "M", source: "wallet:auto" }]);
      expect(lines(logSpy)[0]).toBe("🔄 Auto-registering unknown token with balance: M");
    } finally {
      manager.mockRestore();
    }
  });
});

describe("clearCachedWalletData", () => {
  test("drops the cached SOL and token balances", () => {
    const wallet = walletWith({});
    wallet.setCachedNativeBalance(TELEGRAM_ID, 5);
    wallet.setCachedWalletTokenBalances(TELEGRAM_ID, []);

    wallet.clearCachedWalletData(TELEGRAM_ID);

    expect(wallet.peekCachedNativeBalance(TELEGRAM_ID)).toBeUndefined();
    expect(wallet.peekCachedWalletTokenBalances(TELEGRAM_ID)).toBeUndefined();
  });
});
