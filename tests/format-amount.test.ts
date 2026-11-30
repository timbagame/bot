import { test, expect } from "bun:test";
import fc from "fast-check";
import {
  copyableHtml,
  escapeHtml,
  formatAmount,
  formatCompactTokenDisplay,
  formatRate,
  formatSignedPercent,
  formatTokenDisplay,
  formatUsdValue,
} from "../src/utils/format-amount";
import type { FormatOptions } from "../src/utils/format-amount";

test("formatSignedPercent keeps a compact signed label", () => {
  expect(formatSignedPercent(0.184)).toBe("+18.4%");
  expect(formatSignedPercent(-0.0646)).toBe("-6.46%");
  expect(formatSignedPercent(0)).toBe("0%");
});

test.each<[number, string]>([
  [-0, "0%"],
  [0.00001, "+0%"],
  [0.0104, "+1.04%"],
  [0.0999, "+9.99%"],
  [0.1, "+10%"],
  [0.10051, "+10.1%"],
  [-0.10051, "-10.1%"],
  [1e28, "+1e+30%"],
  [1e307, "+1e+309%"],
  [-1e307, "-1e+309%"],
  [Number.MAX_VALUE, "+1.7976931348623157e+310%"],
])("formatSignedPercent(%p) is %s", (value, expected) => {
  expect(formatSignedPercent(value)).toBe(expected);
});

test("copyableHtml wraps escaped text in a Telegram tap-to-copy code tag", () => {
  expect(copyableHtml("4.006348202")).toBe("<code>4.006348202</code>");
  expect(copyableHtml('5 & <x> "y"')).toBe("<code>5 &amp; &lt;x&gt; &quot;y&quot;</code>");
  expect(copyableHtml(undefined)).toBe("<code></code>");
});

test("escapeHtml displays missing values as blank and keeps a numeric zero", () => {
  expect(escapeHtml(null)).toBe("");
  expect(escapeHtml(0)).toBe("0");
});

test("formatAmount formats basic integer", () => {
  expect(formatAmount(123456, 5)).toBe("1.23456");
});

test("formatAmount rounds and trims fractional digits", () => {
  expect(formatAmount(123456n, 5, { maxFractionDigits: 2 })).toBe("1.23");
});

test("formatAmount rounds with carry into integer part", () => {
  expect(formatAmount(199999n, 5, { maxFractionDigits: 2 })).toBe("2");
});

test("formatAmount handles negative amounts", () => {
  expect(formatAmount(-123400n, 2)).toBe("-1234");
});

test("formatAmount respects trim option", () => {
  expect(formatAmount(1200, 3, { trim: false })).toBe("1.200");
});

test("formatAmount rounds when no fractional digits requested", () => {
  expect(formatAmount(15, 1, { maxFractionDigits: 0 })).toBe("2");
});

test("formatAmount parses string inputs with whitespace", () => {
  expect(formatAmount(" -00123", 2)).toBe("-1.23");
});

test("formatAmount handles explicit plus sign prefix", () => {
  expect(formatAmount("+00045", 2)).toBe("0.45");
});

test("formatAmount falls back to numeric parsing when string has decimals", () => {
  expect(formatAmount("12.34", 2)).toBe("0.12");
});

test("formatAmount rounds fractional carry when integer part is empty", () => {
  expect(formatAmount(5, 3, { maxFractionDigits: 2 })).toBe("0.01");
});

test.each([
  [15n, 2, 1, "0.2"],
  [-15n, 2, 1, "-0.2"],
  [105n, 3, 2, "0.11"],
  [-105n, 3, 2, "-0.11"],
] as const)(
  "formatAmount keeps a leading zero when rounding %p below one unit",
  (raw, decimals, maxFractionDigits, expected) => {
    expect(formatAmount(raw, decimals, { maxFractionDigits })).toBe(expected);
  },
);

test.each([
  ["unknown scale", 5n, NaN, "0"],
  ["negative amount and unknown scale", -5n, NaN, "-0"],
  ["fractional positive scale", 5n, 0.5, "0"],
  ["fractional negative scale", -5n, -0.5, "-1"],
] as const)("formatAmount preserves the fallback amount for %s", (_label, raw, scale, expected) => {
  expect(formatAmount(raw, scale)).toBe(expected);
});

