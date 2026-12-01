import { expect, spyOn, test, vi } from "bun:test";
import { getEventListeners } from "node:events";
import {
  backgroundRpc,
  foregroundRpc,
  noteRpcRateLimit,
  rpcCoolingDown,
  RpcRetryLaterError,
  __test_resetRpcLanes,
} from "../src/utils/rpc-request-budget";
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
    expect(outcomes).toEqual([
      expect.objectContaining({ retryAt: 11_000, message: "Recovery RPC is cooling down" }),
    ]);
    expect(outcomes[0]).toBeInstanceOf(RpcRetryLaterError);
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
test("a host cools down until its retry time, and not at that time", () => {
  expect(noteRpcRateLimit("https://cooling.test/key-a", "5", 1_000)).toBe(6_000);
  expect(rpcCoolingDown("https://cooling.test/key-b", 5_999)).toBe(true);
  expect(rpcCoolingDown("https://cooling.test/key-b", 6_000)).toBe(false);
  expect(rpcCoolingDown("https://other.test", 1_000)).toBe(false);
});

test("the test reset forgets every cooldown", () => {
  noteRpcRateLimit("https://reset.test", "60", 1_000);
  __test_resetRpcLanes();
  expect(rpcCoolingDown("https://reset.test", 1_000)).toBe(false);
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
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    controller.abort(reason);
    await flushTasks();
    expect(outcomes).toEqual([reason]);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  } finally {
    controller.abort();
    gate.resolve();
    await foreground;
    now.mockRestore();
    vi.useRealTimers();
  }
});

test.each([
  ["released", true],
  ["still busy", false],
] as const)(
  "aborting at the end of a delay works when foreground traffic is %s",
  async (_label, releaseForeground) => {
    vi.useFakeTimers();
    const now = mockDateNowWithReadLimit(() => 1_000);
    const gate = Promise.withResolvers<void>();
    const controller = new AbortController();
    const reason = new Error("cancelled at the end of the delay");
    const outcomes: unknown[] = [];
    const foreground = foregroundRpc(() => gate.promise);
    const removeEventListener = controller.signal.removeEventListener.bind(controller.signal);
    const cleanup = spyOn(controller.signal, "removeEventListener").mockImplementation(
      (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: EventListenerOptions | boolean,
      ) => {
        removeEventListener(type, listener, options);
        if (type === "abort") controller.abort(reason);
      },
    );
    try {
      void backgroundRpc(
        "https://abort-after-delay.test/rpc",
        controller.signal,
        async () => "called",
      ).then(
        (result) => outcomes.push(result),
        (error: unknown) => outcomes.push(error),
      );
      await flushTasks();
      expect(vi.getTimerCount()).toBe(1);
      if (releaseForeground) {
        gate.resolve();
        await foreground;
      }

      vi.advanceTimersByTime(10);
      await flushTasks();
      expect(outcomes).toEqual([reason]);
    } finally {
      controller.abort();
      gate.resolve();
      await foreground;
      cleanup.mockRestore();
      now.mockRestore();
      vi.useRealTimers();
    }
  },
);

test("a cooling host rejects a background request even while foreground work is held", async () => {
  vi.useFakeTimers();
  const clock = mockDateNowWithReadLimit(() => 1_000);
  const gate = Promise.withResolvers<void>();
  const controller = new AbortController();
  const endpoint = "https://cooldown-before-wait.test/rpc";
  const outcomes: unknown[] = [];
  const foreground = foregroundRpc(() => gate.promise);
  try {
    noteRpcRateLimit(endpoint, "10");
    void backgroundRpc(endpoint, controller.signal, async () => "called").then(
      (result) => outcomes.push(result),
      (error: unknown) => outcomes.push(error),
    );
    await flushTasks();
    expect(outcomes).toEqual([expect.objectContaining({ retryAt: 11_000 })]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    controller.abort();
    gate.resolve();
    await foreground;
    clock.mockRestore();
    vi.useRealTimers();
  }
});

test("a request already cancelled reports the abort even when the host is cooling down", async () => {
  const clock = mockDateNowWithReadLimit(() => 1_000);
  const controller = new AbortController();
  const endpoint = "https://abort-before-cooldown.test/rpc";
  const reason = new Error("already cancelled");
  try {
    noteRpcRateLimit(endpoint, "10");
    controller.abort(reason);
    await expect(backgroundRpc(endpoint, controller.signal, async () => "called")).rejects.toBe(
      reason,
    );
  } finally {
    clock.mockRestore();
  }
});
