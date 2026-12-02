import type { WalletManager } from "../../utils/wallet";
import type { SwapQuote } from "../../utils/swap-manager";
import type { buildTransactionLinkMessage } from "../../utils/network-detector";
import type { getPendingTransaction } from "../../utils/user-state";
import { INPUT_TIMEOUT_MS } from "../../utils/constants";
import { TransactionOutcomeUnknownError } from "../../utils/errors/transaction-outcome";
import { deliverConfirmedWalletTransaction } from "./confirmed-wallet-transaction";

export type SolConversionValidationResult =
  | { status: "ok"; formattedAmount?: string }
  | { status: "insufficient"; formattedAmount: string }
  | { status: "empty"; formattedAmount?: string };

export type SolConversionFlowOutcome =
  | (ConfirmedConversion & { formattedAmount?: string })
  | { status: "insufficient"; formattedAmount: string }
  | { status: "empty"; formattedAmount?: string }
  | { status: "unknown" }
  | { status: "error" };

type ConfirmedConversion = { status: "success"; signature: string; deliveryFailed?: true };

export interface SolConversionFlowConfig {
  telegramId: bigint;
  ensureProceed: () => Promise<SolConversionValidationResult>;
  perform: () => Promise<{ signature: string; amountLamports?: number }>;
  onProcessing: (formattedAmount?: string) => Promise<void>;
  onSuccess: (details: {
    signature: string;
    formattedAmount: string;
    solscanUrl?: string | null;
  }) => Promise<void>;
  onInsufficient?: (formattedAmount: string) => Promise<void>;
  onEmpty?: (formattedAmount?: string) => Promise<void>;
  onError?: (error: unknown, formattedAmount?: string) => Promise<void>;
  formatAmount: (lamports: number) => string;
  initialAmountLamports?: number;
  handleEmptyError?: (error: unknown) => boolean;
  networkOverride?: string | null;
}

export type WrapFlowResult = ConfirmedConversion | { status: "insufficient" | "unknown" | "error" };

export type WrapFlowHandlers = {
  onProcessing: (formattedAmount: string) => Promise<void>;
  onSuccess: (details: {
    signature: string;
    formattedAmount: string;
    solscanUrl?: string | null;
  }) => Promise<void>;
  onInsufficientBalance: (formattedAmount: string) => Promise<void>;
  onError?: (error: unknown, formattedAmount: string) => Promise<void>;
};

export type UnwrapFlowResult =
  | (ConfirmedConversion & { formattedAmount?: string })
  | { status: "empty"; formattedAmount?: string }
  | { status: "unknown" | "error" };

export type UnwrapFlowHandlers = {
  expectedAmountLamports?: number;
  unwrapLamports?: number;
  expectedFullBalanceLamports?: number;
  onProcessing: (formattedAmount?: string) => Promise<void>;
  onNoBalance: () => Promise<void>;
  onSuccess: (details: {
    signature: string;
    formattedAmount: string;
    solscanUrl?: string | null;
  }) => Promise<void>;
  onError?: (error: unknown) => Promise<void>;
};

const SOL_CONVERSION_TOASTS = {
  wrap: {
    success: "✅ Wrapped SOL to WSOL",
    insufficient: "❌ Not enough SOL",
    unknown: "⏳ Wrap still confirming. It may still go through.",
    error: "❌ Wrap failed",
  },
  unwrap: {
    success: "✅ Unwrapped WSOL to SOL",
    empty: "ℹ️ No WSOL to unwrap",
    unknown: "⏳ Unwrap still confirming. It may still go through.",
    error: "❌ Unwrap failed",
  },
} as const;

/** The callback toast for a finished wrap or unwrap, shared by every wrap and unwrap button. */
export const solConversionToast = (
  conversion:
    | { kind: "wrap"; status: WrapFlowResult["status"] }
    | { kind: "unwrap"; status: UnwrapFlowResult["status"] },
): string => {
  // A switch with no default: an unknown kind gives no toast text, so a test sees it.
  switch (conversion.kind) {
    case "wrap":
      return SOL_CONVERSION_TOASTS.wrap[conversion.status];
    case "unwrap":
      return SOL_CONVERSION_TOASTS.unwrap[conversion.status];
  }
};

