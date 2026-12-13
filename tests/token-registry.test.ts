import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  buildTokenList,
  getBuiltinTokenMetadataByMint,
  getBuiltinTokenMetadataByTicker,
  getTokenByMint,
  getTokenByTicker,
  getTokenMintAlias,
  getReferralConfig,
  __test_resetReferralConfig,
  __test_setReferralConfig,
  getSupportedTokens,
  requireTokenByMint,
  requireTokenByTicker,
  resolveDefaultToken,
  WSOL_MINT,
} from "../src/utils/token-registry";

const ORIGINAL_ENV = {
  DEFAULT_TOKEN_MINT: process.env.DEFAULT_TOKEN_MINT,
  DEFAULT_TOKEN_TICKER: process.env.DEFAULT_TOKEN_TICKER,
};

const TIMBA = { mint: "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump", ticker: "TIMBA" };
const WSOL = { mint: WSOL_MINT, ticker: "WSOL" };
const USDC = { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", ticker: "USDC" };
const REGISTERED = [
  TIMBA,
  WSOL,
  USDC,
  { mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", ticker: "USDT" },
  { mint: "A6rSPi9JmJgVkW6BatsA6MjFYLseizPM2Fnt92coFjf4", ticker: "MAGAIBA" },
];

const restoreDefaultTokenEnv = () => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

describe("token-registry", () => {
  beforeEach(() => {
    restoreDefaultTokenEnv();
  });

  afterEach(() => {
    restoreDefaultTokenEnv();
  });

  test("resolveDefaultToken prefers env overrides and trims values", () => {
    process.env.DEFAULT_TOKEN_MINT = "  CustomMint  ";
    process.env.DEFAULT_TOKEN_TICKER = "  cust  ";

    const token = resolveDefaultToken();

    expect(token).toEqual({ mint: "CustomMint", ticker: "cust" });
  });

  test("resolveDefaultToken gives TIMBA when the overrides are blank", () => {
    process.env.DEFAULT_TOKEN_MINT = "  ";
    process.env.DEFAULT_TOKEN_TICKER = "";

    expect(resolveDefaultToken()).toEqual(TIMBA);
  });

  test("resolveDefaultToken gives TIMBA when a ticker is set without a mint", () => {
    delete process.env.DEFAULT_TOKEN_MINT;
    process.env.DEFAULT_TOKEN_TICKER = "USDC";

    expect(resolveDefaultToken()).toEqual(TIMBA);
    expect(resolveDefaultToken({ ticker: "WSOL" })).toEqual(TIMBA);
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
    expect(resolveDefaultToken({ mint: "FixtureMint" })).toEqual({
      mint: "FixtureMint",
      ticker: "ENV",
    });
    expect(resolveDefaultToken({ mint: "" })).toEqual(TIMBA);
  });

  test("buildTokenList lists the registered tokens once, with the default token last", () => {
    delete process.env.DEFAULT_TOKEN_MINT;
    const custom = { mint: "Custom", ticker: "CSTM" };

    expect(buildTokenList()).toEqual(REGISTERED);
    expect(buildTokenList({ defaultToken: WSOL })).toEqual(REGISTERED);
    expect(buildTokenList({ defaultToken: custom })).toEqual([...REGISTERED, custom]);
    expect(buildTokenList({ defaultToken: custom, includeDefault: false })).toEqual(REGISTERED);
    expect(buildTokenList({ includeDefault: true, defaultToken: custom })).toEqual([
      ...REGISTERED,
      custom,
    ]);
  });

  test("buildTokenList adds the default token of the environment", () => {
    process.env.DEFAULT_TOKEN_MINT = "EnvironmentMint";
    process.env.DEFAULT_TOKEN_TICKER = "ENV";

    expect(buildTokenList()).toEqual([...REGISTERED, { mint: "EnvironmentMint", ticker: "ENV" }]);
    expect(buildTokenList({ includeDefault: false })).toEqual(REGISTERED);
  });

  test("getSupportedTokens honors custom defaults", () => {
    const customDefault = { mint: "Custom", ticker: "CSTM" };

    expect(getSupportedTokens({ defaultToken: customDefault })).toEqual([
      ...REGISTERED,
      customDefault,
    ]);
    expect(getSupportedTokens({ defaultToken: customDefault, includeDefault: false })).toEqual(
      REGISTERED,
    );
  });

  test("lookup aliases do not change the game mint allowlist", () => {
    const bonk = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
    expect(getTokenMintAlias("  bOnK ")).toBe(bonk);
    expect(getTokenMintAlias("USDC")).toBeUndefined();
    expect(getTokenByTicker("BONK", { includeDefault: false })).toBeUndefined();
    expect(getTokenByMint(bonk, { includeDefault: false })).toBeUndefined();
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
    const custom = { mint: "Custom", ticker: " cstm " };

    expect(getTokenByTicker(" usdc ")).toEqual(USDC);
    expect(getTokenByTicker("USDC")).toEqual(USDC);
    expect(getTokenByTicker("CSTM", { defaultToken: custom })).toEqual(custom);
    expect(getTokenByTicker("CSTM")).toBeUndefined();
    expect(getTokenByMint(`  ${USDC.mint}  `)).toEqual(USDC);
    expect(getTokenByMint("Custom", { defaultToken: custom })).toEqual(custom);
    expect(getTokenByMint("Custom")).toBeUndefined();
  });

  test("the referral config is the built-in one until a test replaces it", () => {
    const builtin = {
      referralAccount: "GPBNTRmo26MRoaLSvRXwhWaQZhYjwVWgEkgwRZVU6x9U",
      buildFeeAccount: "3Zakc3mEdWa6v4Sd5ywDJgUrcz5VK7FrdnHnV4DT1hbQ",
    };
    try {
      expect(getReferralConfig()).toEqual(builtin);
      __test_setReferralConfig({ referralAccount: "Other" });
      expect(getReferralConfig()).toEqual({ referralAccount: "Other" });
    } finally {
      __test_resetReferralConfig();
    }
    expect(getReferralConfig()).toEqual(builtin);
  });

  test("requireToken helpers throw for missing entries", () => {
    expect(() => requireTokenByTicker("missing")).toThrow(
      new Error("Token missing is not configured in the token registry."),
    );
    expect(() => requireTokenByMint("missing")).toThrow(
      new Error("Token mint missing is not configured in the token registry."),
    );
  });

  test("requireToken helpers return configured entries", () => {
    const custom = { mint: "Custom", ticker: "CSTM" };

    expect(requireTokenByMint(`  ${WSOL_MINT} `)).toEqual(WSOL);
    expect(requireTokenByTicker("wsol")).toEqual(WSOL);
    expect(requireTokenByMint("Custom", { defaultToken: custom })).toEqual(custom);
    expect(requireTokenByTicker("cstm", { defaultToken: custom })).toEqual(custom);
  });
});
