import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { TimbaProgram } from "../src/utils/timba-program";
import { fake } from "./helpers/fakes";
import BN from "bn.js";
import { Keypair } from "#solana";
import type { ActiveEndpointChange } from "../src/utils/rpc-endpoints";
import {
  wallet,
  __test_setProgram,
  __test_resetProgram,
  __test_registerProgramEventListeners,
  __test_unregisterProgramEventListeners,
  __test_attachRpcEndpointFailoverHandler,
  __test_getProgramEventListenerState,
  __test_resetProgramEventState,
  __test_setSleepImplementation,
  __test_resetSleepImplementation,
  __test_setProcessGameCompletionHandler,
  __test_resetProcessGameCompletionHandler,
  __test_setGameDatabase,
  __test_resetGameDatabase,
  __test_resetCompletionJobs,
} from "../src/bot";

describe("program event listener management", () => {
  let originalOnRpcEndpointChange: typeof wallet.onRpcEndpointChange;
  let addCalls: string[];
  let removeCalls: number[];
  let nextListenerId: number;

  beforeEach(() => {
    __test_setSleepImplementation(async () => {});
    addCalls = [];
    removeCalls = [];
    nextListenerId = 1;
    const fakeProgram = {
      addEventListener: async (eventName: string) => {
        addCalls.push(eventName);
        return nextListenerId++;
      },
      removeEventListener: async (id: number) => {
        removeCalls.push(id);
      },
    };
    __test_setProgram(fakeProgram as any);
    originalOnRpcEndpointChange = wallet.onRpcEndpointChange.bind(wallet);
  });

  afterEach(async () => {
    (wallet as any).onRpcEndpointChange = originalOnRpcEndpointChange;
    await __test_resetProgramEventState();
    __test_resetProgram();
  });

  test("registers and unregisters program listeners", async () => {
    await __test_registerProgramEventListeners();
    expect(addCalls).toEqual(["gameCreated", "gameCompleted", "playerJoined", "playerRefunded"]);
    const state = __test_getProgramEventListenerState();
    expect(state.gameCreatedListenerId).toBe(1);
    expect(state.gameCompletedListenerId).toBe(2);
    expect(state.playerJoinedListenerId).toBe(3);
    expect(state.playerRefundedListenerId).toBe(4);

    await __test_unregisterProgramEventListeners();
    expect(removeCalls).toEqual([1, 2, 3, 4]);
    const after = __test_getProgramEventListenerState();
    expect(after.gameCompletedListenerId).toBeNull();
    expect(after.playerJoinedListenerId).toBeNull();
    expect(after.playerRefundedListenerId).toBeNull();
  });

  test("cleans up listeners when registration fails", async () => {
    addCalls = [];
    removeCalls = [];
    nextListenerId = 1;

    const failingProgram = {
      addEventListener: async (eventName: string) => {
        addCalls.push(eventName);
        if (eventName === "playerJoined") {
          throw new Error("boom");
        }
        return nextListenerId++;
      },
      removeEventListener: async (id: number) => {
        removeCalls.push(id);
      },
    };

    __test_setProgram(failingProgram as any);

    await expect(__test_registerProgramEventListeners()).rejects.toThrow("boom");

    expect(addCalls).toEqual(["gameCreated", "gameCompleted", "playerJoined"]);
    expect(removeCalls).toEqual([1, 2]);
    expect(__test_getProgramEventListenerState()).toEqual({
      gameCreatedListenerId: null,
      gameCompletedListenerId: null,
      playerJoinedListenerId: null,
      playerRefundedListenerId: null,
    });
  });

  test("retries removal and retains failed listener handles", async () => {
    await __test_registerProgramEventListeners();

    let remainingFailures = 3;
    __test_setProgram(
      fake<TimbaProgram>({
        addEventListener: async (eventName: string) => {
          addCalls.push(eventName);
          return nextListenerId++;
        },
        removeEventListener: async (id: number) => {
          removeCalls.push(id);
          // The fourth call succeeds so an incorrect retry loop fails the
          // retained-handle assertion instead of starving the test deadline.
          if (id === 1 && remainingFailures-- > 0) {
            throw new Error("remove failed");
          }
        },
      }),
    );

    const removed = await __test_unregisterProgramEventListeners();
    expect(removed).toBe(false);
    expect(removeCalls).toEqual([1, 1, 1, 2, 3, 4]);
    const state = __test_getProgramEventListenerState();
    expect(state.gameCreatedListenerId).toBe(1);
    expect(state.gameCompletedListenerId).toBeNull();
    expect(state.playerJoinedListenerId).toBeNull();
    expect(state.playerRefundedListenerId).toBeNull();
  });

  test("retries failover restart when cleanup previously failed", async () => {
    const callbacks: Array<(change: ActiveEndpointChange) => void> = [];
    let remainingFailures = 3;

    (wallet as any).onRpcEndpointChange = (listener: (change: ActiveEndpointChange) => void) => {
      callbacks.push(listener);
      return () => {
        const index = callbacks.indexOf(listener);
        if (index >= 0) {
          callbacks.splice(index, 1);
        }
      };
    };

    await __test_registerProgramEventListeners();
    expect(addCalls).toEqual(["gameCreated", "gameCompleted", "playerJoined", "playerRefunded"]);
    addCalls = [];
    removeCalls = [];

    __test_setProgram(
      fake<TimbaProgram>({
        addEventListener: async (eventName: string) => {
          addCalls.push(eventName);
          return nextListenerId++;
        },
        removeEventListener: async (id: number) => {
          removeCalls.push(id);
          if (id === 1 && remainingFailures-- > 0) {
            throw new Error("remove failed");
          }
        },
      }),
    );

    __test_attachRpcEndpointFailoverHandler();

    const change: ActiveEndpointChange = {
      endpoint: "https://rpc-secondary",
      index: 1,
      previousEndpoint: "https://rpc-primary",
      previousIndex: 0,
    };
    const failoverCallback = callbacks[0];
    expect(failoverCallback).toBeDefined();
    failoverCallback?.(change);

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(removeCalls).toEqual([1, 1, 1, 2, 3, 4]);
    expect(addCalls).toEqual([]);
    const afterFailedRestart = __test_getProgramEventListenerState();
    expect(afterFailedRestart.gameCreatedListenerId).toBe(1);
    expect(afterFailedRestart.gameCompletedListenerId).toBeNull();
    expect(afterFailedRestart.playerJoinedListenerId).toBeNull();
    expect(afterFailedRestart.playerRefundedListenerId).toBeNull();

    failoverCallback?.(change);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(removeCalls).toEqual([1, 1, 1, 2, 3, 4, 1]);
    expect(addCalls).toEqual(["gameCreated", "gameCompleted", "playerJoined", "playerRefunded"]);
    const afterRecovery = __test_getProgramEventListenerState();
    expect(afterRecovery.gameCreatedListenerId).toBe(5);
    expect(afterRecovery.gameCompletedListenerId).toBe(6);
    expect(afterRecovery.playerJoinedListenerId).toBe(7);
    expect(afterRecovery.playerRefundedListenerId).toBe(8);
  });

  test("restarts listeners when RPC endpoint changes", async () => {
    const callbacks: Array<(change: ActiveEndpointChange) => void> = [];
    (wallet as any).onRpcEndpointChange = (listener: (change: ActiveEndpointChange) => void) => {
      callbacks.push(listener);
      return () => {
        const index = callbacks.indexOf(listener);
        if (index >= 0) {
          callbacks.splice(index, 1);
        }
      };
    };

    await __test_registerProgramEventListeners();
    __test_attachRpcEndpointFailoverHandler();
    expect(callbacks).toHaveLength(1);

    const change: ActiveEndpointChange = {
      endpoint: "https://rpc-secondary",
      index: 1,
      previousEndpoint: "https://rpc-primary",
      previousIndex: 0,
    };
    const failoverCallback = callbacks[0];
    expect(failoverCallback).toBeDefined();
    failoverCallback?.(change);

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(removeCalls).toEqual([1, 2, 3, 4]);
    expect(addCalls).toEqual([
      "gameCreated",
      "gameCompleted",
      "playerJoined",
      "playerRefunded",
      "gameCreated",
      "gameCompleted",
      "playerJoined",
      "playerRefunded",
    ]);

    const state = __test_getProgramEventListenerState();
    expect(state.gameCreatedListenerId).toBe(5);
    expect(state.gameCompletedListenerId).toBe(6);
    expect(state.playerJoinedListenerId).toBe(7);
    expect(state.playerRefundedListenerId).toBe(8);
  });

  const captureRpcListener = () => {
    const callbacks: Array<(change: ActiveEndpointChange) => void> = [];
    (wallet as any).onRpcEndpointChange = (listener: (change: ActiveEndpointChange) => void) => {
      callbacks.push(listener);
      return () => undefined;
    };
    return callbacks;
  };
  const change: ActiveEndpointChange = {
    endpoint: "https://rpc-secondary",
    index: 1,
    previousEndpoint: "https://rpc-primary",
    previousIndex: 0,
  };

  test("without a program client there is nothing to register or remove", async () => {
    __test_setProgram(undefined);

    await __test_registerProgramEventListeners();
    expect(await __test_unregisterProgramEventListeners()).toBe(true);
    expect(addCalls).toEqual([]);
  });

  test("without a program client the registered handles are kept", async () => {
    await __test_registerProgramEventListeners();
    __test_setProgram(undefined);

    expect(await __test_unregisterProgramEventListeners()).toBe(true);

    expect(removeCalls).toEqual([]);
    expect(__test_getProgramEventListenerState()).toMatchObject({
      gameCreatedListenerId: 1,
      playerRefundedListenerId: 4,
    });
  });

  test("a listener that cannot be removed is retried after 200 ms and 400 ms, then reported", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    const delays: number[] = [];
    try {
      await __test_registerProgramEventListeners();
      __test_setSleepImplementation(async (ms) => {
        delays.push(ms);
      });
      let failing = true;
      __test_setProgram(
        fake<TimbaProgram>({
          addEventListener: async () => nextListenerId++,
          removeEventListener: async (id: number) => {
            if (id === 1 && failing) throw new Error("remove failed");
          },
        }),
      );

      expect(await __test_unregisterProgramEventListeners()).toBe(false);

      expect(delays).toEqual([200, 400]);
      const failure = new Error("remove failed");
      expect(warnSpy.mock.calls).toEqual([
        ["⚠️ Failed to remove GameCreated event listener (id=1) on attempt 1/3:", failure],
        ["⏳ Retrying GameCreated event listener removal in 200ms (id=1)"],
        ["⚠️ Failed to remove GameCreated event listener (id=1) on attempt 2/3:", failure],
        ["⏳ Retrying GameCreated event listener removal in 400ms (id=1)"],
        ["⚠️ Failed to remove GameCreated event listener (id=1) on attempt 3/3:", failure],
        [
          "⚠️ One or more program event listeners could not be removed; aborting re-registration to prevent duplicate subscriptions.",
        ],
      ]);
      expect(errorSpy.mock.calls).toEqual([
        [
          "❌ Exhausted retries removing GameCreated event listener (id=1); retaining listener handle to avoid duplicate subscriptions.",
        ],
      ]);
      failing = false;
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  test("removing every listener does not warn", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await __test_registerProgramEventListeners();

      expect(await __test_unregisterProgramEventListeners()).toBe(true);

      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("each step of the setup and of the removal is logged with the event name", async () => {
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      await __test_registerProgramEventListeners();
      await __test_unregisterProgramEventListeners();

      const names = ["GameCreated", "GameCompleted", "PlayerJoined", "PlayerRefunded"];
      expect(logSpy.mock.calls).toEqual([
        ...names.flatMap((name) => [
          [`Setting up ${name} event listener...`],
          [`${name} event listener set up successfully`],
        ]),
        ["Program event listeners set up successfully"],
        ...names.map((name) => [`🔌 Removed ${name} event listener`]),
      ]);
    } finally {
      logSpy.mockRestore();
    }
  });

  test("a setup that fails is logged, and an endpoint change is logged with its restart", async () => {
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const callbacks = captureRpcListener();
      await __test_registerProgramEventListeners();
      __test_attachRpcEndpointFailoverHandler();
      logSpy.mockClear();

      callbacks[0]!(change);
      await Bun.sleep(0);

      expect(warnSpy.mock.calls).toEqual([
        [
          "RPC endpoint changed from https://rpc-primary to https://rpc-secondary; restarting program event listeners.",
        ],
      ]);
      expect(logSpy.mock.calls.at(-1)).toEqual([
        "🔁 Re-subscribed event listeners on https://rpc-secondary",
      ]);

      const closed = new Error("websocket closed");
      __test_setProgram(
        fake<TimbaProgram>({
          addEventListener: async () => {
            throw closed;
          },
          removeEventListener: async () => undefined,
        }),
      );
      await expect(__test_registerProgramEventListeners()).rejects.toBe(closed);
      expect(errorSpy.mock.calls).toEqual([
        ["❌ Failed to register program event listeners:", closed],
      ]);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  test("endpoint changes are ignored until listeners are registered", async () => {
    const callbacks = captureRpcListener();
    __test_attachRpcEndpointFailoverHandler();

    callbacks[0]!(change);
    await Bun.sleep(0);

    expect(addCalls).toEqual([]);
  });

  test("a failed restart after an endpoint change is logged", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const callbacks = captureRpcListener();
      await __test_registerProgramEventListeners();
      __test_attachRpcEndpointFailoverHandler();
      __test_setProgram(
        fake<TimbaProgram>({
          addEventListener: async () => {
            throw new Error("websocket closed");
          },
          removeEventListener: async () => undefined,
        }),
      );

      callbacks[0]!(change);
      await Bun.sleep(0);

      expect(
        errorSpy.mock.calls.some((call: unknown[]) =>
          String(call[0]).startsWith(
            "❌ Failed to restart program event listeners after switching",
          ),
        ),
      ).toBe(true);
      expect(__test_getProgramEventListenerState()).toEqual({
        gameCreatedListenerId: null,
        gameCompletedListenerId: null,
        playerJoinedListenerId: null,
        playerRefundedListenerId: null,
      });
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test("a wallet that cannot report endpoint changes only warns", () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      (wallet as any).onRpcEndpointChange = () => {
        throw new Error("not supported");
      };

      __test_attachRpcEndpointFailoverHandler();

      expect(warnSpy).toHaveBeenCalledWith(
        "⚠️ Unable to attach RPC endpoint failover handler:",
        expect.any(Error),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("removal retries back off for real by default", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await __test_registerProgramEventListeners();
      __test_resetSleepImplementation();
      let failures = 1;
      __test_setProgram(
        fake<TimbaProgram>({
          addEventListener: async () => nextListenerId++,
          removeEventListener: async (id: number) => {
            removeCalls.push(id);
            if (id === 1 && failures-- > 0) throw new Error("remove failed");
          },
        }),
      );

      const started = Date.now();
      expect(await __test_unregisterProgramEventListeners()).toBe(true);

      expect(Date.now() - started).toBeGreaterThanOrEqual(190);
      expect(removeCalls).toEqual([1, 1, 2, 3, 4]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("GameCompleted program events", () => {
  let handlers: Record<string, (...args: any[]) => Promise<void>>;
  let processed: ReturnType<typeof mock>;
  let logSpy: ReturnType<typeof spyOn>;
  let errorSpy: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    handlers = {};
    __test_setSleepImplementation(async () => {});
    __test_setProgram(
      fake<TimbaProgram>({
        addEventListener: async (name: string, handler: any) => {
          handlers[name] = handler;
          return Object.keys(handlers).length;
        },
        removeEventListener: async () => undefined,
      }),
    );
    // No finance recording, so completion never reaches the RPC for fees.
    __test_setGameDatabase({} as any);
    processed = mock(async () => undefined);
    __test_setProcessGameCompletionHandler(processed as any);
    logSpy = spyOn(console, "log").mockImplementation(() => {});
    errorSpy = spyOn(console, "error").mockImplementation(() => {});
    await __test_registerProgramEventListeners();
  });

  afterEach(async () => {
    await __test_resetProgramEventState();
    __test_resetProgram();
    __test_resetProcessGameCompletionHandler();
    __test_resetGameDatabase();
    __test_resetCompletionJobs();
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  const completed = async () => ({
    gameKey: (await Keypair.generate()).publicKey,
    winner: (await Keypair.generate()).publicKey,
    winnerAmount: new BN(9_500),
    feeAmount: new BN(500),
  });

  const logged = (text: string) =>
    logSpy.mock.calls.some((call: unknown[]) => String(call[0]).includes(text));

  test("processes the completion with the full pot and winner payout", async () => {
    const event = await completed();

    await handlers["gameCompleted"]!(event, 77, "completion-sig");

    expect(processed).toHaveBeenCalledWith(
      event.gameKey.toString(),
      event.winner.toString(),
      10_000,
      "completion-sig",
      9_500,
    );
    expect(logSpy.mock.calls.slice(-3)).toEqual([
      [`🎉 GameCompleted event received for game: ${event.gameKey} (slot 77)`],
      ["🔗 Completion signature: completion-sig"],
      [`✅ Successfully processed GameCompleted event for game ${event.gameKey}`],
    ]);
  });

  test("a duplicate event while the first is processing is skipped", async () => {
    let release!: () => void;
    processed.mockImplementation(() => new Promise<void>((resolve) => (release = resolve)));
    const event = await completed();

    const first = handlers["gameCompleted"]!(event, 1);
    await Bun.sleep(0);
    await handlers["gameCompleted"]!(event, 1);
    release();
    await first;

    expect(processed).toHaveBeenCalledTimes(1);
    expect(logged("Skipping duplicate completion processing")).toBe(true);
    expect(logged("🔗 Completion signature")).toBe(false);
    // Only the first event did the work, so only one success line is logged.
    const lines: unknown[][] = logSpy.mock.calls;
    expect(lines.filter((call) => String(call[0]).startsWith("✅ Successfully"))).toHaveLength(1);
  });

  test("processing failures are logged", async () => {
    processed.mockImplementation(async () => {
      throw new Error("db locked");
    });

    await handlers["gameCompleted"]!(await completed(), 1);

    expect(errorSpy).toHaveBeenCalledWith(
      "Error processing GameCompleted event:",
      expect.any(Error),
    );
  });
});
