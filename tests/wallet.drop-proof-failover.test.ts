import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Connection } from "#solana";
import { WalletManager } from "../src/utils/wallet";
import {
  DEFAULT_MAINNET_ENDPOINT,
  MAINNET_GENESIS_HASH,
  RpcEndpointManager,
} from "../src/utils/rpc-endpoints";
import { __test_resetRpcLanes } from "../src/utils/rpc-request-budget";
import { epochAt, FRESH_SLOT } from "./helpers/chain";
import { fake } from "./helpers/fakes";
import { stubInstantTimers, withinTestDeadline } from "./helpers/timers";
import { useWalletConfirmationClock } from "./helpers/wallet-confirmation-clock";

// Review 5, item 1: the bot's own read in the drop proof went through the endpoint
// manager, which fails over to other RPCs. The proof then compared the witnesses with the
// active endpoint, so one host could answer both as "this bot's RPC" and as the witness.
// These tests use the real RpcEndpointManager with a fake connection for each endpoint.

const mnemonic =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const signature = "drop-failover-signature";
const PROVIDER_A = "https://provider-a.test/?api-key=a";
const PROVIDER_B = "https://provider-b.test/?api-key=b";
const MAINNET_HOST = new URL(DEFAULT_MAINNET_ENDPOINT).host;
const HEIGHT = 1_013n;
const UNKNOWN = `Transaction confirmation timeout after 45000ms. Transaction may still succeed - check signature ${signature}`;

let timers: ReturnType<typeof stubInstantTimers>;
let originalFetch: typeof fetch;
beforeEach(() => {
  timers = stubInstantTimers();
  originalFetch = globalThis.fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  __test_resetRpcLanes();
  timers.restore();
});

type Read = { endpoint: string; method: string; history: boolean };

const rateLimitError = () => new Error("429 Too Many Requests");
const emptyStatus = () => ({ context: { slot: FRESH_SLOT }, value: [null] });

/**
 * A fake connection for one endpoint. `failHistory` makes its history searches fail with a
 * rate limit, and `failBalance` does the same for balance reads.
 */
function endpointConnection(
  endpoint: string,
  reads: Read[],
  options: { failHistory?: boolean; failBalance?: boolean } = {},
) {
  return fake<Connection>({
    getSignatureStatuses: async (
      _signatures: string[],
      config?: { searchTransactionHistory?: boolean },
    ) => {
      const history = config?.searchTransactionHistory === true;
      reads.push({ endpoint, method: "getSignatureStatuses", history });
      if (history && options.failHistory) throw rateLimitError();
      return emptyStatus();
    },
    getSignatureStatus: async () => ({ context: { slot: FRESH_SLOT }, value: null }),
    getEpochInfo: async () => epochAt(HEIGHT),
    getTransaction: async () => null,
    getGenesisHash: async () => MAINNET_GENESIS_HASH,
    getBalance: async () => {
      reads.push({ endpoint, method: "getBalance", history: false });
      if (options.failBalance) throw rateLimitError();
      return 0;
    },
  });
}

/** Answers each recovery RPC request over HTTP by its host and method, and records it. */
function stubHosts(answer: (host: string, method: string, history: boolean) => Response) {
  const requests: Read[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const { method, params } = JSON.parse(String(init?.body)) as {
        method: string;
        params?: unknown[];
      };
      const host = new URL(String(input)).host;
      const config = params?.[1] as { searchTransactionHistory?: boolean } | undefined;
      const history = config?.searchTransactionHistory === true;
      requests.push({ endpoint: host, method, history });
      return answer(host, method, history);
    },
    { preconnect: originalFetch.preconnect },
  );
  return requests;
}

const rpcResult = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
const emptyAnswer = () => rpcResult({ context: { slot: Number(FRESH_SLOT) }, value: [null] });
const rateLimited = () => new Response("Too Many Requests", { status: 429 });