test("formatAmount shows tiny non-zero values with full precision by default", () => {
  expect(formatAmount(1, 9)).toBe("0.000000001");
  expect(formatAmount(5, 9)).toBe("0.000000005");
  expect(formatAmount(1234, 9)).toBe("0.000001234");
});

test("formatAmount default maxFractionDigits equals decimals", () => {
  expect(formatAmount(1500000000, 9)).toBe("1.5");
  expect(formatAmount(1000000, 6)).toBe("1");
  expect(formatAmount(1, 18)).toBe("0.000000000000000001");
});

test("formatAmount reports an infinite scale as invalid instead of an allocation error", () => {
  const invalidScale = () => formatAmount(15n, Infinity);
  expect(invalidScale).toThrow(RangeError);
  expect(invalidScale).toThrow(/Infinity/i);
});

test.each<[string, number | bigint | string, number, FormatOptions, string]>([
  ["number zero", 0, 2, { trim: false }, "0.00"],
  ["negative number zero", -0, 2, { trim: false }, "-0.00"],
  ["negative fraction truncates to negative zero", -0.9, 2, {}, "-0"],
  ["negative number", -123, 2, {}, "-1.23"],
  ["bigint zero", 0n, 2, {}, "0"],
  ["unsigned integer string", "00123", 2, {}, "1.23"],
  ["negative integer string", " -00123 ", 2, {}, "-1.23"],
  ["positive integer string", " +00123 ", 2, {}, "1.23"],
  ["large unsigned integer string", " 9007199254740993 ", 2, {}, "90071992547409.93"],
  ["large negative integer string", " -9007199254740993 ", 2, {}, "-90071992547409.93"],
  ["large positive integer string", " +9007199254740993 ", 2, {}, "90071992547409.93"],
  ["negative decimal string", "-12.9", 2, {}, "-0.12"],
  ["negative decimal string truncates to negative zero", "-0.9", 2, {}, "-0"],
  ["positive decimal string truncates to zero", "+0.9", 2, {}, "0"],
  ["no token decimals", 123n, 0, { trim: false }, "123"],
  ["a scale below one retains the zero integer placeholder", 25n, 0.5, {}, "0"],
  ["a trailing minus is not a sign prefix", "12-", 0, {}, "NaN"],
  ["a trailing plus is not a sign prefix", "12+", 0, {}, "NaN"],
  [
    "fractional precision truncates display width without rounding",
    199n,
    2,
    { maxFractionDigits: 1.5 },
    "1.9",
  ],
  [
    "an unspecified numeric precision does not erase the whole amount",
    -199n,
    2,
    { maxFractionDigits: NaN },
    "-1",
  ],
  ["below the whole-unit rounding boundary", 149n, 2, { maxFractionDigits: 0 }, "1"],
  ["at the whole-unit rounding boundary", 150n, 2, { maxFractionDigits: 0 }, "2"],
  [
    "rounds a negative amount away from zero at the boundary",
    -150n,
    2,
    { maxFractionDigits: 0 },
    "-2",
  ],
  ["at the fractional rounding boundary", 9995n, 3, { maxFractionDigits: 2, trim: false }, "10.00"],
  ["below the fractional rounding boundary", 9994n, 3, { maxFractionDigits: 2 }, "9.99"],
  [
    "carry into the first visible fractional digit",
    95n,
    4,
    { maxFractionDigits: 3, trim: false },
    "0.010",
  ],
  [
    "bigint above Number.MAX_SAFE_INTEGER",
    -123456789012345678901234567890n,
    6,
    {},
    "-123456789012345678901234.56789",
  ],
])("formatAmount handles %s", (_label, raw, decimals, options, expected) => {
  expect(formatAmount(raw, decimals, options)).toBe(expected);
});

