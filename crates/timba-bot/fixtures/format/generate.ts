/**
 * Writes `format.json`: what the TypeScript bot makes of many values, for `src/format/tests.rs`.
 *
 * Run from the repository root: bun crates/timba-bot/fixtures/format/generate.ts
 */
import { join } from "node:path";
import {
  escapeHtml,
  formatAmount,
  formatCompactTokenDisplay,
  formatRate,
  formatSignedPercent,
  formatTokenDisplay,
  formatUsdValue,
  trimFixed,
} from "../../../../src/utils/format-amount";
import { formatDuration } from "../../../../src/utils/format-time";
import {
  resolveTokenDisplaySymbols,
  truncateTokenDisplay,
} from "../../../../src/utils/token-display";

process.env.TZ = "UTC";

let state = 1;
const next = () => {
  state = (state + 0x6d2b79f5) | 0;
  let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
};
const int = (limit: number) => Math.floor(next() * limit);
const pick = <T>(options: readonly T[]): T => options[int(options.length)]!;
const times = <T>(count: number, make: () => T) => Array.from({ length: count }, make);

// Numbers. JSON cannot hold NaN, infinity or -0, so each value is stored as its bits.
const bits = (value: number) => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  return view.getBigUint64(0).toString(16);
};
const fromBits = () => {
  const view = new DataView(new ArrayBuffer(8));
  view.setUint32(0, int(2 ** 32));
  view.setUint32(4, int(2 ** 32));
  return view.getFloat64(0);
};
const powers = Array.from({ length: 45 }, (_, index) => 10 ** (index - 22));
const numbers = [
  ...[0, -0, NaN, Infinity, -Infinity, 1, -1, 0.1 + 0.2, 1.005, 0.125, 0.375, -0.001, 1e21, 5e-324],
  ...[Number.MAX_VALUE, Number.MAX_SAFE_INTEGER, 2 ** 63, 2 ** 64, 1e-7, 1.5e-120, 0.996, 9.96],
  ...[999.95, 999.995, 999_949.99, 999_950, 9_999_999, 0.0499999, 0.05, 0.25, 9.999999e20, 1e300],
  ...powers.flatMap((power) => [power, power * (1 - Number.EPSILON), power * 9.995, -power / 3]),
  // A value that lies exactly between two decimals.
  ...times(150, () => (pick([1, -1]) * (2 * int(20_000) + 1)) / 2 ** (1 + int(12))),
  // The shortest text is a tie between two decimals.
  ...times(60, () => (2 * int(2 ** 32) * 2 ** 20 + int(2 ** 20) * 2 + 1) / pick([4, 8, 16])),
  ...times(60, () => (2 ** 53 + 2 * int(2 ** 32) + 1) * pick([1, 2, 5, 10, 50, 500])),
  // A decimal that a double can only approximate.
  ...times(150, () => Number(`${int(10 ** int(9))}.${int(10 ** int(9))}5`)),
  ...times(150, () => next() * 10 ** (int(30) - 12)),
  ...times(100, fromBits),
];
const compactAmount = (value: number) => {
  // `formatCompactAmount` in src/utils/game.ts is private, so this is its body.
  if (value >= 1_000_000) {
    const m = value / 1_000_000;
    return m >= 10 ? `${Math.round(m)}M` : `${m.toFixed(1)}M`;
  }
  if (value >= 1_000) {
    const k = value / 1_000;
    return k >= 10 ? `${Math.round(k)}k` : `${k.toFixed(1)}k`;
  }
  if (value >= 10) return `${Math.round(value)}`;
  if (value > 0) {
    const digits = 1 - Math.floor(Math.log10(value));
    if (digits > 100) return `${Number(value.toPrecision(2))}`;
    const twoSignificant = value.toFixed(digits);
    if (Number(twoSignificant) < 1) return twoSignificant.replace(/0+$/, "");
  }
  return value.toFixed(1);
};
const numberRows = numbers.map((value) => {
  const digits = pick([0, 1, 2, 2, 4, 6, 9, 12, 18, 100]);
  const max = pick([0, 2, 2, 3, 6, 9, 18]);
  const min = pick([0, 0, Math.min(2, max), max]);
  const decimals = int(10);
  return [
    bits(value),
    String(value),
    digits,
    value.toFixed(digits),
    min,
    max,
    value.toLocaleString("en-US", { minimumFractionDigits: min, maximumFractionDigits: max }),
    decimals,
    formatTokenDisplay(value, { decimals }),
    formatUsdValue(value),
    formatSignedPercent(value),
    formatRate(value),
    // The caller never has a negative amount or one that is not finite.
    value >= 0 && value < Infinity ? compactAmount(value) : null,
  ];
});

const amounts = times(400, () => {
  const raw = pick([
    ...["0", "1", "5", "999999999999", "18446744073709551615", "1000000", "1500000000"],
    ...times(7, () => String(BigInt(int(2 ** 32)) * BigInt(int(10 ** int(10))))),
  ]);
  const decimals = pick([0, 1, 2, 6, 8, 9, 12, 13, 18, 30, 255]);
  const rounded = formatAmount(raw, decimals, { maxFractionDigits: Math.min(decimals, 12) });
  return [raw, decimals, formatAmount(raw, decimals), bits(Number.parseFloat(rounded))];
});

