import { afterEach, beforeEach, spyOn } from "bun:test";

const scheduleDeadline = globalThis.setTimeout;
const cancelDeadline = globalThis.clearTimeout;

/** Bun's default per-test timeout. */
const BUN_TEST_TIMEOUT_MS = 5_000;
/** End first, so the "did not settle" message shows instead of Bun's generic timeout. */
const TEST_DEADLINE_MS = BUN_TEST_TIMEOUT_MS - 1_500;

/** Fail with a named action even when a mutation removes a simulated timer. */
export async function withinTestDeadline<T>(result: Promise<T>, action: string): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = scheduleDeadline(
    () => timeout.reject(new Error(`${action} did not settle within ${TEST_DEADLINE_MS} ms`)),
    TEST_DEADLINE_MS,
  );
  try {
    return await Promise.race([result, timeout.promise]);
  } finally {
    cancelDeadline(timer);
  }
}

/**
 * Waits for a step inside a pending action. Fails at once when the action ends before the step,
 * so a mutation that skips the step does not leave the test waiting.
 */
export async function reached(
  step: Promise<unknown>,
  action: Promise<unknown>,
  name: string,
): Promise<void> {
  let stepDone = false;
  const ended = action.then(() => {
    if (!stepDone) throw new Error(`The action ended before ${name}`);
  });
  // The test awaits the action itself, so a later failure of the action is reported there.
  ended.catch(() => {});
  await withinTestDeadline(Promise.race([step, ended]), name);
  stepDone = true;
}

/**
 * Collapses every `setTimeout` delay to 0ms so retry/backoff/poll sleeps in the
 * code under test do not burn wall-clock time. Callbacks still run
 * asynchronously (on a real 0ms timer), so ordering relative to promises is
 * preserved. Requested delays are recorded in `delays`. If supplied, a predicate
 * selects delays to stub. Call `restore()` in `afterEach` (or a `finally`).
 */
export const stubInstantTimers = (shouldStub?: (delayMs: number) => boolean) => {
  const originalSetTimeout = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((callback: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if (shouldStub && !shouldStub(ms ?? 0)) return originalSetTimeout(callback, ms, ...args);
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

/** The production recovery backoff. These delays run at once. */
const RECOVERY_DELAYS_MS = new Set([2_000, 4_000, 8_000, 12_000, 16_000, 20_000]);
/** Timers that the code under test starts but that a test never waits for. */
const BACKGROUND_DELAYS_MS = new Set([
  3_000, // creation rebroadcast interval, cleared when the creation settles
  30_000, // expiring cache entry
  60_000, // expiring cache entry
]);
/** A shorter delay is a test's own small wait, so it uses the real clock. */
const LONG_DELAY_MS = 1_000;

/**
 * Keep recovery fixtures bounded even when they use the production backoff.
 * Any other long delay throws at once and fails the test in afterEach, because a
 * real wait would only end at Bun's test timeout, with no hint of the cause.
 */
export function useInstantRecoveryBackoff() {
  let timers: ReturnType<typeof stubInstantTimers>;
  let unexpected: number[] = [];
  beforeEach(() => {
    unexpected = [];
    timers = stubInstantTimers((delayMs) => {
      if (RECOVERY_DELAYS_MS.has(delayMs)) return true;
      if (delayMs >= LONG_DELAY_MS && !BACKGROUND_DELAYS_MS.has(delayMs)) {
        unexpected.push(delayMs);
        throw new Error(`Unexpected ${delayMs} ms timer in a recovery test`);
      }
      return false;
    });
  });
  afterEach(() => {
    timers.restore();
    if (unexpected.length > 0) {
      throw new Error(
        `Unexpected timer delays ${unexpected.join(", ")} ms: add them to the recovery or background delays in tests/helpers/timers.ts`,
      );
    }
  });
}

export function mockDateNowWithReadLimit(readNow: () => number, maxReads = 1_000) {
  let reads = 0;
  let tripped = false;
  const spy = spyOn(Date, "now").mockImplementation(() => {
    reads += 1;
    if (reads > maxReads) {
      // The code under test may catch this error, so mockRestore() reports it too.
      tripped = true;
      throw new Error("Polling exceeded the fake clock read limit");
    }
    return readNow();
  });
  return {
    mockRestore: () => {
      spy.mockRestore();
      if (tripped) {
        throw new Error(`The fake clock passed ${maxReads} Date.now reads: polling did not stop`);
      }
    },
  };
}
