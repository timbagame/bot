import { describe, expect, test } from "bun:test";
import type { Connection } from "#solana";
import {
  DEFAULT_MAINNET_ENDPOINT,
  MAINNET_GENESIS_HASH,
  RpcEndpointManager,
  parseRpcEndpointList,
  redactRpcEndpoint,
  resolvePrimaryRpcEndpoint,
  rpcProvider,
  type ActiveEndpointChange,
} from "../src/utils/rpc-endpoints";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeConnection {
  public constructor(
    public readonly rpcEndpoint: string,
    public readonly commitment: string,
    private readonly shouldFail: boolean,
  ) {}

  public async getSlot(): Promise<bigint> {
    if (this.shouldFail) {
      const error = new Error("ECONNRESET: simulated failure");
      (error as { code?: string }).code = "ECONNRESET";
      throw error;
    }
    return 42n;
  }
}

describe("parseRpcEndpointList", () => {
  test("parses comma-separated list", () => {
    const endpoints = parseRpcEndpointList("https://rpc1.solana.com, https://rpc2.solana.com");
    expect(endpoints).toEqual(["https://rpc1.solana.com", "https://rpc2.solana.com"]);
  });

  test("parses JSON array and deduplicates", () => {
    const endpoints = parseRpcEndpointList(
      '["https://rpc1.solana.com","https://rpc1.solana.com","https://rpc2.solana.com"]',
    );
    expect(endpoints).toEqual(["https://rpc1.solana.com", "https://rpc2.solana.com"]);
  });

  test("falls back to default when missing", () => {
    const endpoints = parseRpcEndpointList(undefined, {
      fallback: DEFAULT_MAINNET_ENDPOINT,
    });
    expect(endpoints).toEqual([DEFAULT_MAINNET_ENDPOINT]);
  });

  test("throws when empty and no fallback", () => {
    expect(() => parseRpcEndpointList("   ")).toThrow("SOLANA_NETWORK is required");
  });
});

describe("resolvePrimaryRpcEndpoint", () => {
  test("returns first endpoint", () => {
    const endpoint = resolvePrimaryRpcEndpoint("https://rpc1.solana.com,https://rpc2.solana.com");
    expect(endpoint).toBe("https://rpc1.solana.com");
  });

  test("uses fallback when env empty", () => {
    const endpoint = resolvePrimaryRpcEndpoint(undefined, DEFAULT_MAINNET_ENDPOINT);
    expect(endpoint).toBe(DEFAULT_MAINNET_ENDPOINT);
  });
});

describe("redactRpcEndpoint", () => {
  test("hides API keys in query strings and paths", () => {
    expect(redactRpcEndpoint("https://mainnet.helius-rpc.com/?api-key=secret")).toBe(
      "https://mainnet.helius-rpc.com/…",
    );
    expect(redactRpcEndpoint("https://example.quiknode.pro/secret-token/")).toBe(
      "https://example.quiknode.pro/…",
    );
    expect(redactRpcEndpoint(DEFAULT_MAINNET_ENDPOINT)).toBe(DEFAULT_MAINNET_ENDPOINT);
    expect(redactRpcEndpoint("not a url secret")).toBe("<invalid RPC URL>");
  });

  test.each([
    ["https://rpc.example///", "https://rpc.example"],
    ["https://rpc.example///secret///", "https://rpc.example/…"],
    ["https://rpc.example/%2F", "https://rpc.example/…"],
    ["https://rpc.example/#fragment", "https://rpc.example"],
    ["https://rpc.example///?secret=yes", "https://rpc.example/…"],
    ["file:///", "null"],
    ["mailto:wallet@example.com", "null/…"],
  ] as const)("redacts path and query data for %s", (url, expected) => {
    expect(redactRpcEndpoint(url)).toBe(expected);
  });
});

