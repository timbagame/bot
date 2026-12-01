import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Connection } from "#solana";
import { WalletManager } from "../src/utils/wallet";
import {
  DEFAULT_MAINNET_ENDPOINT,
  MAINNET_GENESIS_HASH,
  type RpcEndpointManager,
} from "../src/utils/rpc-endpoints";
import { __test_resetRpcLanes, noteRpcRateLimit } from "../src/utils/rpc-request-budget";
import { epochAt, FRESH_SLOT } from "./helpers/chain";
import { fake } from "./helpers/fakes";
import { stubInstantTimers, withinTestDeadline } from "./helpers/timers";
import { useWalletConfirmationClock } from "./helpers/wallet-confirmation-clock";

// The proof that an expired transaction was dropped must not trust a witness that cannot
// see the chain: a failed fallback check, a second key on the bot's own provider, a node
// that is behind the deadline, or a host that asked callers to wait.

const mnemonic =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const signature = "drop-proof-signature";
const PRIMARY = "https://primary-drop.test";
const WITNESS = "https://witness-drop.test";
const PRIMARY_HOST = new URL(PRIMARY).host;
const WITNESS_HOST = new URL(WITNESS).host;
const MAINNET_HOST = new URL(DEFAULT_MAINNET_ENDPOINT).host;
/** The block height that every fake node reports, past the deadline of the transfer. */
const HEIGHT = 1_013n;
/** The slot where the fake node saw the deadline pass. */
const DEADLINE_SLOT = epochAt(HEIGHT).absoluteSlot;
const UNKNOWN = `Transaction confirmation timeout after 45000ms. Transaction may still succeed - check signature ${signature}`;
const EXPIRED = `Transaction ${signature} expired before confirmation (last valid block height 321, current 1013)`;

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

type RpcRequest = { host: string; method: string };

/** Answers each recovery RPC request by its host and method, and records it. */
function stubHosts(answer: (request: RpcRequest) => Response) {
  const requests: RpcRequest[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const { method } = JSON.parse(String(init?.body)) as { method: string };
      const request = { host: new URL(String(input)).host, method };
      requests.push(request);
      return answer(request);
    },
    { preconnect: originalFetch.preconnect },
  );
  return requests;
}

const rpcResult = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
/** A JSON-RPC status reply without the transaction, from a node at `slot`. */
const emptyAt = (slot: bigint) => rpcResult({ context: { slot: Number(slot) }, value: [null] });
const rateLimited = (retryAfter?: string) =>
  new Response("Too Many Requests", {
    status: 429,
    headers: retryAfter ? { "retry-after": retryAfter } : {},
  });

/** A witness answer by host: one node is behind the deadline, the other is past it. */
const WITNESS_B = "https://witness-b-drop.test";
const WITNESS_B_HOST = new URL(WITNESS_B).host;

const statusReads = (requests: RpcRequest[], host: string) =>
  requests.filter((request) => request.host === host && request.method === "getSignatureStatuses")
    .length;

/** A transfer past its blockhash deadline that this bot's RPC never saw. */
function expiredTransfer(options: {
  endpoints: string[];
  rpcEndpoint?: string;
  ownSlot?: unknown;
}) {
  const wallet = WalletManager.createForTest(mnemonic, {
    connection: fake<Connection>({
      rpcEndpoint: options.rpcEndpoint ?? PRIMARY,
      getSignatureStatuses: async () => ({
        context: { slot: options.ownSlot ?? FRESH_SLOT },
        value: [null],
      }),
      getEpochInfo: async () => epochAt(HEIGHT),
      getTransaction: async () => null,
      getSignatureStatus: async () => ({ context: { slot: FRESH_SLOT }, value: null }),
    }),
  });
  wallet["rpcEndpointManager"] = fake<RpcEndpointManager>({
    getAllEndpoints: () => options.endpoints,
  });
  wallet["pendingSignatures"].set(signature, {
    blockhash: "blockhash",
    lastValidBlockHeight: 321,
    recordedAt: Date.now(),
  });
  wallet["postTimeoutProbeBackoffMs"] = 0;
  return wallet;
}

