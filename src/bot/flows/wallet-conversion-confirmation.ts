import type { Context } from "grammy";
import type { MenuResponseResult } from "../../utils/menu-response";
import { getTelegramIdString } from "../../utils/context-helpers";
import { generateTransactionId } from "../../utils/transaction-id";
import { getUserState, setUserState } from "../../utils/user-state";

type ConversionKind = "wrap" | "unwrap";
type Approval = { id: string; kind: ConversionKind; amount?: number; messageId?: number };

const scope = (ctx: Context): string | undefined => {
  const userId = getTelegramIdString(ctx);
  return userId && ctx.chat ? `wallet-conversion:${ctx.chat.id}:${userId}` : undefined;
};

export function cancelWalletConversion(ctx: Context): void {
  // Stryker disable next-line StringLiteral: the text stands for "no user or chat", and no state uses it as a key.
  getUserState(scope(ctx) ?? "", true);
}

/** A new card replaces any previous approval for this user and chat. */
export function beginWalletConversion(ctx: Context, kind: ConversionKind) {
  const key = scope(ctx);
  if (!key || !ctx.chat) throw new Error("Wallet confirmation requires a user and chat");
  const chatId = ctx.chat.id;
  const id = generateTransactionId();
  const approval: Approval = { id, kind };
  setUserState(key, approval);
  const isCurrent = () => getUserState<Approval>(key)?.id === id;
  return {
    isCurrent,
    callback: `confirm_${kind}_${id}`,
    shown(target: Partial<Pick<MenuResponseResult, "chatId" | "messageId">>, amount: number) {
      // A target without a message ID stores none, so no tap can take this approval.
      if (target.chatId === chatId && isCurrent()) {
        setUserState(key, { ...approval, amount, messageId: target.messageId });
      }
    },
  };
}

/** Check and consume synchronously. A refused tap cannot consume someone else's card. */
export function takeWalletConversion(
  ctx: Context,
  kind: ConversionKind,
  id: string,
): number | undefined {
  // Stryker disable next-line StringLiteral: the text stands for "no user or chat", and no state uses it as a key.
  const key = scope(ctx) ?? "";
  const approval = getUserState<Approval>(key);
  if (
    !approval ||
    approval.id !== id ||
    approval.kind !== kind ||
    approval.messageId === undefined ||
    approval.messageId !== ctx.callbackQuery?.message?.message_id
  ) {
    return undefined;
  }
  return getUserState<Approval>(key, true)?.amount;
}