const compact = [
  ...["", " ", "abc", "1,234", "12,345,678.9", " 5 ", "-1500", "-0.5", "0.05", "0.0000001", "1e3"],
  ...["999.999", "999999", "1.0000", "0.1234567", "1000", "1049.99", "Infinity", "NaN", "."],
  ...["1000000000000000000000000", "123.450", "-0", "1.5.2", "+7.50"],
  ...times(200, () => formatAmount(BigInt(int(2 ** 32)) * BigInt(int(10 ** int(10))), int(14))),
].map((text) => [text, formatCompactTokenDisplay(text)]);

const trimmed = [
  "1.500",
  "100",
  "1.000",
  "0.",
  "1e+21",
  "1.50e+20",
  "-0.00",
  "",
  ".50",
  "Infinity",
].map((text) => [text, trimFixed(text)]);

const durations = [
  ...[-5, 0, 1, 59, 60, 61, 3599, 3600, 3660, 5400, 86_399, 86_400, 172_800, 1e9],
  ...times(60, () => int(10 ** int(8))),
].map((seconds) => [seconds, formatDuration(seconds)]);

// `formatDate` and `formatCompactDate` in src/utils/game.ts are private, so these are their options.
const dates = [
  ...Array.from({ length: 12 }, (_, month) => Date.UTC(2025, month, 5 + month, month, month)),
  ...[0, -1, 946_684_799_999, 4_102_444_800_000, 1e15],
  ...times(40, () => 1_700_000_000_000 + int(2 ** 32) * 60),
].map((ms) => [
  ms,
  new Date(ms).toLocaleString("en-GB", {
    day: "2-digit",
    month: "2-digit",
    year: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }),
  new Date(ms)
    .toLocaleString("en-GB", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
    .replace(",", ""),
]);

// Text. Parts that join, combine, turn around or hide.
const parts = [
  ...[
    "a",
    "B",
    "z",
    "Z",
    "ñ",
    "n\u0303",
    "É",
    "ß",
    "ﬁ",
    "Ａ",
    "①",
    "9",
    "10",
    "-",
    "_",
    ".",
    "$",
    "&",
    "<",
  ],
  ...[
    " ",
    "  ",
    "\t",
    "\n",
    "\u00a0",
    "\u3000",
    "\u2028",
    "\u0085",
    "\ufeff",
    "\u200b",
    "\u00ad",
    "\u202e",
  ],
  ...[
    "🎲",
    "👩‍🚀",
    "🇦🇷",
    "🇦",
    "👍🏽",
    "❤️",
    "\u200d",
    "\ufe0f",
    "\u0301",
    "क्षि",
    "กำ",
    "각",
    "ᄀ",
    "ᅡ",
  ],
  ...["中", "日", "本", "Ω", "я", "ع", "\u0600", "\u{e0041}", "\u{1d173}", '"', "@", "…"],
];
const text = (length: number) => times(int(length) + 1, () => pick(parts)).join("");
const mints = [
  "So11111111111111111111111111111111111111112",
  " short ",
  "elevenchars",
  "",
  "0123456789",
];
const symbols = times(150, () => {
  const tokens = times(4, () => ({ ticker: pick(["AAA", " aaa", text(14)]), mint: pick(mints) }));
  return [tokens.map(({ ticker, mint }) => [ticker, mint]), resolveTokenDisplaySymbols(tokens)];
});
const truncated = times(200, () => {
  const [value, max] = [text(14), pick([0, 1, 5, 64])];
  return [value, max, truncateTokenDisplay(value, max)];
});
const letters = [
  "a",
  "A",
  "b",
  "B",
  "á",
  "ä",
  "z",
  "Z",
  "1",
  "2",
  "10",
  "$",
  "-",
  " ",
  "_",
  "ñ",
  "n",
  "é",
];
const compared = times(1500, () => {
  const word = () => (next() < 0.3 ? text(3) : times(1 + int(4), () => pick(letters)).join(""));
  const [left, right] = [word(), word()];
  return [left, right, Math.sign(left.localeCompare(right))];
});
const invisible: number[] = [];
for (let code = 0; code <= 0x10ffff; code++) {
  if (/[\p{Cc}\p{Cf}]/u.test(String.fromCodePoint(code))) invisible.push(code);
}
/** The first and last code of each range of other characters that show nothing. */
const blank: [number, number][] = [];
for (let code = 0; code <= 0x10ffff; code++) {
  const character = String.fromCodePoint(code);
  if (!/[\p{Default_Ignorable_Code_Point}\u2800]/u.test(character)) continue;
  if (/[\p{Cc}\p{Cf}]/u.test(character)) continue;
  const last = blank.at(-1);
  if (last?.[1] === code - 1) last[1] = code;
  else blank.push([code, code]);
}
const escaped = times(20, () => text(9)).map((value) => [value, escapeHtml(value)]);

const sections = {
  numbers: numberRows,
  amounts,
  compact,
  trimmed,
  durations,
  dates,
  symbols,
  truncated,
  compared,
  invisible: [invisible],
  blank,
  escaped,
};
const lines = Object.entries(sections).map(
  ([name, rows]) =>
    `"${name}": [\n${(rows as unknown[]).map((row) => JSON.stringify(row)).join(",\n")}\n]`,
);
await Bun.write(join(import.meta.dir, "format.json"), `{\n${lines.join(",\n")}\n}\n`);
