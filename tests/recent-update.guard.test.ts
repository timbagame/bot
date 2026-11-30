import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import { recentUpdateGuard, shouldDropUpdate } from "../src/utils/recent-update";

const ENV_KEYS = ["MAX_CALLBACK_AGE_SEC", "MAX_MESSAGE_AGE_SEC", "MAX_UPDATE_AGE_SEC"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

test("an old edited channel post is dropped using its edit date", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  let nextCalls = 0;

  await recentUpdateGuard({ editedChannelPost: { edit_date: nowSec - 3_600 } } as any, async () => {
    nextCalls++;
  });
  expect(nextCalls).toBe(0);

  await recentUpdateGuard({ editedChannelPost: { edit_date: nowSec } } as any, async () => {
    nextCalls++;
  });
  expect(nextCalls).toBe(1);
});

test("a failure while answering an expired callback is swallowed and the update is dropped", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  let nextCalls = 0;
  const callbackQuery: Record<string, unknown> = { message: { date: nowSec - 3 * 24 * 3_600 } };
  Object.defineProperty(callbackQuery, "id", {
    enumerable: true,
    get() {
      throw new Error("callback id unavailable");
    },
  });

  await recentUpdateGuard({ callbackQuery } as any, async () => {
    nextCalls++;
  });

  expect(nextCalls).toBe(0);
});

test("the default allows exactly 24 hours for callbacks and 60 seconds for a new message", async () => {
  const now = 1_700_000_000;
  expect(shouldDropUpdate(now - 86_400, now)).toBe(false);
  expect(shouldDropUpdate(now - 86_401, now)).toBe(true);
  const clock = spyOn(Date, "now").mockReturnValue(now * 1_000);
  try {
    const answer = mock(async (_text?: string) => true);
    const next = mock(async () => {});
    await recentUpdateGuard(
      {
        callbackQuery: { id: "old", message: { date: now - 86_400 } },
        answerCallbackQuery: answer,
      } as unknown as Context,
      next,
    );
    await recentUpdateGuard({ message: { date: now - 60 } } as unknown as Context, next);
    await recentUpdateGuard({ message: { date: now - 61 } } as unknown as Context, next);
    expect(next).toHaveBeenCalledTimes(2);
    expect(answer).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

test.each([
  ["join_game-id", true],
  ["refresh_game-id", true],
  ["faucet:claim", true],
  ["notjoin_", false],
  ["notrefresh_", false],
  ["notfaucet:", false],
  [undefined, false],
] as const)("only exempts old callbacks with a lifetime-aware prefix %p", async (data, allowed) => {
  const now = 1_700_000_000;
  const clock = spyOn(Date, "now").mockReturnValue(now * 1_000);
  try {
    const answer = mock(async (_text?: string) => true);
    const next = mock(async () => {});
    await recentUpdateGuard(
      {
        callbackQuery: { id: "fixture", data, message: { date: now - 86_401 } },
        answerCallbackQuery: answer,
      } as unknown as Context,
      next,
    );
    expect(next).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(answer.mock.calls).toEqual(
      allowed ? [] : [["⏱️ This action expired. Please open a new menu."]],
    );
  } finally {
    clock.mockRestore();
  }
});

test.each([undefined, "", " \t ", "0", "-1", "invalid", "Infinity"])(
  "ignores a non-positive or absent age override (%p)",
  async (value) => {
    const now = 1_700_000_000;
    const clock = spyOn(Date, "now").mockReturnValue(now * 1_000);
    const next = mock(async () => {});
    const answer = mock(async () => true);
    try {
      if (value !== undefined) {
        process.env["MAX_UPDATE_AGE_SEC"] = value;
        process.env["MAX_MESSAGE_AGE_SEC"] = value;
      }
      for (const age of [60, 61]) {
        await recentUpdateGuard(
          { message: { date: now - age }, answerCallbackQuery: answer } as unknown as Context,
          next,
        );
      }
      expect(next).toHaveBeenCalledTimes(1);
      expect(answer).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  },
);

test.each([
  ["editedMessage", "edit_date"],
  ["channelPost", "date"],
  ["editedChannelPost", "edit_date"],
] as const)("uses the timestamp from %s", async (update, dateField) => {
  const now = 1_700_000_000;
  const clock = spyOn(Date, "now").mockReturnValue(now * 1_000);
  try {
    const next = mock(async () => {});
    process.env["MAX_UPDATE_AGE_SEC"] = "not numeric";
    process.env["MAX_MESSAGE_AGE_SEC"] = "0";
    await recentUpdateGuard({ [update]: { [dateField]: now - 60 } } as unknown as Context, next);
    await recentUpdateGuard({ [update]: { [dateField]: now - 61 } } as unknown as Context, next);
    expect(next).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
});
