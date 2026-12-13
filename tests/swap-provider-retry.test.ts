import { describe, expect, spyOn, test, vi } from "bun:test";
import {
  SWAP_QUOTE_RETRY_LABEL,
  SWAP_QUOTE_RETRY_PREFIX,
  buildSwapProviderRetryKeyboard,
  buildSwapProviderSlowMessage,
  createSwapQuoteRetryStore,
  isSwapProviderUnavailableError,
} from "../src/utils/swap/provider-retry";

describe("isSwapProviderUnavailableError", () => {
  test.each([
    [
      "timeout DOMException",
      Object.assign(new Error("The operation timed out."), { name: "TimeoutError" }),
    ],
    ["abort", Object.assign(new Error("signal"), { name: "AbortError" })],
    ["wrapped timeout", new Error("Failed to request Jupiter order: The operation timed out.")],
    ["error code", Object.assign(new Error("connect"), { code: "ECONNRESET" })],
    ["undici code", Object.assign(new Error("x"), { code: "UND_ERR_CONNECT_TIMEOUT" })],
    ["http 503", new Error("Jupiter order failed: 503 Service Unavailable - upstream")],
    ["http 502 without a reason phrase", new Error("Jupiter build failed: 502")],
    ["http 429", new Error("Jupiter build failed: 429 Too Many Requests - slow down")],
    ["network", new Error("fetch failed")],
    [
      "cause chain",
      new Error("Failed to request Jupiter order: request failed", {
        cause: Object.assign(new Error("inner"), { name: "TimeoutError" }),
      }),
    ],
    ["plain string", "socket hang up"],
    ["a name in another case, without a message", { name: "ABORTERROR" }],
    ["a cause that is a text", { cause: "ETIMEDOUT while connecting" }],
  ])("detects %s", (_label, error) => {
    expect(isSwapProviderUnavailableError(error)).toBe(true);
  });

  test.each([
    ["no route", new Error("Jupiter order error (code 1): No routes found")],
    ["http 400", new Error("Jupiter order failed: 400 Bad Request - invalid mint")],
    ["balance", new Error("Insufficient balance to attempt this swap.")],
    ["malformed http status", new Error("Jupiter build failed: 5xx")],
    ["embedded code text", Object.assign(new Error("rejected"), { code: "NON_ECONNRESET" })],
    ["unrelated code", Object.assign(new Error("rejected"), { code: "INVALID_INPUT" })],
    [
      "non-string code",
      Object.assign(new Error("rejected"), { code: { toString: () => "ECONNRESET" } }),
    ],
    ["null", null],
    ["undefined", undefined],
    ["a number", 503],
    ["a text without a provider problem", "No routes found"],
    ["an object without a name, a code or a cause", {}],
    ["a name that only contains a provider name", { name: "NotTimeoutError" }],
  ])("ignores %s", (_label, error) => {
    expect(isSwapProviderUnavailableError(error)).toBe(false);
  });

  test("survives cyclic causes", () => {
    const error = new Error("Jupiter order error: route");
    let reads = 0;
    Object.defineProperty(error, "cause", { get: () => (++reads === 1 ? error : undefined) });
    expect(isSwapProviderUnavailableError(error)).toBe(false);
    expect(reads).toBe(1);
  });
});

describe("swap quote retry store", () => {
  test("saves requests behind short callback data", () => {
    const store = createSwapQuoteRetryStore();
    const request = {
      userId: "7",
      fromTokenIdentifier: "SOL",
      toToken: "USDC",
      amount: "0.5",
      overrides: { fromMint: "So11111111111111111111111111111111111111112", fromDecimals: 9 },
    };
    const callback = store.save(request);
    expect(callback.startsWith(SWAP_QUOTE_RETRY_PREFIX)).toBe(true);
    expect(Buffer.byteLength(callback)).toBeLessThanOrEqual(64);
    expect(store.get(callback.slice(SWAP_QUOTE_RETRY_PREFIX.length))).toEqual(request);
    expect(store.get("missing")).toBeUndefined();
    store.clear();
    expect(store.get(callback.slice(SWAP_QUOTE_RETRY_PREFIX.length))).toBeUndefined();
  });

  test.each([
    ["default five-minute", undefined, 300_000],
    ["custom", 5, 5],
  ] as const)("a retry stays available until the exact %s limit", (_label, ttl, expectedMs) => {
    vi.useFakeTimers();
    let now = 10_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const store = createSwapQuoteRetryStore(ttl);
    try {
      const request = { userId: "1", fromTokenIdentifier: "A", toToken: "B", amount: "1" };
      const callback = store.save(request);
      const id = callback.slice(SWAP_QUOTE_RETRY_PREFIX.length);
      now += expectedMs - 1;
      vi.advanceTimersByTime(expectedMs - 1);
      expect(store.get(id)).toEqual(request);
      now += 1;
      vi.advanceTimersByTime(1);
      expect(store.get(id)).toBeUndefined();
    } finally {
      store.clear();
      clock.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("provider slow copy", () => {
  test("names the exact quote and escapes HTML", () => {
    const text = buildSwapProviderSlowMessage({
      amount: "0.5",
      fromTicker: "SOL",
      toTicker: "<b>X</b>",
    });
    expect(text).toBe(
      "🐢 <b>Provider is slow right now</b>\n\n" +
        "The swap provider didn't answer in time for 0.5 SOL → &lt;b&gt;X&lt;/b&gt;.\n" +
        "Nothing was swapped. Tap <b>Retry</b> to ask again with the same amount.",
    );
  });

  test("keyboard offers Retry then a way back", () => {
    const keyboard = buildSwapProviderRetryKeyboard("swap_retry_abc", "swap_to_SOL_USDC");
    expect(keyboard.inline_keyboard).toEqual([
      [{ text: SWAP_QUOTE_RETRY_LABEL, callback_data: "swap_retry_abc" }],
      [{ text: "← Change Amount", callback_data: "swap_to_SOL_USDC" }],
    ]);
  });
});
