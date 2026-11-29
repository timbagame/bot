import { describe, expect, test } from "bun:test";

import { USER_SOL_MAX_BUFFER_LAMPORTS } from "../src/utils/constants";
import { calculateRouteCosts, DEFAULT_ROUTE_LAMPORTS_PADDING } from "../src/utils/swap/route-cost";

const buildCosts = (routeLamports: number) => ({
  rentFeeLamports: routeLamports,
  prioritizationFeeLamports: 0,
  signatureFeeLamports: 0,
});

describe("calculateRouteCosts", () => {
  test("uses the default ceil rounding and max strategy without a config", () => {
    expect(calculateRouteCosts({ rentFeeLamports: 3, prioritizationFeeLamports: 2 })).toEqual({
      routeLamports: 5,
      paddingLamports: 2,
      requiredLamports: 5,
    });
    expect(calculateRouteCosts(null)).toEqual({
      routeLamports: 0,
      paddingLamports: 0,
      requiredLamports: 0,
    });
  });

  test("supports nearest rounding and applies the minimum only for a nonzero route", () => {
    expect(
      calculateRouteCosts(buildCosts(5), {
        paddingRounding: "round",
        requiredStrategy: "sum",
        baseRequiredLamports: 10,
      }),
    ).toEqual({ routeLamports: 5, paddingLamports: 1, requiredLamports: 16 });
    expect(calculateRouteCosts(buildCosts(5), { minPaddingLamports: 9 })).toEqual({
      routeLamports: 5,
      paddingLamports: 9,
      requiredLamports: 9,
    });
    expect(calculateRouteCosts(buildCosts(0), { minPaddingLamports: 9 })).toEqual({
      routeLamports: 0,
      paddingLamports: 0,
      requiredLamports: 0,
    });
  });

  test("keeps omitted and explicit defaults at the same fee boundary", () => {
    for (const options of [
      undefined,
      {},
      { paddingRounding: "ceil", requiredStrategy: "max" },
    ] as const) {
      expect(calculateRouteCosts(buildCosts(1), options)).toEqual({
        routeLamports: 1,
        paddingLamports: 1,
        requiredLamports: 1,
      });
      expect(calculateRouteCosts(buildCosts(-10), options)).toEqual({
        routeLamports: 0,
        paddingLamports: 0,
        requiredLamports: 0,
      });
    }
    expect(
      calculateRouteCosts(
        { signatureFeeLamports: null },
        { requiredStrategy: "sum", baseRequiredLamports: 10 },
      ),
    ).toEqual({
      routeLamports: 0,
      paddingLamports: 0,
      requiredLamports: 10,
    });
  });

  test("handles rent-heavy routes for user payer", () => {
    const costs = calculateRouteCosts(buildCosts(2_310_000), {
      paddingRatio: 0.25,
      paddingExtraLamports: 200_000,
      paddingRounding: "ceil",
      baseRequiredLamports: USER_SOL_MAX_BUFFER_LAMPORTS,
      requiredStrategy: "max",
    });

    expect(costs.routeLamports).toBe(2_310_000);
    expect(costs.paddingLamports).toBe(777_500);
    expect(costs.requiredLamports).toBe(2_310_000);
  });

  test("falls back to user SOL buffer when route has zero fees", () => {
    const costs = calculateRouteCosts(
      {},
      {
        paddingRatio: 0.25,
        paddingExtraLamports: 200_000,
        paddingRounding: "ceil",
        baseRequiredLamports: USER_SOL_MAX_BUFFER_LAMPORTS,
        requiredStrategy: "max",
      },
    );

    expect(costs.routeLamports).toBe(0);
    expect(costs.paddingLamports).toBe(200_000);
    expect(costs.requiredLamports).toBe(USER_SOL_MAX_BUFFER_LAMPORTS);
  });

  test("sums admin-required lamports with rent and padding", () => {
    const adminRequired = 5_000_000;
    const costs = calculateRouteCosts(
      {
        rentFeeLamports: 1_200_000,
        prioritizationFeeLamports: 150_000,
        signatureFeeLamports: 5_000,
      },
      {
        paddingRatio: 0.25,
        paddingRounding: "round",
        minPaddingLamports: DEFAULT_ROUTE_LAMPORTS_PADDING,
        baseRequiredLamports: adminRequired,
        requiredStrategy: "sum",
      },
    );

    expect(costs.routeLamports).toBe(1_355_000);
    expect(costs.paddingLamports).toBe(DEFAULT_ROUTE_LAMPORTS_PADDING);
    expect(costs.requiredLamports).toBe(1_355_000 + DEFAULT_ROUTE_LAMPORTS_PADDING + adminRequired);
  });
  test("treats non-finite padding as zero instead of propagating NaN or Infinity", () => {
    const infinite = calculateRouteCosts(buildCosts(1_000), {
      paddingRatio: Number.POSITIVE_INFINITY,
      baseRequiredLamports: 5_000,
    });
    expect(infinite.paddingLamports).toBe(0);
    expect(infinite.requiredLamports).toBe(5_000);

    const nan = calculateRouteCosts(buildCosts(1_000), {
      paddingExtraLamports: Number.NaN,
      requiredStrategy: "sum",
    });
    expect(nan.paddingLamports).toBe(0);
    expect(nan.requiredLamports).toBe(1_000);
  });
});
