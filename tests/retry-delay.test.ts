import { expect, test } from "bun:test";
import { MAX_TIMER_DELAY_MS, retrySecondsToMilliseconds } from "../src/utils/retry-delay";

test.each([
  ["zero", 0, 0],
  ["a fraction", 1.25, 1_250],
  ["the largest safe delay", 9_007_199_254_740, 9_007_199_254_740_000],
  ["a negative delay", -1, null],
  ["a tiny negative delay", -0.0005, null],
  ["NaN", Number.NaN, null],
  ["an unsafe delay", 9_007_199_254_741, null],
  ["Infinity", Number.POSITIVE_INFINITY, null],
])("turns %s into milliseconds only when it is a safe deadline", (_label, seconds, expected) => {
  expect(retrySecondsToMilliseconds(seconds)).toBe(expected);
});

test("the timer limit is the largest delay a 32-bit signed timer accepts", () => {
  expect(MAX_TIMER_DELAY_MS).toBe(2_147_483_647);
});
