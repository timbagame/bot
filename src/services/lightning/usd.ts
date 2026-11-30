import { DepositInputError } from "./fixedfloat";

export type DepositMarket = { btcUsd: number; minSats: number; maxSats: number };
export const usdLabel = (value: string | number) =>
  `$${Number(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function depositUsdLimits(market: DepositMarket) {
  return {
    min: Math.ceil((market.minSats * market.btcUsd) / 1e6) / 100,
    max: Math.floor((market.maxSats * market.btcUsd) / 1e6) / 100,
  };
}

export function usdToSats(input: string, market: DepositMarket): string {
  const normalized = input.trim().replace(/^\$/, "");
  const usd = Number(normalized);
  if (!/^\d+(\.\d{1,2})?$/.test(normalized) || usd <= 0)
    throw new DepositInputError("Enter a positive USD amount, such as 20 or 20.50.");
  const { min, max } = depositUsdLimits(market);
  if (usd < min || usd > max)
    throw new DepositInputError(`Choose an amount between ${usdLabel(min)} and ${usdLabel(max)}.`);
  // Convert the decimal input to cents before scaling to avoid one extra sat at a boundary.
  const cents = Math.round(usd * 100);
  const sats = Math.ceil((cents * 1e6) / market.btcUsd);
  if (!Number.isSafeInteger(sats) || sats < market.minSats || sats > market.maxSats)
    throw new DepositInputError("The deposit limits have changed. Choose another amount.");
  return String(sats);
}

export function depositUsdPresets(market: DepositMarket): number[] {
  const { min, max } = depositUsdLimits(market);
  const candidates = [
    10,
    25,
    50,
    Math.ceil(min / 5) * 5,
    100,
    250,
    500,
    1000,
    2500,
    5000,
    10000,
    25000,
  ];
  return [...new Set(candidates)]
    .filter((amount) => amount >= min && amount <= max)
    .slice(0, 3)
    .sort((a, b) => a - b);
}
