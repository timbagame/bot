import { AsyncLocalStorage } from "node:async_hooks";
import { autoRetry } from "@grammyjs/auto-retry";
import type { Transformer } from "grammy";

// Preview, receipt, and menu sends carry the same ownership check into every retry.
export const mediaSettingDelivery = new AsyncLocalStorage<() => boolean>();
const options = { maxRetryAttempts: 3, maxDelaySeconds: 60 };
const retry = autoRetry(options);
const retryRateLimits = autoRetry({
  ...options,
  rethrowHttpErrors: true,
  rethrowInternalServerErrors: true,
});

export const telegramRetry: Transformer = (prev, method, payload, signal) => {
  const ownsPrompt = mediaSettingDelivery.getStore();
  if (!ownsPrompt) return retry(prev, method, payload, signal);

  // A reset can arrive during rate-limit backoff or before a reply-target fallback.
  return retryRateLimits(
    async (...args) => {
      if (!ownsPrompt()) throw new Error("The media setting prompt was superseded");
      const result = await prev(...args);
      // autoRetry reads retry_after before error_code. Only a rate-limit
      // response confirms that Telegram refused this send without publishing it.
      if (!result.ok && result.error_code !== 429 && result.parameters?.retry_after !== undefined) {
        const parameters = { ...result.parameters };
        delete parameters.retry_after;
        return { ...result, parameters };
      }
      return result;
    },
    method,
    payload,
    signal,
  );
};
