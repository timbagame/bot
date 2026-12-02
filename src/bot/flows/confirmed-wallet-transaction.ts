import type { Context } from "grammy";
import { respondWithMenu } from "../../utils/menu-response";

/** A confirmed wallet operation cannot be turned into a transaction error by delivery. */
export async function deliverConfirmedWalletTransaction(
  signature: string,
  refreshWallet: () => void | Promise<void>,
  deliver: () => Promise<void>,
): Promise<boolean> {
  try {
    await refreshWallet();
  } catch (error) {
    console.error("Could not refresh wallet after confirmed transaction:", signature, error);
  }

  try {
    await deliver();
    return true;
  } catch (error) {
    console.error("Could not deliver confirmed transaction result:", signature, error);
    return false;
  }
}

export const confirmedWalletTransactionAlert = (signature: string): string =>
  `Transaction confirmed. Do not retry.\nSignature: ${signature}`;

/** The callback can expire while the wallet waits for confirmation. */
export async function notifyConfirmedWalletTransaction(
  ctx: Context,
  signature: string,
): Promise<void> {
  const text = confirmedWalletTransactionAlert(signature);
  try {
    await ctx.answerCallbackQuery({ text, show_alert: true });
  } catch {
    try {
      await respondWithMenu(ctx, { text }, { skipEdit: true, replyToMessageId: null });
    } catch (error) {
      console.error("Could not send standalone confirmed transaction receipt:", signature, error);
    }
  }
}
