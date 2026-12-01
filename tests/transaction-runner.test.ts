import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
  vi,
  type Mock,
} from "bun:test";
import {
  confirmTransactionWithRecovery,
  getConfirmationRetryDelays,
} from "../src/utils/transaction-runner";
import { TransactionOutcomeUnknownError } from "../src/utils/wallet";
import { stubInstantTimers, useInstantRecoveryBackoff, withinTestDeadline } from "./helpers/timers";

useInstantRecoveryBackoff();

type Status = { err?: unknown; confirmationStatus?: string; confirmations?: unknown } | null;

const makeWallet = (options: {
  confirm?: (signature: string) => Promise<void>;
  statuses?: (signature: string) => Status;
  noStatusApi?: boolean;
}) => {
  const statusCalls: string[] = [];
  const connection = options.noStatusApi
    ? {}
    : {
        getSignatureStatuses: async (signatures: string[], config: unknown) => {
          expect(config).toEqual({ searchTransactionHistory: true });
          if (statusCalls.length >= 6) throw new Error("Unexpected seventh status lookup");
          statusCalls.push(signatures[0]!);
          return { value: [options.statuses?.(signatures[0]!) ?? null] };
        },
      };
  const wallet = {
    confirmTransaction: mock(options.confirm ?? (async () => {})),
    getConnection: () => connection,
  } as any;
  return { wallet, statusCalls };
};

const timeout = () => new Error("Transaction confirmation timeout");

let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: Mock<typeof console.error>;
let errorLimitTripped = false;
beforeEach(() => {
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  let errors = 0;
  errorLimitTripped = false;
  errorSpy = spyOn(console, "error").mockImplementation(() => {
    // A mutant can decrement the resubmission index in a loop of caught errors.
    // Stop it synchronously so it cannot starve the runner's timeout timer.
    if (++errors > 6) {
      // The runner may catch this error as a network error, so afterEach reports it too.
      errorLimitTripped = true;
      throw new Error("Unexpected seventh recovery error");
    }
  });
});
afterEach(() => {
  warnSpy.mockRestore();
  errorSpy.mockRestore();
  if (errorLimitTripped) {
    throw new Error("console.error ran more than 6 times: the recovery loop did not stop");
  }
});

