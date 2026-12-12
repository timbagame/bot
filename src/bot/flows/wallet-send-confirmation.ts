import type { Context } from "grammy";
import { getTelegramIdString } from "../../utils/context-helpers";
import { getUserState, setUserState } from "../../utils/user-state";
import type { PendingTransactionValidationResult } from "./sol-conversion";

export type PendingSendTransaction = {
  userId: string;
  token: string;
  amount: string;
  address: string;
  amountDisplay?: string;
  rawAmount?: number;
  tokenDecimals?: number;
};

type SendApproval = { id: string; transaction: PendingSendTransaction };

// A missing chat or message gives a key that no delivered card uses.
const cardKey = (chatId: number | undefined, messageId: number | undefined): string =>
  `wallet-send:${chatId}:${messageId}`;

/** Bind only a delivered card. Editing that card to show a new approval invalidates its old ID. */
export function bindWalletSendApproval(
  chatId: number,
  messageId: number,
  id: string,
  transaction: PendingSendTransaction,
): void {
  setUserState(cardKey(chatId, messageId), { id, transaction });
}

/** Both Confirm and Cancel consume the approval before doing any Telegram or wallet work. */
export function takeWalletSendApproval(
  ctx: Context,
  id: string,
): PendingTransactionValidationResult<PendingSendTransaction> {
  const key = cardKey(ctx.chat?.id, ctx.callbackQuery?.message?.message_id);
  const approval = getUserState<SendApproval>(key);
  if (!approval || approval.id !== id) return { status: "expired" };
  if (approval.transaction.userId !== getTelegramIdString(ctx)) return { status: "unauthorized" };
  const consumed = getUserState<SendApproval>(key, true);
  return consumed
    ? { status: "success", transaction: consumed.transaction }
    : { status: "expired" };
}