function walletWith(manager: RpcEndpointManager) {
  const wallet = WalletManager.createForTest(mnemonic, { rpcEndpointManager: manager });
  wallet["pendingSignatures"].set(signature, {
    blockhash: "blockhash",
    lastValidBlockHeight: 321,
    recordedAt: Date.now(),
  });
  wallet["postTimeoutProbeBackoffMs"] = 0;
  return wallet;
}

const silent = { info: () => {}, warn: () => {}, error: () => {} };

async function confirmQuietly(wallet: WalletManager, afterSleep?: () => Promise<unknown>) {
  const clock = useWalletConfirmationClock(wallet, 10_000);
  if (afterSleep) {
    const sleep = wallet["sleep"];
    Object.defineProperty(wallet, "sleep", {
      configurable: true,
      value: async (ms: number) => {
        await sleep(ms);
        await afterSleep().catch(() => undefined);
      },
    });
  }
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    return await withinTestDeadline(wallet.confirmTransaction(signature), "drop failover").then(
      () => "confirmed",
      (thrown: unknown) => (thrown instanceof Error ? thrown.message : String(thrown)),
    );
  } finally {
    error.mockRestore();
    warn.mockRestore();
    log.mockRestore();
    clock.restore();
  }
}

// Probe P1: the bot's only provider rate limits its history searches. The manager sends them
// to the verified public fallback, which is also the only witness. Before, both answers came
// from the public endpoint, and the transfer expired at 5.2 s.
test("an own read that fails over to the public fallback does not prove a drop", async () => {
  const reads: Read[] = [];
  const manager = new RpcEndpointManager([PROVIDER_A], {
    commitment: "confirmed",
    logger: silent,
    connectionFactory: (endpoint) =>
      endpoint === DEFAULT_MAINNET_ENDPOINT
        ? endpointConnection(endpoint, reads)
        : endpointConnection(endpoint, reads, { failHistory: true }),
  });
  const requests = stubHosts((host, method) => {
    if (method === "getGenesisHash") return rpcResult(MAINNET_GENESIS_HASH);
    return host === MAINNET_HOST ? emptyAnswer() : rateLimited();
  });

  const outcome = await confirmQuietly(walletWith(manager));

  expect(outcome).toBe(UNKNOWN);
  // The witness answered: only the own read was missing.
  expect(requests.some((read) => read.endpoint === MAINNET_HOST && read.history)).toBe(true);
  // The proof asked provider A itself, and never took the public endpoint's answer as its own.
  expect(reads.some((read) => read.endpoint === PROVIDER_A && read.history)).toBe(true);
});

// The bot has two providers. A's history searches fail, so the manager sends the own read to
// B, which is also the witness. Other bot traffic that B rate limits moves the active
// endpoint back to A between reads. Before, A was "this bot's RPC" while B answered both.
test("an own read that fails over to the witness provider does not prove a drop", async () => {
  const reads: Read[] = [];
  const manager = new RpcEndpointManager([PROVIDER_A, PROVIDER_B], {
    commitment: "confirmed",
    logger: silent,
    connectionFactory: (endpoint) =>
      endpointConnection(
        endpoint,
        reads,
        endpoint === PROVIDER_A ? { failHistory: true } : { failBalance: true },
      ),
  });
  const providerA = new URL(PROVIDER_A).host;
  const requests = stubHosts((host, _method, history) =>
    host === providerA && history ? rateLimited() : emptyAnswer(),
  );
  const proxy = manager.getConnection();

  const outcome = await confirmQuietly(walletWith(manager), () =>
    proxy.getBalance(fake<Parameters<Connection["getBalance"]>[0]>()),
  );

  expect(outcome).toBe(UNKNOWN);
  expect(requests.some((read) => read.endpoint === new URL(PROVIDER_B).host && read.history)).toBe(
    true,
  );
  expect(reads.some((read) => read.endpoint === PROVIDER_A && read.history)).toBe(true);
});
