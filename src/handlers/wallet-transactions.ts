import { InlineKeyboard, type Bot, type Context } from "grammy";
import { PublicKey } from "#solana";

import { createSolConversionUtilities, solConversionToast } from "../bot/flows/sol-conversion";
import {
  confirmedWalletTransactionAlert,
  deliverConfirmedWalletTransaction,
} from "../bot/flows/confirmed-wallet-transaction";
import {
  cancelWalletConversion,
  beginWalletConversion,
  takeWalletConversion,
} from "../bot/flows/wallet-conversion-confirmation";
import {
  bindWalletSendApproval,
  takeWalletSendApproval,
  type PendingSendTransaction,
} from "../bot/flows/wallet-send-confirmation";
import { MIN_SOL_FOR_TX, WSOL_MINT, INPUT_TIMEOUT_HINT } from "../utils/constants";
import {
  createBackToWalletKeyboard,
  createCancelKeyboard,
  createConfirmUnwrapKeyboard,
  createConfirmWrapKeyboard,
  createTradeConfirmKeyboard,
} from "../utils/keyboards";
import {
  buildQuickAmountKeyboard,
  buildWalletActionMenuForUser,
  persistInputPrompt,
  persistInputPromptFromContext,
  showCustomAmountPrompt,
  upsertWalletMenuMessage,
  type QuickAmountKeyboardConfig,
  type WalletMenuBalances,
} from "../utils/wallet-ui";
import { respondWithMenu } from "../utils/menu-response";
import {
  safeAnswerCallbackQuery,
  resolveTelegramIdOrRespond,
  requireTelegramId,
  getTelegramId,
  getTelegramIdString,
} from "../utils/context-helpers";
import {
  presentTradeAmount,
  parseDecimalAmount,
  AmountInputError,
  type TradeTokenBalanceSnapshot,
} from "../utils/amount";
import { escapeHtml } from "../utils/format-amount";
import { formatUserFriendlyError } from "../utils/errors";
import { TransactionOutcomeUnknownError } from "../utils/errors/transaction-outcome";
import { buildTransactionLinkMessage, NetworkDetector } from "../utils/network-detector";
import { DEFAULT_MAINNET_ENDPOINT, resolvePrimaryRpcEndpoint } from "../utils/rpc-endpoints";
import { getPendingTransaction, type InputSessionState } from "../utils/user-state";
import type { WalletManager } from "../utils/wallet";
import type {
  WalletActionMenuHandlerConfig,
  WalletCacheSnapshot as CachedWalletData,
} from "./wallet-menu";
import type {
  RegisterCallbackPrefixHandler,
  WrapCallbackHandler,
} from "../utils/callback-registry";
import { generateTransactionId } from "../utils/transaction-id";
import { PromptInputError, refuseAmountReply } from "../utils/errors/prompt-input";

type PresentSpendAmountParams = {
  amount: string;
  assetTicker: string;
  isNativeSol?: boolean;
  decimals: number;
  solBalance: number;
  tokenBalance?: TradeTokenBalanceSnapshot;
  formatSol: (lamports: number) => string;
  formatToken: (amount: number, decimals: number) => string;
  applySolFeeBuffer?: boolean;
  solFeeBufferLamports?: number;
  insufficientSolForFeesMessage?: string;
  insufficientSolBalanceMessage?: string;
  omitSolFeeBufferHint?: boolean;
  userSolBufferLamports?: number;
  insufficientSolMaxBufferMessage?: string;
};

type SendAmountPromptParams = {
  token: string;
  isNativeSol: boolean;
  rawAmount: string;
  decimals: number;
  solBalance: number;
  tokenBalance?: TradeTokenBalanceSnapshot;
  exampleAddress?: string;
  formatSol: (lamports: number) => string;
  formatToken: (amount: number, decimals: number) => string;
  solFeeBufferLamports: number;
};

type SendAmountPromptResult = {
  displayLabel: string;
  storedAmount: string;
  rawAmount: number;
  messageText: string;
};

type WrapConfirmationParams = {
  lamportsToWrap: number;
  availableSolLamports: number;
  currentWsolLamports: number;
  selectionLabel?: string;
  callback: string;
};

type WrapConfirmationResult = {
  text: string;
  keyboard: InlineKeyboard;
  displayAmount: string;
};

const NATIVE_SOL_SELECTOR = "native-sol";

const resolveSendAsset = (
  tokenBalances: WalletMenuBalances["tokenBalances"],
  identifier: string,
  allowLegacyTicker = false,
) => {
  if (identifier === NATIVE_SOL_SELECTOR) return { isNativeSol: true, identifier };
  if (identifier === "SOL") {
    // Old native-SOL buttons did not distinguish a token whose symbol is SOL.
    if (tokenBalances.some((token) => token.ticker === identifier)) {
      throw new Error("Ambiguous legacy SOL selection. Select the asset again.");
    }
    return { isNativeSol: true, identifier: NATIVE_SOL_SELECTOR };
  }

  const exact = tokenBalances.find((token) => token.mint === identifier && token.mint.length > 0);
  const matching =
    !exact && allowLegacyTicker ? tokenBalances.filter((token) => token.ticker === identifier) : [];
  if (matching.length > 1) throw new Error("Ambiguous token ticker. Select the asset again.");
  const token = exact ?? matching[0];
  if (token && !token.mint) throw new Error(`Token mint not found for ${identifier}`);
  return { isNativeSol: false, identifier: token?.mint ?? identifier, token };
};

const checkPinnedDecimals = (pinned: unknown, actual: number) => {
  if (pinned !== undefined && pinned !== actual) {
    throw new Error("Token decimals changed. Select the asset again.");
  }
};

const requirePositiveRawAmount = (amount: number): number => {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("Invalid transaction amount");
  return amount;
};

export type WalletTransactionsModuleOptions = {
  bot: Bot;
  wallet: WalletManager;
  registerWalletActionMenuHandler: (config: WalletActionMenuHandlerConfig) => void;
  registerCallbackPrefixHandler: RegisterCallbackPrefixHandler;
  defaultWalletActionMenuDeps: {
    requireTelegramId: typeof requireTelegramId;
    getWalletAddress: (telegramId: bigint) => string | Promise<string>;
    getWalletBalances: (telegramId: bigint) => Promise<WalletMenuBalances>;
    formatSolBalance: (lamports: number) => string;
    formatTokenBalance: (balance: number, decimals: number) => string;
  };
  getCachedWalletData: (telegramId: bigint) => Promise<CachedWalletData>;
  clearWalletCache: (telegramId: bigint) => void | Promise<void>;
  wrapCallbackHandler: WrapCallbackHandler;
  getSolFeeBufferLamports: () => number;
};

