import { retrySecondsToMilliseconds } from "./retry-delay";

type ErrorText = { description?: unknown; message?: unknown };
type RetryAfterFields = { parameters?: { retry_after?: unknown } | null; retry_after?: unknown };

const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);

const getErrorString = (value: unknown): string => {
  if (typeof value === "string") {
    return value;
  }

  if (!value || typeof value !== "object") {
    return "";
  }

  const error = value as ErrorText;
  const description = error.description ?? error.message;
  return typeof description === "string" ? description : "";
};

const matchesAny = (value: unknown, phrases: string[]): boolean => {
  const description = getErrorString(value).toLowerCase();
  return phrases.some((phrase) => description.includes(phrase));
};

export const getErrorDescription = (error: unknown): string => getErrorString(error);

export const isMessageNotModified = (error: unknown): boolean =>
  matchesAny(error, ["message is not modified"]);

export const isMessageMissing = (error: unknown): boolean =>
  matchesAny(error, [
    "message to edit not found",
    "message to delete not found",
    "message not found",
  ]);

export const isEditProhibited = (error: unknown): boolean =>
  matchesAny(error, ["message can't be edited", "message cant be edited"]);

export const isChatInaccessible = (error: unknown): boolean =>
  matchesAny(error, ["have no access to the chat", "bot was blocked by the user"]);

export const isBotInitiationForbidden = (error: unknown): boolean => {
  if (!error || typeof error !== "object") {
    return false;
  }

  const code = (error as any).error_code;
  if (code !== 403) {
    return false;
  }

  return matchesAny(error, ["bot can't initiate conversation"]) || isChatInaccessible(error);
};

/** Telegram answered and refused the request, unlike a failed connection. */
export const isRequestRefused = (error: unknown): boolean => {
  const code = (error as any)?.error_code;
  return code === 400 || code === 403;
};

/** Telegram refuses ephemeral messages that need admin rights the bot lacks. */
export const isBotNotAdmin = (error: unknown): boolean => matchesAny(error, ["bot_not_admin"]);

export const isMissingEditableContent = (error: unknown): boolean =>
  matchesAny(error, [
    "there is no text in the message to edit",
    "message is not a text message",
    "there is no caption in the message to edit",
  ]);

export const isDuplicateContent = (error: unknown): boolean =>
  matchesAny(error, ["message with the same content already exists"]);

export const isRateLimited = (error: unknown): boolean => {
  if (error && typeof error === "object") {
    const code = (error as any).error_code;
    if (code === 429) {
      return true;
    }
  }

  return matchesAny(error, ["too many requests", "retry after"]);
};

export const getRetryAfterSeconds = (error: unknown): number | null => {
  if (!error || typeof error !== "object") {
    return null;
  }

  const response = error as RetryAfterFields;
  const parameters = response.parameters;
  const retryAfter =
    (parameters && typeof parameters.retry_after === "number"
      ? parameters.retry_after
      : undefined) ?? (typeof response.retry_after === "number" ? response.retry_after : undefined);

  if (isFiniteNumber(retryAfter)) {
    const seconds = Math.max(0, retryAfter);
    if (retrySecondsToMilliseconds(seconds) !== null) return seconds;
  }

  const description = getErrorString(error);
  const capturedSeconds = description.match(/retry after (\d+)/i)?.[1];
  if (capturedSeconds === undefined) return null;
  const seconds = Number.parseInt(capturedSeconds, 10);
  return retrySecondsToMilliseconds(seconds) === null ? null : seconds;
};

/** True when the error gives a retry delay, including one too large to represent. */
export const hasRetryAfterHint = (error: unknown): boolean => {
  if (!error || typeof error !== "object") {
    return false;
  }

  const response = error as RetryAfterFields;
  return (
    isFiniteNumber(response.parameters?.retry_after) ||
    isFiniteNumber(response.retry_after) ||
    /retry after \d/i.test(getErrorString(error))
  );
};

export const shouldFallbackToReply = (error: unknown): boolean =>
  isMessageMissing(error) ||
  isEditProhibited(error) ||
  isChatInaccessible(error) ||
  isDuplicateContent(error) ||
  isMissingEditableContent(error);
