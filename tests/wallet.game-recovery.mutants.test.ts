import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  type FullySignedTransaction,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  type Transaction,
} from "@solana/kit";
import { type Connection, Keypair, PublicKey, TransactionInstruction } from "#solana";
import { TransactionOutcomeUnknownError, WalletManager } from "../src/utils/wallet";
import {
  buildOracleSignableGameTransaction,
  finalizeOracleSignedGameTransaction,
} from "../src/utils/game-transaction";
import {
  DEFAULT_MAINNET_ENDPOINT,
  MAINNET_GENESIS_HASH,
  type RpcEndpointManager,
} from "../src/utils/rpc-endpoints";
import { noteRpcRateLimit, RpcRetryLaterError } from "../src/utils/rpc-request-budget";
import { fake } from "./helpers/fakes";
import { stubInstantTimers, withinTestDeadline } from "./helpers/timers";

const mnemonic =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const BLOCKHASH = PublicKey.default.toBase58();
const blockhash = { blockhash: BLOCKHASH, lastValidBlockHeight: 42 };
const expiredCreation = {
  signature: "expired-creation-signature",
  blockhash: BLOCKHASH,
  lastValidBlockHeight: 42,
  gameAddress: PublicKey.default.toBase58(),
};

let timers: ReturnType<typeof stubInstantTimers>;
let originalFetch: typeof fetch;
let originalRebate: string | undefined;
beforeEach(() => {
  timers = stubInstantTimers();
  originalFetch = globalThis.fetch;
  originalRebate = process.env.HELIUS_REBATE_ADDRESS;
  delete process.env.HELIUS_REBATE_ADDRESS;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalRebate === undefined) delete process.env.HELIUS_REBATE_ADDRESS;
  else process.env.HELIUS_REBATE_ADDRESS = originalRebate;
  timers.restore();
});

type RecordedRequest = {
  url: string;
  method: string;
  params: unknown;
  init: RequestInit | undefined;
};

/** Answers each JSON-RPC request with `respond`, and records it. */
function stubFetch(respond: (request: RecordedRequest) => Response | Promise<Response>) {
  const requests: RecordedRequest[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown };
      const request = { url: String(input), method: body.method, params: body.params, init };
      requests.push(request);
      return respond(request);
    },
    { preconnect: originalFetch.preconnect },
  );
  return requests;
}

const rpcResult = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });

const walletWith = (
  rpcEndpoint: string,
  endpoints?: string[],
  sendGameTransaction?: (rpcUrl: string, wire: string) => Promise<string>,
) => {
  const wallet = WalletManager.createForTest(mnemonic, {
    connection: fake<Connection>({ rpcEndpoint }),
    sendGameTransaction,
  });
  if (endpoints) {
    wallet["rpcEndpointManager"] = fake<RpcEndpointManager>({ getAllEndpoints: () => endpoints });
  }
  return wallet;
};

async function gameTransaction() {
  const creator = await Keypair.generate();
  const keys = [{ pubkey: creator.publicKey, isSigner: true, isWritable: true }];
  const prepared = await buildOracleSignableGameTransaction({
    creator,
    blockhash,
    instructions: [
      new TransactionInstruction({ programId: PublicKey.default, keys, data: Uint8Array.of(1) }),
    ],
  });
  const tx = await finalizeOracleSignedGameTransaction({
    creator,
    oracleSignedBase64: prepared.txBase64,
    expectedMessageBytes: prepared.messageBytes,
  });
  return { tx, signature: getSignatureFromTransaction(tx) };
}

type GameTransaction = Transaction & FullySignedTransaction;

test("a game transaction with a missing signature is rejected before it is sent", async () => {
  const { tx } = await gameTransaction();
  const missing = (await Keypair.generate()).publicKey.toBase58();
  const unsigned = fake<GameTransaction>({
    messageBytes: tx.messageBytes,
    signatures: { ...tx.signatures, [missing]: null },
  });
  const sends: string[] = [];
  const wallet = walletWith("http://game.test", undefined, async (url) => {
    sends.push(url);
    return getSignatureFromTransaction(unsigned);
  });

  await expect(wallet.sendFullySignedGameTransaction(unsigned, blockhash)).rejects.toThrow(
    "missing signatures",
  );
  expect(sends).toEqual([]);
});

