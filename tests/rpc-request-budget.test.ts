import { expect, test, vi } from "bun:test";
import { backgroundRpc, foregroundRpc, noteRpcRateLimit } from "../src/utils/rpc-request-budget";
import { mockDateNowWithReadLimit } from "./helpers/timers";

const flushTasks = async () => {
  for (let step = 0; step < 12; step += 1) await Promise.resolve();
};

test("background waits for foreground and rechecks shared-host cooldown", async () => {
  vi.useFakeTimers();
  const now = mockDateNowWithReadLimit(() => 1_000);
  const gate = Promise.withResolvers<void>();
  const controller = new AbortController();
  const outcomes: unknown[] = [];
  try {
    const foreground = foregroundRpc(() => gate.promise);
    void backgroundRpc("https://budget.test/key-a", controller.signal, async () => "called").then(
      (result) => outcomes.push(result),
      (error: unknown) => outcomes.push(error),
    );
    await flushTasks();
    expect(outcomes).toEqual([]);
    expect(noteRpcRateLimit("https://budget.test/key-b", "10")).toBe(11_000);
    gate.resolve();
    await foreground;
    vi.advanceTimersByTime(10);
    await flushTasks();
    expect(outcomes).toEqual([expect.objectContaining({ retryAt: 11_000 })]);
  } finally {
    controller.abort();
    gate.resolve();
    now.mockRestore();
    vi.useRealTimers();
  }
});
test("Retry-After supports seconds and dates", () => {
  expect(noteRpcRateLimit("https://seconds.test", "7", 1000)).toBe(8000);
  expect(noteRpcRateLimit("https://date.test", "Thu, 01 Jan 1970 00:00:10 GMT", 1000)).toBe(10000);
});
test("aborted background work never calls the provider", async () => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  await expect(
    backgroundRpc("https://abort.test", controller.signal, async () => {
      throw new Error("called");
    }),
  ).rejects.toThrow("cancelled");
});
test("aborting while background work waits for foreground traffic rejects without calling", async () => {
  vi.useFakeTimers();
  const now = mockDateNowWithReadLimit(() => 1_000);
  const gate = Promise.withResolvers<void>();
  const controller = new AbortController();
  const reason = new Error("scan cancelled");
  const outcomes: unknown[] = [];
  const foreground = foregroundRpc(() => gate.promise);
  try {
    void backgroundRpc("https://abort-wait.test", controller.signal, async () => "called").then(
      (result) => outcomes.push(result),
      (error: unknown) => outcomes.push(error),
    );
    await flushTasks();
    expect(outcomes).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort(reason);
    await flushTasks();
    expect(outcomes).toEqual([reason]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    controller.abort();
    gate.resolve();
    await foreground;
    now.mockRestore();
    vi.useRealTimers();
  }
});
