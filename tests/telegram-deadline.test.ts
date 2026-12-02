import { expect, test } from "bun:test";
import { withTelegramDeadline } from "../src/utils/telegram-deadline";

test("bounds running Telegram work and clears the deadline when work finishes first", async () => {
  const done = await withTelegramDeadline(10, async (signal) => signal);
  const result = await withTelegramDeadline(
    20,
    (signal) =>
      new Promise<boolean>((resolve) => {
        signal.addEventListener("abort", () => resolve(signal.aborted), { once: true });
      }),
  );
  expect(result).toBe(true);
  expect(done.aborted).toBe(false);
}, 1_000);