async function confirmQuietly(wallet: WalletManager) {
  const clock = useWalletConfirmationClock(wallet);
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const outcome = await withinTestDeadline(
      wallet.confirmTransaction(signature),
      "drop proof",
    ).then(
      () => "confirmed",
      (thrown: unknown) => (thrown instanceof Error ? thrown.message : String(thrown)),
    );
    return {
      outcome,
      elapsed: clock.elapsed(),
      warnings: warn.mock.calls.map((call) => String(call[0])),
    };
  } finally {
    error.mockRestore();
    warn.mockRestore();
    log.mockRestore();
    clock.restore();
  }
}

// Review 4, item 1 and probe K1: the bot's RPC serves mainnet, so the public endpoint is its
// only outside witness. Before, a failed check left the bot's own RPC as the only witness.
test("a failed mainnet fallback check leaves the drop unproven", async () => {
  const requests = stubHosts(({ host }) =>
    host === PRIMARY_HOST ? new Response("unavailable", { status: 503 }) : rateLimited(),
  );

  const result = await confirmQuietly(expiredTransfer({ endpoints: [PRIMARY] }));

  expect(result.outcome).toBe(UNKNOWN);
  expect(result.warnings).toContain(
    `⚠️ The mainnet fallback check failed, so no other RPC searched for ${signature}`,
  );
  // Only the bot's RPC is asked for its genesis hash, at most once every 5 s: 7 times in 45 s.
  expect(
    requests.every(({ host, method }) => host === PRIMARY_HOST && method === "getGenesisHash"),
  ).toBe(true);
  expect(requests).toHaveLength(7);
});

test("a rate limited mainnet fallback is no answer, so the drop stays unproven", async () => {
  const requests = stubHosts(({ host }) =>
    host === PRIMARY_HOST ? rpcResult(MAINNET_GENESIS_HASH) : rateLimited(),
  );

  const result = await confirmQuietly(expiredTransfer({ endpoints: [PRIMARY] }));

  expect(result.outcome).toBe(UNKNOWN);
  expect(result.warnings).toContain(`⚠️ No other RPC answered the history search for ${signature}`);
  // The public endpoint is never asked for its genesis hash: the mainnet hash is a constant.
  expect(requests.filter(({ method }) => method === "getGenesisHash")).toEqual([
    { host: PRIMARY_HOST, method: "getGenesisHash" },
  ]);
});

// Review 4, item 2 and probe L: two API keys on one provider share one backend.
test("a second key on the bot's own provider is not a witness", async () => {
  const requests = stubHosts(({ host, method }) => {
    if (host === MAINNET_HOST) return rateLimited();
    return method === "getGenesisHash" ? rpcResult(MAINNET_GENESIS_HASH) : emptyAt(FRESH_SLOT);
  });

  const result = await confirmQuietly(
    expiredTransfer({
      rpcEndpoint: `${PRIMARY}/?api-key=A`,
      endpoints: [`${PRIMARY}/?api-key=A`, `${PRIMARY}/?api-key=B`],
    }),
  );

  expect(result.outcome).toBe(UNKNOWN);
  expect(statusReads(requests, PRIMARY_HOST)).toBe(0);
});

// Review 5, item 2 and probe P2: another spelling of the bot's own provider (a trailing dot,
// `www.`, or another subdomain) is the same backend, so it is not a witness either.
test.each([
  ["a trailing dot and port", "https://h.example/?api-key=A", "https://h.example.:443/?api-key=B"],
  ["www", "https://h.example/?api-key=A", "https://www.h.example/?api-key=B"],
  [
    "another subdomain",
    "https://mainnet.helius-rpc.com/?api-key=A",
    "https://atlas-mainnet.helius-rpc.com/?api-key=B",
  ],
])("the bot's own provider under %s is not a witness", async (_label, own, other) => {
  const otherHost = new URL(other).host;
  const requests = stubHosts(({ host, method }) => {
    if (host === MAINNET_HOST) return rateLimited();
    return method === "getGenesisHash" ? rpcResult(MAINNET_GENESIS_HASH) : emptyAt(FRESH_SLOT);
  });

  const result = await confirmQuietly(
    expiredTransfer({ rpcEndpoint: own, endpoints: [own, other] }),
  );

  expect(result.outcome).toBe(UNKNOWN);
  expect(statusReads(requests, otherHost)).toBe(0);
  // The public endpoint is the outside witness, so the proof asked it.
  expect(statusReads(requests, MAINNET_HOST)).toBeGreaterThan(0);
});

