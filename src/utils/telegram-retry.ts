import { AsyncLocalStorage } from "node:async_hooks";
import { autoRetry } from "@grammyjs/auto-retry";
import type { Transformer } from "grammy";

// Keep the preview policy local to this call, including the missing-reply-target fallback.
export const previewDelivery = new AsyncLocalStorage<() => boolean>();
const options = { maxRetryAttempts: 3, maxDelaySeconds: 60 };
const retry = autoRetry(options);
const retryRateLimits = autoRetry({
  ...options,
  rethrowHttpErrors: true,
  rethrowInternalServerErrors: true,
});

export const telegramRetry: Transformer = (prev, method, payload, signal) => {
  const ownsPrompt = previewDelivery.getStore();
  if (!ownsPrompt) return retry(prev, method, payload, signal);

  // A reset can arrive during rate-limit backoff or before a reply-target fallback.
  return retryRateLimits(
    (...args) => {
      if (!ownsPrompt()) throw new Error("The preview prompt was superseded");
      return prev(...args);
    },
    method,
    payload,
    signal,
  );
};