export type PendingTransactionValidationResult<T> =
  { status: "success"; transaction: T } | { status: "expired" } | { status: "unauthorized" };

export type PendingSwapTransaction = {
  type: "swap";
  userId: string;
  fromToken: string;
  toToken: string;
  amount: string;
  rawAmount: string;
  inputDecimals: number;
  outputDecimals: number;
  cancelCallback: string;
  quote: SwapQuote;
};

export type CreateSolConversionUtilitiesOptions = {
  wallet: WalletManager;
  clearWalletCache: (telegramId: bigint) => void | Promise<void>;
  buildTransactionLinkMessage: typeof buildTransactionLinkMessage;
  getPendingTransaction: typeof getPendingTransaction;
  getSolFeeBufferLamports: () => number;
};

export const createSolConversionUtilities = ({
  wallet,
  clearWalletCache,
  buildTransactionLinkMessage,
  getPendingTransaction,
  getSolFeeBufferLamports,
}: CreateSolConversionUtilitiesOptions) => {
  const executeSolConversionFlow = async ({
    telegramId,
    ensureProceed,
    perform,
    onProcessing,
    onSuccess,
    onInsufficient,
    onEmpty,
    onError,
    formatAmount,
    initialAmountLamports,
    handleEmptyError,
    networkOverride,
  }: SolConversionFlowConfig): Promise<SolConversionFlowOutcome> => {
    const validation = await ensureProceed();

    if (validation.status === "insufficient") {
      await onInsufficient?.(validation.formattedAmount);
      return { status: "insufficient", formattedAmount: validation.formattedAmount };
    }

    if (validation.status === "empty") {
      await onEmpty?.(validation.formattedAmount);
      return { status: "empty", formattedAmount: validation.formattedAmount };
    }

    const processingAmount =
      validation.formattedAmount ??
      (initialAmountLamports !== undefined ? formatAmount(initialAmountLamports) : undefined);

    await onProcessing(processingAmount);

    let confirmation: Awaited<ReturnType<SolConversionFlowConfig["perform"]>>;
    try {
      confirmation = await perform();
    } catch (error) {
      if (handleEmptyError?.(error)) {
        await onEmpty?.(validation.formattedAmount);
        return { status: "empty", formattedAmount: validation.formattedAmount };
      }

      if (onError) {
        await onError(error, processingAmount);
        return error instanceof TransactionOutcomeUnknownError
          ? { status: "unknown" }
          : { status: "error" };
      }

      throw error;
    }

    const { signature } = confirmation;
    let formattedAmount: string | undefined;
    const delivered = await deliverConfirmedWalletTransaction(
      signature,
      () => clearWalletCache(telegramId),
      async () => {
        const amount = confirmation.amountLamports ?? initialAmountLamports;
        if (amount === undefined || !Number.isFinite(amount) || amount <= 0) {
          throw new Error("Invalid amount returned for confirmed transaction");
        }
        formattedAmount = formatAmount(amount);
        const { solscanUrl } = buildTransactionLinkMessage({
          signature,
          networkOverride: networkOverride ?? process.env["RPC_URL"],
        });
        await onSuccess({ signature, formattedAmount, solscanUrl });
      },
    );
    return {
      status: "success",
      signature,
      formattedAmount,
      ...(delivered ? {} : { deliveryFailed: true }),
    };
  };

  const executeWrapFlow = async (
    telegramId: bigint,
    amountLamports: number,
    handlers: WrapFlowHandlers,
  ): Promise<WrapFlowResult> => {
    if (!Number.isFinite(amountLamports) || amountLamports <= 0) {
      throw new Error("Wrap amount must be greater than zero");
    }

    const onError = handlers.onError;
    const result = await executeSolConversionFlow({
      telegramId,
      initialAmountLamports: amountLamports,
      formatAmount: (lamports) => wallet.formatSolBalance(lamports),
      ensureProceed: async () => {
        const formattedAmount = wallet.formatSolBalance(amountLamports);
        const balanceLamports = await wallet.getBalance(telegramId);
        const feeBuffer = getSolFeeBufferLamports();

        if (amountLamports + feeBuffer > balanceLamports) {
          return { status: "insufficient", formattedAmount } as const;
        }

        return { status: "ok", formattedAmount } as const;
      },
      perform: async () => ({
        signature: await wallet.wrapSol(telegramId, amountLamports),
        amountLamports,
      }),
      onProcessing: async (amount) =>
        handlers.onProcessing(amount ?? wallet.formatSolBalance(amountLamports)),
      onSuccess: handlers.onSuccess,
      onInsufficient: handlers.onInsufficientBalance,
      onError: onError
        ? (error, formattedAmount) =>
            onError(error, formattedAmount ?? wallet.formatSolBalance(amountLamports))
        : undefined,
    });

    if (result.status === "success") {
      const { formattedAmount: _, ...confirmation } = result;
      return confirmation;
    }

    if (result.status === "insufficient" || result.status === "unknown") {
      return { status: result.status };
    }

    return { status: "error" };
  };

  const executeUnwrapFlow = async (
    telegramId: bigint,
    handlers: UnwrapFlowHandlers,
  ): Promise<UnwrapFlowResult> => {
    const targetLamports = handlers.unwrapLamports ?? handlers.expectedAmountLamports;

    const result = await executeSolConversionFlow({
      telegramId,
      formatAmount: (lamports) => wallet.formatSolBalance(lamports),
      ensureProceed: async () => {
        const expected = handlers.expectedAmountLamports;
        if (expected !== undefined) {
          if (!Number.isFinite(expected) || expected <= 0) {
            return { status: "empty" } as const;
          }

          return {
            status: "ok",
            formattedAmount: wallet.formatSolBalance(expected),
          } as const;
        }

        return { status: "ok" } as const;
      },
      perform: async () =>
        handlers.expectedFullBalanceLamports === undefined
          ? wallet.unwrapSol(telegramId, targetLamports)
          : wallet.unwrapSol(telegramId, undefined, {
              expectedFullBalanceLamports: handlers.expectedFullBalanceLamports,
            }),
      onProcessing: handlers.onProcessing,
      onSuccess: handlers.onSuccess,
      onEmpty: handlers.onNoBalance,
      onError: handlers.onError,
      handleEmptyError: (error) => {
        const message = error instanceof Error ? (error.message ?? "") : String(error ?? "");
        return (
          message.includes("already empty") ||
          message.includes("No WSOL account") ||
          message.includes("WSOL account is already empty")
        );
      },
    });

    if (result.status === "success") {
      return result;
    }

    if (result.status === "empty") {
      return { status: "empty", formattedAmount: result.formattedAmount };
    }

    if (result.status === "unknown") {
      return { status: "unknown" };
    }

    return { status: "error" };
  };

  const validatePendingTransaction = <T extends { type: string; userId: string }>(
    ctx: {
      chat?: { id?: number | string | bigint } | undefined;
      from?: { id?: number | string | bigint } | undefined;
    },
    txId: string,
    expectedType: T["type"],
    options: {
      removeFromCache?: boolean;
      timeoutMs?: number;
      now?: number;
    } = {},
  ): PendingTransactionValidationResult<T> => {
    const { removeFromCache = true, timeoutMs = INPUT_TIMEOUT_MS, now = Date.now() } = options;

    const entry = getPendingTransaction(txId, false) as
      (T & { type: string; userId: string; timestamp?: number }) | undefined;

    if (!entry || entry.type !== expectedType) {
      getPendingTransaction(txId, true);
      return { status: "expired" };
    }

    const { timestamp, ...transaction } = entry;
    const entryTimestamp =
      typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : undefined;

    if (
      entryTimestamp !== undefined &&
      Number.isFinite(entryTimestamp) &&
      timeoutMs > 0 &&
      now - entryTimestamp > timeoutMs
    ) {
      getPendingTransaction(txId, true);
      return { status: "expired" };
    }

    const telegramId = ctx?.from?.id ?? ctx?.chat?.id;
    if (telegramId == null || entry.userId !== String(telegramId)) {
      return { status: "unauthorized" };
    }

    if (removeFromCache) {
      getPendingTransaction(txId, true);
    }

    return { status: "success", transaction: transaction as T };
  };

  return {
    executeWrapFlow,
    executeUnwrapFlow,
    validatePendingTransaction,
  };
};
