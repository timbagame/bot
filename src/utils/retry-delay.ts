export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** A provider duration must be representable before it can become a deadline. */
export function retrySecondsToMilliseconds(seconds: number): number | null {
  const milliseconds = seconds * 1_000;
  return milliseconds >= 0 && Number.isSafeInteger(Math.ceil(milliseconds)) ? milliseconds : null;
}