test("formatAmount rounds and pads exact bigint amounts", () => {
  fc.assert(
    fc.property(
      fc.bigInt({ min: -(10n ** 35n), max: 10n ** 35n }),
      fc.integer({ min: 0, max: 18 }),
      fc.integer({ min: 0, max: 18 }),
      (raw, decimals, maxFractionDigits) => {
        const shown = Math.min(decimals, maxFractionDigits);
        const factor = 10n ** BigInt(decimals - shown);
        const magnitude = raw < 0n ? -raw : raw;
        const rounded = (magnitude + factor / 2n) / factor;
        const scale = 10n ** BigInt(shown);
        const sign = raw < 0n ? "-" : "";
        const fraction = (rounded % scale).toString().padStart(shown, "0");
        const expected = `${sign}${rounded / scale}${shown === 0 ? "" : `.${fraction}`}`;
        expect(formatAmount(raw, decimals, { maxFractionDigits, trim: false })).toBe(expected);
      },
    ),
    { seed: 451 },
  );
});

test("formatTokenDisplay respects provided decimals", () => {
  expect(
    formatTokenDisplay(1.2, {
      decimals: 4,
    }),
  ).toBe("1.2000");
});

test("formatTokenDisplay infers precision when decimals are omitted", () => {
  expect(formatTokenDisplay(1234.567)).toBe("1,234.567");
});

test("formatTokenDisplay clamps to six fractional digits", () => {
  expect(
    formatTokenDisplay(0.123456789, {
      decimals: 9,
    }),
  ).toBe("0.123457");
});

test("formatTokenDisplay handles non-finite values", () => {
  expect(formatTokenDisplay(Number.NaN)).toBe("0");
});

test.each<[number, number | undefined, string]>([
  [1000, undefined, "1,000"],
  [1.002, undefined, "1.002"],
  [1.002, Number.POSITIVE_INFINITY, "1.002"],
  [1.002, 0, "1"],
  [1e-7, undefined, "0"],
  [5e-7, undefined, "0"],
  [5e-7, Number.NaN, "0"],
  [5e-7, 6, "0.000001"],
  [-1.2e-10, undefined, "-0.0000"],
  [1.2e-100, undefined, "0.0000"],
  [-1.2e-200, undefined, "-0.0000"],
])("formatTokenDisplay(%p) with %p decimals is %s", (value, decimals, expected) => {
  expect(formatTokenDisplay(value, decimals === undefined ? {} : { decimals })).toBe(expected);
});

test("formatCompactTokenDisplay abbreviates thousands", () => {
  expect(formatCompactTokenDisplay("267,980")).toBe("267.9k");
});

test("formatCompactTokenDisplay preserves small decimal values", () => {
  expect(formatCompactTokenDisplay("12.3400")).toBe("12.34");
  expect(formatCompactTokenDisplay("0.000123")).toBe("0.000123");
});

test("formatCompactTokenDisplay keeps integers under one thousand intact", () => {
  expect(formatCompactTokenDisplay("950")).toBe("950");
});

test("formatCompactTokenDisplay handles negative numbers", () => {
  expect(formatCompactTokenDisplay(-15500)).toBe("-15.5k");
});

test("formatCompactTokenDisplay scales to large suffixes", () => {
  expect(formatCompactTokenDisplay(2_500_000_000)).toBe("2.5B");
  expect(formatCompactTokenDisplay(1_000_000_000_000_000)).toBe("1P");
});

test.each<[string | number, string]>([
  [1.02e40, "1.02e+22E"],
  [-1.02e40, "-1.02e+22E"],
  [" 1.02e+40 ", "1.02e+22E"],
])("formatCompactTokenDisplay keeps the exponent mantissa for %p", (value, expected) => {
  expect(formatCompactTokenDisplay(value)).toBe(expected);
});

