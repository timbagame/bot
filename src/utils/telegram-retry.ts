import { AsyncLocalStorage } from "node:async_hooks";
import { autoRetry } from "@grammyjs/auto-retry";
import type { Transformer } from "grammy";

// Keep the preview policy local to this call, including the missing-reply-target fallback.
export const previewDelivery = new AsyncLocalStorage<true>();
const options = { maxRetryAttempts: 3, maxDelaySeconds: 60 };
const retry = autoRetry(options);
const retryRateLimits = autoRetry({
  ...options,
  rethrowHttpErrors: true,
  rethrowInternalServerErrors: true,
});

export const telegramRetry: Transformer = (prev, method, payload, signal) =>
  (previewDelivery.getStore() ? retryRateLimits : retry)(prev, method, payload, signal);
