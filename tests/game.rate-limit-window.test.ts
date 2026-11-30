import { describe, expect, test } from "bun:test";
import { GAME_CREATION_RATE_LIMIT_WINDOW_MS } from "../src/utils/constants";
import {
  __test_formatCreationRateLimitMessage as formatCreationRateLimitMessage,
  __test_formatRateLimitWindow as formatRateLimitWindow,
} from "../src/utils/game";

describe("formatRateLimitWindow", () => {
  test("reports sub-second windows in whole milliseconds, rounded up", () => {
    expect(formatRateLimitWindow(250.4)).toBe("251ms");
    expect(formatRateLimitWindow(999)).toBe("999ms");
  });

  test("falls back to a generic label for missing or invalid windows", () => {
    expect(formatRateLimitWindow(0)).toBe("recent window");
    expect(formatRateLimitWindow(-5)).toBe("recent window");
    expect(formatRateLimitWindow(Number.NaN)).toBe("recent window");
    expect(formatRateLimitWindow(Number.POSITIVE_INFINITY)).toBe("recent window");
  });

  test("reports longer windows as a duration", () => {
    expect(formatRateLimitWindow(1_000)).toBe("1s");
    expect(formatRateLimitWindow(120_000)).toBe("2m");
  });
});

describe("formatCreationRateLimitMessage", () => {
  const window = formatRateLimitWindow(GAME_CREATION_RATE_LIMIT_WINDOW_MS);

  test("a limit of one names a single creation", () => {
    expect(formatCreationRateLimitMessage(1, 1, false)).toBe(
      `Game creation rate limit reached. You have 1 game creation in the last ${window} (maximum 1). Please wait before creating a new game.`,
    );
  });

  test("more creations use the plural and note the pending requests", () => {
    expect(formatCreationRateLimitMessage(2, 10, true)).toBe(
      `Game creation rate limit reached. You have 2 game creations in the last ${window} (maximum 10). Please wait before creating a new game. Some requests are still processing.`,
    );
  });
});
