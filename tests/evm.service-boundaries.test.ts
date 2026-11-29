import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { EvmBotService } from "../src/evm/service";
import { EvmBotStore, type EvmAction } from "../src/evm/store";
import type { EvmBotConfig } from "../src/evm/config";

const config: EvmBotConfig = {
  chainId: 31337,
  address: "0x0000000000000000000000000000000000000001",
  version: "0.1.0",
  name: "Test chain",
  rpcUrls: ["http://127.0.0.1:1"],
  oracleUrl: "https://oracle.invalid/",
  oracleTokenFile: "unused-test-file",
  database: ":memory:",
  webUrl: "https://app.invalid/",
  confirmations: 2,
};
let store: EvmBotStore;
let service: EvmBotService;
beforeEach(() => {
  store = new EvmBotStore(":memory:", "test-deployment");
  service = new EvmBotService(config, "unused test mnemonic", "fixture-token", store);
});
afterEach(() => {
  store.close();
});

const transaction = (raw: EvmAction["raw"], hash: EvmAction["hash"]): EvmAction => ({
  id: "recovery-id",
  user: "123",
  chat: -97,
  message: 3,
  kind: "withdraw",
  body: "{}",
  phase: "transaction",
  raw,
  hash,
});

test("wires the configured EVM chain and bounded RPC transport in order", () => {
  const rpcUrls = ["http://127.0.0.1:1", "http://127.0.0.1:2"];
  const configured = new EvmBotService(
    { ...config, rpcUrls },
    "unused test mnemonic",
    "fixture-token",
    store,
  );
  expect(configured.chain).toMatchObject({
    id: 31337,
    name: "Test chain",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: rpcUrls } },
  });
  expect(configured.client.transport.retryCount).toBe(0);
  expect(
    configured.client.transport.transports.map(({ config, value }) => ({
      url: value?.url,
      retryCount: config.retryCount,
      timeout: config.timeout,
    })),
  ).toEqual([
    { url: "http://127.0.0.1:1", retryCount: 0, timeout: 3_000 },
    { url: "http://127.0.0.1:2", retryCount: 0, timeout: 3_000 },
  ]);
});

test("tries providers in the configured order without background RPC probes", async () => {
  const rpcUrls = ["https://first.rpc.invalid/", "https://second.rpc.invalid/"];
  const calls: Array<{ url: string; method: string }> = [];
  const fakeFetch = Object.assign(
    async (request: Request | URL | string, init?: RequestInit) => {
      const rpcRequest = new Request(request, init);
      const body: { id: number; method: string } = await rpcRequest.json();
      calls.push({ url: rpcRequest.url, method: body.method });
      if (body.method !== "eth_chainId") {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: true });
      }
      if (rpcRequest.url === rpcUrls[0]) return new Response("offline", { status: 503 });
      return Response.json({ jsonrpc: "2.0", id: body.id, result: "0x7a69" });
    },
    { preconnect: () => {} },
  );
  const fetch = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
  const realTimer = globalThis.setTimeout;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(
    new Proxy(realTimer, {
      apply: (target, receiver, args) =>
        Reflect.apply(target, receiver, args[1] === 4_000 ? [() => {}, 0] : args),
    }),
  );
  try {
    const configured = new EvmBotService(
      { ...config, rpcUrls },
      "unused test mnemonic",
      "fixture-token",
      store,
    );
    await expect(configured.client.getChainId()).resolves.toBe(31_337);
    expect(calls).toEqual([
      { url: "https://first.rpc.invalid/", method: "eth_chainId" },
      { url: "https://second.rpc.invalid/", method: "eth_chainId" },
    ]);
  } finally {
    timer.mockRestore();
    fetch.mockRestore();
  }
});

test.each([
  ["missing hash", "transaction", "0x11", null],
  ["missing bytes", "transaction", null, "0x22"],
  ["no transaction bytes or hash", "transaction", null, null],
  ["no approval bytes or hash", "approval", null, null],
  ["unexpected saved bytes in a new action", "new", "0x11", null],
] as const)(
  "does not start a new action when the saved state has %s",
  async (_label, phase, raw, hash) => {
    const wallet = spyOn(service, "wallet").mockImplementation(() => {
      throw new Error("Unexpected wallet initialization");
    });
    try {
      const action = { ...transaction(raw, hash), phase };
      store.add(action);
      await expect(service.step(action)).rejects.toThrow("Incomplete saved EVM transaction");
      expect(wallet).not.toHaveBeenCalled();
      expect(store.action(action.id)).toMatchObject(action);
    } finally {
      wallet.mockRestore();
    }
  },
);

