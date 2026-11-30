import { describe, test, expect, beforeEach, afterEach, vi } from "bun:test";
import { JUPITER_MIN_SOL_BALANCE_LAMPORTS } from "../src/utils/constants";
import {
  __test_setReferralConfig,
  __test_resetReferralConfig,
  WSOL_MINT,
} from "../src/utils/token-registry";
import {
  resolveIntegratorSwapParams,
  calculateDynamicReferralFee,
} from "../src/utils/integrator-fees";
import * as priceService from "../src/utils/price-service";

const REFERRAL_ACCOUNT = "GPBNTRmo26MRoaLSvRXwhWaQZhYjwVWgEkgwRZVU6x9U";
const ADMIN_REF_MINT1 = "AdminMintExample11111111111111111111111111";
const ADMIN_REF_MINT2 = "AdminMintExample22222222222222222222222222";
const CLAMP_REF_MINT = "ClampMintExample111111111111111111111111";
const priceLookup = (price: number, identifier: string) => ({
  price,
  identifier,
  resolvedAt: Date.now(),
});

describe("Integrator fee calculations", () => {
  beforeEach(() => {
    __test_resetReferralConfig();
  });

  afterEach(() => {
    __test_resetReferralConfig();
    vi.restoreAllMocks();
  });

  test("uses a 1% base fee for user-funded manual swaps", async () => {
    const result = await resolveIntegratorSwapParams({
      inputMint: CLAMP_REF_MINT,
      outputMint: WSOL_MINT,
      inputTicker: "TKN",
      inputDecimals: 6,
      inputAmountRaw: 1_000_000,
      userPublicKey: "ManualSwapUser",
      availableSolLamports: JUPITER_MIN_SOL_BALANCE_LAMPORTS,
    });

    expect(result?.payerKind).toBe("user");
    expect(result?.referralFee).toBe(100);
  });

  test("throws when trade is too small to cover admin payer shortfall", async () => {
    __test_setReferralConfig({
      referralAccount: REFERRAL_ACCOUNT,
      adminPayer: "AdminPayer11111111111111111111111111111",
      adminCloseAuthority: "AdminCloseAuthority2222222222222222222222222222",
      baseFeeBps: 85,
      maxExtraFeeBps: 5,
    });

    const spy = vi
      .spyOn(priceService, "getUsdPrice")
      .mockResolvedValueOnce(priceLookup(1, "SOL") as any)
      .mockResolvedValueOnce(priceLookup(100, "SOL") as any);

    await expect(
      resolveIntegratorSwapParams({
        inputMint: ADMIN_REF_MINT1,
        outputMint: WSOL_MINT,
        inputTicker: "SOL",
        inputDecimals: 9,
        inputAmountRaw: 1,
        userPublicKey: "UserTiny",
        availableSolLamports: 0,
      }),
    ).rejects.toThrow(
      "Trade is too small to cover integrator gas payer reimbursement. Add SOL or increase trade size.",
    );

    expect(spy).toHaveBeenCalled();
  });

  test("refuses an admin-funded swap when prices are unavailable", async () => {
    __test_setReferralConfig({
      referralAccount: REFERRAL_ACCOUNT,
      adminPayer: "AdminPayer11111111111111111111111111111",
      adminCloseAuthority: "AdminCloseAuthority2222222222222222222222222222",
    });
    vi.spyOn(priceService, "getUsdPrice").mockResolvedValue(null);

    await expect(
      resolveIntegratorSwapParams({
        inputMint: ADMIN_REF_MINT2,
        outputMint: CLAMP_REF_MINT,
        inputTicker: "TKN",
        inputDecimals: 6,
        inputAmountRaw: 5_000_000,
        userPublicKey: "UserNoPrice",
        availableSolLamports: 0,
      }),
    ).rejects.toThrow("Cannot estimate referral surcharge for gas payer");
  });

  test("keeps the user as payer when exactly at the SOL buffer", async () => {
    __test_setReferralConfig({
      referralAccount: REFERRAL_ACCOUNT,
      adminPayer: "AdminPayer11111111111111111111111111111",
      adminCloseAuthority: "AdminCloseAuthority2222222222222222222222222222",
    });
    const spy = vi.spyOn(priceService, "getUsdPrice");

    const result = await resolveIntegratorSwapParams({
      inputMint: ADMIN_REF_MINT2,
      outputMint: CLAMP_REF_MINT,
      inputTicker: "TKN",
      inputDecimals: 6,
      inputAmountRaw: 5_000_000,
      userPublicKey: "UserAtBuffer",
      availableSolLamports: JUPITER_MIN_SOL_BALANCE_LAMPORTS,
    });

    expect(result).toMatchObject({ payerKind: "user", payer: "UserAtBuffer" });
    expect(spy).not.toHaveBeenCalled();
  });

  test("requests sponsorship for one lamport below a custom buffer, but not at the buffer", async () => {
    __test_setReferralConfig({
      referralAccount: REFERRAL_ACCOUNT,
      adminPayer: "sponsor-payer",
      adminCloseAuthority: "sponsor-authority",
    });
    const price = vi
      .spyOn(priceService, "getUsdPrice")
      .mockResolvedValue(priceLookup(1, "fixture"));
    const input = {
      inputMint: ADMIN_REF_MINT1,
      outputMint: WSOL_MINT,
      inputTicker: "TKN",
      inputDecimals: 6,
      inputAmountRaw: 1_000_000_000,
      userPublicKey: "sender-public-key",
      solFeeBufferLamports: 100_000_000,
    };
    await expect(
      resolveIntegratorSwapParams({ ...input, availableSolLamports: 100_000_000 }),
    ).resolves.toMatchObject({ payerKind: "user", referralFee: 100 });
    expect(price).not.toHaveBeenCalled();
    await expect(
      resolveIntegratorSwapParams({ ...input, availableSolLamports: 99_999_999 }),
    ).resolves.toMatchObject({ payerKind: "admin", referralFee: 101 });
    expect(price.mock.calls).toEqual([
      [{ tokenMint: ADMIN_REF_MINT1 }],
      [{ tokenMint: WSOL_MINT }],
    ]);
  });

  test.each([
    ["only the payer", { adminPayer: "sponsor-payer" }],
    ["only the close authority", { adminCloseAuthority: "sponsor-authority" }],
    ["neither key", {}],
  ] as const)("uses the sender when %s is configured", async (_case, config) => {
    __test_setReferralConfig({ referralAccount: REFERRAL_ACCOUNT, ...config });
    const price = vi.spyOn(priceService, "getUsdPrice").mockResolvedValue(null);

    await expect(
      resolveIntegratorSwapParams({
        inputMint: ADMIN_REF_MINT1,
        outputMint: WSOL_MINT,
        inputTicker: "USDC",
        inputDecimals: 6,
        inputAmountRaw: 5_000_000,
        userPublicKey: "sender-public-key",
        availableSolLamports: 0,
        solFeeBufferLamports: 10_000_000,
      }),
    ).resolves.toEqual({
      referralAccount: REFERRAL_ACCOUNT,
      referralFee: 100,
      payer: "sender-public-key",
      closeAuthority: "sender-public-key",
      payerKind: "user",
    });
    expect(price).not.toHaveBeenCalled();
  });

  test("keeps a sponsored unwrap on the base fee when the price service is unavailable", async () => {
    __test_setReferralConfig({
      referralAccount: REFERRAL_ACCOUNT,
      adminPayer: "sponsor-payer",
      adminCloseAuthority: "sponsor-authority",
    });
    const price = vi.spyOn(priceService, "getUsdPrice").mockResolvedValue(null);
    await expect(
      resolveIntegratorSwapParams({
        inputMint: WSOL_MINT,
        outputMint: "SOL",
        inputTicker: "SOL",
        inputDecimals: 9,
        inputAmountRaw: 100_000_000,
        userPublicKey: "sender-public-key",
        availableSolLamports: 0,
      }),
    ).resolves.toMatchObject({
      payerKind: "admin",
      payer: "sponsor-payer",
      closeAuthority: "sponsor-authority",
      referralFee: 100,
    });
    expect(price.mock.calls).toEqual([[{ tokenMint: WSOL_MINT }], [{ tokenMint: WSOL_MINT }]]);
  });

  test("applies extra referral fee to reimburse admin gas payer shortfall", async () => {
    __test_setReferralConfig({
      referralAccount: REFERRAL_ACCOUNT,
      adminPayer: "AdminPayer11111111111111111111111111111",
      adminCloseAuthority: "AdminCloseAuthority2222222222222222222222222222",
      baseFeeBps: 85,
    });

    const priceSpy = vi
      .spyOn(priceService, "getUsdPrice")
      .mockResolvedValueOnce(priceLookup(1, "USDC") as any)
      .mockResolvedValueOnce(priceLookup(25, "SOL") as any);

    const result = await resolveIntegratorSwapParams({
      inputMint: ADMIN_REF_MINT1,
      outputMint: WSOL_MINT,
      inputTicker: "USDC",
      inputDecimals: 6,
      inputAmountRaw: 1_000_000_000,
      userPublicKey: "BufferlessUser",
      availableSolLamports: 0,
    });

    expect(priceSpy).toHaveBeenCalledTimes(2);
    expect(result).not.toBeNull();
    expect(result?.payerKind).toBe("admin");
    expect(result?.referralFee).toBe(103);
    expect(result?.payer).toBe("AdminPayer11111111111111111111111111111");
  });

  describe("when the user has some SOL, but less than the buffer", () => {
    const SOL_PRICE = 200;
    const PARTIAL_SOL = JUPITER_MIN_SOL_BALANCE_LAMPORTS / 2;
    // Only what is missing, the buffer minus what the user has, is paid back.
    const shortfallUsd = ((JUPITER_MIN_SOL_BALANCE_LAMPORTS - PARTIAL_SOL) / 1e9) * SOL_PRICE;

    beforeEach(() => {
      __test_setReferralConfig({
        referralAccount: REFERRAL_ACCOUNT,
        adminPayer: "AdminPayer11111111111111111111111111111",
        adminCloseAuthority: "AdminCloseAuthority2222222222222222222222222222",
        baseFeeBps: 100,
      });
      vi.spyOn(priceService, "getUsdPrice").mockImplementation(async (opts: any) =>
        opts?.tokenMint === WSOL_MINT
          ? (priceLookup(SOL_PRICE, "SOL") as any)
          : (priceLookup(1, "TKN") as any),
      );
    });

    test("charges for the missing SOL only, on a token swap", async () => {
      const tradeUsd = 1_000;
      const result = await resolveIntegratorSwapParams({
        inputMint: ADMIN_REF_MINT1,
        outputMint: CLAMP_REF_MINT,
        inputTicker: "TKN",
        inputDecimals: 6,
        inputAmountRaw: tradeUsd * 1e6,
        userPublicKey: "PartialSolUser",
        availableSolLamports: PARTIAL_SOL,
      });

      expect(result?.payerKind).toBe("admin");
      expect(result?.referralFee).toBe(100 + Math.ceil((shortfallUsd / tradeUsd) * 10_000));
      expect(result?.referralFee).toBe(110);
    });

    test("charges for the missing SOL only, on an unwrap", async () => {
      const tradeUsd = SOL_PRICE;
      const result = await resolveIntegratorSwapParams({
        inputMint: WSOL_MINT,
        outputMint: "SOL",
        inputTicker: "SOL",
        inputDecimals: 9,
        inputAmountRaw: 1e9,
        userPublicKey: "PartialSolUnwrapper",
        availableSolLamports: PARTIAL_SOL,
      });

      expect(result?.payerKind).toBe("admin");
      expect(result?.referralFee).toBe(100 + Math.ceil((shortfallUsd / tradeUsd) * 10_000));
      expect(result?.referralFee).toBe(150);
    });
  });

  test("treats unwrap as user-funded when SOL buffer is already present", async () => {
    __test_setReferralConfig({
      referralAccount: REFERRAL_ACCOUNT,
      adminPayer: "AdminPayer11111111111111111111111111111",
      adminCloseAuthority: "AdminCloseAuthority2222222222222222222222222222",
      baseFeeBps: 85,
    });

    const result = await resolveIntegratorSwapParams({
      inputMint: WSOL_MINT,
      outputMint: "SOL",
      inputTicker: "SOL",
      inputDecimals: 9,
      inputAmountRaw: 250_000_000,
      userPublicKey: "RecoveredUser",
      availableSolLamports: JUPITER_MIN_SOL_BALANCE_LAMPORTS,
    });

    expect(result).not.toBeNull();
    expect(result?.payerKind).toBe("user");
    expect(result?.payer).toBe("RecoveredUser");
    expect(result?.closeAuthority).toBe("RecoveredUser");
  });

  test("uses admin top-up for unwrap when user lacks upfront SOL buffer", async () => {
    __test_setReferralConfig({
      referralAccount: REFERRAL_ACCOUNT,
      adminPayer: "AdminPayer11111111111111111111111111111",
      adminCloseAuthority: "AdminCloseAuthority2222222222222222222222222222",
      baseFeeBps: 85,
    });

    const priceSpy = vi
      .spyOn(priceService, "getUsdPrice")
      .mockResolvedValueOnce(priceLookup(20, "SOL") as any)
      .mockResolvedValueOnce(priceLookup(20, "SOL") as any);

    const result = await resolveIntegratorSwapParams({
      inputMint: WSOL_MINT,
      outputMint: "SOL",
      inputTicker: "SOL",
      inputDecimals: 9,
      inputAmountRaw: JUPITER_MIN_SOL_BALANCE_LAMPORTS,
      userPublicKey: "BufferlessUnwrapper",
      availableSolLamports: 0,
    });

    expect(priceSpy).toHaveBeenCalledTimes(2);
    expect(result).not.toBeNull();
    expect(result?.payerKind).toBe("admin");
    expect(result?.payer).toBe("AdminPayer11111111111111111111111111111");
    expect(result?.closeAuthority).toBe("AdminCloseAuthority2222222222222222222222222222");
  });

  test("treats WSOL output unwraps as SOL for admin surcharge calculations", async () => {
    __test_setReferralConfig({
      referralAccount: REFERRAL_ACCOUNT,
      adminPayer: "AdminPayer11111111111111111111111111111",
      adminCloseAuthority: "AdminCloseAuthority2222222222222222222222222222",
      baseFeeBps: 85,
      maxExtraFeeBps: 100,
    });

    const priceSpy = vi
      .spyOn(priceService, "getUsdPrice")
      .mockResolvedValueOnce(priceLookup(150, "SOL") as any)
      .mockResolvedValueOnce(priceLookup(150, "SOL") as any);

    const result = await resolveIntegratorSwapParams({
      inputMint: WSOL_MINT,
      outputMint: WSOL_MINT,
      inputTicker: "SOL",
      inputDecimals: 9,
      inputAmountRaw: JUPITER_MIN_SOL_BALANCE_LAMPORTS,
      userPublicKey: "ProductionUnwrapper",
      availableSolLamports: 0,
    });

    expect(priceSpy).toHaveBeenCalledTimes(2);
    expect(result?.payerKind).toBe("admin");
    expect(result?.referralFee).toBe(200);
    expect(result?.payer).toBe("AdminPayer11111111111111111111111111111");
    expect(result?.closeAuthority).toBe("AdminCloseAuthority2222222222222222222222222222");
  });

  test("uses admin top-up when provided SOL buffer is below minimum", async () => {
    __test_setReferralConfig({
      referralAccount: REFERRAL_ACCOUNT,
      adminPayer: "AdminPayer11111111111111111111111111111",
      adminCloseAuthority: "AdminCloseAuthority2222222222222222222222222222",
      baseFeeBps: 85,
    });

    const priceSpy = vi
      .spyOn(priceService, "getUsdPrice")
      .mockResolvedValueOnce(priceLookup(20, "SOL") as any)
      .mockResolvedValueOnce(priceLookup(20, "SOL") as any);

    const result = await resolveIntegratorSwapParams({
      inputMint: ADMIN_REF_MINT1,
      outputMint: WSOL_MINT,
      inputTicker: "SOL",
      inputDecimals: 9,
      inputAmountRaw: 2_000_000_000,
      userPublicKey: "UnderBufferedUser",
      availableSolLamports: 0,
      solFeeBufferLamports: 0,
    });

    expect(priceSpy).toHaveBeenCalledTimes(2);
    expect(result?.payerKind).toBe("admin");
    expect(result?.payer).toBe("AdminPayer11111111111111111111111111111");
    expect(result?.closeAuthority).toBe("AdminCloseAuthority2222222222222222222222222222");
    expect(result?.referralFee).toBeGreaterThan(85);
  });

  test("returns admin payer and close authority when user lacks buffer", async () => {
    __test_setReferralConfig({
      referralAccount: REFERRAL_ACCOUNT,
      adminPayer: "AdminPayer22222222222222222222222222",
      adminCloseAuthority: "AdminCloseAuthority33333333333333333333333333",
      baseFeeBps: 85,
    });

    vi.spyOn(priceService, "getUsdPrice")
      .mockResolvedValueOnce(priceLookup(100, "SOL") as any)
      .mockResolvedValueOnce(priceLookup(50, "SOL") as any);

    const result = await resolveIntegratorSwapParams({
      inputMint: ADMIN_REF_MINT2,
      outputMint: WSOL_MINT,
      inputTicker: "SOL",
      inputDecimals: 9,
      inputAmountRaw: 1_000_000_000,
      userPublicKey: "AdminUser",
      availableSolLamports: 0,
    });

    expect(result).not.toBeNull();
    expect(result?.payer).toBe("AdminPayer22222222222222222222222222");
    expect(result?.closeAuthority).toBe("AdminCloseAuthority33333333333333333333333333");
    expect(result?.payerKind).toBe("admin");
    expect(result?.referralFee).toBeGreaterThan(85);
  });

  test("clamps referral fee floor to 100 bps when configured lower", async () => {
    __test_setReferralConfig({
      referralAccount: REFERRAL_ACCOUNT,
      baseFeeBps: 10,
    });

    const result = await resolveIntegratorSwapParams({
      inputMint: CLAMP_REF_MINT,
      outputMint: WSOL_MINT,
      inputTicker: "CLAMP",
      inputDecimals: 6,
      inputAmountRaw: 1_000_000,
      userPublicKey: "ClampUser",
      availableSolLamports: JUPITER_MIN_SOL_BALANCE_LAMPORTS,
    });

    expect(result).not.toBeNull();
    expect(result?.referralFee).toBe(100);
  });
});

