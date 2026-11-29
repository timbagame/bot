/** SPL mints store decimal precision in a single unsigned byte. */
export const MAX_MINT_DECIMALS = 255;

export const isMintDecimals = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_MINT_DECIMALS;
