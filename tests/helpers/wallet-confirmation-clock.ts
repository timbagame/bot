import { spyOn } from "bun:test";
import type { WalletManager } from "../../src/utils/wallet";

/**
 * Advance only when the wallet requests a delay, with a cap for a stalled poll. The real
 * RpcEndpointManager reads the clock on each call, so tests that use it need a higher cap.
 */
export function useWalletConfirmationClock(wallet: WalletManager, maxReads = 500) {
  const start = 1_700_000_000_000;
  let now = start;
  let reads = 0;
  let tripped = false;
  const delays: number[] = [];
  const nowSpy = spyOn(Date, "now").mockImplementation(() => {
    reads += 1;
    if (reads > maxReads) {
      // The code under test may catch this error and retry, so restore() reports it too.
      tripped = true;
      throw new Error("Confirmation polling did not finish within the clock budget");
    }
    return now;
  });
  const originalSleep = Object.getOwnPropertyDescriptor(wallet, "sleep");
  Object.defineProperty(wallet, "sleep", {
    configurable: true,
    value: async (ms: number) => {
      delays.push(ms);
      now += ms;
    },
  });

  return {
    delays,
    elapsed: () => now - start,
    restore: () => {
      nowSpy.mockRestore();
      if (originalSleep) Object.defineProperty(wallet, "sleep", originalSleep);
      else Reflect.deleteProperty(wallet, "sleep");
      if (tripped) {
        throw new Error(
          `The wallet confirmation clock passed ${maxReads} Date.now reads: confirmation polling did not stop`,
        );
      }
    },
  };
}