export type WalletTransactionsModule = {
  registerHandlers: () => void;
  executeWrapFlow: ReturnType<typeof createSolConversionUtilities>["executeWrapFlow"];
  executeUnwrapFlow: ReturnType<typeof createSolConversionUtilities>["executeUnwrapFlow"];
  validatePendingTransaction: ReturnType<
    typeof createSolConversionUtilities
  >["validatePendingTransaction"];
  presentSpendAmount: (params: PresentSpendAmountParams) => {
    rawAmount: number;
    displayAmount: string;
    normalizedAmount: string;
  };
  buildQuickAmountKeyboard: (config: QuickAmountKeyboardConfig) => InlineKeyboard;
  buildWrapConfirmation: (params: WrapConfirmationParams) => WrapConfirmationResult;
  handleCustomAmountInput: (ctx: Context, userState: any, amount: string) => Promise<void>;
  handleAddressInput: (ctx: Context, userState: any, address: string) => Promise<void>;
  handleWrapAmountInput: (ctx: Context, userState: any, amount: string) => Promise<void>;
  renderSolConversionSuccess: typeof renderSolConversionSuccess;
  buildSolscanSuccessMessage: typeof buildSolscanSuccessMessage;
};

const toRawAmount = (value: string, decimals: number): number =>
  parseDecimalAmount(value, decimals, { returnType: "number" });

const tryGetUserWalletAddress = async (
  wallet: WalletManager,
  telegramId: bigint,
): Promise<string | undefined> => {
  try {
    return (await wallet.getKeyPair(telegramId)).publicKey.toBase58();
  } catch {
    return undefined;
  }
};

const buildSolscanSuccessMessage = ({
  title,
  bodyLines,
  signature,
  linkText = "🔗 View transaction",
}: {
  title: string;
  bodyLines: string[];
  signature?: string;
  linkText?: string;
}): { text: string; disablePreview: boolean } => {
  const lines: string[] = [title];
  const normalizedBody = bodyLines.filter(
    (line) => typeof line === "string" && line.trim().length > 0,
  );

  if (normalizedBody.length > 0) {
    lines.push("", ...normalizedBody);
  }

  const { message, previewDisabled, solscanUrl } = buildTransactionLinkMessage({
    signature,
    networkOverride: resolvePrimaryRpcEndpoint(
      process.env["SOLANA_NETWORK"],
      DEFAULT_MAINNET_ENDPOINT,
    ),
    linkText,
    format: "html",
    fallbackToSignature: false,
  });

  let finalMessage = message;
  let disablePreview = previewDisabled;

  if (!solscanUrl && signature) {
    const fallbackUrl = NetworkDetector.buildSolscanTxUrl(signature, "mainnet");
    if (fallbackUrl) {
      finalMessage = `<a href="${fallbackUrl}">${linkText}</a>`;
      disablePreview = true;
    }
  }

  if (finalMessage) {
    lines.push("", finalMessage);
  }

  return { text: lines.join("\n"), disablePreview };
};

const assertSessionOwnership = (
  ctx: Context,
  session: Pick<InputSessionState, "initiatorId">,
): string => {
  const userId = getTelegramIdString(ctx);

  if (!userId) {
    throw new Error("Unable to resolve user for prompt session");
  }

  if (
    typeof session?.initiatorId === "string" &&
    session.initiatorId.length > 0 &&
    session.initiatorId !== userId
  ) {
    throw new Error("Input prompt locked to a different user");
  }

  return userId;
};

const renderSolConversionSuccess = ({
  kind,
  formattedAmount,
  signature,
}: {
  kind: "wrap" | "unwrap" | "full unwrap";
  formattedAmount: string | undefined;
  signature: string;
}): { text: string; disablePreview: boolean } => {
  const safeAmount = escapeHtml(formattedAmount ?? "0");
  const { title, body } =
    kind === "wrap"
      ? {
          title: "✅ <b>Wrap Completed</b>",
          body: `Wrapped ${safeAmount} SOL to WSOL`,
        }
      : {
          title: "✅ <b>Unwrap Completed</b>",
          body:
            kind === "full unwrap"
              ? "WSOL account closed. Its SOL and rent reserve were returned to your wallet."
              : formattedAmount === undefined
                ? "WSOL conversion confirmed."
                : `Reviewed amount: ${safeAmount} WSOL. Check the transaction for the final balance.`,
        };

  return buildSolscanSuccessMessage({
    title,
    bodyLines: [body],
    signature,
  });
};

const renderSendSuccessMessage = ({
  formattedAmount,
  token,
  address,
  signature,
}: {
  formattedAmount: string | undefined;
  token: string | undefined;
  address: string | undefined;
  signature: string;
}): { text: string; disablePreview: boolean } => {
  const safeAmount = escapeHtml(formattedAmount ?? "");
  const safeToken = escapeHtml(token ?? "");
  const safeAddress = escapeHtml(address ?? "");

  return buildSolscanSuccessMessage({
    title: "✅ <b>Transaction Completed</b>",
    bodyLines: [`Sent ${safeAmount} ${safeToken}`, `To: <code>${safeAddress}</code>`],
    signature,
    linkText: "🔗 View transaction",
  });
};

