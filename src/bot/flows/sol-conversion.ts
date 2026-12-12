import type { WalletManager } from "../../utils/wallet";
import type { SwapQuote } from "../../utils/swap-manager";
import type { buildTransactionLinkMessage } from "../../utils/network-detector";
import type { getPendingTransaction } from "../../utils/user-state";
import { INPUT_TIMEOUT_MS } from "../../utils/constants";
import { TransactionOutcomeUnknownError } from "../../utils/errors/transaction-outcome";
import { deliverConfirmedWalletTransaction } from "./confirmed-wallet-transaction";

type ConfirmedConversion = { status: "success"; signature: string; deliveryFailed?: true };

type ConversionSuccessHandler = (details: {
  signature: string;
  formattedAmount: string;
  solscanUrl?: string | null;
}) => Promise<void>;

export type WrapFlowResult = ConfirmedConversion | { status: "insufficient" | "unknown" | "error" };

export type WrapFlowHandlers = {
  onProcessing: (formattedAmount: string) => Promise<void>;
  onSuccess: ConversionSuccessHandler;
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
  onSuccess: ConversionSuccessHandler;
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
  /**
   * Reports a failed conversion through the error handler. Without a handler the error is thrown.
   */
  const reportFailure = async (
    error: unknown,
    onError: ((error: unknown) => Promise<void>) | undefined,
  ): Promise<{ status: "unknown" | "error" }> => {
    if (!onError) {
      throw error;
    }
    await onError(error);
    return { status: error instanceof TransactionOutcomeUnknownError ? "unknown" : "error" };
  };

  /**
   * Sends a wrap or an unwrap that passed its checks. A confirmed transaction refreshes the
   * wallet and reports its amount. A failed one gives the result of `onFailure`.
   */
  const runConversion = async <Stopped>({
    telegramId,
    perform,
    onSuccess,
    onFailure,
  }: {
    telegramId: bigint;
    perform: () => Promise<{ signature: string; amountLamports?: number }>;
    onSuccess: ConversionSuccessHandler;
    onFailure: (error: unknown) => Promise<Stopped>;
  }): Promise<(ConfirmedConversion & { formattedAmount?: string }) | Stopped> => {
    let confirmation: Awaited<ReturnType<typeof perform>>;
    try {
      confirmation = await perform();
    } catch (error) {
      return onFailure(error);
    }

    const { signature } = confirmation;
    let formattedAmount: string | undefined;
    const delivered = await deliverConfirmedWalletTransaction(
      signature,
      () => clearWalletCache(telegramId),
      async () => {
        // A missing amount counts as zero, which is not a valid amount.
        const amount = confirmation.amountLamports ?? 0;
        if (!Number.isFinite(amount) || amount <= 0) {
          throw new Error("Invalid amount returned for confirmed transaction");
        }
        formattedAmount = wallet.formatSolBalance(amount);
        const { solscanUrl } = buildTransactionLinkMessage({
          signature,
          networkOverride: process.env["RPC_URL"],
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

    const formattedAmount = wallet.formatSolBalance(amountLamports);
    const balanceLamports = await wallet.getBalance(telegramId);
    if (amountLamports + getSolFeeBufferLamports() > balanceLamports) {
      await handlers.onInsufficientBalance(formattedAmount);
      return { status: "insufficient" };
    }

    await handlers.onProcessing(formattedAmount);

    const { onError } = handlers;
    // The wrap result has no amount text. A failed wrap has none to drop.
    const { formattedAmount: _, ...result } = await runConversion<{
      status: "unknown" | "error";
      formattedAmount?: never;
    }>({
      telegramId,
      perform: async () => ({
        signature: await wallet.wrapSol(telegramId, amountLamports),
        amountLamports,
      }),
      onSuccess: handlers.onSuccess,
      onFailure: (error) =>
        reportFailure(error, onError ? (failure) => onError(failure, formattedAmount) : undefined),
    });
    return result;
  };

  /** True for the wallet errors that mean there is no WSOL to unwrap. */
  const isEmptyWsolError = (error: unknown): boolean => {
    const message = error instanceof Error ? error.message : String(error);
    return (
      message.includes("already empty") ||
      message.includes("No WSOL account") ||
      message.includes("WSOL account is already empty")
    );
  };

  const executeUnwrapFlow = async (
    telegramId: bigint,
    handlers: UnwrapFlowHandlers,
  ): Promise<UnwrapFlowResult> => {
    const expected = handlers.expectedAmountLamports;
    let formattedAmount: string | undefined;
    if (expected !== undefined) {
      if (!Number.isFinite(expected) || expected <= 0) {
        await handlers.onNoBalance();
        return { status: "empty" };
      }
      formattedAmount = wallet.formatSolBalance(expected);
    }

    await handlers.onProcessing(formattedAmount);

    return runConversion({
      telegramId,
      perform: async () =>
        handlers.expectedFullBalanceLamports === undefined
          ? wallet.unwrapSol(telegramId, handlers.unwrapLamports ?? expected)
          : wallet.unwrapSol(telegramId, undefined, {
              expectedFullBalanceLamports: handlers.expectedFullBalanceLamports,
            }),
      onSuccess: handlers.onSuccess,
      onFailure: async (error) => {
        if (isEmptyWsolError(error)) {
          await handlers.onNoBalance();
          return { status: "empty", formattedAmount };
        }
        return reportFailure(error, handlers.onError);
      },
    });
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

    // An entry without a timestamp has no age, so it does not expire.
    if (timeoutMs > 0 && now - (timestamp ?? now) > timeoutMs) {
      getPendingTransaction(txId, true);
      return { status: "expired" };
    }

    // Without a sender and a chat, the text "undefined" matches no user ID.
    const telegramId = ctx.from?.id ?? ctx.chat?.id;
    if (entry.userId !== String(telegramId)) {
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
