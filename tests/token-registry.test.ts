import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  buildTokenList,
  getBuiltinTokenMetadataByMint,
  getBuiltinTokenMetadataByTicker,
  getTokenByMint,
  getTokenByTicker,
  getTokenMintAlias,
  getSupportedTokens,
  requireTokenByMint,
  requireTokenByTicker,
  resolveDefaultToken,
  WSOL_MINT,
} from "../src/utils/token-registry";
import { NetworkDetector, type SolanaNetwork } from "../src/utils/network-detector";

const ORIGINAL_ENV = {
  DEFAULT_TOKEN_MINT: process.env.DEFAULT_TOKEN_MINT,
  DEFAULT_TOKEN_TICKER: process.env.DEFAULT_TOKEN_TICKER,
};

const restoreDefaultTokenEnv = () => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

describe("token-registry", () => {
  let networkSpy: ReturnType<typeof spyOn> | undefined;

  beforeEach(() => {
    restoreDefaultTokenEnv();
    networkSpy?.mockRestore();
  });

  afterEach(() => {
    restoreDefaultTokenEnv();
    networkSpy?.mockRestore();
  });

  test("resolveDefaultToken prefers env overrides and trims values", () => {
    process.env.DEFAULT_TOKEN_MINT = "  CustomMint  ";
    process.env.DEFAULT_TOKEN_TICKER = "  cust  ";

    const token = resolveDefaultToken();

    expect(token).toEqual({ mint: "CustomMint", ticker: "cust" });
  });

  test("resolveDefaultToken falls back to network defaults when overrides blank", () => {
    process.env.DEFAULT_TOKEN_MINT = "  ";
    process.env.DEFAULT_TOKEN_TICKER = "";
    networkSpy = spyOn(NetworkDetector, "getCurrentNetwork").mockReturnValue(
      "devnet" as SolanaNetwork,
    );

    const token = resolveDefaultToken();

    expect(token.ticker).toBe("TIMBA");
  });

  test("an explicit network and mint do not depend on automatic network detection", () => {
    process.env.DEFAULT_TOKEN_MINT = " ";
    process.env.DEFAULT_TOKEN_TICKER = " ";
    networkSpy = spyOn(NetworkDetector, "getCurrentNetwork").mockImplementation(() => {
      throw new Error("automatic network selection must not run");
    });

    expect(resolveDefaultToken({ network: "mainnet" })).toEqual({
      mint: "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump",
      ticker: "TIMBA",
    });
    expect(resolveDefaultToken({ mint: "FixtureMint" })).toEqual({
      mint: "FixtureMint",
      ticker: "TOKEN",
    });
    expect(
      buildTokenList({ network: "devnet", defaultToken: { mint: "FixtureMint", ticker: "FIX" } }),
    ).toContainEqual({ mint: "FixtureMint", ticker: "FIX" });
    expect(networkSpy).not.toHaveBeenCalled();
  });

  test("distinguishes an empty explicit override from an absent environment value", () => {
    delete process.env.DEFAULT_TOKEN_TICKER;
    expect(resolveDefaultToken({ mint: "FixtureMint" })).toEqual({
      mint: "FixtureMint",
      ticker: "TOKEN",
    });

    process.env.DEFAULT_TOKEN_MINT = "EnvironmentMint";
    process.env.DEFAULT_TOKEN_TICKER = "ENV";
    expect(resolveDefaultToken({ mint: "FixtureMint", ticker: "" })).toEqual({
      mint: "FixtureMint",
      ticker: "TOKEN",
    });
    expect(resolveDefaultToken({ mint: "", network: "mainnet" })).toEqual({
      mint: "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump",
      ticker: "TIMBA",
    });
  });

  test("buildTokenList dedupes default token and respects includeDefault", () => {
    networkSpy = spyOn(NetworkDetector, "getCurrentNetwork").mockReturnValue("mainnet");

    const defaultToken = { mint: WSOL_MINT, ticker: "WSOL" };
    const withoutDefault = buildTokenList({ includeDefault: false, defaultToken });
    expect(withoutDefault.find((token) => token.mint === WSOL_MINT)).toBeDefined();

    const withCustomDefault = buildTokenList({ defaultToken });
    const occurrences = withCustomDefault.filter((token) => token.mint === WSOL_MINT);
    expect(occurrences).toHaveLength(1);
  });

  test("getSupportedTokens honors custom defaults", () => {
    const customDefault = { mint: "Custom", ticker: "CSTM" };
    networkSpy = spyOn(NetworkDetector, "getCurrentNetwork").mockReturnValue("mainnet");

    const tokens = getSupportedTokens({ defaultToken: customDefault });
    expect(tokens).toContainEqual(customDefault);
    expect(
      getSupportedTokens({ defaultToken: customDefault, includeDefault: false }),
    ).not.toContainEqual(customDefault);
  });

  test("lookup aliases do not change the game mint allowlist", () => {
    const bonk = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
    expect(getTokenMintAlias("  bOnK ")).toBe(bonk);
    expect(getTokenByTicker("BONK", { network: "mainnet", includeDefault: false })).toBeUndefined();
    expect(getTokenByMint(bonk, { network: "mainnet", includeDefault: false })).toBeUndefined();
  });

  test.each([
    ["USDC", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", 6],
    ["USDT", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", 6],
    ["WBTC", "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", 8],
    ["ETH", "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", 8],
    ["MAGAIBA", "A6rSPi9JmJgVkW6BatsA6MjFYLseizPM2Fnt92coFjf4", 8],
  ] as const)(
    "binds the built-in %s ticker and mint to the same precision",
    (ticker, mint, decimals) => {
      expect(getBuiltinTokenMetadataByTicker(` ${ticker.toLowerCase()} `)).toEqual({
        ticker,
        mint,
        decimals,
      });
      expect(getBuiltinTokenMetadataByMint(` ${mint} `)).toEqual({ ticker, mint, decimals });
    },
  );

  test("keeps native SOL and its wrapped token distinct on ticker lookups", () => {
    const native = { mint: WSOL_MINT, ticker: "SOL", decimals: 9, isNativeSol: true };
    expect(getBuiltinTokenMetadataByTicker(" sol ")).toEqual(native);
    expect(getBuiltinTokenMetadataByTicker(" wSoL ")).toEqual({
      mint: WSOL_MINT,
      ticker: "WSOL",
      decimals: 9,
    });
    expect(getBuiltinTokenMetadataByMint(` ${WSOL_MINT} `)).toEqual(native);
    expect(getBuiltinTokenMetadataByTicker("")).toBeUndefined();
    expect(getBuiltinTokenMetadataByMint("")).toBeUndefined();
  });

  test("getToken lookups normalize ticker and mint values", () => {
    const tokens = getSupportedTokens();
    const ticker = tokens[0]?.ticker ?? "TIMBA";
    const mint = tokens[0]?.mint ?? "unknown";

    expect(getTokenByTicker(ticker.toLowerCase())).toEqual(getTokenByTicker(ticker.toUpperCase()));
    expect(getTokenByMint(`  ${mint}  `)?.mint).toBe(mint);
  });

  test("requireToken helpers throw for missing entries", () => {
    expect(() => requireTokenByTicker("missing")).toThrowError(/Token missing is not configured/);
    expect(() => requireTokenByMint("missing")).toThrowError(
      /Token mint missing is not configured/,
    );
  });
  test("requireToken helpers return configured entries", () => {
    networkSpy = spyOn(NetworkDetector, "getCurrentNetwork").mockReturnValue("mainnet");
    const wsol = getTokenByMint(WSOL_MINT);
    expect(wsol).toBeDefined();

    expect(requireTokenByMint(`  ${WSOL_MINT} `)).toEqual(wsol!);
    expect(requireTokenByTicker(wsol!.ticker.toLowerCase())).toEqual(wsol!);
  });
});
