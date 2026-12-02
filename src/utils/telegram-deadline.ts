import { AbortController, type AbortSignal } from "abort-controller";

/** Bound the whole grammY call, including waits between retry attempts. */
export const withTelegramDeadline = async <T>(
  milliseconds: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), milliseconds);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
};