test.each<[number | string, string]>([
  [999, "999"],
  [1_000, "1k"],
  [" 2,345.99 ", "2.3k"],
  [10_010, "10k"],
  [2_300_000, "2.3M"],
  [2_300_000_000_000, "2.3T"],
  [1_000_000_000_000_000_000, "1E"],
  ["1,000,000,000,000,000,000,000", "1000E"],
  ["-0.10500", "-0.105"],
  [" 12.3400 ", "12.34"],
  ["-0", "0"],
  ["-0.00000005", "-0.000000"],
  ["0.100000000000000003", "0.100000"],
  ["", "0"],
  ["  23 - ", "  23 - "],
  ["  23 + ", "  23 + "],
])("formatCompactTokenDisplay(%p) is %s", (value, expected) => {
  expect(formatCompactTokenDisplay(value)).toBe(expected);
});

test("formatCompactTokenDisplay falls back to raw string for invalid numbers", () => {
  expect(formatCompactTokenDisplay("not-a-number")).toBe("not-a-number");
  expect(formatCompactTokenDisplay(" ")).toBe("0");
});

test("formatUsdValue omits trailing decimals for integer values", () => {
  expect(formatUsdValue(1250)).toBe("1,250");
});

test("formatUsdValue keeps significant decimals for non-integer values", () => {
  expect(formatUsdValue(12.5)).toBe("12.5");
});

test("formatUsdValue formats approximate amounts without padding", () => {
  expect(formatUsdValue(42, { approximate: true })).toBe("≈ $42");
});

test("formatUsdValue uses the same rounding when marked approximate", () => {
  expect(
    formatUsdValue(0.345, {
      approximate: true,
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    }),
  ).toBe("≈ $0.35");
});

test("formatUsdValue respects maximum fractional digits with trimming", () => {
  expect(
    formatUsdValue(1.234, {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    }),
  ).toBe("1.23");
  expect(
    formatUsdValue(1.2, {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    }),
  ).toBe("1.2");
});

test("formatUsdValue uses fallback when input is not finite", () => {
  expect(formatUsdValue(Number.NaN, { fallback: "n/a" })).toBe("n/a");
});

test("formatUsdValue default fallback respects fractional digit options", () => {
  expect(
    formatUsdValue(Number.NaN, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }),
  ).toBe("0.00");
});

test("formatUsdValue approximate fallback includes currency and fraction digits", () => {
  expect(
    formatUsdValue(Number.POSITIVE_INFINITY, {
      approximate: true,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }),
  ).toBe("≈ $0.00");
});

test("formatRate renders tiny values without scientific notation", () => {
  expect(formatRate(8e-12)).toBe("0.000000000008");
  expect(formatRate(3.456e-9)).toBe("0.000000003456");
});

test("formatRate uses ten decimals for values between 1e-8 and 1e-6", () => {
  expect(formatRate(2.5e-7)).toBe("0.00000025");
  expect(formatRate(1e-8)).toBe("0.00000001");
});

test("formatRate returns 0 for non-positive and non-finite rates", () => {
  expect(formatRate(0)).toBe("0");
  expect(formatRate(-1.5)).toBe("0");
  expect(formatRate(Number.NaN)).toBe("0");
  expect(formatRate(Number.POSITIVE_INFINITY)).toBe("0");
});

test("formatCompactTokenDisplay treats missing values as zero and keeps non-numeric text", () => {
  expect(formatCompactTokenDisplay(null as unknown as string)).toBe("0");
  expect(formatCompactTokenDisplay(undefined as unknown as number)).toBe("0");
  expect(formatCompactTokenDisplay("n/a")).toBe("n/a");
});

test("formatRate falls back to exponential for extremely small values", () => {
  expect(formatRate(4e-13)).toBe("4.00e-13");
});

test.each<[number, string]>([
  [1.23456, "1.2346"],
  [1, "1"],
  [0.123456, "0.1235"],
  [0.01, "0.01"],
  [0.00987654, "0.009877"],
  [0.0001, "0.0001"],
  [0.0000987654, "0.00009877"],
  [0.000001, "0.000001"],
  [0.000000987654, "0.0000009877"],
  [0.00000001, "0.00000001"],
  [0.00000000987654, "0.000000009877"],
  [0.000000000001, "0.000000000001"],
  [0.0000000000004, "4.00e-13"],
  [1.23e30, "1.23e+30"],
])("formatRate(%p) is %s", (value, expected) => {
  expect(formatRate(value)).toBe(expected);
});
