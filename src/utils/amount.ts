import { formatAmount } from "./format-amount";

import { parseTokenAmount, TokenAmountError } from "@timbagame/protocol/amounts";

/** Why an amount was refused. "zero-percentage" has its own help text. */
export type AmountInputReason = "amount" | "zero-percentage";

/**
 * An amount that the user typed and that the bot refuses, for example a bad format or more
 * than the balance. The message is for the user. Other errors from amount code are bugs.
 */
export class AmountInputError extends Error {
  override name = "AmountInputError";
  readonly reason: AmountInputReason;

  constructor(message: string, reason: AmountInputReason = "amount", options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
  }
}

export interface ParseDecimalAmountNumberOptions {
  returnType?: "number";
  allowZero?: boolean;
}

export interface ParseDecimalAmountBigIntOptions {
  returnType: "bigint";
  allowZero?: boolean;
}

type ParseDecimalAmountOptions = ParseDecimalAmountNumberOptions | ParseDecimalAmountBigIntOptions;

export function parseDecimalAmount(value: string, decimals: number): number;
export function parseDecimalAmount(
  value: string,
  decimals: number,
  options: ParseDecimalAmountNumberOptions,
): number;
export function parseDecimalAmount(
  value: string,
  decimals: number,
  options: ParseDecimalAmountBigIntOptions,
): bigint;
export function parseDecimalAmount(
  value: string,
  decimals: number,
  options: ParseDecimalAmountOptions = {},
): number | bigint {
  let rawAmount: bigint;
  try {
    rawAmount = parseTokenAmount(value, decimals);
  } catch (error) {
    // A bad format or too many decimal places is user input. Bad decimals is a bug in token data.
    if (error instanceof TokenAmountError && error.code !== "decimals") {
      throw new AmountInputError(error.message, "amount", { cause: error });
    }
    throw error;
  }

  const allowZero = options.allowZero ?? false;
  if (!allowZero && rawAmount === 0n) {
    throw new AmountInputError("Amount must be greater than zero");
  }

  if (options.returnType === "bigint") {
    return rawAmount;
  }

  if (rawAmount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new AmountInputError("Amount is too large");
  }

  return Number(rawAmount);
}

export type TradeAmountParseResult =
  | { kind: "max" }
  | { kind: "percentage"; percentage: number }
  | { kind: "absolute"; normalized: string };

export const parseTradeAmountInput = (amount: string): TradeAmountParseResult => {
  const trimmed = amount.trim();

  if (!trimmed) {
    throw new AmountInputError("Amount cannot be empty");
  }

  const lower = trimmed.toLowerCase();
  if (lower === "max") {
    return { kind: "max" };
  }

  if (trimmed.includes("%")) {
    const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*%$/i.exec(trimmed);
    const percentage = Number(match?.[1]);
    if (!(percentage > 0 && percentage <= 100)) {
      throw new AmountInputError("Invalid percentage format");
    }

    return { kind: "percentage", percentage };
  }

  return { kind: "absolute", normalized: trimmed };
};

/** The raw token balance. Its decimals are the trade's own `decimals`, so one value sets both. */
export interface TradeTokenBalanceSnapshot {
  balance: number;
}

/**
 * The hint that names the SOL a trade must keep for fees, for example " (keep ~0.01 SOL for fees)".
 * Without a formatter it gives the raw lamports. A buffer of 0 or less keeps nothing, so it gives "".
 */
export const formatSolFeeBufferHint = (
  solFeeBufferLamports: number,
  formatSol?: (lamports: number) => string,
): string =>
  solFeeBufferLamports > 0
    ? ` (keep ~${
        formatSol ? `${formatSol(solFeeBufferLamports)} SOL` : `${solFeeBufferLamports} lamports`
      } for fees)`
    : "";

export interface EvaluateTradeAmountParams {
  amount: string;
  assetTicker: string;
  /** Supply the asset identity when a ticker can name either native SOL or a token. */
  isNativeSol?: boolean;
  decimals: number;
  solBalance: number;
  tokenBalance?: TradeTokenBalanceSnapshot;
  applySolFeeBuffer?: boolean;
  solFeeBufferLamports?: number;
  insufficientSolForFeesMessage?: string;
  insufficientSolBalanceMessage?: string;
  formatSol?: (lamports: number) => string;
  formatToken?: (amount: number, decimals: number) => string;
  omitSolFeeBufferHint?: boolean;
  userSolBufferLamports?: number;
  insufficientSolMaxBufferMessage?: string;
}

export interface EvaluateTradeAmountResult {
  kind: "max" | "percentage" | "absolute";
  rawAmount: number;
  displayAmount?: string;
  normalizedAmount: string;
}

