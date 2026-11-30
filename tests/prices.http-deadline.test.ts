import { expect, test, vi } from "bun:test";
import type { FetchLike } from "../src/types";
import { __test_resetPriceCache, getPriceUSD, getPricesUSD } from "../src/utils/prices";

const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const OTHER_MINT = "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs";

async function flushRequests(): Promise<void> {
  for (let tick = 0; tick < 30; tick++) await Promise.resolve();
}

test.each([
  ["single response", false, false],
  ["single body", false, true],
  ["batch body", true, true],
] as const)(
  "enforces the production three-second price deadline for a hung %s",
  async (_label, batch, body) => {
    const previous = process.env["PRICES_ENABLED"];
    process.env["PRICES_ENABLED"] = "true";
    __test_resetPriceCache();
    vi.useFakeTimers();
    const responsePending = Promise.withResolvers<Response>();
    const bodyPending = Promise.withResolvers<unknown>();
    const requests: string[] = [];
    const outcomes: unknown[] = [];
    let firstSignal: AbortSignal | null | undefined;
    let bodyReads = 0;
    const empty = () => Response.json({});
    const fetchImpl: FetchLike = async (input, init) => {
      const ids = new URL(String(input)).searchParams.get("ids") ?? "";
      requests.push(ids);
      if (requests.length === 1) {
        firstSignal = init?.signal;
        if (!body) return responsePending.promise;
        const response = empty();
        response.json = () => {
          bodyReads++;
          return bodyPending.promise;
        };
        return response;
      }
      return Response.json({ [ids]: { usdPrice: ids === MINT ? 5 : 7 } });
    };

    try {
      const lookup = batch
        ? getPricesUSD([MINT, OTHER_MINT], fetchImpl)
        : getPriceUSD(MINT, fetchImpl);
      void lookup.then(
        (value) => outcomes.push(value),
        (error: unknown) => outcomes.push(error),
      );
      await flushRequests();
      expect(bodyReads).toBe(body ? 1 : 0);
      expect(firstSignal?.aborted).toBe(false);

      vi.advanceTimersByTime(2_999);
      await flushRequests();
      expect(outcomes).toEqual([]);
      expect(firstSignal?.aborted).toBe(false);

      vi.advanceTimersByTime(1);
      await flushRequests();
      expect(firstSignal?.aborted).toBe(true);
      expect(outcomes).toEqual(batch ? [{ [MINT]: 5, [OTHER_MINT]: 7 }] : [0]);
      expect(requests).toEqual(batch ? [`${MINT},${OTHER_MINT}`, MINT, OTHER_MINT] : [MINT]);
    } finally {
      responsePending.resolve(empty());
      bodyPending.resolve({});
      await flushRequests();
      vi.useRealTimers();
      __test_resetPriceCache();
      if (previous === undefined) delete process.env["PRICES_ENABLED"];
      else process.env["PRICES_ENABLED"] = previous;
    }
  },
);