export const createWalletTransactionsModule = (
  options: WalletTransactionsModuleOptions,
): WalletTransactionsModule => {
  const {
    bot,
    wallet,
    registerWalletActionMenuHandler,
    registerCallbackPrefixHandler,
    defaultWalletActionMenuDeps,
    getCachedWalletData,
    clearWalletCache,
    wrapCallbackHandler,
    getSolFeeBufferLamports,
  } = options;

  const presentSpendAmount = ({
    amount,
    assetTicker,
    isNativeSol,
    decimals,
    solBalance,
    tokenBalance,
    formatSol,
    formatToken,
    applySolFeeBuffer = true,
    solFeeBufferLamports = getSolFeeBufferLamports(),
    insufficientSolForFeesMessage,
    insufficientSolBalanceMessage,
    userSolBufferLamports,
    insufficientSolMaxBufferMessage,
    omitSolFeeBufferHint,
  }: PresentSpendAmountParams) => {
    const presentation = presentTradeAmount({
      amount,
      assetTicker,
      isNativeSol,
      decimals,
      solBalance,
      tokenBalance,
      applySolFeeBuffer,
      ...(applySolFeeBuffer
        ? {
            solFeeBufferLamports,
            insufficientSolForFeesMessage:
              insufficientSolForFeesMessage ?? "Not enough SOL to cover purchase and fees",
            insufficientSolBalanceMessage:
              insufficientSolBalanceMessage ?? "Insufficient SOL balance for this purchase",
          }
        : // Without the buffer, the caller's wording still applies (the swap's gasless probe).
          { insufficientSolForFeesMessage }),
      ...(omitSolFeeBufferHint ? { omitSolFeeBufferHint } : {}),
      formatSol,
      formatToken,
      userSolBufferLamports,
      insufficientSolMaxBufferMessage,
    });

    return {
      rawAmount: presentation.rawAmount,
      displayAmount: presentation.displayAmount,
      normalizedAmount: presentation.normalizedAmount,
    };
  };

  const resolveSendAmountSelection = ({
    token,
    isNativeSol,
    rawAmount,
    decimals,
    solBalance,
    tokenBalance,
    exampleAddress,
    formatSol,
    formatToken,
    solFeeBufferLamports,
  }: SendAmountPromptParams): SendAmountPromptResult => {
    const spend = presentSpendAmount({
      amount: rawAmount,
      assetTicker: token,
      isNativeSol,
      decimals,
      solBalance,
      tokenBalance,
      formatSol,
      formatToken,
      applySolFeeBuffer: true,
      solFeeBufferLamports,
      insufficientSolForFeesMessage: "Not enough SOL to send this amount and pay fees",
      insufficientSolBalanceMessage: "Insufficient SOL balance to send this amount and pay fees",
    });

    const normalized = rawAmount.trim();
    const lower = normalized.toLowerCase();
    const displayLabel = (() => {
      if (lower === "max") {
        return `MAX (~${spend.displayAmount} ${token})`;
      }
      if (normalized.endsWith("%")) {
        return `${normalized} (~${spend.displayAmount} ${token})`;
      }
      return `${spend.displayAmount} ${token}`;
    })();

    const storedAmount = lower === "max" ? "max" : spend.displayAmount;

    const response = [
      `📤 <b>Send ${escapeHtml(displayLabel)}</b>`,
      "",
      `<b>Step 2:</b> Enter destination address`,
      "",
      `Reply to this message with the Solana wallet address.`,
      "",
      `<b>Format:</b> Base58 public key`,
    ];

    if (exampleAddress) {
      response.push(`<b>Example:</b> <code>${escapeHtml(exampleAddress)}</code>`);
    }

    response.push("", INPUT_TIMEOUT_HINT);

    return {
      displayLabel,
      storedAmount,
      rawAmount: spend.rawAmount,
      messageText: response.join("\n"),
    };
  };

  const buildWrapConfirmation = ({
    lamportsToWrap,
    availableSolLamports,
    currentWsolLamports,
    selectionLabel,
    callback,
  }: WrapConfirmationParams): WrapConfirmationResult => {
    const displayAmount = wallet.formatSolBalance(lamportsToWrap);
    const availableSolDisplay = wallet.formatSolBalance(availableSolLamports);
    const currentWsolDisplay = wallet.formatSolBalance(currentWsolLamports);

    const lines = [
      `✅ <b>Wrap Confirmation</b>`,
      "",
      `<b>Amount:</b> ${escapeHtml(displayAmount)} SOL → WSOL`,
      `<b>Available SOL:</b> ${escapeHtml(availableSolDisplay)}`,
      `<b>Current WSOL:</b> ${escapeHtml(currentWsolDisplay)}`,
      "",
    ];

    if (selectionLabel) {
      lines.push(`<b>Selection:</b> ${escapeHtml(selectionLabel)} of available SOL`, "");
    }

    lines.push(
      `⚠️ <b>Please confirm this transaction</b>`,
      `This will convert ${escapeHtml(displayAmount)} SOL to ${escapeHtml(displayAmount)} WSOL.`,
    );

    return {
      text: lines.join("\n"),
      keyboard: createConfirmWrapKeyboard(callback),
      displayAmount,
    };
  };

  const handleCustomAmountInput = async (
    ctx: Context,
    userState: any,
    amount: string,
  ): Promise<void> => {
    const initiatorId = assertSessionOwnership(ctx, userState);
    const token = userState.token;
    const telegramId = requireTelegramId(ctx, "send custom amount");
    const { solBalance, tokenBalances } = await getCachedWalletData(telegramId);

    const asset = resolveSendAsset(tokenBalances, token);
    const selectedToken = asset.token;
    if (!asset.isNativeSol && !selectedToken) throw new Error(`Token ${token} not found in wallet`);
    const decimals = selectedToken?.decimals ?? 9;
    checkPinnedDecimals(userState.tokenDecimals, decimals);
    const displayToken = selectedToken?.ticker ?? "SOL";

    const exampleAddress = await tryGetUserWalletAddress(wallet, telegramId);
    let amountResolution: SendAmountPromptResult;
    try {
      amountResolution = resolveSendAmountSelection({
        token: displayToken,
        isNativeSol: asset.isNativeSol,
        rawAmount: amount,
        decimals,
        solBalance,
        tokenBalance: selectedToken ? { balance: selectedToken.balance } : undefined,
        exampleAddress,
        formatSol: (lamports) => wallet.formatSolBalance(lamports),
        formatToken: (value, decimals) => wallet.formatTokenBalance(value, decimals),
        solFeeBufferLamports: getSolFeeBufferLamports(),
      });
    } catch (error) {
      if (!(error instanceof AmountInputError)) throw error;
      throw refuseAmountReply(error, "Reply to the prompt with an amount such as 0.5, 25% or max.");
    }

    await persistInputPrompt({
      ctx,
      userState,
      text: amountResolution.messageText,
      keyboard: createCancelKeyboard(`send_select_${asset.identifier}`),
      session: {
        type: "send_address",
        token: asset.identifier,
        tokenDecimals: selectedToken?.decimals,
        amount: amountResolution.storedAmount,
        rawAmount: amountResolution.rawAmount,
        amountDisplay: amountResolution.displayLabel,
        initiatorId,
      },
      logLabel: "handleCustomAmountInput",
      initiatorId,
    });
  };

  const handleAddressInput = async (
    ctx: Context,
    userState: any,
    address: string,
  ): Promise<void> => {
    assertSessionOwnership(ctx, userState);
    const selector = userState.token;
    const amount = userState.amount;

    const invalidAddress = new PromptInputError(
      "❌ Invalid wallet address format\n\nReply to the prompt with a Solana wallet address.",
    );
    if (address.length < 30 || address.length > 50) {
      throw invalidAddress;
    }

    try {
      // Ensure address is a valid base58 public key before persisting state
      new PublicKey(address);
    } catch {
      throw invalidAddress;
    }

    const telegramId = requireTelegramId(ctx, "send confirmation");
    const tokenBalances =
      selector === NATIVE_SOL_SELECTOR ? [] : (await getCachedWalletData(telegramId)).tokenBalances;
    const asset = resolveSendAsset(tokenBalances, selector);
    const selectedToken = asset.token;
    let transferWarnings: string[] = [];
    let rawAmount: number | undefined;
    let tokenDecimals: number | undefined;
    let amountDisplay: string;
    if (asset.isNativeSol) {
      rawAmount =
        amount === "max"
          ? undefined
          : requirePositiveRawAmount(userState.rawAmount ?? toRawAmount(amount, 9));
      amountDisplay = userState.amountDisplay ?? (amount === "max" ? "MAX SOL" : `${amount} SOL`);
    } else {
      if (!selectedToken) throw new Error(`Token ${selector} not found in wallet`);
      checkPinnedDecimals(userState.tokenDecimals, selectedToken.decimals);
      const safety = await wallet.reviewTokenTransfer(selectedToken.mint);
      tokenDecimals = safety.decimals;
      if (selectedToken.decimals !== tokenDecimals) {
        await clearWalletCache(telegramId);
        throw new PromptInputError(
          "⚠️ Token decimals changed\nOpen Withdraw again to review the token.",
        );
      }
      rawAmount = requirePositiveRawAmount(
        amount === "max"
          ? Math.floor(selectedToken.balance)
          : (userState.rawAmount ?? toRawAmount(amount, tokenDecimals)),
      );
      if (rawAmount > selectedToken.balance)
        throw new Error("Insufficient token balance for this transfer");
      amountDisplay = `${wallet.formatTokenBalance(rawAmount, tokenDecimals)} ${selectedToken.ticker}`;
      if (safety.blockedReason) throw new Error(safety.blockedReason);
      transferWarnings = safety.warnings;
    }

    const txId = generateTransactionId();
    const pending = {
      token: asset.identifier,
      tokenDecimals,
      amount,
      rawAmount,
      address,
      userId: telegramId.toString(),
      amountDisplay,
    };

    const response = [
      `✅ <b>Send Confirmation</b>`,
      "",
      `<b>Amount:</b> ${escapeHtml(amountDisplay)}`,
      ...(selectedToken
        ? [`<b>Token mint:</b> <code>${escapeHtml(selectedToken.mint)}</code>`]
        : []),
      `<b>To:</b> <code>${escapeHtml(address)}</code>`,
      ...(transferWarnings.length > 0
        ? ["", ...transferWarnings.map((warning) => `⚠️ ${escapeHtml(warning)}`)]
        : []),
      "",
      `⚠️ <b>Please confirm this transaction</b>`,
      `This action cannot be undone.`,
    ];

    const messageText = response.join("\n");
    const keyboard = createTradeConfirmKeyboard({
      confirmLabel: "✅ Confirm Send",
      confirmCallback: `confirm_send_${txId}`,
      cancelLabel: "❌ Cancel",
      cancelCallback: `cancel_send_${txId}`,
    });

    const targetChatId =
      typeof userState.chatId === "number"
        ? userState.chatId
        : typeof ctx.chat?.id === "number"
          ? ctx.chat.id
          : undefined;
    const targetMessageId =
      typeof userState.messageId === "number" ? userState.messageId : undefined;

    const shown = await upsertWalletMenuMessage({
      ctx,
      text: messageText,
      keyboard,
      parseMode: "HTML",
      targetChatId,
      targetMessageId,
      replyToMessageId: ctx.message?.message_id ?? undefined,
      logLabel: "handleAddressInput",
    });
    if (
      shown.chatId !== undefined &&
      shown.chatId === ctx.chat?.id &&
      shown.messageId !== undefined
    ) {
      bindWalletSendApproval(shown.chatId, shown.messageId, txId, pending);
    }
  };

  const handleWrapAmountInput = async (
    ctx: Context,
    userState: any,
    amount: string,
  ): Promise<void> => {
    const initiatorId = assertSessionOwnership(ctx, userState);
    const approval = beginWalletConversion(ctx, "wrap");
    const trimmedAmount = amount.trim();
    let lamportsToWrap: number;
    try {
      // Throws unless the amount is a positive safe integer of lamports.
      lamportsToWrap = toRawAmount(trimmedAmount, 9);
    } catch (error) {
      if (!(error instanceof AmountInputError)) throw error;
      throw refuseAmountReply(error, "Reply to the prompt with a SOL amount such as 0.5 or 1.25.");
    }

    const telegramId = requireTelegramId(ctx, "wrap custom amount input");
    let nativeSolBalance = 0;
    let wsolBalance = 0;

    try {
      const balances = await getCachedWalletData(telegramId);
      nativeSolBalance = balances.nativeSolBalance;
      wsolBalance = balances.wsolBalance;
    } catch (error) {
      console.warn("Failed to load wallet balances for wrap confirmation:", error);
    }

    if (!approval.isCurrent()) return;
    const confirmation = buildWrapConfirmation({
      callback: approval.callback,
      lamportsToWrap,
      availableSolLamports: nativeSolBalance,
      currentWsolLamports: wsolBalance,
    });

    const userId = getTelegramIdString(ctx);

    const shown = await persistInputPrompt({
      ctx,
      userState,
      text: confirmation.text,
      keyboard: confirmation.keyboard,
      session: { type: "wrap_custom_amount", initiatorId },
      logLabel: "handleWrapAmountInput",
      persistSession: Boolean(userId),
      initiatorId,
    });
    approval.shown(shown, lamportsToWrap);
  };

  const { executeWrapFlow, executeUnwrapFlow, validatePendingTransaction } =
    createSolConversionUtilities({
      wallet,
      clearWalletCache,
      buildTransactionLinkMessage,
      getPendingTransaction,
      getSolFeeBufferLamports,
    });

  const showSendAssetMenu = async (ctx: Context, token: string): Promise<void> => {
    const telegramId = requireTelegramId(ctx, "send token selection");
    const balances = await getCachedWalletData(telegramId);
    const asset = resolveSendAsset(balances.tokenBalances, token, true);
    const selected = asset.token;
    const balanceDisplay = asset.isNativeSol
      ? wallet.formatSolBalance(balances.solBalance)
      : selected
        ? wallet.formatTokenBalance(selected.balance, selected.decimals)
        : "0";
    const displayToken = asset.isNativeSol ? "SOL" : (selected?.ticker ?? token);
    const { menu } = await buildWalletActionMenuForUser(defaultWalletActionMenuDeps, {
      ctx,
      title: `📤 <b>Send</b>`,
      getBalances: async () => balances,
      bodyLines: [
        `<b>From:</b> <code>{{WALLET_ADDRESS}}</code>`,
        `<b>Balance:</b> ${escapeHtml(balanceDisplay)} ${escapeHtml(displayToken)}`,
        "",
        `<b>Quick Send Amounts:</b>`,
      ],
      quickActions: {
        type: "prebuilt",
        keyboard: buildQuickAmountKeyboard({
          baseCallback: (value) => `send_amount_${asset.identifier}_${value.toUpperCase()}`,
          customLabel: "✏️ Custom Amount",
          backCallback: "cmd_withdraw",
          showQuickRows: asset.isNativeSol || selected !== undefined,
        }),
      },
    });

    await respondWithMenu(ctx, menu);
  };

  const answerRejectedSendApproval = (ctx: Context, status: "expired" | "unauthorized") =>
    safeAnswerCallbackQuery(
      ctx,
      status === "expired" ? "❌ Transaction expired or not found" : "❌ Unauthorized transaction",
    );

  const executeApprovedSend = async (transaction: PendingSendTransaction) => {
    if (!transaction.address) throw new Error("Invalid recipient address");
    const recipient = new PublicKey(transaction.address);
    const telegramId = BigInt(transaction.userId);
    if (!transaction.token) throw new Error("Token not specified in transaction");
    const tokenBalances =
      transaction.token === NATIVE_SOL_SELECTOR
        ? []
        : (await getCachedWalletData(telegramId)).tokenBalances;
    const asset = resolveSendAsset(tokenBalances, transaction.token);

    if (asset.isNativeSol) {
      if (transaction.amount === "max") {
        const { signature, totalLamportsSent } = await wallet.withdrawAllSol(telegramId, recipient);
        return {
          signature,
          ticker: "SOL",
          formatAmount: () => wallet.formatSolBalance(requirePositiveRawAmount(totalLamportsSent)),
        };
      }
      const lamports = requirePositiveRawAmount(
        transaction.rawAmount ?? toRawAmount(transaction.amount, 9),
      );
      const balance = await wallet.getBalance(telegramId, {
        forceFresh: true,
        allowStaleOnError: true,
      });
      if (lamports + getSolFeeBufferLamports() > balance) {
        throw new Error("Insufficient SOL balance for this transfer");
      }
      return {
        signature: await wallet.transferSol(telegramId, recipient, lamports),
        ticker: "SOL",
        formatAmount: () => wallet.formatSolBalance(lamports),
      };
    }

    const token = asset.token;
    if (!token) throw new Error(`Token ${transaction.token} not found in wallet`);
    const { rawAmount, tokenDecimals } = transaction;
    if (rawAmount === undefined || tokenDecimals === undefined) {
      throw new Error("The token transfer amount was not reviewed.");
    }
    checkPinnedDecimals(tokenDecimals, token.decimals);
    if (requirePositiveRawAmount(rawAmount) > token.balance) {
      throw new Error("Insufficient token balance for this transfer");
    }
    return {
      signature: await wallet.transferToken(
        telegramId,
        recipient,
        rawAmount,
        token.mint,
        undefined,
        {
          expectedDecimals: tokenDecimals,
        },
      ),
      ticker: token.ticker,
      formatAmount: () => wallet.formatTokenBalance(rawAmount, tokenDecimals),
    };
  };

  const registerHandlers = () => {
    registerWalletActionMenuHandler({
      callback: "cmd_withdraw",
      logLabel: "cmd_withdraw",
      errorAck: "❌ Error loading send menu",
      resolve: async () => ({
        menuOptions: {
          title: `💸 <b>Withdraw</b>`,
          bodyLines: [
            `<b>From:</b> <code>{{WALLET_ADDRESS}}</code>`,
            "",
            `<b>Select token to withdraw:</b>`,
          ],
          quickActions: {
            type: "token-select",
            actionPrefix: "send_select_",
            includeSol: { callback: `send_select_${NATIVE_SOL_SELECTOR}` },
            limit: 5,
            tokenCallback: (token) => `send_select_${token.mint}`,
          },
        },
        successAck: "💸 Select Token to Withdraw",
      }),
    });

    registerWalletActionMenuHandler({
      callback: "cmd_wrap",
      logLabel: "cmd_wrap",
      errorAck: "❌ Error loading wrap menu",
      resolve: async (ctx) => {
        cancelWalletConversion(ctx);
        return {
          menuOptions: {
            title: `🔧 <b>Wrap SOL</b>`,
            bodyLines: ({ solBalance, tokenBalances }) => {
              const formattedSolBalance = wallet.formatSolBalance(solBalance);
              const wsolLamports =
                tokenBalances.find((token) => token.mint === WSOL_MINT)?.balance ?? 0;
              const formattedWsolBalance = wallet.formatSolBalance(wsolLamports);
              return [
                `<b>Native SOL:</b> ${escapeHtml(formattedSolBalance)}`,
                `<b>WSOL:</b> ${escapeHtml(formattedWsolBalance)}`,
                "",
                `Convert native SOL to WSOL tokens for DeFi operations.`,
                "",
                `<b>Quick Wrap Amounts:</b>`,
              ];
            },
            quickActions: {
              type: "wrap",
              callbackPrefix: "wrap_amount_",
              amounts: [
                { label: "25%", value: "25%" },
                { label: "50%", value: "50%" },
                { label: "75%", value: "75%" },
                { label: "MAX", value: "MAX" },
              ],
              customAction: { label: "✏️ Custom Amount", callback: "wrap_custom" },
              insufficientLabel: "❌ Insufficient SOL balance",
              minimumLamports: 10_000,
            },
            backButton: { label: "← Back to Settings", callback: "wallet_settings" },
            getBalances: async (telegramId) => {
              const [solBalance, wsolBalance] = await Promise.all([
                wallet.getBalance(telegramId),
                wallet.getTokenBalance(telegramId, WSOL_MINT),
              ]);

              return {
                solBalance,
                tokenBalances: [
                  {
                    mint: WSOL_MINT,
                    ticker: "WSOL",
                    balance: wsolBalance,
                    decimals: 9,
                    rawBalance: wsolBalance.toString(),
                  },
                ],
              };
            },
          },
          successAck: "🔧 Select wrap amount",
        };
      },
    });

    registerWalletActionMenuHandler({
      callback: "cmd_unwrap",
      logLabel: "cmd_unwrap",
      errorAck: "❌ Error loading unwrap menu",
      resolve: async (ctx) => {
        const telegramId = getTelegramId(ctx);
        if (telegramId === 0n) {
          await resolveTelegramIdOrRespond(ctx, "unwrap menu");
          return;
        }

        const approval = beginWalletConversion(ctx, "unwrap");
        const [solBalance, wsolBalance] = await Promise.all([
          wallet.getBalance(telegramId),
          wallet.getEffectiveWrappedSolBalance(telegramId),
        ]);
        if (!approval.isCurrent()) return;
        const hasBalance = wsolBalance > 0;

        return {
          menuOptions: {
            title: `🧼 <b>Unwrap WSOL</b>`,
            bodyLines: ({ solBalance, tokenBalances }) => {
              const wsolLamports =
                tokenBalances.find((token) => token.mint === WSOL_MINT)?.balance ?? 0;
              const formattedSolBalance = wallet.formatSolBalance(solBalance);
              const formattedWsolBalance = wallet.formatSolBalance(wsolLamports);

              const lines = [
                `<b>Native SOL:</b> ${escapeHtml(formattedSolBalance)}`,
                `<b>WSOL:</b> ${escapeHtml(formattedWsolBalance)}`,
              ];

              if (wsolLamports > 0) {
                lines.push(
                  "",
                  "Unwrap closes the WSOL account and returns all its SOL, including the rent reserve.",
                  "The balance shown can change before the transaction completes.",
                );
              } else {
                lines.push("", "You currently have no WSOL to unwrap.");
              }

              return lines;
            },
            quickActions: {
              type: "prebuilt",
              keyboard: createConfirmUnwrapKeyboard(hasBalance ? approval.callback : undefined),
            },
            backButton: { label: "← Back to Settings", callback: "wallet_settings" },
            getBalances: async () => ({
              solBalance,
              tokenBalances: [
                {
                  mint: WSOL_MINT,
                  ticker: "WSOL",
                  balance: wsolBalance,
                  decimals: 9,
                  rawBalance: wsolBalance.toString(),
                },
              ],
            }),
          },
          successAck: hasBalance ? "🧼 Ready to unwrap WSOL" : "ℹ️ No WSOL balance found",
          onShown: hasBalance ? (shown) => approval.shown(shown, wsolBalance) : undefined,
        };
      },
    });

    bot.on(
      "callback_query",
      wrapCallbackHandler(
        async (ctx, next) => {
          const callbackData = ctx.callbackQuery?.data;
          if (callbackData !== "wrap_custom") {
            return await next();
          }

          const userId = getTelegramIdString(ctx);
          if (!userId) return;
          cancelWalletConversion(ctx);

          await showCustomAmountPrompt({
            ctx,
            userId,
            title: "✏️ <b>Custom Wrap Amount</b>",
            instructions: ["Reply to this message with the amount of SOL you want to wrap."],
            examples: ["• <code>0.5</code>", "• <code>1.25</code>"],
            cancelCallback: "cmd_wrap",
            state: { type: "wrap_custom_amount" },
          });

          await safeAnswerCallbackQuery(ctx, "Send the amount as a message");
        },
        { action: "wrap_custom", errorAck: "❌ Error processing custom amount" },
      ),
    );

    registerCallbackPrefixHandler("wrap_amount_", async (ctx, { payload }) => {
      try {
        const telegramId = getTelegramId(ctx);
        if (telegramId === 0n) {
          await resolveTelegramIdOrRespond(ctx, "wrap amount selection");
          return;
        }
        const approval = beginWalletConversion(ctx, "wrap");

        const amountChoice = payload;
        if (!amountChoice.trim()) {
          await safeAnswerCallbackQuery(ctx, "❌ Amount cannot be empty");
          return;
        }
        const { nativeSolBalance, wsolBalance } = await getCachedWalletData(telegramId);
        const availableSolLamports = nativeSolBalance;

        const spend = presentSpendAmount({
          amount: amountChoice,
          assetTicker: "SOL",
          decimals: 9,
          solBalance: availableSolLamports,
          formatSol: (lamports) => wallet.formatSolBalance(lamports),
          formatToken: (value, decimals) => wallet.formatTokenBalance(value, decimals),
        });

        // presentSpendAmount throws for zero or unaffordable amounts.
        const lamportsToWrap = spend.rawAmount;

        const selection = amountChoice.trim().toUpperCase();
        if (!approval.isCurrent()) return;
        const confirmation = buildWrapConfirmation({
          callback: approval.callback,
          lamportsToWrap,
          availableSolLamports,
          currentWsolLamports: wsolBalance,
          selectionLabel: selection === "MAX" || selection.endsWith("%") ? selection : undefined,
        });

        const shown = await respondWithMenu(
          ctx,
          {
            text: confirmation.text,
            keyboard: confirmation.keyboard,
          },
          { requireDelivery: true },
        );
        approval.shown(shown, lamportsToWrap);

        await safeAnswerCallbackQuery(ctx, `Wrap ${confirmation.displayAmount} SOL`);
      } catch (error) {
        console.error("Error in wrap amount selection:", error);
        await safeAnswerCallbackQuery(ctx, "❌ Error processing wrap amount");
      }
    });

    bot.callbackQuery(["unwrap_confirm", /^confirm_unwrap_/], async (ctx) => {
      try {
        const telegramId = getTelegramId(ctx);
        if (telegramId === 0n) {
          await resolveTelegramIdOrRespond(ctx, "unwrap confirmation");
          return;
        }
        const amount = takeWalletConversion(
          ctx,
          "unwrap",
          ctx.callbackQuery.data.slice("confirm_unwrap_".length),
        );
        if (amount === undefined) {
          await safeAnswerCallbackQuery(ctx, "❌ Transaction expired or not found");
          return;
        }

        const result = await executeUnwrapFlow(telegramId, {
          expectedAmountLamports: amount,
          expectedFullBalanceLamports: amount,
          onProcessing: async () => {
            await respondWithMenu(ctx, {
              text: "⏳ <b>Unwrapping…</b>\n\nClosing the WSOL account and returning its SOL.\n\n<i>This usually takes a few seconds.</i>",
              keyboard: new InlineKeyboard(),
            });
          },
          onNoBalance: async () => {
            await respondWithMenu(ctx, {
              text: `❌ <b>Unwrap Failed</b>\n\nYour WSOL account is already empty.`,
              keyboard: createBackToWalletKeyboard(),
            });
          },
          onSuccess: async ({ signature }) => {
            const successView = renderSolConversionSuccess({
              kind: "full unwrap",
              formattedAmount: undefined,
              signature,
            });

            await respondWithMenu(
              ctx,
              {
                text: successView.text,
                keyboard: createBackToWalletKeyboard(),
                disableLinkPreview: successView.disablePreview,
              },
              { requireDelivery: true },
            );
          },
          onError: async (error) => {
            console.error("Error in unwrap confirmation:", error);
            await clearWalletCache(telegramId);
            const userFriendlyError = await formatUserFriendlyError(error, wallet);
            await respondWithMenu(ctx, {
              text: userFriendlyError,
              keyboard: createBackToWalletKeyboard(),
            });
          },
        });

        if (result.status === "success" && result.deliveryFailed) {
          await safeAnswerCallbackQuery(ctx, confirmedWalletTransactionAlert(result.signature), {
            showAlert: true,
          });
        } else {
          await safeAnswerCallbackQuery(
            ctx,
            solConversionToast({ kind: "unwrap", status: result.status }),
          );
        }
      } catch (error) {
        console.error("Error in unwrap confirmation:", error);
        const userFriendlyError = await formatUserFriendlyError(error, wallet);
        await respondWithMenu(ctx, {
          text: userFriendlyError,
          keyboard: createBackToWalletKeyboard(),
        });
        await safeAnswerCallbackQuery(ctx, solConversionToast({ kind: "unwrap", status: "error" }));
      }
    });

    bot.callbackQuery(/^confirm_wrap_/, async (ctx) => {
      try {
        const telegramId = getTelegramId(ctx);
        if (telegramId === 0n) {
          await resolveTelegramIdOrRespond(ctx, "wrap confirmation");
          return;
        }
        const lamportsToWrap = takeWalletConversion(
          ctx,
          "wrap",
          ctx.callbackQuery.data.slice("confirm_wrap_".length),
        );
        if (lamportsToWrap === undefined) {
          await safeAnswerCallbackQuery(ctx, "❌ Transaction expired or not found");
          return;
        }

        const result = await executeWrapFlow(telegramId, lamportsToWrap, {
          onProcessing: async (amountDisplay) => {
            await respondWithMenu(ctx, {
              text: `⏳ <b>Wrapping…</b>\n\nWrapping ${amountDisplay} SOL to WSOL...\n\n<i>This usually takes a few seconds.</i>`,
              keyboard: new InlineKeyboard(),
            });
          },
          onInsufficientBalance: async (amountDisplay) => {
            await respondWithMenu(ctx, {
              text: `❌ <b>Wrap Failed</b>\n\nNot enough SOL to wrap ${amountDisplay}.\nKeep at least ${MIN_SOL_FOR_TX} SOL for fees and try again.`,
              keyboard: createBackToWalletKeyboard(),
            });
          },
          onSuccess: async ({ signature, formattedAmount: amountDisplay }) => {
            const amountLabel = escapeHtml(amountDisplay ?? "0");
            const { text, disablePreview } = buildSolscanSuccessMessage({
              title: "✅ <b>Wrap Completed</b>",
              bodyLines: [`Wrapped ${amountLabel} SOL to WSOL`],
              signature,
            });

            await respondWithMenu(
              ctx,
              {
                text,
                keyboard: createBackToWalletKeyboard(),
                disableLinkPreview: disablePreview,
              },
              { requireDelivery: true },
            );
          },
          onError: async (error) => {
            console.error("Error in wrap confirmation:", error);
            const userFriendlyError = await formatUserFriendlyError(error, wallet);
            await respondWithMenu(ctx, {
              text: userFriendlyError,
              keyboard: createBackToWalletKeyboard(),
            });
          },
        });

        if (result.status === "success" && result.deliveryFailed) {
          await safeAnswerCallbackQuery(ctx, confirmedWalletTransactionAlert(result.signature), {
            showAlert: true,
          });
        } else {
          await safeAnswerCallbackQuery(
            ctx,
            solConversionToast({ kind: "wrap", status: result.status }),
          );
        }
      } catch (error) {
        console.error("Error in wrap confirmation:", error);
        const userFriendlyError = await formatUserFriendlyError(error, wallet);
        await respondWithMenu(ctx, {
          text: userFriendlyError,
          keyboard: createBackToWalletKeyboard(),
        });
        await safeAnswerCallbackQuery(ctx, solConversionToast({ kind: "wrap", status: "error" }));
      }
    });

    registerCallbackPrefixHandler("send_select_", async (ctx, { payload: token }) => {
      try {
        await showSendAssetMenu(ctx, token);
        await safeAnswerCallbackQuery(ctx, "Token selected");
      } catch (error) {
        console.error("Error in send token selection:", error);
        await safeAnswerCallbackQuery(ctx, "❌ Error processing selection");
      }
    });

    bot.callbackQuery(/^cancel_send_/, async (ctx) => {
      const approval = takeWalletSendApproval(
        ctx,
        ctx.callbackQuery.data.slice("cancel_send_".length),
      );
      if (approval.status !== "success") {
        await answerRejectedSendApproval(ctx, approval.status);
        return;
      }

      await safeAnswerCallbackQuery(ctx, "Send cancelled");
      try {
        await showSendAssetMenu(ctx, approval.transaction.token);
      } catch (error) {
        console.error("Error showing menu after Send Cancel:", error);
      }
    });

    registerCallbackPrefixHandler("send_amount_", async (ctx, { payload }) => {
      try {
        const segments = payload.split("_");
        const token = segments.shift() ?? "";
        const amountChoice = segments.join("_");
        if (!token || !amountChoice) {
          throw new Error("Invalid amount selection");
        }

        const userId = getTelegramIdString(ctx);
        if (!userId) return;

        const telegramId = await resolveTelegramIdOrRespond(ctx, "send amount selection");
        if (telegramId == null) return;
        const { solBalance, tokenBalances } = await getCachedWalletData(telegramId);
        const asset = resolveSendAsset(tokenBalances, token, true);
        const selectedToken = asset.token;
        if (!asset.isNativeSol && !selectedToken)
          throw new Error(`Token ${token} not found in wallet`);
        const displayToken = selectedToken?.ticker ?? "SOL";

        if (amountChoice === "CUSTOM") {
          const examples = asset.isNativeSol
            ? ["• <code>0.5</code>", "• <code>1.25</code>"]
            : ["• <code>1000</code>", "• <code>250.5</code>"];

          await showCustomAmountPrompt({
            ctx,
            userId,
            title: `✏️ <b>Custom Amount - ${escapeHtml(displayToken)}</b>`,
            instructions: [`Reply to this message with the amount you want to send.`],
            examples,
            cancelCallback: `send_select_${asset.identifier}`,
            state: {
              type: "send_custom_amount",
              token: asset.identifier,
              tokenDecimals: selectedToken?.decimals,
            },
          });

          await safeAnswerCallbackQuery(ctx, "Send the amount as a message");
          return;
        }

        const exampleAddress = await tryGetUserWalletAddress(wallet, telegramId);
        const amountResolution = resolveSendAmountSelection({
          token: displayToken,
          isNativeSol: asset.isNativeSol,
          rawAmount: amountChoice,
          decimals: selectedToken?.decimals ?? 9,
          solBalance,
          tokenBalance: selectedToken ? { balance: selectedToken.balance } : undefined,
          exampleAddress,
          formatSol: (lamports) => wallet.formatSolBalance(lamports),
          formatToken: (value, decimals) => wallet.formatTokenBalance(value, decimals),
          solFeeBufferLamports: getSolFeeBufferLamports(),
        });

        await persistInputPromptFromContext({
          ctx,
          text: amountResolution.messageText,
          keyboard: createCancelKeyboard(`send_select_${asset.identifier}`),
          session: {
            type: "send_address",
            token: asset.identifier,
            tokenDecimals: selectedToken?.decimals,
            amount: amountResolution.storedAmount,
            rawAmount: amountResolution.rawAmount,
            amountDisplay: amountResolution.displayLabel,
          },
          logLabel: "send_amount_selection",
        });
      } catch (error) {
        console.error("Error in send amount selection:", error);
        await safeAnswerCallbackQuery(ctx, "❌ Error processing amount");
      }
    });

    bot.callbackQuery(/^confirm_send_/, async (ctx) => {
      try {
        const txId = ctx.callbackQuery.data.slice("confirm_send_".length);
        const approval = takeWalletSendApproval(ctx, txId);
        if (approval.status !== "success") {
          await answerRejectedSendApproval(ctx, approval.status);
          return;
        }
        const { transaction } = approval;

        const amountSummary =
          transaction.amountDisplay ??
          (transaction.amount === "max"
            ? `MAX ${transaction.token}`
            : `${transaction.amount} ${transaction.token}`);

        await respondWithMenu(ctx, {
          text: `⏳ <b>Sending…</b>\n\nSending ${escapeHtml(amountSummary)}...\n\n<i>This usually takes a few seconds.</i>`,
          keyboard: new InlineKeyboard(),
        });

        let confirmation: Awaited<ReturnType<typeof executeApprovedSend>>;
        try {
          confirmation = await executeApprovedSend(transaction);
        } catch (txError) {
          console.error("Transaction failed:", txError);
          const userFriendlyError = await formatUserFriendlyError(txError, wallet);
          await respondWithMenu(ctx, {
            text: escapeHtml(userFriendlyError),
            keyboard: createBackToWalletKeyboard(),
          });
          await safeAnswerCallbackQuery(
            ctx,
            txError instanceof TransactionOutcomeUnknownError
              ? "⏳ Send still confirming. It may still go through."
              : "❌ Send failed",
          );
          return;
        }

        const { signature, formatAmount, ticker } = confirmation;
        const delivered = await deliverConfirmedWalletTransaction(
          signature,
          () => clearWalletCache(BigInt(transaction.userId)),
          async () => {
            const { text, disablePreview } = renderSendSuccessMessage({
              formattedAmount: formatAmount(),
              token: ticker,
              address: transaction.address,
              signature,
            });
            await respondWithMenu(
              ctx,
              {
                text,
                keyboard: createBackToWalletKeyboard(),
                disableLinkPreview: disablePreview,
              },
              { requireDelivery: true },
            );
          },
        );
        if (delivered) {
          await safeAnswerCallbackQuery(ctx, "✅ Transaction submitted");
        } else {
          await safeAnswerCallbackQuery(ctx, confirmedWalletTransactionAlert(signature), {
            showAlert: true,
          });
        }
      } catch (error) {
        console.error("Error in send confirmation:", error);
        await safeAnswerCallbackQuery(ctx, "❌ Error processing transaction");
      }
    });
  };

  return {
    registerHandlers,
    executeWrapFlow,
    executeUnwrapFlow,
    validatePendingTransaction,
    presentSpendAmount,
    buildQuickAmountKeyboard,
    buildWrapConfirmation,
    handleCustomAmountInput,
    handleAddressInput,
    handleWrapAmountInput,
    renderSolConversionSuccess,
    buildSolscanSuccessMessage,
  };
};

export const __test_renderSendSuccessMessage = renderSendSuccessMessage;
