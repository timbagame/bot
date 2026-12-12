import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import {
  BOT_ADMIN_IDS_ENV,
  collectAdminStatus,
  createAdminStatusCommand,
  describeRpcEndpoint,
  formatAdminStatus,
  probeRpcEndpoint,
  resolveBotAdminIds,
  type AdminStatusDeps,
  type AdminStatusSnapshot,
} from "../src/handlers/admin-status";
import { FINANCE_ADMIN_TELEGRAM_IDS } from "../src/handlers/finance";
import { fake } from "./helpers/fakes";

const deps = (overrides: Partial<AdminStatusDeps> = {}): AdminStatusDeps => ({
  adminIds: new Set(["1"]),
  getRpcEndpoints: () => [],
  getActiveRpcEndpoint: () => undefined,
  getCallbackQueue: () => null,
  getActiveGameLocks: () => 0,
  getPendingCreations: () => [],
  uptimeSeconds: () => 1,
  memoryUsage: () => ({ rss: 0, heapUsed: 0, heapTotal: 0 }),
  ...overrides,
});

const snapshot = (
  pendingCreations: AdminStatusSnapshot["pendingCreations"],
): AdminStatusSnapshot => ({
  rpc: [],
  callbackQueue: null,
  activeGameLocks: 0,
  pendingCreations,
  uptimeSeconds: 1,
  memory: { rss: 0, heapUsed: 0, heapTotal: 0 },
});

const pendingLine = (
  pendingCreations: AdminStatusSnapshot["pendingCreations"],
): string | undefined =>
  formatAdminStatus(snapshot(pendingCreations))
    .split("\n")
    .find((line) => line.startsWith("Pending game creations"));

type FetchCall = { url: string; init: RequestInit | undefined };

/** A fetch that records each request and answers with `respond`. */
const recordingFetch = (respond: () => Promise<Response>) => {
  const calls: FetchCall[] = [];
  const fetchFn = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return respond();
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  return { calls, fetchFn };
};

describe("the extra admin list", () => {
  test("reads the IDs from BOT_ADMIN_TELEGRAM_IDS", () => {
    expect(BOT_ADMIN_IDS_ENV).toBe("BOT_ADMIN_TELEGRAM_IDS");
    expect(resolveBotAdminIds({ BOT_ADMIN_TELEGRAM_IDS: "424242" }).has("424242")).toBe(true);
  });

  test("takes only whole numbers", () => {
    const ids = resolveBotAdminIds({ BOT_ADMIN_TELEGRAM_IDS: "12a,a34,5 6,78" });

    expect([...ids].filter((id) => !FINANCE_ADMIN_TELEGRAM_IDS.has(id))).toEqual(["78"]);
  });
});

describe("the RPC probe request", () => {
  test("is a JSON-RPC 2.0 getSlot POST", async () => {
    const { calls, fetchFn } = recordingFetch(async () => Response.json({ result: 5 }));

    await probeRpcEndpoint("https://rpc.example/key", { fetchFn });

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe("https://rpc.example/key");
    expect(call?.init?.method).toBe("POST");
    expect(call?.init?.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(String(call?.init?.body))).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "getSlot",
    });
  });

  test("measures the time with the process clock by default", async () => {
    const { fetchFn } = recordingFetch(async () => Response.json({ result: 5 }));

    const result = await probeRpcEndpoint("https://rpc.example", { fetchFn });

    expect(result.ok).toBe(true);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.latencyMs).toBeLessThan(60_000);
  });

  test("a network failure reports the time until the failure", async () => {
    let clock = 1_000;
    const { fetchFn } = recordingFetch(async () => {
      clock += 250;
      throw new Error("connection refused");
    });

    const result = await probeRpcEndpoint("https://rpc.example", { fetchFn, now: () => clock });

    expect(result).toEqual({
      endpoint: "https://rpc.example",
      ok: false,
      latencyMs: 250,
      error: "connection refused",
    });
  });

  test.each(["AbortError", "TimeoutError"])("a %s is reported as timed out", async (name) => {
    const { fetchFn } = recordingFetch(async () => {
      throw Object.assign(new Error("The operation was aborted"), { name });
    });

    const result = await probeRpcEndpoint("https://rpc.example", { fetchFn, now: () => 0 });

    expect(result).toMatchObject({ ok: false, error: "timed out" });
  });

  test.each([
    [null, "null"],
    [undefined, "undefined"],
  ])("a failure with the value %p is reported as text", async (thrown, text) => {
    const { fetchFn } = recordingFetch(() => Promise.reject(thrown));

    const result = await probeRpcEndpoint("https://rpc.example", { fetchFn, now: () => 0 });

    expect(result).toMatchObject({ ok: false, error: text });
  });

  test.each([[-1], [1.5], ["7"], [2 ** 53]])("a slot of %p is refused", async (slot) => {
    const { fetchFn } = recordingFetch(async () => Response.json({ result: slot }));

    const result = await probeRpcEndpoint("https://rpc.example", { fetchFn, now: () => 0 });

    expect(result).toMatchObject({ ok: false, error: "unexpected response" });
  });

  test("an endpoint without a host has no label", () => {
    expect(describeRpcEndpoint("file:///tmp/rpc")).toBe("unknown endpoint");
  });
});

describe("the pending creations line", () => {
  test("has no breakdown when nothing is pending", () => {
    expect(pendingLine([])).toBe("Pending game creations: 0");
  });

  test("lists the states in alphabetical order", () => {
    expect(
      pendingLine([
        { state: "unknown", paused: false },
        { state: "prepared", paused: false },
        { state: "sent", paused: false },
      ]),
    ).toBe("Pending game creations: 3 (1 prepared, 1 sent, 1 unknown)");
  });

  test("names no paused count when nothing is paused", () => {
    expect(pendingLine([{ state: "sent", paused: false }])).toBe(
      "Pending game creations: 1 (1 sent)",
    );
  });
});

describe("the status snapshot", () => {
  let warnSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  test("probes each endpoint over the network when no probe is given", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(async () => Response.json({ result: 77 }), {
        preconnect: globalThis.fetch.preconnect,
      }),
    );
    try {
      const result = await collectAdminStatus(
        deps({ getRpcEndpoints: () => ["https://rpc.example/key"] }),
      );

      expect(result.rpc).toEqual([
        expect.objectContaining({ endpoint: "https://rpc.example/key", ok: true, slot: 77 }),
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("warns and shows no pending creations when their read fails", async () => {
    const failure = new Error("db closed");

    const result = await collectAdminStatus(
      deps({
        getPendingCreations: () => {
          throw failure;
        },
      }),
    );

    expect(result.pendingCreations).toEqual([]);
    expect(warnSpy.mock.calls).toEqual([
      ["Unable to load pending game creations for /status:", failure],
    ]);
  });
});

describe("the /status reply", () => {
  test("is HTML without a link preview", async () => {
    const replies: unknown[][] = [];
    const ctx = fake<Context>({
      chat: { id: 1, type: "private" },
      from: { id: 1 },
      reply: async (...args: unknown[]) => {
        replies.push(args);
      },
    });

    await createAdminStatusCommand(deps()).handle(ctx);

    expect(replies).toHaveLength(1);
    expect(replies[0]?.[1]).toEqual({
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  });

  test("an update without a chat is not authorized", () => {
    const command = createAdminStatusCommand(deps());

    expect(command.isAuthorized(fake<Context>({ from: { id: 1 } }))).toBe(false);
  });
});