// Probe M: the configured URL and the connection URL differ only by a trailing slash.
test("the bot's own RPC under another spelling is not a witness", async () => {
  const requests = stubHosts(() => rpcResult("local-genesis"));

  const result = await confirmQuietly(
    expiredTransfer({ rpcEndpoint: PRIMARY, endpoints: [`${PRIMARY}/`] }),
  );

  // A local cluster has no public fallback, so this bot's three empty reads prove the drop.
  expect(result.outcome).toBe(EXPIRED);
  expect(result.elapsed).toBe(5_200);
  expect(requests).toEqual([{ host: PRIMARY_HOST, method: "getGenesisHash" }]);
});

// Review 4, item 3: an empty answer from a node that has not reached the deadline slot
// proves nothing, because that node has not seen the blocks where the transfer could land.
test.each([
  ["one slot behind", DEADLINE_SLOT - 1n, UNKNOWN],
  ["at the deadline slot", DEADLINE_SLOT, EXPIRED],
])("an empty answer from another RPC %s", async (_label, witnessSlot, outcome) => {
  stubHosts(({ host }) => (host === WITNESS_HOST ? emptyAt(witnessSlot) : rateLimited()));

  const result = await confirmQuietly(expiredTransfer({ endpoints: [PRIMARY, WITNESS] }));

  expect(result.outcome).toBe(outcome);
  if (outcome === UNKNOWN) {
    expect(result.warnings).toContain(
      `⚠️ Every other RPC answered for ${signature} before the deadline slot ${DEADLINE_SLOT}`,
    );
  } else {
    expect(result.elapsed).toBe(5_200);
  }
});

test.each([
  ["one slot behind", DEADLINE_SLOT - 1n, UNKNOWN],
  ["at the deadline slot", DEADLINE_SLOT, EXPIRED],
])("an empty answer from this bot's RPC %s", async (_label, ownSlot, outcome) => {
  stubHosts(() => rpcResult("local-genesis"));

  const result = await confirmQuietly(expiredTransfer({ endpoints: [PRIMARY], ownSlot }));

  expect(result.outcome).toBe(outcome);
  if (outcome === UNKNOWN) {
    expect(result.warnings).toContain(
      `⚠️ This bot's RPC answered for ${signature} at slot ${ownSlot}, before the deadline slot ${DEADLINE_SLOT}`,
    );
  }
});

test("a status reply without a slot is not an empty answer", async () => {
  stubHosts(({ host }) =>
    host === WITNESS_HOST ? rpcResult({ context: {}, value: [null] }) : rateLimited(),
  );

  const result = await confirmQuietly(expiredTransfer({ endpoints: [PRIMARY, WITNESS] }));

  expect(result.outcome).toBe(UNKNOWN);
});

test("one fresh empty answer is enough when another RPC is behind", async () => {
  stubHosts(({ host }) => {
    if (host === WITNESS_HOST) return emptyAt(DEADLINE_SLOT - 1n);
    return host === WITNESS_B_HOST ? emptyAt(DEADLINE_SLOT) : rateLimited();
  });

  const result = await confirmQuietly(
    expiredTransfer({ endpoints: [PRIMARY, WITNESS, WITNESS_B] }),
  );

  expect(result.outcome).toBe(EXPIRED);
  expect(result.elapsed).toBe(5_200);
});

// A slot that is not a whole number, or not a number, is no slot. The RPC never sends one, so
// the bot must not trust it. A fractional slot must not throw out of the proof either.
test.each([
  ["text", String(FRESH_SLOT)],
  ["a fraction", Number(FRESH_SLOT) + 0.5],
])("an own answer with %s as its slot is not an empty answer", async (_label, ownSlot) => {
  stubHosts(() => rpcResult("local-genesis"));

  const result = await confirmQuietly(expiredTransfer({ endpoints: [PRIMARY], ownSlot }));

  expect(result.outcome).toBe(UNKNOWN);
  expect(result.warnings).toContain(
    `⚠️ This bot's RPC answered for ${signature} at slot unknown, before the deadline slot ${DEADLINE_SLOT}`,
  );
});