export const evaluateTradeAmount = ({
  amount,
  assetTicker,
  isNativeSol = assetTicker === "SOL",
  decimals,
  solBalance,
  tokenBalance,
  applySolFeeBuffer = false,
  solFeeBufferLamports = 0,
  insufficientSolForFeesMessage = "Not enough SOL to cover purchase and fees",
  insufficientSolBalanceMessage = applySolFeeBuffer
    ? "Insufficient SOL balance for this purchase"
    : "Insufficient SOL balance",
  omitSolFeeBufferHint = false,
  formatSol,
  formatToken,
  userSolBufferLamports = 0,
  insufficientSolMaxBufferMessage,
}: EvaluateTradeAmountParams): EvaluateTradeAmountResult => {
  const parsed = parseTradeAmountInput(amount);
  const isSolAsset = isNativeSol;

  const getTokenSnapshot = (): TradeTokenBalanceSnapshot => {
    if (!tokenBalance || tokenBalance.balance <= 0) {
      throw new AmountInputError(`No ${assetTicker} balance found`);
    }
    return tokenBalance;
  };

  const resolveSolSpendable = (): number => {
    const spendable = applySolFeeBuffer
      ? Math.max(0, solBalance - solFeeBufferLamports)
      : solBalance;

    if (spendable <= 0) {
      const bufferHint =
        applySolFeeBuffer && !omitSolFeeBufferHint
          ? formatSolFeeBufferHint(solFeeBufferLamports, formatSol)
          : "";
      throw new AmountInputError(`${insufficientSolForFeesMessage}${bufferHint}`);
    }

    return spendable;
  };

  const formatDisplayAmount = (rawAmount: number): string | undefined => {
    if (isSolAsset) {
      return formatSol ? formatSol(rawAmount) : undefined;
    }

    return formatToken ? formatToken(rawAmount, decimals) : undefined;
  };

  if (parsed.kind === "max") {
    if (isSolAsset) {
      const spendableLamports = resolveSolSpendable();
      const bufferLamports = Math.max(0, userSolBufferLamports ?? 0);
      const availableLamports = spendableLamports - bufferLamports;

      if (availableLamports <= 0) {
        const formattedBuffer = formatSol?.(bufferLamports) ?? `${bufferLamports} lamports`;
        throw new AmountInputError(
          insufficientSolMaxBufferMessage ??
            `Not enough SOL to keep ${formattedBuffer} as a safety buffer when using max amount`,
        );
      }

      return {
        kind: "max",
        rawAmount: availableLamports,
        displayAmount: formatDisplayAmount(availableLamports),
        normalizedAmount: "max",
      };
    }

    const tokenSnapshot = getTokenSnapshot();
    const rawAmount = Math.floor(tokenSnapshot.balance);

    if (rawAmount <= 0) {
      throw new AmountInputError(`No ${assetTicker} balance found`);
    }

    return {
      kind: "max",
      rawAmount,
      displayAmount: formatDisplayAmount(rawAmount),
      normalizedAmount: "max",
    };
  }

  if (parsed.kind === "percentage") {
    const fraction = parsed.percentage / 100;

    if (isSolAsset) {
      const spendableLamports = resolveSolSpendable();
      const rawAmount = Math.floor(spendableLamports * fraction);

      if (rawAmount <= 0) {
        throw new AmountInputError("Percentage results in zero amount", "zero-percentage");
      }

      const formatted = formatAmount(rawAmount, decimals);

      return {
        kind: "percentage",
        rawAmount,
        displayAmount: formatDisplayAmount(rawAmount),
        normalizedAmount: formatted,
      };
    }

    const tokenSnapshot = getTokenSnapshot();
    const rawAmount = Math.floor(tokenSnapshot.balance * fraction);

    if (rawAmount <= 0) {
      throw new AmountInputError("Percentage results in zero amount", "zero-percentage");
    }

    const formatted = formatAmount(rawAmount, decimals);

    const displayOverride = formatDisplayAmount(rawAmount);
    const displayAmount = displayOverride ?? formatted;

    return {
      kind: "percentage",
      rawAmount,
      displayAmount,
      normalizedAmount: formatted,
    };
  }

  const rawAmount = parseDecimalAmount(parsed.normalized, decimals);

  if (isSolAsset) {
    const feeBuffer = applySolFeeBuffer ? solFeeBufferLamports : 0;
    if (rawAmount + feeBuffer > solBalance) {
      throw new AmountInputError(insufficientSolBalanceMessage);
    }

    return {
      kind: "absolute",
      rawAmount,
      displayAmount: formatDisplayAmount(rawAmount),
      normalizedAmount: parsed.normalized,
    };
  }

  const tokenSnapshot = getTokenSnapshot();
  if (rawAmount > tokenSnapshot.balance) {
    throw new AmountInputError("Insufficient token balance");
  }

  return {
    kind: "absolute",
    rawAmount,
    displayAmount: formatDisplayAmount(rawAmount),
    normalizedAmount: parsed.normalized,
  };
};

export interface PresentedTradeAmountResult {
  kind: EvaluateTradeAmountResult["kind"];
  rawAmount: number;
  normalizedAmount: string;
  displayAmount: string;
}

export const presentTradeAmount = (
  params: EvaluateTradeAmountParams,
): PresentedTradeAmountResult => {
  const evaluation = evaluateTradeAmount(params);
  const displayAmount =
    evaluation.displayAmount ||
    (evaluation.kind === "max" ? "max" : formatAmount(evaluation.rawAmount, params.decimals));

  return {
    kind: evaluation.kind,
    rawAmount: evaluation.rawAmount,
    normalizedAmount: evaluation.normalizedAmount,
    displayAmount,
  };
};
