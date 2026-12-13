import { describe, expect, mock, spyOn, test } from "bun:test";
import type { Commitment, Connection } from "#solana";
import {
  DEFAULT_MAINNET_ENDPOINT,
  RpcEndpointManager,
  isRetryableRpcError,
  parseRpcEndpointList,
} from "../src/utils/rpc-endpoints";

const resetError = (message = "ECONNRESET: simulated failure") => {
  const error = new Error(message);
  (error as { code?: string }).code = "ECONNRESET";
  return error;
};

const asConnection = (value: unknown) => value as unknown as Connection;

describe("isRetryableRpcError status codes", () => {
  test("treats numeric server codes as retryable and client codes as final", () => {
    expect(isRetryableRpcError({ code: 500, message: "internal" })).toBe(true);
    expect(isRetryableRpcError({ code: 599, message: "weird" })).toBe(true);
    expect(isRetryableRpcError({ code: 404, message: "missing" })).toBe(false);
  });

  test.each([
    ["EcOnNrEsEt", true],
    ["eTimedOutExtra", true],
    ["prefixEconn", false],
    ["prefixEtimedout", false],
    ["UNRECOGNIZED_CODE", false],
  ] as const)(
    "classifies the provider code %s without relying on its message",
    (code, expected) => {
      expect(isRetryableRpcError(Object.assign(new Error("provider response"), { code }))).toBe(
        expected,
      );
    },
  );

  test("follows nested causes and stops at a cycle", () => {
    expect(isRetryableRpcError(null)).toBe(false);
    expect(isRetryableRpcError({ cause: { code: "ETIMEDOUT" } })).toBe(true);
    const nested: { cause?: unknown } = { cause: { message: "invalid input" } };
    let reads = 0;
    Object.defineProperty(nested, "cause", {
      get() {
        // Even an instrumented cycle guard must finish this fixture.
        return ++reads === 1 ? nested : null;
      },
    });
    expect(isRetryableRpcError(nested)).toBe(false);
    expect(reads).toBe(1);
  });
});

describe("RpcEndpointManager construction", () => {
  test("requires at least one endpoint", () => {
    expect(() => new RpcEndpointManager([])).toThrow("At least one RPC endpoint is required");
    expect(() => new RpcEndpointManager(undefined as unknown as string[])).toThrow(
      "At least one RPC endpoint is required",
    );
  });

  test("rejects endpoint lists that are blank after trimming", () => {
    expect(() => new RpcEndpointManager(["   ", ""])).toThrow(
      "SOLANA_NETWORK did not resolve to any RPC endpoints",
    );
  });

  test("builds real connections by default and exposes proxy metadata", () => {
    const manager = new RpcEndpointManager(["http://127.0.0.1:1/test"], {
      commitment: "finalized",
    });
    const connection = manager.getConnection();

    expect(connection.rpcEndpoint).toBe("http://127.0.0.1:1/test");
    expect(connection.commitment).toBe("finalized");
    expect(Object.prototype.toString.call(connection)).toBe("[object Connection]");
  });

  test("de-duplicates endpoints after whitespace normalization and defaults to confirmed", () => {
    const calls: unknown[] = [];
    const manager = new RpcEndpointManager(
      [
        " https://rpc-first.example ",
        "",
        "https://rpc-first.example",
        "https://rpc-second.example",
      ],
      {
        connectionFactory: (endpoint, commitment) => {
          calls.push([endpoint, commitment]);
          return asConnection({});
        },
      },
    );
    expect(manager.getAllEndpoints()).toEqual([
      "https://rpc-first.example",
      "https://rpc-second.example",
    ]);
    expect(manager.getConnection().commitment).toBe("confirmed");
    expect(calls).toEqual([["https://rpc-first.example", "confirmed"]]);
  });
});

