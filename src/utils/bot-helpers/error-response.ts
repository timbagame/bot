import type { Context } from "grammy";
import { formatUserFriendlyError } from "../errors";
import { replyErrorToMessage } from "../context-helpers";
import type { WalletManager } from "../wallet";

/**
 * Handles transaction errors by formatting them and editing a processing message.
 * Marks error as already notified to prevent duplicate error messages.
 */
export async function handleTransactionError(
  ctx: Context,
  error: unknown,
  processingMessageId: number,
  wallet?: WalletManager,
): Promise<void> {
  const userFriendlyError = await formatUserFriendlyError(error, wallet);
  await ctx.api.editMessageText(ctx.chat!.id, processingMessageId, userFriendlyError, {
    parse_mode: "HTML",
  });
  // A value that is not an object keeps no flag, and the assignment does nothing for it.
  if (error) {
    Object.assign(error, { __alreadyNotified: true });
  }
}

/**
 * Handles command errors by logging and replying with user-friendly message,
 * shown only to the sender where Telegram allows it.
 * Skips if error was already notified.
 */
export async function handleCommandError(
  ctx: Context,
  error: unknown,
  commandName: string,
  wallet?: WalletManager,
): Promise<void> {
  console.error(`Error in ${commandName} command:`, error);
  if (
    typeof error === "object" &&
    error !== null &&
    "__alreadyNotified" in error &&
    error.__alreadyNotified
  ) {
    return;
  }
  const userFriendlyError = await formatUserFriendlyError(error, wallet);
  await replyErrorToMessage(ctx, userFriendlyError);
}
