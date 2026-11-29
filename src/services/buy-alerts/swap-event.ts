import { LAMPORTS_PER_SOL, WSOL_MINT } from "../../utils/constants";
import type { BuyEvent } from "./types";

export type SwapBuyInput = {
  signature: string;
  trader: string;
  inputMint: string;
  outputMint: string;
  inputAmountRaw: string;
  inputDecimals?: number;
  inputTicker?: string;
  outputAmountRaw: string;
  outputDecimals: number;
};

export function buyEventFromSwap(input: SwapBuyInput): BuyEvent | null {
  const signature = input.signature.trim();
  const trader = input.trader.trim();
  const outputMint = input.outputMint.trim();
  if (!signature || !trader || !outputMint) {
    return null;
  }

  const decimals = Number.isFinite(input.outputDecimals) ? Math.max(0, input.outputDecimals) : 0;
  const tokenAmount = Number(input.outputAmountRaw) / 10 ** decimals;
  if (!Number.isFinite(tokenAmount) || tokenAmount <= 0) {
    return null;
  }

  const inputMint = input.inputMint.trim();
  const requestedDecimals = input.inputDecimals ?? NaN;
  const inputDecimals = Number.isFinite(requestedDecimals)
    ? Math.max(0, Math.trunc(requestedDecimals))
    : inputMint === WSOL_MINT
      ? 9
      : 0;
  const rawIn = Number(input.inputAmountRaw);
  const inputAmount = Number.isFinite(rawIn) && rawIn > 0 ? rawIn / 10 ** inputDecimals : null;
  let solAmount: number | null = null;
  if (inputMint === WSOL_MINT) {
    if (Number.isFinite(rawIn) && rawIn > 0) {
      solAmount = rawIn / LAMPORTS_PER_SOL;
    }
  }

  const inputSymbol = input.inputTicker?.trim() || (inputMint === WSOL_MINT ? "SOL" : null);

  return {
    signature,
    mint: outputMint,
    trader,
    solAmount,
    inputAmount,
    inputSymbol,
    tokenAmount,
    dex: "unknown",
    dexId: "jupiter",
    quoteSymbol: inputSymbol,
  };
}
