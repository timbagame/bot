export type FormatOptions = {
  maxFractionDigits?: number;
  trim?: boolean;
};

export type FormatTokenDisplayOptions = {
  decimals?: number;
};

export type FormatUsdValueOptions = {
  approximate?: boolean;
  minimumFractionDigits?: number;
  maximumFractionDigits?: number;
  fallback?: string;
};

const HTML_ESCAPE_LOOKUP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};

export function escapeHtml(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  const str = String(value);
  return str.replace(/[&<>"]/g, (char) => HTML_ESCAPE_LOOKUP[char] ?? char);
}

export function copyableHtml(value: unknown): string {
  return `<code>${escapeHtml(value)}</code>`;
}

function toBigIntString(value: number | string | bigint): { sign: string; digits: string } {
  if (typeof value === "bigint") {
    return value < 0n
      ? { sign: "-", digits: (-value).toString() }
      : { sign: "", digits: value.toString() };
  }
  if (typeof value === "number") {
    // value should represent an integer count of smallest units
    const rounded = Math.trunc(value);
    const sign = Object.is(rounded, -0) || rounded < 0 ? "-" : "";
    const digits = Math.abs(rounded).toString();
    return { sign, digits };
  }
  // string
  let s = value.trim();
  let sign = "";
  if (s.startsWith("-")) {
    sign = "-";
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }
  // ensure it's integer digits
  if (!/^\d+$/.test(s)) {
    // fallback: attempt to parse as number then to integer
    const n = Math.trunc(Number(value));
    const signn = Object.is(n, -0) || n < 0 ? "-" : "";
    const digits = Math.abs(n).toString();
    return { sign: signn, digits };
  }
  // strip leading zeros but leave at least one
  s = s.replace(/^0+(?=\d)/, "");
  return { sign, digits: s };
}

export function formatAmount(
  raw: number | string | bigint,
  decimals: number,
  opts: FormatOptions = {},
): string {
  const { maxFractionDigits = decimals, trim = true } = opts;
  const { sign, digits } = toBigIntString(raw);

  // Always reserve at least one digit before the decimal point.
  const padded = digits.padStart(decimals + 1, "0");
  let integerPart = decimals === 0 ? padded : padded.slice(0, -decimals) || "0";
  const fractional = decimals === 0 ? "" : padded.slice(-decimals);
  const desired = Math.max(0, Math.min(maxFractionDigits, decimals));
  let fractionalOut = fractional.slice(0, desired);
  if ((fractional[desired] ?? "") >= "5") {
    const width = fractionalOut.length;
    const rounded = (BigInt(integerPart + fractionalOut) + 1n).toString().padStart(width + 1, "0");
    const split = rounded.length - width;
    integerPart = rounded.slice(0, split);
    fractionalOut = rounded.slice(split);
  }
  if (trim) fractionalOut = fractionalOut.replace(/0+$/, "");
  return sign + integerPart + (fractionalOut ? "." + fractionalOut : "");
}

export function formatTokenDisplay(value: number, options: FormatTokenDisplayOptions = {}): string {
  if (!Number.isFinite(value)) {
    return "0";
  }

  const decimals = options.decimals ?? NaN;
  let precision: number;
  if (Number.isFinite(decimals)) {
    precision = Math.max(0, Math.min(Math.trunc(decimals), 6));
  } else {
    const decimal = value.toString();
    // A negative exponent here means more fractional places than we can display.
    precision = decimal.includes("e-") ? 6 : Math.min(decimal.split(".")[1]?.length ?? 0, 6);
  }

  const maximumFractionDigits = precision;
  const minimumFractionDigits = Number.isInteger(value) ? 0 : Math.min(maximumFractionDigits, 6);

  return value.toLocaleString("en-US", {
    minimumFractionDigits,
    maximumFractionDigits,
  });
}

export function formatCompactTokenDisplay(value: string | number): string {
  if (value === null || value === undefined) {
    return "0";
  }

  const rawString = String(value);
  const normalized = rawString.replace(/,/g, "").trim();
  const numeric = Number(normalized);

  if (!Number.isFinite(numeric)) {
    return rawString;
  }

  const sign = numeric < 0 ? "-" : "";
  let absValue = Math.abs(numeric);

  let suffix = "";
  for (const nextSuffix of ["k", "M", "B", "T", "P", "E"]) {
    if (absValue < 1000) break;
    absValue /= 1000;
    suffix = nextSuffix;
  }

  if (suffix === "") {
    const [, fractional = ""] = normalized.split(".");
    const trimmedFraction = fractional.replace(/0+$/, "");
    const precision = Math.min(trimmedFraction.length, 6);

    if (precision > 0) {
      return formatTokenDisplay(numeric, { decimals: precision });
    }

    return `${sign}${Math.trunc(Math.abs(numeric)).toLocaleString("en-US")}`;
  }

  const truncated = Math.floor(absValue * 10) / 10;
  return `${sign}${trimFixed(truncated.toFixed(1))}${suffix}`;
}

export function formatUsdValue(value: number, options: FormatUsdValueOptions = {}): string {
  const {
    approximate = false,
    minimumFractionDigits = 0,
    maximumFractionDigits = 2,
    fallback,
  } = options;

  const formatterOptions = {
    minimumFractionDigits,
    maximumFractionDigits,
  } as const;

  const resolvedFallback =
    fallback ??
    (approximate
      ? `≈ $${(0).toLocaleString("en-US", formatterOptions)}`
      : (0).toLocaleString("en-US", formatterOptions));

  if (!Number.isFinite(value)) {
    return resolvedFallback;
  }

  const formatted = value.toLocaleString("en-US", formatterOptions);

  return approximate ? `≈ $${formatted}` : formatted;
}

export function trimFixed(value: string): string {
  // Trim only a decimal fraction. Integer and exponent digits are significant.
  return value.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}

export function formatSignedPercent(value: number): string {
  if (!Number.isFinite(value) || value === 0) {
    return "0%";
  }

  const magnitude = Math.abs(value);
  const sign = Math.sign(value) === 1 ? "+" : "-";
  const abs = magnitude * 100;
  if (!Number.isFinite(abs)) {
    // A finite ratio can overflow when converted to a percentage. Scale its exponent instead.
    const [coefficient, exponent] = magnitude.toExponential().split("e+");
    return `${sign}${coefficient}e+${Number(exponent) + 2}%`;
  }
  const wholePercent = Math.trunc(abs);
  const digits = abs.toFixed(wholePercent >= 10 ? 1 : 2);
  return `${sign}${trimFixed(digits)}%`;
}

const RATE_PRECISION = [
  [0.01, 4],
  [0.0001, 6],
  [0.000001, 8],
  [0.00000001, 10],
  [0.000000000001, 12],
] as const;

export function formatRate(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return "0";
  }

  const precision = RATE_PRECISION.find(([minimum]) => value >= minimum)?.[1];
  return precision === undefined ? value.toExponential(2) : trimFixed(value.toFixed(precision));
}