describe("getConfirmationRetryDelays", () => {
  test("uses zero delays under test and the real backoff otherwise", () => {
    expect(getConfirmationRetryDelays()).toEqual([0, 0, 0, 0, 0, 0]);

    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(getConfirmationRetryDelays()).toEqual([2000, 4000, 8000, 12000, 16000, 20000]);
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  test("uses the default production backoff when NODE_ENV is absent", () => {
    const previous = process.env.NODE_ENV;
    try {
      delete process.env.NODE_ENV;
      expect(getConfirmationRetryDelays()).toEqual([2_000, 4_000, 8_000, 12_000, 16_000, 20_000]);
      process.env.NODE_ENV = "TesT";
      expect(getConfirmationRetryDelays()).toEqual([0, 0, 0, 0, 0, 0]);
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });
});

describe("confirmTransactionWithRecovery", () => {
  test("checks the original signature through the full production schedule", async () => {
    const previous = process.env.NODE_ENV;
    const timers = stubInstantTimers();
    process.env.NODE_ENV = "production";
    let checks = 0;
    const { wallet, statusCalls } = makeWallet({
      confirm: async () => {
        throw timeout();
      },
      statuses: () => {
        checks += 1;
        return checks === 6 ? { confirmationStatus: "confirmed" } : null;
      },
    });
    try {
      const result = await withinTestDeadline(
        confirmTransactionWithRecovery({
          wallet,
          initialSignature: "original",
          operationLabel: "Create game",
        }),
        "production confirmation backoff",
      );
      expect(result).toBe("original");
      expect(statusCalls).toEqual([
        "original",
        "original",
        "original",
        "original",
        "original",
        "original",
      ]);
      expect(timers.delays).toEqual([2_000, 4_000, 8_000, 12_000, 16_000, 20_000]);
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
      timers.restore();
    }
  });

  test.each([
    ["absent RPC result", undefined],
    ["null RPC result", null],
    ["missing value field", {}],
    ["empty status list", { value: [] }],
  ] as const)(
    "treats %s as pending without claiming success or throwing a type error",
    async (_label, response) => {
      const failure = timeout();
      let calls = 0;
      const history = mock(async (_signatures: string[], _config: unknown) => {
        if (++calls > 1) throw new Error("Unexpected second status lookup");
        return response;
      });
      const wallet = {
        confirmTransaction: async () => {
          throw failure;
        },
        getConnection: () => ({ getSignatureStatuses: history }),
      } as unknown as Parameters<typeof confirmTransactionWithRecovery>[0]["wallet"];
      await expect(
        confirmTransactionWithRecovery({
          wallet,
          initialSignature: "pending-signature",
          operationLabel: "Cancel",
          retryDelays: [0],
        }),
      ).rejects.toBe(failure);
      expect(history.mock.calls).toEqual([
        [["pending-signature"], { searchTransactionHistory: true }],
      ]);
      expect(failure.cause).toMatchObject({
        message: "Transaction pending-signature still pending after retry 1",
      });
    },
  );

  test("does not wait or attach recovery errors when explicitly asked not to retry", async () => {
    const failure = timeout();
    const { wallet, statusCalls } = makeWallet({
      confirm: async () => {
        throw failure;
      },
    });
    const probe = mock(async () => true);
    await expect(
      confirmTransactionWithRecovery({
        wallet,
        initialSignature: "unconfirmed",
        operationLabel: "Join",
        retryDelays: [],
        probes: [{ check: probe, label: "skip this" }],
      }),
    ).rejects.toBe(failure);
    expect(probe).not.toHaveBeenCalled();
    expect(statusCalls).toEqual([]);
    expect(Object.hasOwn(failure, "recoveryErrors")).toBe(false);
  });

  test("waits for the configured delay before checking transaction history", async () => {
    vi.useFakeTimers();
    try {
      const { wallet, statusCalls } = makeWallet({
        confirm: async () => {
          throw timeout();
        },
        statuses: () => ({ confirmationStatus: "confirmed" }),
      });
      const outcomes: unknown[] = [];
      void confirmTransactionWithRecovery({
        wallet,
        initialSignature: "waiting",
        operationLabel: "Join",
        retryDelays: [12],
      }).then(
        (signature) => outcomes.push(signature),
        (error: unknown) => outcomes.push(error),
      );
      await Promise.resolve();
      vi.advanceTimersByTime(11);
      for (let step = 0; step < 6; step += 1) await Promise.resolve();
      expect(statusCalls).toEqual([]);
      vi.advanceTimersByTime(1);
      for (let step = 0; step < 9; step += 1) await Promise.resolve();
      expect(statusCalls).toEqual(["waiting"]);
      expect(outcomes).toEqual(["waiting"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([0, -1])("does not schedule a timer for a retry delay of %i", async (delay) => {
    vi.useFakeTimers();
    const original = timeout();
    try {
      const { wallet, statusCalls } = makeWallet({
        confirm: async () => {
          throw original;
        },
        statuses: () => ({ confirmationStatus: "confirmed" }),
      });
      const outcomes: unknown[] = [];
      const task = confirmTransactionWithRecovery({
        wallet,
        initialSignature: "no-wait",
        operationLabel: "Join",
        retryDelays: [delay],
        probes: [],
      }).then(
        (signature) => outcomes.push(signature),
        (error: unknown) => outcomes.push(error),
      );
      for (let step = 0; step < 12; step += 1) await Promise.resolve();
      const timerCount = vi.getTimerCount();
      const immediate = [...outcomes];
      vi.runAllTimers();
      await task;
      expect(timerCount).toBe(0);
      expect(immediate).toEqual(["no-wait"]);
      expect(statusCalls).toEqual(["no-wait"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("returns the original signature when it confirms", async () => {
    const { wallet } = makeWallet({});
    const logger = mock(() => {});

    expect(
      await confirmTransactionWithRecovery({
        wallet,
        initialSignature: "sig-1",
        operationLabel: "Join",
        logger,
      }),
    ).toBe("sig-1");
    expect(logger).toHaveBeenCalledWith("✅ Join transaction confirmed: sig-1");
  });

  test("rethrows non-timeout failures without recovery", async () => {
    const failure = new Error("custom program error: 0x1");
    const resubmit = mock(async () => "never");
    const { wallet, statusCalls } = makeWallet({
      confirm: async () => {
        throw failure;
      },
    });

    await expect(
      confirmTransactionWithRecovery({
        wallet,
        initialSignature: "s",
        operationLabel: "Op",
        resubmit,
      }),
    ).rejects.toBe(failure);
    expect(resubmit).not.toHaveBeenCalled();
    expect(statusCalls).toEqual([]);
  });

  test("rethrows a non-Error failure as-is", async () => {
    const { wallet } = makeWallet({
      confirm: async () => {
        throw "boom";
      },
    });

    await expect(
      confirmTransactionWithRecovery({ wallet, initialSignature: "s", operationLabel: "Op" }),
    ).rejects.toBe("boom");
  });

  test.each([
    ["a missing failure value", null, "null"],
    [
      "a structured failure without a string message",
      { message: { toLowerCase: "not a method" } },
      "[object Object]",
    ],
    ["a symbol used as a failure sentinel", Symbol("confirm-failed"), "Symbol(confirm-failed)"],
  ] as const)("preserves %s and does not retry", async (_label, failure, detail) => {
    const resubmit = mock(async () => "never");
    const { wallet, statusCalls } = makeWallet({
      confirm: async () => {
        throw failure;
      },
    });
    await expect(
      confirmTransactionWithRecovery({
        wallet,
        initialSignature: "unconfirmed",
        operationLabel: "Unjoin",
        retryDelays: [0],
        resubmit,
      }),
    ).rejects.toBe(failure);
    expect(resubmit).not.toHaveBeenCalled();
    expect(statusCalls).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(`⚠️ Unjoin confirmation failed: ${detail}`);
  });

  test("resubmits after a timeout and returns the confirmed replacement", async () => {
    const { wallet } = makeWallet({
      confirm: async (signature) => {
        if (signature !== "sig-3") throw timeout();
      },
    });
    const resubmit = mock(async (attempt: number, _previous: string) => `sig-${attempt + 2}`);
    const logger = mock((_message: unknown) => {});

    expect(
      await confirmTransactionWithRecovery({
        wallet,
        initialSignature: "sig-1",
        operationLabel: "Op",
        resubmit,
        logger,
      }),
    ).toBe("sig-3");
    expect(resubmit.mock.calls).toEqual([
      [0, "sig-1"],
      [1, "sig-2"],
    ]);
    expect(logger.mock.calls).toEqual([
      ["🔄 Op resubmission attempt 1/2 after failure for sig-1"],
      ["🔍 Op transaction resubmitted 1/2; confirming signature: sig-2"],
      ["🔄 Op resubmission attempt 2/2 after failure for sig-2"],
      ["🔍 Op transaction resubmitted 2/2; confirming signature: sig-3"],
      ["✅ Op resubmitted transaction confirmed 2/2: sig-3"],
    ]);
  });

  test("keeps checking the original signature when its outcome is unknown", async () => {
    const { wallet, statusCalls } = makeWallet({
      confirm: async (signature) => {
        throw new TransactionOutcomeUnknownError(signature, "Transaction confirmation timeout");
      },
      statuses: (signature) =>
        signature === "original" ? { confirmationStatus: "confirmed" } : null,
    });
    const resubmit = mock(async () => "replacement");
    await expect(
      confirmTransactionWithRecovery({
        wallet,
        initialSignature: "original",
        operationLabel: "Player join",
        resubmit,
        retryDelays: [0],
      }),
    ).resolves.toBe("original");
    expect(resubmit).not.toHaveBeenCalled();
    expect(statusCalls).toEqual(["original"]);
  });

  test("leaves an unprintable provider failure intact without retrying", async () => {
    const failure = Object.create(null);
    const { wallet, statusCalls } = makeWallet({
      confirm: async () => {
        throw failure;
      },
    });
    const resubmit = mock(async () => "not-sent");
    await expect(
      confirmTransactionWithRecovery({
        wallet,
        initialSignature: "original",
        operationLabel: "Player join",
        resubmit,
      }),
    ).rejects.toBe(failure);
    expect(warnSpy).toHaveBeenCalledWith("⚠️ Player join confirmation failed: Unknown error");
    expect(resubmit).not.toHaveBeenCalled();
    expect(statusCalls).toEqual([]);
  });

  test("reports pending history when a plain timeout failure cannot be printed", async () => {
    const failure = Object.assign(Object.create(null), { message: "Transaction timed out" });
    const { wallet, statusCalls } = makeWallet({
      confirm: async () => {
        throw failure;
      },
    });

    await expect(
      confirmTransactionWithRecovery({
        wallet,
        initialSignature: "original",
        operationLabel: "Player join",
        retryDelays: [0],
      }),
    ).rejects.toMatchObject({
      message: "Unknown error",
      cause: { message: "Transaction original still pending after retry 1" },
      recoveryErrors: [{ message: "Transaction original still pending after retry 1" }],
    });
    expect(statusCalls).toEqual(["original"]);
    expect(warnSpy.mock.calls).toEqual([
      ["⚠️ Player join confirmation failed: Transaction timed out"],
      ["⚠️ Player join confirmation timed out after 1 retries for original"],
    ]);
  });

  test("does not replace an already retried transaction with an unknown outcome", async () => {
    const pending = new TransactionOutcomeUnknownError(
      "replacement",
      "Transaction confirmation timeout",
    );
    const { wallet, statusCalls } = makeWallet({
      confirm: async (signature) => {
        if (signature === "original") throw new Error("Transaction expired before confirmation");
        throw pending;
      },
    });
    const resubmit = mock(async (attempt: number, _previous: string) =>
      attempt === 0 ? "replacement" : "another",
    );
    await expect(
      confirmTransactionWithRecovery({
        wallet,
        initialSignature: "original",
        operationLabel: "Player join",
        resubmit,
        retryDelays: [0],
      }),
    ).rejects.toBe(pending);
    expect(resubmit.mock.calls).toEqual([[0, "original"]]);
    expect(statusCalls).toEqual(["replacement"]);
  });

  test("reads the signature from a resubmission that did not return normally", async () => {
    const { wallet, statusCalls } = makeWallet({
      confirm: async () => {
        throw new Error("Transaction expired before confirmation");
      },
      statuses: (signature) =>
        signature === "new-signature" ? { confirmationStatus: "confirmed" } : null,
    });
    const resubmit = mock(async (_attempt: number, _previous: string) => {
      throw new TransactionOutcomeUnknownError("new-signature", "Status unknown after send");
    });
    await expect(
      confirmTransactionWithRecovery({
        wallet,
        initialSignature: "expired",
        operationLabel: "Player join",
        resubmit,
        retryDelays: [0],
      }),
    ).resolves.toBe("new-signature");
    expect(resubmit.mock.calls).toEqual([[0, "expired"]]);
    expect(statusCalls).toEqual(["new-signature"]);
  });

  test.each([
    [
      "structured signature",
      { lastSignature: "replacement", message: "retry failed" },
      "replacement",
    ],
    ["missing signature", { message: "retry failed" }, "initial"],
    ["numeric signature", { lastSignature: 42, message: "retry failed" }, "initial"],
    ["empty signature", { lastSignature: "", message: "retry failed" }, "initial"],
    ["null retry error", null, "initial"],
    ["plain retry error", "retry failed", "initial"],
  ] as const)("checks the correct signature after a %s", async (_label, error, expected) => {
    const { wallet, statusCalls } = makeWallet({
      confirm: async () => {
        throw timeout();
      },
      statuses: (signature) =>
        signature === expected ? { confirmationStatus: "confirmed" } : null,
    });
    const resubmit = mock(async () => {
      throw error;
    });

    expect(
      await confirmTransactionWithRecovery({
        wallet,
        initialSignature: "initial",
        operationLabel: "wallet payment",
        resubmit,
        retryDelays: [0],
      }),
    ).toBe(expected);
    expect(statusCalls).toEqual([expected]);
  });

  test("an expired blockhash also triggers resubmission", async () => {
    const { wallet } = makeWallet({
      confirm: async (signature) => {
        if (signature === "old") throw new Error("Transaction expired before confirmation");
      },
    });

    expect(
      await confirmTransactionWithRecovery({
        wallet,
        initialSignature: "old",
        operationLabel: "Op",
        resubmit: async () => "new",
      }),
    ).toBe("new");
  });

  test("tracks the last signature reported by a failed resubmission", async () => {
    const { wallet, statusCalls } = makeWallet({
      confirm: async () => {
        throw timeout();
      },
      statuses: (signature) =>
        signature === "latest" ? { confirmationStatus: "confirmed" } : null,
    });
    const resubmit = async () => {
      throw Object.assign(new Error("send failed"), { lastSignature: "latest" });
    };

    expect(
      await confirmTransactionWithRecovery({
        wallet,
        initialSignature: "first",
        operationLabel: "Op",
        resubmit,
        retryDelays: [0],
      }),
    ).toBe("latest");
    expect(statusCalls).toEqual(["latest"]);
  });

  test("gives up after every resubmission fails and keeps the last error as the cause", async () => {
    const original = timeout();
    const { wallet } = makeWallet({
      confirm: async () => {
        throw original;
      },
    });
    let attempts = 0;
    const resubmit = async () => {
      attempts += 1;
      if (attempts === 1) return "";
      throw "string failure";
    };

    const error: any = await confirmTransactionWithRecovery({
      wallet,
      initialSignature: "s",
      operationLabel: "Op",
      resubmit,
      retryDelays: [],
    }).catch((caught) => caught);

    expect(error).toBe(original);
    expect(attempts).toBe(2);
    expect(error.cause).toBeInstanceOf(Error);
    expect(error.recoveryErrors).toHaveLength(1);
    expect(errorSpy.mock.calls[0]?.[1]?.message).toBe(
      "Resubmission callback did not return a transaction signature",
    );
    expect(errorSpy.mock.calls[0]?.[1]?.cause).toBe(original);
    expect(errorSpy.mock.calls.map(([message]) => message)).toEqual([
      "❌ Op resubmission 1/2 failed",
      "❌ Op resubmission 2/2 failed",
    ]);
  });

  test("does not confirm a non-string signature returned by a resubmission callback", async () => {
    const original = timeout();
    const { wallet } = makeWallet({
      confirm: async () => {
        throw original;
      },
    });
    // This fixture represents a malformed response from outside the type-checked boundary.
    const resubmit = mock(async () => 42 as unknown as string);
    await expect(
      confirmTransactionWithRecovery({
        wallet,
        initialSignature: "original-signature",
        operationLabel: "Withdraw",
        resubmit,
        retryDelays: [],
      }),
    ).rejects.toBe(original);
    expect(wallet.confirmTransaction.mock.calls).toEqual([["original-signature"]]);
    expect(resubmit).toHaveBeenCalledTimes(2);
    expect(original.cause).toMatchObject({
      message: "Resubmission callback did not return a transaction signature",
    });
  });

  test.each([
    ["confirmed", { confirmationStatus: "confirmed" }],
    ["finalized", { confirmationStatus: "finalized" }],
    ["counted confirmations", { confirmationStatus: "processed", confirmations: 2 }],
  ])("accepts a %s signature status after a timeout", async (_label, status) => {
    const { wallet } = makeWallet({
      confirm: async () => {
        throw timeout();
      },
      statuses: () => status,
    });

    expect(
      await confirmTransactionWithRecovery({
        wallet,
        initialSignature: "s",
        operationLabel: "Op",
        retryDelays: [0],
      }),
    ).toBe("s");
  });

  test.each(["2", true, null])(
    "leaves a transaction pending for a non-numeric count %j",
    async (confirmations) => {
      const original = timeout();
      const { wallet, statusCalls } = makeWallet({
        confirm: async () => {
          throw original;
        },
        statuses: () => ({ confirmationStatus: "processed", confirmations }),
      });
      await expect(
        confirmTransactionWithRecovery({
          wallet,
          initialSignature: "pending-signature",
          operationLabel: "Withdraw",
          retryDelays: [0],
        }),
      ).rejects.toBe(original);
      expect(statusCalls).toEqual(["pending-signature"]);
      expect(original.cause).toMatchObject({
        message: "Transaction pending-signature still pending after retry 1",
      });
    },
  );

  test("a failed on-chain status aborts recovery", async () => {
    const { wallet } = makeWallet({
      confirm: async () => {
        throw timeout();
      },
      // The Kit-backed RPC client returns the instruction index as a BigInt.
      statuses: () => ({ err: { InstructionError: [0n, "Custom"] } }),
    });

    await expect(
      confirmTransactionWithRecovery({
        wallet,
        initialSignature: "s",
        operationLabel: "Op",
        retryDelays: [0, 0],
      }),
    ).rejects.toThrow('Transaction s failed: {"InstructionError":[0,"Custom"]}');
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "❌ Failed to verify transaction status during Op retry 1/2",
      expect.objectContaining({ cause: { InstructionError: [0n, "Custom"] } }),
    );
  });

  test("a status lookup that throws a non-Error is normalised", async () => {
    const wallet = {
      confirmTransaction: async () => {
        throw timeout();
      },
      getConnection: () => ({
        getSignatureStatuses: async () => {
          throw "rpc gone";
        },
      }),
    } as any;

    await expect(
      confirmTransactionWithRecovery({
        wallet,
        initialSignature: "s",
        operationLabel: "Op",
        retryDelays: [0],
      }),
    ).rejects.toThrow("rpc gone");
  });

  test("still-pending signatures exhaust the retries and attach every attempt", async () => {
    const original = Object.assign(timeout(), { cause: "rpc" });
    const { wallet, statusCalls } = makeWallet({
      confirm: async () => {
        throw original;
      },
      statuses: () => ({ confirmationStatus: "processed", confirmations: 0 }),
    });

    const error: any = await confirmTransactionWithRecovery({
      wallet,
      initialSignature: "s",
      operationLabel: "Op",
      retryDelays: [0, 1],
    }).catch((caught) => caught);

    expect(error).toBe(original);
    expect(statusCalls).toEqual(["s", "s"]);
    expect(error.recoveryErrors.map((entry: Error) => entry.message)).toEqual([
      "Transaction s still pending after retry 1",
      "Transaction s still pending after retry 2",
    ]);
    // An existing cause is preserved.
    expect(error.cause).toBe("rpc");
  });

  test("a connection without status lookups counts as pending", async () => {
    const { wallet } = makeWallet({
      confirm: async () => {
        throw new Error("block height exceeded: last valid block height 10");
      },
      noStatusApi: true,
    });

    const error: any = await confirmTransactionWithRecovery({
      wallet,
      initialSignature: "s",
      operationLabel: "Op",
      retryDelays: [0],
    }).catch((caught) => caught);

    expect(error.recoveryErrors).toHaveLength(1);
  });

  test("probes can confirm the operation before the status lookup", async () => {
    const { wallet, statusCalls } = makeWallet({
      confirm: async () => {
        throw new Error("request timed out");
      },
    });
    const logger = mock(() => {});

    expect(
      await confirmTransactionWithRecovery({
        wallet,
        initialSignature: "s",
        operationLabel: "Join",
        retryDelays: [0],
        logger,
        probes: [
          { label: "not yet", check: async () => false },
          { label: "joined", check: async () => true },
        ],
      }),
    ).toBe("s");
    expect(statusCalls).toEqual([]);
    expect(logger).toHaveBeenCalledWith(
      '✅ Join transaction confirmed via probe "joined" on retry 1/1',
    );
  });

  test.each([
    ["an Error", new Error("probe broke")],
    ["a string", "probe broke"],
  ])("a probe that throws %s stops recovery", async (_label, thrown) => {
    const { wallet } = makeWallet({
      confirm: async () => {
        throw timeout();
      },
    });

    await expect(
      confirmTransactionWithRecovery({
        wallet,
        initialSignature: "s",
        operationLabel: "Op",
        retryDelays: [0],
        probes: [
          {
            label: "broken",
            check: async () => {
              throw thrown;
            },
          },
        ],
      }),
    ).rejects.toThrow("probe broke");
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Probe "broken" failed during Op retry 1/1',
      expect.objectContaining({ message: "probe broke" }),
    );
  });

  test("falls back to the signature status when no probe confirms", async () => {
    let lookups = 0;
    const { wallet } = makeWallet({
      confirm: async () => {
        throw timeout();
      },
      statuses: () => (++lookups === 1 ? null : { confirmationStatus: "finalized" }),
    });
    const check = mock(async () => false);
    const logger = mock((_message: unknown) => {});

    expect(
      await confirmTransactionWithRecovery({
        wallet,
        initialSignature: "s",
        operationLabel: "Op",
        retryDelays: [0, 0],
        probes: [{ label: "never", check }],
        logger,
      }),
    ).toBe("s");
    expect(check).toHaveBeenCalledTimes(2);
    expect(lookups).toBe(2);
    expect(logger.mock.calls).toEqual([
      ["🔄 Op confirmation retry 1/2 after 0ms"],
      ["🔄 Op confirmation retry 2/2 after 0ms"],
      ["✅ Op transaction confirmed via signature status on retry 2/2: s"],
    ]);
  });
});