describe("RpcEndpointManager listeners", () => {
  test("logs synchronous listener failures and still notifies the others", async () => {
    const endpoints = ["https://rpc-primary", "https://rpc-secondary"];
    const errors: unknown[][] = [];
    const manager = new RpcEndpointManager(endpoints, {
      connectionFactory: (endpoint: string) =>
        asConnection({
          getSlot: async () => {
            if (endpoint === endpoints[0]) throw resetError();
            return 7n;
          },
        }),
      logger: { error: (...args: unknown[]) => errors.push(args) },
    });
    const boom = new Error("sync listener failed");
    manager.onActiveEndpointChange(() => {
      throw boom;
    });
    const seen: string[] = [];
    manager.onActiveEndpointChange((change) => {
      seen.push(change.endpoint);
    });

    expect(await manager.getConnection().getSlot()).toBe(7n);

    expect(errors).toEqual([["RPC endpoint change listener threw:", boom]]);
    expect(seen).toEqual(["https://rpc-secondary"]);
  });

  test.each([undefined, {}])(
    "isolates listener errors without an error logger %p",
    async (logger) => {
      const endpoints: [string, string] = [
        "https://rpc-primary.example",
        "https://rpc-secondary.example",
      ];
      const manager = new RpcEndpointManager(endpoints, {
        connectionFactory: (endpoint) =>
          asConnection({
            getSlot: async () => {
              if (endpoint === endpoints[0]) throw resetError();
              return 7n;
            },
          }),
        logger,
      });
      const survivor = mock(() => {});
      const failure = new Error("listener failed");
      manager.onActiveEndpointChange(() => {
        throw failure;
      });
      manager.onActiveEndpointChange(async () => {
        throw failure;
      });
      manager.onActiveEndpointChange(survivor);

      const connection = manager.getConnection();
      expect(await connection.getSlot()).toBe(7n);
      expect(await connection.getSlot()).toBe(7n);
      expect(survivor).toHaveBeenCalledTimes(1);
      expect(connection.rpcEndpoint).toBe(endpoints[1]);
    },
  );
});

