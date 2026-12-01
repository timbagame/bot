import type { AmountInputError } from "../amount";
import { escapeHtml } from "../format-amount";
import { ZERO_PERCENTAGE_TEXT } from "./formatter";

/**
 * A reply that a prompt refuses. The message is HTML for the user and says what
 * the prompt accepts. The prompt stays open, so the user can reply to it again.
 */
export class PromptInputError extends Error {
  override name = "PromptInputError";
}

/**
 * Refuses an amount reply with the reason the amount was rejected and the accepted format.
 * Only an `AmountInputError` is a refusal. Callers rethrow other errors, which end the prompt.
 */
export const refuseAmountReply = (error: AmountInputError, format: string): PromptInputError => {
  // A bug that throws AmountInputError by mistake must still be visible in the logs.
  console.warn(`Refused an amount reply: ${error.message}`);
  const reason = error.reason === "zero-percentage" ? ZERO_PERCENTAGE_TEXT : `❌ ${error.message}`;
  return new PromptInputError(`${escapeHtml(reason)}\n\n${format}`);
};