test("a game transaction over the size limit is rejected before it is sent", async () => {
  const { tx, signature } = await gameTransaction();
  const oversized = fake<GameTransaction>({
    messageBytes: new Uint8Array(1_300),
    signatures: tx.signatures,
  });
  const sends: string[] = [];
  const wallet = walletWith("http://game.test", undefined, async (url) => {
    sends.push(url);
    return signature;
  });

  await expect(wallet.sendFullySignedGameTransaction(oversized, blockhash)).rejects.toThrow(
    "exceeds limit of 1232 bytes",
  );
  expect(sends).toEqual([]);
});

test.each([
  ["a blank address", "  ", "https://mainnet.helius-rpc.com/?api-key=k", null],
  ["a non-Helius host", "Rebate111", "http://localhost:8899", null],
  ["a host that only starts like Helius", "Rebate111", "https://helius-rpc-com-evil.test", null],
  ["the bare Helius host", "Rebate111", "https://helius-rpc.com", "Rebate111"],
] as const)(
  "the rebate address on a game send with %s",
  async (_label, rebateAddress, endpoint, expected) => {
    process.env.HELIUS_REBATE_ADDRESS = rebateAddress;
    const { tx, signature } = await gameTransaction();
    const urls: URL[] = [];
    const wallet = walletWith(endpoint, undefined, async (url, wire) => {
      urls.push(new URL(url));
      expect(wire).toBe(getBase64EncodedWireTransaction(tx));
      return signature;
    });

    await expect(wallet.sendFullySignedGameTransaction(tx, blockhash)).resolves.toBe(signature);
    expect(urls.map((url) => url.searchParams.get("rebate-address"))).toEqual([expected]);
    expect(wallet["pendingSignatures"].get(signature)).toEqual({
      ...blockhash,
      recordedAt: expect.any(Number),
      gameCreation: true,
      wire: getBase64EncodedWireTransaction(tx),
    });
  },
);

test("a game rebroadcast sends with preflight to every independent RPC", async () => {
  const { tx, signature } = await gameTransaction();
  const requests = stubFetch(() => rpcResult(signature));
  const wallet = walletWith("https://primary-rebroadcast.test", [
    "https://primary-rebroadcast.test",
    "https://witness-rebroadcast.test",
  ]);

  await expect(wallet.sendFullySignedGameTransaction(tx, blockhash, true)).resolves.toBe(signature);
  expect(requests.map(({ url, method, params }) => ({ url, method, params }))).toEqual(
    ["https://primary-rebroadcast.test/", "https://witness-rebroadcast.test"].map((url) => ({
      url,
      method: "sendTransaction",
      params: [
        getBase64EncodedWireTransaction(tx),
        {
          encoding: "base64",
          skipPreflight: false,
          preflightCommitment: "confirmed",
          maxRetries: 3,
        },
      ],
    })),
  );
});

test("a game rebroadcast that only gets another signature back has an unknown outcome", async () => {
  const { tx, signature } = await gameTransaction();
  stubFetch(() => rpcResult("another-signature"));
  const wallet = walletWith("https://primary-wrong-signature.test", [
    "https://primary-wrong-signature.test",
    "https://witness-wrong-signature.test",
  ]);

  const caught = await wallet
    .sendFullySignedGameTransaction(tx, blockhash, true)
    .catch((error: unknown) => error);
  expect(caught).toBeInstanceOf(TransactionOutcomeUnknownError);
  expect(caught).toHaveProperty("message", "Game rebroadcast outcome is unknown");
  expect(wallet["pendingSignatures"].has(signature)).toBe(false);
});

test("recovery endpoints leave out empty URLs", () => {
  expect(walletWith("")["gameRecoveryEndpoints"]()).toEqual([]);
  expect(walletWith("http://a.test")["gameRecoveryEndpoints"]()).toEqual(["http://a.test"]);
  expect(
    walletWith("http://a.test", ["", "http://b.test", "http://a.test"])["gameRecoveryEndpoints"](),
  ).toEqual(["http://a.test", "http://b.test"]);
});

test("independent recovery endpoints need no cluster check", async () => {
  const requests = stubFetch(() => rpcResult("genesis"));
  const endpoints = ["https://one-independent.test", "https://two-independent.test"];
  const wallet = walletWith(endpoints[0] ?? "", endpoints);

  await expect(wallet["gameRecoveryEndpointsWithFallback"]()).resolves.toEqual(endpoints);
  expect(requests).toEqual([]);
});

test("the public mainnet endpoint is not checked against itself", async () => {
  const requests = stubFetch(() => rpcResult("genesis"));
  const wallet = walletWith(DEFAULT_MAINNET_ENDPOINT);

  await expect(wallet["gameRecoveryEndpointsWithFallback"]()).resolves.toEqual([
    DEFAULT_MAINNET_ENDPOINT,
  ]);
  expect(requests).toEqual([]);
});