describe("RpcEndpointManager", () => {
  test("never logs endpoint secrets and keeps rejected calls to one line", async () => {
    const endpoints = [
      "https://rpc-primary.example/?api-key=primary-secret",
      "https://rpc-secondary.example/secondary-secret",
    ];
    const lines: unknown[][] = [];
    const record = (...args: unknown[]) => lines.push(args);
    const connectionFactory = (endpoint: string) =>
      ({
        getSlot: async () => {
          if (endpoint === endpoints[0]) {
            const error = new Error("ECONNRESET: simulated failure");
            (error as { code?: string }).code = "ECONNRESET";
            throw error;
          }
          return 42n;
        },
        getBlockTime: async () => {
          throw new Error("Block not available for slot 1");
        },
      }) as unknown as Connection;
    const manager = new RpcEndpointManager(endpoints, {
      commitment: "confirmed",
      connectionFactory,
      logger: { info: record, warn: record, error: record },
    });

    const connection = manager.getConnection();
    expect(await connection.getSlot()).toBe(42n);
    await expect(connection.getBlockTime(1)).rejects.toThrow("Block not available");

    const logged = JSON.stringify(lines.map((args) => args.map(String)));
    expect(logged).not.toContain("secret");
    expect(lines).toContainEqual([
      "RPC call getSlot failed on https://rpc-primary.example/…; trying next endpoint (1/2).",
    ]);
    expect(lines.at(-1)).toEqual([
      "RPC call getBlockTime rejected by https://rpc-secondary.example/…: Block not available for slot 1",
    ]);
  });

  test("switches to secondary endpoint after failure", async () => {
    const endpoints = ["https://rpc-primary", "https://rpc-secondary"];
    const connectionFactory = (endpoint: string, commitment: string) =>
      new FakeConnection(endpoint, commitment, endpoint === endpoints[0]) as unknown as Connection;

    const manager = new RpcEndpointManager(endpoints, {
      commitment: "confirmed",
      connectionFactory,
    });

    const connection = manager.getConnection();
    const slot = await connection.getSlot();

    expect(slot).toBe(42n);
    expect(manager.getActiveEndpoint()).toBe("https://rpc-secondary");
  });

  test("notifies listeners when active endpoint changes", async () => {
    const endpoints = ["https://rpc-primary", "https://rpc-secondary"];
    const connectionFactory = (endpoint: string, commitment: string) =>
      new FakeConnection(endpoint, commitment, endpoint === endpoints[0]) as unknown as Connection;

    const manager = new RpcEndpointManager(endpoints, {
      commitment: "confirmed",
      connectionFactory,
    });

    const changes: ActiveEndpointChange[] = [];
    manager.onActiveEndpointChange((change) => {
      changes.push(change);
    });

    const connection = manager.getConnection();
    await connection.getSlot();

    expect(changes).toHaveLength(1);
    expect(changes[0]).toEqual({
      endpoint: "https://rpc-secondary",
      index: 1,
      previousEndpoint: "https://rpc-primary",
      previousIndex: 0,
    });
  });

  test("reports failing async listeners and stops notifying unsubscribed ones", async () => {
    const endpoints = ["https://rpc-primary", "https://rpc-secondary", "https://rpc-primary"];
    const errors: unknown[][] = [];
    const manager = new RpcEndpointManager(endpoints, {
      commitment: "confirmed",
      connectionFactory: (endpoint: string, commitment: string) =>
        new FakeConnection(
          endpoint,
          commitment,
          endpoint === endpoints[0],
        ) as unknown as Connection,
      logger: { error: (...args: unknown[]) => errors.push(args) } as any,
    });
    expect(manager.getAllEndpoints()).toEqual(["https://rpc-primary", "https://rpc-secondary"]);

    const listenerFailure = new Error("listener exploded");
    manager.onActiveEndpointChange(async () => {
      throw listenerFailure;
    });
    let removedCalls = 0;
    const unsubscribe = manager.onActiveEndpointChange(() => {
      removedCalls += 1;
    });
    unsubscribe();

    expect(await manager.getConnection().getSlot()).toBe(42n);
    await sleep(0);

    expect(removedCalls).toBe(0);
    expect(errors).toEqual([["RPC endpoint change listener failed:", listenerFailure]]);
  });

  test("property writes on the proxied connection reach the active connection", () => {
    const created: FakeConnection[] = [];
    const manager = new RpcEndpointManager(["https://rpc-primary"], {
      connectionFactory: (endpoint: string, commitment: string) => {
        const connection = new FakeConnection(endpoint, commitment, false);
        created.push(connection);
        return connection as unknown as Connection;
      },
    });

    (manager.getConnection() as any).customFlag = "enabled";

    expect(created).toHaveLength(1);
    expect((created[0] as any).customFlag).toBe("enabled");
    expect((manager.getConnection() as any).customFlag).toBe("enabled");
  });

  test("maintains promoted endpoint across concurrent fallbacks", async () => {
    const endpoints = ["https://rpc-primary", "https://rpc-secondary"];

    class FlakyConnection {
      private readonly failureDelays = [0, 25];

      public constructor(
        public readonly rpcEndpoint: string,
        public readonly commitment: string,
      ) {}

      public async getSlot(): Promise<bigint> {
        if (this.rpcEndpoint === endpoints[0]) {
          const delay = this.failureDelays.shift() ?? 0;
          await sleep(delay);
          const error = new Error("ECONNRESET: simulated failure");
          (error as { code?: string }).code = "ECONNRESET";
          throw error;
        }

        await sleep(5);
        return 99n;
      }
    }

    const manager = new RpcEndpointManager(endpoints, {
      commitment: "confirmed",
      connectionFactory: (endpoint: string, commitment: string) =>
        new FlakyConnection(endpoint, commitment) as unknown as Connection,
    });

    const connection = manager.getConnection();
    const firstCall = connection.getSlot();
    const secondCall = connection.getSlot();

    const results = await Promise.all([firstCall, secondCall]);

    expect(results).toEqual([99n, 99n]);
    expect(manager.getActiveEndpoint()).toBe("https://rpc-secondary");
  });
});

