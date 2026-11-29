import { expect, mock, setSystemTime, test } from "bun:test";

test("installation adds one timestamp to every console level and preserves the original arguments", async () => {
  const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
  const captures = methods.map((method) => {
    const original = console[method];
    const receivers: unknown[] = [];
    const capture = mock(function (this: unknown, ..._args: unknown[]) {
      receivers.push(this);
    });
    console[method] = capture;
    return { method, original, capture, receivers };
  });

  try {
    setSystemTime(new Date("2026-04-22T09:10:11.012Z"));
    const logger: typeof import("../src/utils/logging") = await import(
      `../src/utils/logging?${"test-install"}`
    );
    const details = { count: 2 };
    for (const { method } of captures) console[method]("ready", details, undefined);

    // Explicit calls after the import must not wrap an already wrapped console.
    logger.installTimestampLogger();
    logger.installTimestampLogger();
    setSystemTime(new Date("2026-04-22T09:10:11.013Z"));
    for (const { method } of captures) console[method](details, 0);

    for (const { method, capture, receivers } of captures) {
      expect(capture.mock.calls, method).toEqual([
        ["[2026-04-22T09:10:11.012Z]", "ready", details, undefined],
        ["[2026-04-22T09:10:11.013Z]", details, 0],
      ]);
      expect(capture.mock.calls[0]?.[2], method).toBe(details);
      expect(receivers, method).toEqual([console, console]);
    }
  } finally {
    setSystemTime();
    for (const { method, original } of captures) console[method] = original;
  }
});