test("an own answer with a bigint slot counts", async () => {
  stubHosts(() => rpcResult("local-genesis"));

  const result = await confirmQuietly(
    expiredTransfer({ endpoints: [PRIMARY], ownSlot: DEADLINE_SLOT }),
  );

  expect(result.outcome).toBe(EXPIRED);
});

// Review 4, item 4: an unproven drop waits DROPPED_PROOF_READ_SPACING_MS before the next
// proof, so a stuck transfer does not read every other RPC each second.
test("a transfer that another RPC holds unconfirmed is read at most once per 2 s", async () => {
  const requests = stubHosts(() =>
    rpcResult({
      context: { slot: Number(FRESH_SLOT) },
      value: [{ slot: 1, confirmations: 0, err: null, confirmationStatus: "processed" }],
    }),
  );

  const result = await confirmQuietly(expiredTransfer({ endpoints: [PRIMARY, WITNESS] }));

  expect(result.outcome).toBe(UNKNOWN);
  // Block height checks run every 1.2 s. After each unproven proof, the next one waits 2 s, so
  // proofs run at 1.2 s, 3.6 s, 6.0 s and so on, plus one at the final check: 20, not 38.
  expect(statusReads(requests, WITNESS_HOST)).toBe(20);
});

// Each kind of unproven drop waits 2 s before the next proof, not only an unconfirmed status.
test.each([
  ["this bot's RPC is behind", DEADLINE_SLOT - 1n, FRESH_SLOT],
  ["every other RPC is behind", FRESH_SLOT, DEADLINE_SLOT - 1n],
])("a stale proof because %s waits 2 s", async (_label, ownSlot, witnessSlot) => {
  const requests = stubHosts(({ host }) =>
    host === WITNESS_HOST ? emptyAt(witnessSlot) : rateLimited(),
  );

  const result = await confirmQuietly(expiredTransfer({ endpoints: [PRIMARY, WITNESS], ownSlot }));

  expect(result.outcome).toBe(UNKNOWN);
  expect(statusReads(requests, WITNESS_HOST)).toBe(20);
});

// The next proof runs at the first block height check at or past the wait, not after it.
test("the next proof runs when the 2 s wait has just passed", async () => {
  const requests = stubHosts(({ host }) =>
    host === WITNESS_HOST ? emptyAt(DEADLINE_SLOT - 1n) : rateLimited(),
  );
  const wallet = expiredTransfer({ endpoints: [PRIMARY, WITNESS] });
  // One poll and one block height check per second. A proof runs at 1 s, 3 s, ... 43 s and at
  // the final check: 23. A proof that waited past 2 s would run at 1 s, 4 s, ...: 16.
  Object.defineProperty(wallet, "signaturePollIntervalMs", { value: 1_000 });

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toBe(UNKNOWN);
  expect(statusReads(requests, WITNESS_HOST)).toBe(23);
});

test("a witness in a rate limit cooldown gets no request, and counts as no answer", async () => {
  const requests = stubHosts(() => rateLimited("60"));

  const result = await confirmQuietly(expiredTransfer({ endpoints: [PRIMARY, WITNESS] }));

  expect(result.outcome).toBe(UNKNOWN);
  expect(result.warnings).toContain(`⚠️ No other RPC answered the history search for ${signature}`);
  expect(statusReads(requests, WITNESS_HOST)).toBe(1);
});

test("a game creation does not read a cooling witness", async () => {
  const requests = stubHosts(() => emptyAt(FRESH_SLOT));
  noteRpcRateLimit(WITNESS, "60");
  const wallet = expiredTransfer({ endpoints: [PRIMARY, WITNESS] });
  wallet["pendingSignatures"].set(signature, {
    blockhash: "blockhash",
    lastValidBlockHeight: 1_000_000,
    recordedAt: Date.now(),
    gameCreation: true,
  });
  wallet["confirmationTimeoutMs"] = 0;

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toContain("Transaction confirmation timeout after 0ms");
  expect(requests).toEqual([]);
});
