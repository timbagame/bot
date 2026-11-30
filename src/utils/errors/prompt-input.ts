import { escapeHtml } from "../format-amount";

/**
 * A reply that a prompt refuses. The message is HTML for the user and says what
 * the prompt accepts. The prompt stays open, so the user can reply to it again.
 */
export class PromptInputError extends Error {
  override name = "PromptInputError";
}

/** Refuses an amount reply with the reason the amount was rejected and the accepted format. */
export const refuseAmountReply = (error: unknown, format: string): PromptInputError =>
  new PromptInputError(
    `❌ ${escapeHtml(error instanceof Error ? error.message : String(error))}\n\n${format}`,
  );
