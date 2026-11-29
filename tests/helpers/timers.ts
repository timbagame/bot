import { spyOn } from "bun:test";

const scheduleDeadline = globalThis.setTimeout;
const cancelDeadline = globalThis.clearTimeout;

/** Use the normal test deadline even when a mutation removes a simulated timer. */
export async function withinTestDeadline<T>(result: Promise<T>, action: string): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = scheduleDeadline(
    () => timeout.reject(new Error(`${action} did not settle`)),
    5_000,
  );
  try {
    return await Promise.race([result, timeout.promise]);
  } finally {
    cancelDeadline(timer);
  }
}

/**
 * Collapses every `setTimeout` delay to 0ms so retry/backoff/poll sleeps in the
 * code under test do not burn wall-clock time. Callbacks still run
 * asynchronously (on a real 0ms timer), so ordering relative to promises is
 * preserved. Requested delays are recorded in `delays`. If supplied, a predicate
 * selects which calls to stub. Call `restore()` in `afterEach` (or a `finally`).
 */
export const stubInstantTimers = (shouldStub?: () => boolean) => {
  const originalSetTimeout = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((callback: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if (shouldStub && !shouldStub()) return originalSetTimeout(callback, ms, ...args);
    delays.push(ms ?? 0);
    return originalSetTimeout(callback, 0, ...args);
  }) as typeof setTimeout;
  return {
    delays,
    restore: () => {
      globalThis.setTimeout = originalSetTimeout;
    },
  };
};
export function mockDateNowWithReadLimit(readNow: () => number, maxReads = 1_000) {
  let reads = 0;
  return spyOn(Date, "now").mockImplementation(() => {
    reads += 1;
    if (reads > maxReads) throw new Error("Polling exceeded the fake clock read limit");
    return readNow();
  });
}
