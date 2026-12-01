/**
 * A transaction was sent but its result is not known yet. It may still land, so callers must not
 * report it as failed or send it again.
 */
export class TransactionOutcomeUnknownError extends Error {
  constructor(
    public readonly signature: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "TransactionOutcomeUnknownError";
  }
}