test("replays only the saved bytes for a complete transaction without opening the wallet", async () => {
  const action = transaction("0x11", "0x22");
  store.add(action);
  const wallet = spyOn(service, "wallet").mockImplementation(() => {
    throw new Error("Unexpected wallet initialization");
  });
  const unavailable = new Error("receipt not found");
  unavailable.name = "TransactionReceiptNotFoundError";
  const receipt = spyOn(service.client, "getTransactionReceipt").mockRejectedValue(unavailable);
  const send = spyOn(service.client, "sendRawTransaction").mockResolvedValue("0x22");
  try {
    await service.step(action);
    expect(receipt).toHaveBeenCalledWith({ hash: "0x22" });
    expect(send.mock.calls).toEqual([[{ serializedTransaction: "0x11" }]]);
    expect(wallet).not.toHaveBeenCalled();
    expect(store.action(action.id)).toMatchObject(action);
  } finally {
    send.mockRestore();
    receipt.mockRestore();
    wallet.mockRestore();
  }
});

test("does not rebroadcast after an unrecognized receipt lookup failure", async () => {
  const action = transaction("0x11", "0x22");
  store.add(action);
  const receipt = spyOn(service.client, "getTransactionReceipt").mockRejectedValue(null);
  const send = spyOn(service.client, "sendRawTransaction").mockResolvedValue("0x22");
  try {
    await expect(service.step(action)).rejects.toBeNull();
    expect(receipt).toHaveBeenCalledWith({ hash: "0x22" });
    expect(send).not.toHaveBeenCalled();
    expect(store.action(action.id)).toMatchObject(action);
  } finally {
    send.mockRestore();
    receipt.mockRestore();
  }
});

test("uses the configured oracle path and sends JSON only for a request with input", async () => {
  const mockFetch = Object.assign(async () => Response.json({ ok: true }), {
    preconnect: () => {},
  });
  const fetch = spyOn(globalThis, "fetch").mockImplementation(mockFetch);
  try {
    await expect(service.oracle("/evm/config")).resolves.toEqual({ ok: true });
    await expect(service.oracle("/evm/authorize", { amount: 12n })).resolves.toEqual({ ok: true });
    await expect(service.oracle("/evm/authorize", null)).resolves.toEqual({ ok: true });
    await expect(service.oracle("/evm/authorize", false)).resolves.toEqual({ ok: true });
    expect(fetch.mock.calls.map(([url, init]) => [String(url), init?.method, init?.body])).toEqual([
      ["https://oracle.invalid/evm/config", "GET", undefined],
      ["https://oracle.invalid/evm/authorize", "POST", '{"amount":"12"}'],
      ["https://oracle.invalid/evm/authorize", "POST", "null"],
      ["https://oracle.invalid/evm/authorize", "POST", "false"],
    ]);
    for (const [, init] of fetch.mock.calls) {
      expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-token");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
  } finally {
    fetch.mockRestore();
  }
});

test("applies an oracle deadline and rejects an HTTP failure before reading its JSON", async () => {
  let bodyReads = 0;
  const response = new Response("busy", { status: 503 });
  const readBody = spyOn(response, "json").mockImplementation(async () => {
    bodyReads++;
    return {};
  });
  const mockFetch = Object.assign(async () => response, { preconnect: () => {} });
  const fetch = spyOn(globalThis, "fetch").mockImplementation(mockFetch);
  const deadline = spyOn(AbortSignal, "timeout");
  try {
    await expect(service.oracle("/evm/config")).rejects.toThrow("EVM oracle request failed");
    expect(deadline.mock.calls).toEqual([[12_000]]);
    expect(bodyReads).toBe(0);
  } finally {
    deadline.mockRestore();
    fetch.mockRestore();
    readBody.mockRestore();
  }
});

test("rejects wrong oracle and RPC deployments independently", async () => {
  const metadata = {
    chainId: config.chainId,
    address: config.address,
    version: config.version,
    confirmations: 2,
    tokens: [{ address: config.address, symbol: "TEST", decimals: 18, minimumAmount: "1" }],
  };
  const oracle = spyOn(service, "oracle").mockResolvedValue(metadata);
  const chain = spyOn(service.client, "getChainId").mockResolvedValue(config.chainId);
  try {
    await expect(service.metadata()).resolves.toMatchObject(metadata);
    expect(oracle).toHaveBeenCalledWith("/evm/config");
    chain.mockClear();
    oracle.mockResolvedValue({ ...metadata, chainId: config.chainId + 1 });
    await expect(service.metadata()).rejects.toThrow("EVM oracle deployment mismatch");
    oracle.mockResolvedValue({
      ...metadata,
      address: "0x0000000000000000000000000000000000000002",
    });
    await expect(service.metadata()).rejects.toThrow("EVM oracle deployment mismatch");
    expect(chain).not.toHaveBeenCalled();
    oracle.mockResolvedValue(metadata);
    chain.mockResolvedValue(config.chainId + 1);
    await expect(service.metadata()).rejects.toThrow("EVM RPC chain mismatch");
  } finally {
    chain.mockRestore();
    oracle.mockRestore();
  }
});