test("the mainnet fallback check asks only the bot's RPC and is cached for one minute", async () => {
  const requests = stubFetch(() => rpcResult(MAINNET_GENESIS_HASH));
  let now = 1_700_000_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const wallet = walletWith("https://solo-fallback.test");
  const withFallback = ["https://solo-fallback.test", DEFAULT_MAINNET_ENDPOINT];
  try {
    await expect(wallet["recoveryEndpoints"]()).resolves.toEqual({
      endpoints: withFallback,
      complete: true,
    });
    now += 59_999;
    await expect(wallet["gameRecoveryEndpointsWithFallback"]()).resolves.toEqual(withFallback);
    expect(requests).toHaveLength(1);
    now += 1;
    await expect(wallet["gameRecoveryEndpointsWithFallback"]()).resolves.toEqual(withFallback);
    expect(requests.map(({ url, method, params }) => ({ url, method, params }))).toEqual(
      [1, 2].map(() => ({
        url: "https://solo-fallback.test",
        method: "getGenesisHash",
        params: [],
      })),
    );
  } finally {
    clock.mockRestore();
  }
});

test("another cluster has no fallback, and its endpoint list is complete", async () => {
  const requests = stubFetch(() => rpcResult("devnet-genesis"));
  const wallet = walletWith("https://solo-devnet.test");

  await expect(wallet["recoveryEndpoints"]()).resolves.toEqual({
    endpoints: ["https://solo-devnet.test"],
    complete: true,
  });
  expect(requests).toHaveLength(1);
});

test.each([
  ["an HTTP error", () => new Response("unavailable", { status: 503 })],
  ["a reply without a hash", () => rpcResult(null)],
])(
  "a fallback check that gets %s is incomplete and is checked again after 5 s",
  async (_label, failure) => {
    let fail = true;
    const requests = stubFetch(() => (fail ? failure() : rpcResult("local-genesis")));
    let now = 1_700_000_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const wallet = walletWith("https://flaky-fallback.test");
    const incomplete = { endpoints: ["https://flaky-fallback.test"], complete: false };
    try {
      await expect(wallet["recoveryEndpoints"]()).resolves.toEqual(incomplete);
      fail = false;
      now += 4_999;
      await expect(wallet["recoveryEndpoints"]()).resolves.toEqual(incomplete);
      expect(requests).toHaveLength(1);
      now += 1;
      await expect(wallet["recoveryEndpoints"]()).resolves.toEqual({
        endpoints: ["https://flaky-fallback.test"],
        complete: true,
      });
      expect(requests).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  },
);

test("a fallback check of a cooling RPC sends nothing and is incomplete", async () => {
  const endpoint = "https://cooling-fallback.test";
  noteRpcRateLimit(endpoint, "60");
  const requests = stubFetch(() => rpcResult(MAINNET_GENESIS_HASH));
  const wallet = walletWith(endpoint);

  await expect(wallet["recoveryEndpoints"]()).resolves.toEqual({
    endpoints: [endpoint],
    complete: false,
  });
  expect(requests).toEqual([]);
});

test("a recovery RPC request posts JSON-RPC and follows the caller's abort signal", async () => {
  const requests = stubFetch(() => rpcResult(7));
  const controller = new AbortController();
  controller.abort();
  const wallet = walletWith("https://request-recovery.test");

  await expect(
    wallet["recoveryRpc"]("https://request-recovery.test", controller.signal)("getSlot", [1]),
  ).resolves.toBe(7);
  const init = requests[0]?.init;
  expect(init?.method).toBe("POST");
  expect(init?.headers).toEqual({ "content-type": "application/json" });
  expect(JSON.parse(String(init?.body))).toEqual({
    jsonrpc: "2.0",
    id: 1,
    method: "getSlot",
    params: [1],
  });
  expect(init?.signal?.aborted).toBe(true);
});

test("a foreground recovery request ignores a background cooldown", async () => {
  const endpoint = "https://cooling-foreground.test";
  noteRpcRateLimit(endpoint, "60");
  stubFetch(() => rpcResult("slot"));
  const wallet = walletWith(endpoint);

  await expect(wallet["recoveryRpc"](endpoint)("getSlot", [])).resolves.toBe("slot");
});

async function recoveryFailure(endpoint: string, response: () => Response) {
  stubFetch(response);
  const wallet = walletWith(endpoint);
  return wallet["recoveryRpc"](endpoint)("getSlot", []).then(
    () => {
      throw new Error("The recovery request must fail");
    },
    (error: unknown) => error,
  );
}

test("an HTTP 429 recovery response is a rate limit", async () => {
  const caught = await recoveryFailure(
    "https://http-429-recovery.test",
    () => new Response("Too Many Requests", { status: 429 }),
  );
  expect(caught).toBeInstanceOf(RpcRetryLaterError);
  expect(caught).toHaveProperty("message", "Recovery RPC rate limited");
});

test("an HTTP error recovery response is retried after five seconds", async () => {
  const before = Date.now();
  const caught = await recoveryFailure(
    "https://http-500-recovery.test",
    () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 1 }), { status: 500 }),
  );
  expect(caught).toBeInstanceOf(RpcRetryLaterError);
  expect(caught).toHaveProperty("message", "Recovery RPC HTTP 500");
  expect(caught).toHaveProperty("retryAt", expect.any(Number));
  if (caught instanceof RpcRetryLaterError) {
    expect(caught.retryAt).toBeGreaterThanOrEqual(before + 5_000);
  }
});