describe("calculateDynamicReferralFee", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("returns base fee when shortfallLamports is zero", async () => {
    const price = vi.spyOn(priceService, "getUsdPrice").mockResolvedValue(null);
    const result = await calculateDynamicReferralFee({
      inputMint: "SomeMint111111111111111111111111111111111",
      inputTicker: "TKN",
      inputDecimals: 6,
      inputAmountRaw: 1_000_000,
      shortfallLamports: 0,
      baseFeeBps: 85,
    });

    expect(result).toBe(85);
    expect(price).not.toHaveBeenCalled();
  });

  test("returns base fee when shortfallLamports is negative", async () => {
    const price = vi.spyOn(priceService, "getUsdPrice").mockResolvedValue(null);
    const result = await calculateDynamicReferralFee({
      inputMint: "SomeMint111111111111111111111111111111111",
      inputTicker: "TKN",
      inputDecimals: 6,
      inputAmountRaw: 1_000_000,
      shortfallLamports: -100,
      baseFeeBps: 85,
    });

    expect(result).toBe(85);
    expect(price).not.toHaveBeenCalled();
  });

  test.each([0, -5, NaN, Infinity])(
    "does not request a trade price for %p raw units",
    async (amount) => {
      const price = vi.spyOn(priceService, "getUsdPrice").mockResolvedValue(null);
      await expect(
        calculateDynamicReferralFee({
          inputMint: ADMIN_REF_MINT1,
          inputTicker: "USDC",
          inputDecimals: 6,
          inputAmountRaw: amount,
          shortfallLamports: 100_000,
        }),
      ).resolves.toBe(100);
      expect(price.mock.calls).toEqual([[{ tokenMint: WSOL_MINT }]]);
    },
  );

  test("calculates dynamic fee based on deficit/trade ratio", async () => {
    vi.spyOn(priceService, "getUsdPrice").mockImplementation(async (opts: any) => {
      const resolvedAt = Date.now();
      if (opts?.tokenMint === WSOL_MINT) {
        return { price: 200, source: "mock", identifier: WSOL_MINT, resolvedAt };
      }
      return { price: 1, source: "mock", identifier: "TKN", resolvedAt };
    });

    // Trade: 10 tokens @ $1 = $10, Shortfall: 0.01 SOL @ $200 = $2
    const result = await calculateDynamicReferralFee({
      inputMint: "SomeMint111111111111111111111111111111111",
      inputTicker: "TKN",
      inputDecimals: 6,
      inputAmountRaw: 10_000_000,
      shortfallLamports: 10_000_000,
      baseFeeBps: 85,
      maxExtraBps: 170,
    });

    expect(result).toBe(255); // 85 + 170 (capped)
  });

  test("scales fee proportionally for small shortfalls", async () => {
    vi.spyOn(priceService, "getUsdPrice").mockImplementation(async ({ tokenMint }) =>
      tokenMint === WSOL_MINT ? priceLookup(200, WSOL_MINT) : priceLookup(1, "TKN"),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    // Trade: 100 tokens @ $1 = $100, Shortfall: 0.001 SOL @ $200 = $0.20
    const result = await calculateDynamicReferralFee({
      inputMint: "SomeMint111111111111111111111111111111111",
      inputTicker: "TKN",
      inputDecimals: 6,
      inputAmountRaw: 100_000_000,
      shortfallLamports: 1_000_000,
      baseFeeBps: 85,
      maxExtraBps: 170,
    });

    expect(result).toBe(105); // 85 + 20
    expect(log).toHaveBeenCalledWith(
      "💰 Dynamic fee: base=85bps + extra=20bps = 105bps (trade=$100.00, deficit=$0.2000)",
    );
  });

  test("clamps fee to MAX_REFERRAL_FEE_BPS of 255", async () => {
    vi.spyOn(priceService, "getUsdPrice").mockImplementation(async (opts: any) => {
      const resolvedAt = Date.now();
      if (opts?.tokenMint === WSOL_MINT) {
        return { price: 200, source: "mock", identifier: WSOL_MINT, resolvedAt };
      }
      return { price: 1, source: "mock", identifier: "TKN", resolvedAt };
    });

    const result = await calculateDynamicReferralFee({
      inputMint: "SomeMint111111111111111111111111111111111",
      inputTicker: "TKN",
      inputDecimals: 6,
      inputAmountRaw: 1_000_000,
      shortfallLamports: 100_000_000,
      baseFeeBps: 85,
      maxExtraBps: 500,
    });

    expect(result).toBe(255);
  });

  test("returns base fee when prices unavailable", async () => {
    vi.spyOn(priceService, "getUsdPrice").mockResolvedValue(null);

    const result = await calculateDynamicReferralFee({
      inputMint: "SomeMint111111111111111111111111111111111",
      inputTicker: "TKN",
      inputDecimals: 6,
      inputAmountRaw: 10_000_000,
      shortfallLamports: 5_000_000,
      baseFeeBps: 85,
      throwOnPriceFailure: false,
    });

    expect(result).toBe(85);
  });

  test("throws when throwOnPriceFailure is true", async () => {
    vi.spyOn(priceService, "getUsdPrice").mockResolvedValue(null);

    await expect(
      calculateDynamicReferralFee({
        inputMint: "SomeMint111111111111111111111111111111111",
        inputTicker: "TKN",
        inputDecimals: 6,
        inputAmountRaw: 10_000_000,
        shortfallLamports: 5_000_000,
        baseFeeBps: 85,
        throwOnPriceFailure: true,
      }),
    ).rejects.toThrow("Cannot estimate referral surcharge for gas payer.");
  });

  test.each([
    ["infinite token quote", Infinity, 40],
    ["NaN token quote", NaN, 40],
    ["infinite SOL quote", 1, Infinity],
    ["NaN SOL quote", 1, NaN],
  ] as const)(
    "does not calculate a surcharge from a non-finite %s",
    async (_label, tokenPrice, solPrice) => {
      vi.spyOn(priceService, "getUsdPrice").mockImplementation(async ({ tokenMint }) =>
        priceLookup(tokenMint === WSOL_MINT ? solPrice : tokenPrice, "fixture"),
      );
      const input = {
        inputMint: ADMIN_REF_MINT1,
        inputTicker: "TKN",
        inputDecimals: 6,
        inputAmountRaw: 10_000_000,
        shortfallLamports: 5_000_000,
        baseFeeBps: 85,
      };
      await expect(
        calculateDynamicReferralFee({ ...input, throwOnPriceFailure: true }),
      ).rejects.toThrow("Cannot estimate referral surcharge for gas payer");
      expect(await calculateDynamicReferralFee(input)).toBe(85);
    },
  );

  test.each([
    ["zero token price", 0, 40],
    ["negative token price", -1, 40],
    ["zero SOL price", 1, 0],
    ["negative SOL price", 1, -40],
  ] as const)(
    "uses the existing fallback or strict failure for a %s",
    async (_label, tokenPrice, solPrice) => {
      vi.spyOn(priceService, "getUsdPrice").mockImplementation(async ({ tokenMint }) =>
        priceLookup(tokenMint === WSOL_MINT ? solPrice : tokenPrice, "fixture"),
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const input = {
        inputMint: ADMIN_REF_MINT1,
        inputTicker: "TKN",
        inputDecimals: 6,
        inputAmountRaw: 10_000_000,
        shortfallLamports: 5_000_000,
        baseFeeBps: 85,
      };
      expect(await calculateDynamicReferralFee(input)).toBe(85);
      await expect(
        calculateDynamicReferralFee({ ...input, throwOnPriceFailure: true }),
      ).rejects.toThrow("Cannot estimate referral surcharge for gas payer");
      expect(warn).not.toHaveBeenCalled();
    },
  );

  describe("when the input token has no price but SOL does", () => {
    beforeEach(() => {
      vi.spyOn(priceService, "getUsdPrice").mockImplementation(async (opts: any) =>
        opts?.tokenMint === WSOL_MINT ? (priceLookup(200, "SOL") as any) : null,
      );
    });

    const unpriced = {
      inputMint: "UnpricedMint1111111111111111111111111111111",
      inputTicker: "TKN",
      inputDecimals: 6,
      inputAmountRaw: 10_000_000,
      shortfallLamports: 5_000_000,
      baseFeeBps: 85,
    };

    test("charges the base fee instead of the largest surcharge", async () => {
      const result = await calculateDynamicReferralFee({ ...unpriced, maxExtraBps: 170 });

      expect(result).toBe(85);
    });

    test("throws when asked to, rather than guessing", async () => {
      await expect(
        calculateDynamicReferralFee({ ...unpriced, throwOnPriceFailure: true }),
      ).rejects.toThrow("Cannot estimate referral surcharge for gas payer.");
    });
  });

  describe("when the input token has a price but SOL does not", () => {
    beforeEach(() => {
      vi.spyOn(priceService, "getUsdPrice").mockImplementation(async (opts: any) =>
        opts?.tokenMint === WSOL_MINT ? null : (priceLookup(1, "TKN") as any),
      );
    });

    const priced = {
      inputMint: "PricedMint11111111111111111111111111111111",
      inputTicker: "TKN",
      inputDecimals: 6,
      inputAmountRaw: 10_000_000,
      shortfallLamports: 5_000_000,
      baseFeeBps: 85,
    };

    test("charges the base fee", async () => {
      expect(await calculateDynamicReferralFee(priced)).toBe(85);
    });

    test("throws when asked to, rather than guessing", async () => {
      await expect(
        calculateDynamicReferralFee({ ...priced, throwOnPriceFailure: true }),
      ).rejects.toThrow("Cannot estimate referral surcharge for gas payer.");
    });
  });

  test("uses default baseFeeBps of 100 when not specified", async () => {
    const result = await calculateDynamicReferralFee({
      inputMint: "SomeMint111111111111111111111111111111111",
      inputTicker: "TKN",
      inputDecimals: 6,
      inputAmountRaw: 1_000_000,
      shortfallLamports: 0,
    });

    expect(result).toBe(100);
  });

  test("returns base fee when price resolution throws", async () => {
    const failure = new Error("Network error");
    vi.spyOn(priceService, "getUsdPrice").mockRejectedValue(failure);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await calculateDynamicReferralFee({
      inputMint: "SomeMint111111111111111111111111111111111",
      inputTicker: "TKN",
      inputDecimals: 6,
      inputAmountRaw: 10_000_000,
      shortfallLamports: 5_000_000,
      baseFeeBps: 100,
      throwOnPriceFailure: false,
    });

    expect(result).toBe(100);
    expect(warn).toHaveBeenCalledWith(
      "⚠️ Failed to calculate dynamic fee, using base fee:",
      failure,
    );
  });
});
