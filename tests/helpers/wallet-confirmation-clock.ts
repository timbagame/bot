import { spyOn } from "bun:test";
import type { WalletManager } from "../../src/utils/wallet";

/** Advance only when the wallet requests a delay, with a cap for a stalled poll. */
export function useWalletConfirmationClock(wallet: WalletManager) {
  const start = 1_700_000_000_000;
  let now = start;
  let reads = 0;
  const delays: number[] = [];
  const nowSpy = spyOn(Date, "now").mockImplementation(() => {
    reads += 1;
    if (reads > 500) throw new Error("Confirmation polling did not finish within the clock budget");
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
    },
  };
}