describe("RpcEndpointManager call handling", () => {
  test("returns a non-function member as-is when the method disappears between lookups", async () => {
    let lookups = 0;
    const connection = {
      get shifting() {
        lookups += 1;
        return lookups === 1 ? async () => "never used" : "plain-value";
      },
    };
    const manager = new RpcEndpointManager(["https://rpc-only"], {
      connectionFactory: () => asConnection(connection),
    });

    const result = await (manager.getConnection() as any).shifting();

    expect(result).toBe("plain-value");
  });

  test("does not time-box write calls and returns their result", async () => {
    const manager = new RpcEndpointManager(["https://rpc-only"], {
      connectionFactory: () => asConnection({ sendRawTransaction: async () => "signature-1" }),
    });

    expect(await (manager.getConnection() as any).sendRawTransaction(new Uint8Array(1))).toBe(
      "signature-1",
    );
  });

  test("logs and rethrows a retryable write error from the only endpoint", async () => {
    const lines: unknown[][] = [];
    const failure = resetError();
    const manager = new RpcEndpointManager(["https://rpc-only/secret-key"], {
      connectionFactory: () =>
        asConnection({
          sendRawTransaction: async () => {
            throw failure;
          },
        }),
      logger: { error: (...args: unknown[]) => lines.push(args), warn: () => {} },
    });

    await expect(
      (manager.getConnection() as any).sendRawTransaction(new Uint8Array(1)),
    ).rejects.toBe(failure);

    expect(lines).toEqual([
      ["RPC call sendRawTransaction failed on https://rpc-only/… without fallback:", failure],
    ]);
  });

  type WriteConnection = { sendRawTransaction: (transaction: Uint8Array) => Promise<string> };
  const writeConnection = (manager: RpcEndpointManager) =>
    manager.getConnection() as unknown as WriteConnection;

  test("warns for each failed write endpoint and logs the last one without fallback", async () => {
    const warnings: unknown[][] = [];
    const errors: unknown[][] = [];
    const failures = new Map([
      ["https://rpc-a", resetError("first reset")],
      ["https://rpc-b", resetError("second reset")],
    ]);
    const manager = new RpcEndpointManager([...failures.keys()], {
      connectionFactory: (endpoint) =>
        asConnection({
          sendRawTransaction: async () => {
            throw failures.get(endpoint);
          },
        }),
      logger: {
        warn: (...args: unknown[]) => warnings.push(args),
        error: (...args: unknown[]) => errors.push(args),
      },
    });

    await expect(writeConnection(manager).sendRawTransaction(new Uint8Array(1))).rejects.toBe(
      failures.get("https://rpc-b"),
    );
    expect(warnings).toEqual([
      ["RPC call sendRawTransaction failed on https://rpc-a; trying next endpoint (1/2)."],
    ]);
    expect(errors).toEqual([
      [
        "RPC call sendRawTransaction failed on https://rpc-b without fallback:",
        failures.get("https://rpc-b"),
      ],
    ]);
  });

  test("names a symbol method in failover warnings", async () => {
    const method = Symbol("rpc-test");
    const warnings: unknown[][] = [];
    const manager = new RpcEndpointManager(["https://rpc-a", "https://rpc-b"], {
      connectionFactory: (endpoint) =>
        asConnection({
          [method]: async () => {
            if (endpoint === "https://rpc-a") throw resetError();
            return "second";
          },
        }),
      logger: { warn: (...args: unknown[]) => warnings.push(args) },
    });
    const connection = manager.getConnection() as unknown as Record<symbol, () => Promise<string>>;

    expect(await connection[method]?.()).toBe("second");
    expect(warnings).toEqual([
      ["RPC call Symbol(rpc-test) failed on https://rpc-a; trying next endpoint (1/2)."],
    ]);
  });

  test.each([
    ["no logger", undefined],
    ["a logger without warn or error", {}],
  ])("rethrows the provider error with %s", async (_label, logger) => {
    const rejected = new Error("invalid transaction");
    const reset = resetError();
    const manager = (failure: Error) =>
      new RpcEndpointManager(["https://rpc-only"], {
        logger,
        connectionFactory: () =>
          asConnection({
            sendRawTransaction: async () => {
              throw failure;
            },
          }),
      });

    await expect(
      writeConnection(manager(rejected)).sendRawTransaction(new Uint8Array(1)),
    ).rejects.toBe(rejected);
    await expect(
      writeConnection(manager(reset)).sendRawTransaction(new Uint8Array(1)),
    ).rejects.toBe(reset);
  });

  test("limits one read attempt to the time left before the read deadline", async () => {
    const timeoutSpy = spyOn(globalThis, "setTimeout");
    try {
      const manager = new RpcEndpointManager(["https://rpc-only"], {
        readTimeoutMs: 400,
        connectionFactory: () => asConnection({ getSlot: async () => 7n }),
      });
      expect(await manager.getConnection().getSlot()).toBe(7n);
      const delays = timeoutSpy.mock.calls.map(([, delay]) => delay);
      expect(delays).toHaveLength(1);
      expect(delays[0]).toBeGreaterThan(300);
      expect(delays[0]).toBeLessThanOrEqual(400);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  test("does not start a read at the exact deadline", async () => {
    const getSlot = mock(async () => 7n);
    const manager = new RpcEndpointManager(["https://rpc-only"], {
      readTimeoutMs: 0,
      connectionFactory: () => asConnection({ getSlot }),
    });
    const now = spyOn(Date, "now").mockReturnValue(10_000);
    try {
      await expect(manager.getConnection().getSlot()).rejects.toThrow(
        "RPC invocation failed without specific error",
      );
      expect(getSlot).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  test.each([
    ["an unprintable object", Object.create(null), "Unknown error"],
    ["a numeric Error message", Object.assign(new Error(), { message: 429 }), "429"],
  ] as const)("preserves %s without trying another write", async (_label, failure, detail) => {
    const primary = mock(async () => {
      throw failure;
    });
    const secondary = mock(async () => "never-sent");
    const warn = mock((..._args: unknown[]) => {});
    const first = "https://rpc-primary.example/?token=fake";
    const manager = new RpcEndpointManager([first, "https://rpc-secondary.example"], {
      connectionFactory: (endpoint) =>
        asConnection({ sendRawTransaction: endpoint === first ? primary : secondary }),
      logger: { warn },
    });

    await expect(manager.getConnection().sendRawTransaction(new Uint8Array(1))).rejects.toBe(
      failure,
    );
    expect(primary).toHaveBeenCalledTimes(1);
    expect(secondary).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      ["RPC call sendRawTransaction rejected by https://rpc-primary.example/…: " + detail],
    ]);
  });

  test.each(["after a failed read", "during cluster verification"] as const)(
    "does not start a fallback or a repeat read at the exact deadline %s",
    async (stage) => {
      let clock = 10_000;
      let primaryCalls = 0;
      const readTimeoutMs = 90;
      const deadline = clock + readTimeoutMs;
      const failure = resetError("primary temporarily unavailable");
      const primaryRead = mock(async () => {
        if (++primaryCalls > 1) return 44n;
        if (stage === "after a failed read") clock = deadline;
        throw failure;
      });
      const fallbackRead = mock(async () => 37n);
      const primaryGenesis = mock(async () => "same-cluster");
      const fallbackGenesis = mock(async () => {
        clock = deadline;
        return "same-cluster";
      });
      const first = "https://rpc-primary.example";
      const second = "https://rpc-fallback.example";
      const connectionFactory = mock((endpoint: string, _commitment: Commitment) =>
        endpoint === first
          ? asConnection({ getSlot: primaryRead, getGenesisHash: primaryGenesis })
          : asConnection({ getSlot: fallbackRead, getGenesisHash: fallbackGenesis }),
      );
      const manager = new RpcEndpointManager([first], {
        readTimeoutMs,
        fallbackEndpoint: second,
        connectionFactory,
      });
      const now = spyOn(Date, "now").mockImplementation(() => clock);
      try {
        await expect(manager.getConnection().getSlot()).rejects.toBe(failure);
        expect(primaryRead).toHaveBeenCalledTimes(1);
        expect(fallbackRead).not.toHaveBeenCalled();
        const verified = stage === "during cluster verification";
        expect(primaryGenesis).toHaveBeenCalledTimes(verified ? 1 : 0);
        expect(fallbackGenesis).toHaveBeenCalledTimes(verified ? 1 : 0);
        expect(connectionFactory.mock.calls).toEqual(
          verified
            ? [
                [first, "confirmed"],
                [second, "confirmed"],
              ]
            : [[first, "confirmed"]],
        );
      } finally {
        now.mockRestore();
      }
    },
  );

  test("rethrows a non-retryable error raised while verifying the fallback provider", async () => {
    const fatal = new Error("invalid genesis response");
    const manager = new RpcEndpointManager(["https://rpc-only"], {
      fallbackEndpoint: "https://rpc-fallback",
      connectionFactory: (endpoint: string) =>
        asConnection({
          getSlot: async () => {
            throw resetError();
          },
          getGenesisHash: async () => {
            if (endpoint === "https://rpc-fallback") throw fatal;
            return "genesis";
          },
        }),
    });

    await expect(manager.getConnection().getSlot()).rejects.toBe(fatal);
  });

  test("keeps going after a retryable fallback verification failure and retries the primary", async () => {
    let primaryCalls = 0;
    const manager = new RpcEndpointManager(["https://rpc-only"], {
      fallbackEndpoint: "https://rpc-fallback",
      connectionFactory: (endpoint: string) =>
        asConnection({
          getSlot: async () => {
            primaryCalls += 1;
            if (primaryCalls === 1) throw resetError();
            return 55n;
          },
          getGenesisHash: async () => {
            if (endpoint === "https://rpc-fallback") throw resetError("socket hang up");
            return "genesis";
          },
        }),
    });

    expect(await manager.getConnection().getSlot()).toBe(55n);
    expect(primaryCalls).toBe(2);
  });

  test.each([
    ["different cluster", "different"],
    ["empty genesis", ""],
    ["unavailable genesis method", undefined],
  ] as const)("never reads from the fallback with %s", async (_label, fallbackGenesis) => {
    const primary = mock(async () => 19n).mockRejectedValueOnce(resetError());
    const fromFallback = mock(async () => 28n);
    const manager = new RpcEndpointManager(["https://rpc-primary"], {
      fallbackEndpoint: "https://rpc-fallback",
      connectionFactory: (endpoint) =>
        asConnection(
          endpoint.endsWith("primary")
            ? {
                getSlot: primary,
                getGenesisHash: async () => "same-cluster",
              }
            : {
                getSlot: fromFallback,
                getGenesisHash:
                  fallbackGenesis === undefined ? undefined : async () => fallbackGenesis,
              },
        ),
    });
    expect(await manager.getConnection().getSlot()).toBe(19n);
    expect(primary).toHaveBeenCalledTimes(2);
    expect(fromFallback).not.toHaveBeenCalled();
    expect(manager.getActiveEndpoint()).toBe("https://rpc-primary");
  });

  test("verifies the same-cluster fallback only once and never promotes it", async () => {
    const primary = mock(async () => {
      throw resetError();
    });
    const primaryGenesis = mock(async () => "same-cluster");
    const fallbackGenesis = mock(async () => "same-cluster");
    const fromFallback = mock(async () => 20n).mockResolvedValueOnce(19n);
    const factory = mock((endpoint: string, _commitment: Commitment) =>
      asConnection(
        endpoint.endsWith("primary")
          ? {
              getSlot: primary,
              getGenesisHash: primaryGenesis,
            }
          : {
              getSlot: fromFallback,
              getGenesisHash: fallbackGenesis,
            },
      ),
    );
    const manager = new RpcEndpointManager(["https://rpc-primary"], {
      fallbackEndpoint: "https://rpc-fallback",
      connectionFactory: factory,
    });
    expect(await manager.getConnection().getSlot()).toBe(19n);
    expect(await manager.getConnection().getSlot()).toBe(20n);
    expect(primary).toHaveBeenCalledTimes(2);
    expect(fromFallback).toHaveBeenCalledTimes(2);
    expect(primaryGenesis).toHaveBeenCalledTimes(1);
    expect(fallbackGenesis).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls).toEqual([
      ["https://rpc-primary", "confirmed"],
      ["https://rpc-fallback", "confirmed"],
    ]);
    expect(manager.getActiveEndpoint()).toBe("https://rpc-primary");
  });
});

describe("parseRpcEndpointList edge cases", () => {
  test("ignores blank fallback entries", () => {
    expect(parseRpcEndpointList(undefined, { fallback: ["https://a", "  ", ""] })).toEqual([
      "https://a",
    ]);
  });

  test.each(["", "  \t "])(
    "rejects a blank scalar fallback %j just like an empty list",
    (fallback) => {
      expect(() => parseRpcEndpointList(undefined, { fallback })).toThrow(
        "SOLANA_NETWORK is required",
      );
      expect(() => parseRpcEndpointList("[]", { fallback })).toThrow(
        "SOLANA_NETWORK resolved to an empty list",
      );
    },
  );

  test("preserves the syntax error for a malformed JSON endpoint list", () => {
    const parsingError: unknown = (() => {
      try {
        return parseRpcEndpointList('["https://rpc.example",]');
      } catch (error) {
        return error;
      }
    })();
    expect(parsingError).toBeInstanceOf(Error);
    expect(parsingError).toMatchObject({
      message: expect.stringContaining("Failed to parse SOLANA_NETWORK JSON array:"),
      cause: expect.any(SyntaxError),
    });
  });

  test("skips empty JSON array entries and keeps the remaining endpoints", () => {
    expect(parseRpcEndpointList('["", "https://a", "  "]')).toEqual(["https://a"]);
  });

  test("skips null JSON array entries", () => {
    expect(parseRpcEndpointList('[null, "https://a"]')).toEqual(["https://a"]);
  });

  test("uses the fallback when every entry is blank", () => {
    expect(parseRpcEndpointList('[""]', { fallback: DEFAULT_MAINNET_ENDPOINT })).toEqual([
      DEFAULT_MAINNET_ENDPOINT,
    ]);
    expect(parseRpcEndpointList(" , ,", { fallback: [DEFAULT_MAINNET_ENDPOINT] })).toEqual([
      DEFAULT_MAINNET_ENDPOINT,
    ]);
  });

  test("throws when every entry is blank and there is no fallback", () => {
    expect(() => parseRpcEndpointList("[]")).toThrow("SOLANA_NETWORK resolved to an empty list");
    expect(() => parseRpcEndpointList(" , ")).toThrow("SOLANA_NETWORK resolved to an empty list");
  });
});

describe("RpcEndpointManager routing and recovery details", () => {
  const first = "https://rpc-primary.example";
  const second = "https://rpc-secondary.example";
  const third = "https://rpc-third.example";

  test("a text status code is not a server failure", () => {
    expect(isRetryableRpcError({ code: "600", message: "refused" })).toBe(false);
  });

  test("a listener that returns nothing causes no error log", async () => {
    const error = mock((..._args: unknown[]) => {});
    const info = mock((..._args: unknown[]) => {});
    const manager = new RpcEndpointManager([first, second], {
      connectionFactory: (endpoint) =>
        asConnection({
          getSlot: async () => {
            if (endpoint === first) throw resetError();
            return 7n;
          },
        }),
      logger: { error, info },
    });
    manager.onActiveEndpointChange(() => undefined);

    expect(await manager.getConnection().getSlot()).toBe(7n);

    expect(error).not.toHaveBeenCalled();
    expect(info.mock.calls).toEqual([
      ["Switched Solana RPC endpoint to https://rpc-secondary.example (commitment=confirmed)"],
    ]);
  });

  test("a second switch reports the endpoint it left", async () => {
    const down = new Set([first]);
    const manager = new RpcEndpointManager([first, second, third], {
      connectionFactory: (endpoint) =>
        asConnection({
          getSlot: async () => {
            if (down.has(endpoint)) throw resetError();
            return 7n;
          },
        }),
    });
    const changes: unknown[] = [];
    manager.onActiveEndpointChange((change) => {
      changes.push(change);
    });

    expect(await manager.getConnection().getSlot()).toBe(7n);
    down.add(second);
    expect(await manager.getConnection().getSlot()).toBe(7n);

    expect(changes).toEqual([
      { endpoint: second, index: 1, previousEndpoint: first, previousIndex: 0 },
      { endpoint: third, index: 2, previousEndpoint: second, previousIndex: 1 },
    ]);
  });

  test("a read whose name only contains a subscription word still fails over", async () => {
    const manager = new RpcEndpointManager([first, second], {
      connectionFactory: (endpoint) =>
        asConnection({
          getTransactionCount: async () => {
            if (endpoint === first) throw resetError();
            return 9n;
          },
        }),
    });

    expect(await manager.getConnection().getTransactionCount()).toBe(9n);
    expect(manager.getActiveEndpoint()).toBe(second);
  });

  test("a write whose name only contains a read word is not limited in time", async () => {
    const timeoutSpy = spyOn(globalThis, "setTimeout");
    try {
      const registerValidator = mock(async () => "signature-2");
      const manager = new RpcEndpointManager([first], {
        connectionFactory: () => asConnection({ registerValidator }),
      });
      const connection = manager.getConnection() as unknown as {
        registerValidator: () => Promise<string>;
      };

      expect(await connection.registerValidator()).toBe("signature-2");
      expect(timeoutSpy).not.toHaveBeenCalled();
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  test.each([
    ["the primary cannot report its cluster", { primaryGenesis: false, fallbackRead: true }],
    ["the verified fallback lacks the method", { primaryGenesis: true, fallbackRead: false }],
  ] as const)("the primary is read again when %s", async (_label, has) => {
    const primaryRead = mock(async () => 19n).mockRejectedValueOnce(resetError());
    const fallbackRead = mock(async () => 28n);
    const manager = new RpcEndpointManager([first], {
      fallbackEndpoint: second,
      connectionFactory: (endpoint) =>
        asConnection(
          endpoint === first
            ? {
                getSlot: primaryRead,
                getGenesisHash: has.primaryGenesis ? async () => "same-cluster" : undefined,
              }
            : {
                getSlot: has.fallbackRead ? fallbackRead : undefined,
                getGenesisHash: async () => "same-cluster",
              },
        ),
    });

    expect(await manager.getConnection().getSlot()).toBe(19n);
    expect(primaryRead).toHaveBeenCalledTimes(2);
    expect(fallbackRead).not.toHaveBeenCalled();
  });

  test.each([
    ["the verified fallback", "same-cluster", 28n],
    ["the primary again", "other-cluster", 19n],
  ] as const)(
    "each step of a read that recovers through %s is limited to the time left",
    async (_label, fallbackGenesis, expected) => {
      const timeoutSpy = spyOn(globalThis, "setTimeout");
      try {
        const manager = new RpcEndpointManager([first], {
          readTimeoutMs: 400,
          fallbackEndpoint: second,
          connectionFactory: (endpoint) =>
            asConnection(
              endpoint === first
                ? {
                    getSlot: mock(async () => 19n).mockRejectedValueOnce(resetError()),
                    getGenesisHash: async () => "same-cluster",
                  }
                : { getSlot: async () => 28n, getGenesisHash: async () => fallbackGenesis },
            ),
        });

        expect(await manager.getConnection().getSlot()).toBe(expected);

        const delays = timeoutSpy.mock.calls.map(([, delay]) => Number(delay));
        // The failed read, the cluster check and the read that recovers.
        expect(delays).toHaveLength(3);
        for (const delay of delays) {
          expect(delay).toBeGreaterThan(300);
          expect(delay).toBeLessThanOrEqual(400);
        }
      } finally {
        timeoutSpy.mockRestore();
      }
    },
  );

  test.each([
    ["http://a.example,http://[::1]:8899/path]", ["http://a.example", "http://[::1]:8899/path]"]],
    ["[::1]:8899,http://b.example", ["[::1]:8899", "http://b.example"]],
  ])("a comma list with a bracket at one end only is not read as JSON: %s", (value, expected) => {
    expect(parseRpcEndpointList(value)).toEqual(expected);
  });
});