describe("Foreground read recovery", () => {
  test("retries a wrapped socket closure on a single provider", async () => {
    let calls = 0;
    const manager = new RpcEndpointManager(["https://private.test"], {
      connectionFactory: () =>
        ({
          getSlot: async () => {
            if (++calls === 1)
              throw new Error("account read failed", {
                cause: new TypeError("The socket connection was closed unexpectedly"),
              });
            return 42n;
          },
        }) as unknown as Connection,
    });
    expect(await manager.getConnection().getSlot()).toBe(42n);
    expect(calls).toBe(2);
  });
  for (const sameCluster of [true, false])
    test(`independent fallback requires matching genesis: ${sameCluster}`, async () => {
      let fallbackReads = 0;
      const manager = new RpcEndpointManager(["https://private.test"], {
        connectionFactory: (endpoint) =>
          ({
            getGenesisHash: async () =>
              endpoint === DEFAULT_MAINNET_ENDPOINT && !sameCluster ? "other" : "chain",
            getSlot: async () => {
              if (endpoint !== DEFAULT_MAINNET_ENDPOINT)
                throw new Error("socket connection was closed");
              fallbackReads++;
              return 42n;
            },
          }) as unknown as Connection,
      });
      if (sameCluster) expect(await manager.getConnection().getSlot()).toBe(42n);
      else await expect(manager.getConnection().getSlot()).rejects.toThrow("socket");
      expect(fallbackReads).toBe(sameCluster ? 1 : 0);
    });
  test("a hung read cannot consume an unlimited deadline or start more attempts", async () => {
    let calls = 0;
    const manager = new RpcEndpointManager(["https://one.test", "https://two.test"], {
      readTimeoutMs: 25,
      connectionFactory: () =>
        ({
          getSlot: () => {
            calls++;
            return new Promise(() => {});
          },
        }) as unknown as Connection,
    });
    await expect(manager.getConnection().getSlot()).rejects.toThrow("timed out");
    expect(calls).toBe(1);
  });
});