test("a JSON-RPC rate limit error is a rate limit", async () => {
  const caught = await recoveryFailure("https://json-429-recovery.test", () =>
    Response.json({ jsonrpc: "2.0", id: 1, error: { code: 429, message: "Too Many Requests" } }),
  );
  expect(caught).toBeInstanceOf(RpcRetryLaterError);
  expect(caught).toHaveProperty("message", "Recovery RPC rate limited");
});

test.each([
  ["an error", { error: { code: -32_000, message: "Node is behind" } }],
  ["an error and a result", { error: { code: -32_000, message: "Node is behind" }, result: 1 }],
  ["no result", {}],
])("a recovery response with %s has no usable result", async (_label, body) => {
  const caught = await recoveryFailure("https://unusable-recovery.test", () =>
    Response.json({ jsonrpc: "2.0", id: 1, ...body }),
  );
  expect(caught).toBeInstanceOf(Error);
  expect(caught).not.toBeInstanceOf(RpcRetryLaterError);
  expect(caught).toHaveProperty("message", "Recovery RPC returned no usable result");
});

test("endpoints on one provider are not independent witnesses for a creation proof", async () => {
  const requests = stubFetch(({ method }) =>
    method === "getGenesisHash"
      ? rpcResult("local-genesis")
      : Response.json({ jsonrpc: "2.0", id: 1, error: { message: "unexpected request" } }),
  );
  const wallet = walletWith("https://same-provider.test/a", [
    "https://same-provider.test/a",
    "https://same-provider.test/b",
  ]);

  await expect(
    withinTestDeadline(wallet.proveGameCreationAbsent(expiredCreation), "same-provider proof"),
  ).resolves.toBe(false);
  expect(requests.map(({ url, method }) => ({ url, method }))).toEqual([
    { url: "https://same-provider.test/a", method: "getGenesisHash" },
  ]);
});

test.each(["primary", "witness"] as const)(
  "a creation proof waits for a cooling %s RPC",
  async (cooling) => {
    stubFetch(({ url }) => rpcResult(`genesis-${url}`));
    const endpoints = {
      primary: `https://primary-cooling-${cooling}.test`,
      witness: `https://witness-cooling-${cooling}.test`,
    };
    noteRpcRateLimit(endpoints[cooling], "60");
    const wallet = walletWith(endpoints.primary, [endpoints.primary, endpoints.witness]);

    const caught = await withinTestDeadline(
      wallet.proveGameCreationAbsent(expiredCreation).catch((error: unknown) => error),
      "cooling proof",
    );
    expect(caught).toBeInstanceOf(RpcRetryLaterError);
    expect(caught).toHaveProperty("message", "Recovery RPC is cooling down");
  },
);

test("an interrupted creation proof keeps its checkpoint and retries after five seconds", async () => {
  stubFetch(() => {
    throw new Error("socket hang up");
  });
  const wallet = walletWith("https://primary-interrupted.test", [
    "https://primary-interrupted.test",
    "https://witness-interrupted.test",
  ]);
  const before = Date.now();

  const caught = await withinTestDeadline(
    wallet.proveGameCreationAbsent(expiredCreation).catch((error: unknown) => error),
    "interrupted proof",
  );
  expect(caught).toBeInstanceOf(RpcRetryLaterError);
  expect(caught).toHaveProperty("message", "Recovery RPC interrupted; checkpoint retained");
  if (caught instanceof RpcRetryLaterError) {
    expect(caught.retryAt).toBeGreaterThanOrEqual(before + 5_000);
  }
});
