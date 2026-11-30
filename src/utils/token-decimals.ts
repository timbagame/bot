/** SPL mints store decimal precision in a single unsigned byte. */
export const MAX_MINT_DECIMALS = 255;

// Number.isInteger never converts its argument, so it is true only for a number.
const isInteger = (value: unknown): value is number => Number.isInteger(value);

export const isMintDecimals = (value: unknown): value is number =>
  isInteger(value) && value >= 0 && value <= MAX_MINT_DECIMALS;