// Review 5, item 1: the drop proof must know which host answered its own read.
describe("pinActiveEndpoint", () => {
  const connections = (calls: string[], failing: string) => (endpoint: string) =>
    ({
      getSlot: async () => {
        calls.push(endpoint);
        if (endpoint === failing) throw new Error("429 Too Many Requests");
        return 42n;
      },
    }) as unknown as Connection;

  test("reads only the active endpoint, with no failover and no promotion", async () => {
    const calls: string[] = [];
    const manager = new RpcEndpointManager(["https://one.test", "https://two.test"], {
      connectionFactory: connections(calls, "https://one.test"),
    });
    const pinned = manager.pinActiveEndpoint();

    expect(pinned.endpoint).toBe("https://one.test");
    await expect(pinned.read((connection) => connection.getSlot())).rejects.toThrow("429");
    expect(calls).toEqual(["https://one.test"]);
    expect(manager.getActiveEndpoint()).toBe("https://one.test");
  });

  test("follows the endpoint that is active when it is pinned", async () => {
    const calls: string[] = [];
    const manager = new RpcEndpointManager(["https://one.test", "https://two.test"], {
      connectionFactory: connections(calls, "https://one.test"),
    });
    // A read through the proxy fails over to the second endpoint and promotes it.
    expect(await manager.getConnection().getSlot()).toBe(42n);
    calls.length = 0;

    const pinned = manager.pinActiveEndpoint();

    expect(pinned.endpoint).toBe("https://two.test");
    expect(await pinned.read((connection) => connection.getSlot())).toBe(42n);
    expect(calls).toEqual(["https://two.test"]);
  });

  test("a hung pinned read ends after the read timeout", async () => {
    const manager = new RpcEndpointManager(["https://one.test"], {
      readTimeoutMs: 25,
      connectionFactory: () => ({ getSlot: () => new Promise(() => {}) }) as unknown as Connection,
    });
    const started = Date.now();

    await expect(
      manager.pinActiveEndpoint().read((connection) => connection.getSlot()),
    ).rejects.toThrow("timed out");
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

// getGenesisHash on api.mainnet-beta.solana.com. A wrong value would hide the public fallback
// witness from every mainnet bot.
test("the mainnet genesis hash is the hash that mainnet-beta reports", () => {
  expect(MAINNET_GENESIS_HASH).toBe("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
});

test("subscription removals retain their owner while new listeners follow HTTP failover", async () => {
  const registrations: string[] = [];
  const removals: Array<[string, number]> = [];
  const endpoints: [string, string] = ["https://rpc-primary", "https://rpc-secondary"];
  const manager = new RpcEndpointManager(endpoints, {
    connectionFactory: (endpoint, commitment) => {
      const connection = new FakeConnection(endpoint, commitment, endpoint === endpoints[0]);
      return Object.assign(connection, {
        onLogs(this: FakeConnection) {
          registrations.push(this.rpcEndpoint);
          return 7;
        },
        async removeOnLogsListener(this: FakeConnection, id: number) {
          removals.push([this.rpcEndpoint, id]);
        },
      }) as unknown as Connection;
    },
  });
  const connection = manager.getConnection();
  const id = connection.onLogs("all", () => {});
  expect(id).toBe(1);
  await connection.getSlot();
  expect(manager.getActiveEndpoint()).toBe(endpoints[1]);
  const replacementId = connection.onLogs("all", () => {});
  expect(replacementId).toBe(2);
  await connection.removeOnLogsListener(id);
  await connection.removeOnLogsListener(replacementId);
  // Removal of a retired local ID falls back to the active connection.
  await connection.removeOnLogsListener(id);
  expect(registrations).toEqual([endpoints[0], endpoints[1]]);
  expect(removals).toEqual([
    [endpoints[0], 7],
    [endpoints[1], 7],
    [endpoints[1], id],
  ]);
});

test("a failed subscription removal keeps the original owner for the retry", async () => {
  const removals: Array<[string, number]> = [];
  const failure = new Error("connection has not closed the subscription");
  let attempt = 0;
  const primary = "https://rpc-primary";
  const secondary = "https://rpc-secondary";
  const manager = new RpcEndpointManager([primary, secondary], {
    connectionFactory: (endpoint, commitment) =>
      Object.assign(new FakeConnection(endpoint, commitment, endpoint === primary), {
        onLogs: () => 31,
        async removeOnLogsListener(id: number) {
          removals.push([endpoint, id]);
          if (++attempt === 1) throw failure;
        },
      }) as unknown as Connection,
  });
  const connection = manager.getConnection();
  const subscription = connection.onLogs("all", () => {});
  await connection.getSlot();
  expect(manager.getActiveEndpoint()).toBe(secondary);
  await expect(connection.removeOnLogsListener(subscription)).rejects.toBe(failure);
  await connection.removeOnLogsListener(subscription);
  expect(removals).toEqual([
    [primary, 31],
    [primary, 31],
  ]);
});

test("an underlying listener without a numeric ID does not consume a proxy ID", () => {
  const endpoint = "https://rpc-primary";
  let requests = 0;
  const manager = new RpcEndpointManager([endpoint], {
    connectionFactory: (_endpoint, commitment) =>
      Object.assign(new FakeConnection(endpoint, commitment, false), {
        onLogs: () => (++requests === 1 ? undefined : 31),
      }) as unknown as Connection,
  });
  const connection = manager.getConnection();
  expect(connection.onLogs("all", () => {})).toBeUndefined();
  expect(connection.onLogs("all", () => {})).toBe(1);
});

// Review 5, item 2: two endpoints of one provider share one backend, so the drop proof must
// see them as one provider.
describe("rpcProvider", () => {
  test.each([
    ["a trailing dot and the default port", "https://h.example/", "https://h.example.:443/"],
    ["www", "https://h.example/?api-key=A", "https://www.h.example/?api-key=B"],
    [
      "subdomains of one provider",
      "https://mainnet.helius-rpc.com/?api-key=A",
      "https://atlas-mainnet.helius-rpc.com/?api-key=B",
    ],
    ["a known second-level label", "https://rpc.provider.co.uk/", "https://eu.provider.co.uk/"],
    ["upper case", "https://RPC.Example.com/", "https://rpc.example.com/"],
  ])("%s is one provider", (_label, first, second) => {
    expect(rpcProvider(first)).toBe(rpcProvider(second));
  });

  test.each([
    ["two providers under one country code", "https://one.co.uk/", "https://two.co.uk/"],
    ["two domains", "https://rpc.one.test/", "https://rpc.two.test/"],
    ["two IPv4 addresses", "http://10.0.0.1:8899/", "http://10.1.0.1:8899/"],
    ["two IPv6 addresses", "http://[::1]:8899/", "http://[::2]:8899/"],
  ])("%s are two providers", (_label, first, second) => {
    expect(rpcProvider(first)).not.toBe(rpcProvider(second));
  });

  test.each(["ac", "co", "com", "edu", "gov", "net", "org"])(
    "%s is a second-level label under a country code",
    (label) => {
      expect(rpcProvider(`https://rpc.provider.${label}.uk/`)).toBe(`provider.${label}.uk`);
    },
  );

  test.each([
    ["https://mainnet.helius-rpc.com/?api-key=A", "helius-rpc.com"],
    ["https://h.example.:443/", "h.example"],
    ["https://rpc.provider.co.uk/", "provider.co.uk"],
    ["https://provider.com.ar/", "provider.com.ar"],
    ["http://localhost:8899/", "localhost"],
    ["http://127.0.0.1:8899/", "127.0.0.1"],
    ["http://[::1]:8899/", "[::1]"],
  ])("the provider of %s is %s", (endpoint, provider) => {
    expect(rpcProvider(endpoint)).toBe(provider);
  });
});
