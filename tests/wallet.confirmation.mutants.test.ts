import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Connection } from "#solana";
import { TransactionOutcomeUnknownError, WalletManager } from "../src/utils/wallet";
import type { RpcEndpointManager } from "../src/utils/rpc-endpoints";
import { fake, type FakeMembers } from "./helpers/fakes";
import { stubInstantTimers, withinTestDeadline } from "./helpers/timers";
import { useWalletConfirmationClock } from "./helpers/wallet-confirmation-clock";
import { epochAt, FRESH_SLOT } from "./helpers/chain";

const mnemonic =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const signature = "confirmation-mutants-signature";
const context = { slot: FRESH_SLOT };
type StatusResponse = Awaited<ReturnType<Connection["getSignatureStatuses"]>>;
type SignatureStatus = NonNullable<StatusResponse["value"][number]>;

let timers: ReturnType<typeof stubInstantTimers>;
let originalFetch: typeof fetch;
beforeEach(() => {
  timers = stubInstantTimers();
  originalFetch = globalThis.fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  timers.restore();
});

const walletWith = (rpc: Partial<Connection>) =>
  WalletManager.createForTest(mnemonic, { connection: rpc as Connection });

const status = (members: FakeMembers<SignatureStatus>): SignatureStatus =>
  fake<SignatureStatus>({ slot: 1n, confirmations: null, err: null, ...members });

const statusesOf = (value: SignatureStatus | null): StatusResponse => ({ context, value: [value] });

/** A JSON-RPC status result, which carries plain numbers instead of bigints. */
const witnessStatus = (confirmationStatus: string) => ({
  context: { slot: Number(FRESH_SLOT) },
  value: [{ slot: 1, confirmations: null, err: null, confirmationStatus }],
});

/** No transaction is found after the timeout, so the outcome stays unknown. */
const missingAfterTimeout: Partial<Connection> = {
  getTransaction: async () => null,
  getSignatureStatus: async () => ({ context, value: null }),
};

type RecordedRequest = { url: string; method: string; params: unknown };

/** Answers every recovery RPC request with `result` and records it. */
function stubRecoveryFetch(result: (request: RecordedRequest) => unknown) {
  const requests: RecordedRequest[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown };
      const request = { url: String(input), method: body.method, params: body.params };
      requests.push(request);
      return Response.json({ jsonrpc: "2.0", id: 1, result: result(request) });
    },
    { preconnect: originalFetch.preconnect },
  );
  return requests;
}

/** A tracked game creation with a primary and an independent witness RPC. */
function gameCreationWallet(rpc: Partial<Connection>) {
  const wallet = walletWith({ rpcEndpoint: "http://primary-confirm.test", ...rpc });
  wallet["rpcEndpointManager"] = fake<RpcEndpointManager>({
    getAllEndpoints: () => ["http://primary-confirm.test", "http://witness-confirm.test"],
  });
  wallet["pendingSignatures"].set(signature, {
    blockhash: "blockhash",
    lastValidBlockHeight: 100,
    recordedAt: Date.now(),
    gameCreation: true,
  });
  wallet["confirmationTimeoutMs"] = 0;
  return wallet;
}

test("a game creation keeps a failed primary status when another RPC reports it confirmed", async () => {
  const requests = stubRecoveryFetch(() => witnessStatus("confirmed"));
  const err = { InstructionError: [0, "Custom"] };
  const wallet = gameCreationWallet({
    getSignatureStatuses: async () => statusesOf(status({ confirmationStatus: "confirmed", err })),
  });
  const clock = useWalletConfirmationClock(wallet);
  const error = spyOn(console, "error").mockImplementation(() => {});
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await expect(
      withinTestDeadline(wallet.confirmTransaction(signature), "failed game creation"),
    ).rejects.toThrow(`Transaction failed: ${JSON.stringify(err)}`);
    expect(requests).toEqual([]);
    expect(error.mock.calls).toContainEqual([`❌ Transaction ${signature} failed:`, err]);
  } finally {
    log.mockRestore();
    error.mockRestore();
    clock.restore();
  }
});

test("a game creation confirms from another RPC's history when the primary has no status", async () => {
  const requests = stubRecoveryFetch(() => witnessStatus("confirmed"));
  const wallet = gameCreationWallet({
    ...missingAfterTimeout,
    getSignatureStatuses: async () => statusesOf(null),
    getEpochInfo: async () => epochAt(100n),
  });
  const clock = useWalletConfirmationClock(wallet);
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(
      withinTestDeadline(wallet.confirmTransaction(signature), "witness confirmation"),
    ).resolves.toBeUndefined();
    expect(requests).toEqual([
      {
        url: "http://witness-confirm.test",
        method: "getSignatureStatuses",
        params: [[signature], { searchTransactionHistory: true }],
      },
    ]);
    expect(log.mock.calls.at(-1)).toEqual([
      `✅ Transaction ${signature} confirmed on final check (polls=0, history=not-used, firstStatus=0ms, networkRetries=0)`,
    ]);
  } finally {
    error.mockRestore();
    log.mockRestore();
    clock.restore();
  }
});

test("a processed status from another RPC blocks the proof that the transaction was dropped", async () => {
  const requests = stubRecoveryFetch(() => witnessStatus("processed"));
  const wallet = gameCreationWallet({
    ...missingAfterTimeout,
    getSignatureStatuses: async () => statusesOf(null),
    getEpochInfo: async () => epochAt(103n),
  });
  const clock = useWalletConfirmationClock(wallet);
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    // The witness has it, so it may still confirm: the outcome is unknown, and nothing is resent.
    await expect(
      withinTestDeadline(wallet.confirmTransaction(signature), "processed witness status"),
    ).rejects.toBeInstanceOf(TransactionOutcomeUnknownError);
    expect(warn.mock.calls).toContainEqual([
      `⚠️ Another RPC has ${signature}, but it is not confirmed yet`,
    ]);
    // The final read's fallback, then the first read of the proof, which stops it.
    expect(requests).toHaveLength(2);
    // A status from another RPC that is not confirmed is not a seen status for this RPC.
    expect(error.mock.calls.map((call) => call[0])).toContainEqual(
      expect.stringContaining("history=not-used, firstStatus=none,"),
    );
  } finally {
    error.mockRestore();
    warn.mockRestore();
    log.mockRestore();
    clock.restore();
  }
});

test("a null single-status response counts as no status, not as a lookup failure", async () => {
  // The web3 types do not allow a null response, but a broken provider adapter can return one.
  const wallet = WalletManager.createForTest(mnemonic, {
    connection: fake<Connection>({
      getTransaction: async () => null,
      getSignatureStatus: async () => null,
    }),
  });
  wallet["confirmationTimeoutMs"] = 0;
  const clock = useWalletConfirmationClock(wallet);
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const failure = await withinTestDeadline(
      wallet.confirmTransaction(signature),
      "null single status",
    ).catch((thrown: unknown) => thrown);
    expect(failure).toBeInstanceOf(TransactionOutcomeUnknownError);
    // A failed lookup also ends as an unknown outcome, so the timeout text tells the two apart.
    expect(failure).toMatchObject({
      message: `Transaction confirmation timeout after 0ms. Transaction may still succeed - check signature ${signature}`,
    });
  } finally {
    error.mockRestore();
    log.mockRestore();
    clock.restore();
  }
});

test("checks the block height exactly one check interval after the start", async () => {
  const statusReads: unknown[] = [];
  let heightReads = 0;
  const wallet = walletWith({
    getSignatureStatuses: async (_signatures: string[], options?: unknown) => {
      statusReads.push(options);
      return statusesOf(null);
    },
    getEpochInfo: async () => {
      heightReads++;
      return epochAt(103n);
    },
  });
  wallet["signaturePollIntervalMs"] = 1_000;
  wallet["pendingSignatures"].set(signature, {
    blockhash: "blockhash",
    lastValidBlockHeight: 100,
    recordedAt: Date.now(),
  });
  const clock = useWalletConfirmationClock(wallet);
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  const expired = `Transaction ${signature} expired before confirmation (last valid block height 100, current 103)`;
  try {
    await expect(
      withinTestDeadline(wallet.confirmTransaction(signature), "block height interval"),
    ).rejects.toThrow(expired);
    // Two recent-cache polls, then three history reads, 2 s apart, before the expiry.
    expect(statusReads).toEqual([
      undefined,
      undefined,
      ...Array.from({ length: 3 }, () => ({ searchTransactionHistory: true })),
    ]);
    expect(heightReads).toBe(1);
    expect(clock.delays).toEqual([1_000, 2_000, 2_000]);
    expect(log.mock.calls[0]).toEqual([
      `🔍 Confirming transaction ${signature} (timeout: 45000ms, poll interval: 1000ms)`,
    ]);
    expect(error.mock.calls).toContainEqual([`⛔ ${expired}`]);
    expect(wallet["pendingSignatures"].has(signature)).toBe(false);
  } finally {
    error.mockRestore();
    log.mockRestore();
    clock.restore();
  }
});

test("logs a failed status before rejecting it", async () => {
  // The Kit-backed RPC client returns the instruction index as a BigInt, as on a real validator.
  const err = { InstructionError: [1n, "InvalidArgument"] };
  const wallet = walletWith({
    getSignatureStatuses: async () => statusesOf(status({ confirmationStatus: "processed", err })),
  });
  const clock = useWalletConfirmationClock(wallet);
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(
      withinTestDeadline(wallet.confirmTransaction(signature), "failed status"),
    ).rejects.toThrow('Transaction failed: {"InstructionError":[1,"InvalidArgument"]}');
    expect(error.mock.calls).toEqual([[`❌ Transaction ${signature} failed:`, err]]);
  } finally {
    error.mockRestore();
    log.mockRestore();
    clock.restore();
  }
});

test("reports a missing status once and skips the probe backoff when it is zero", async () => {
  let statusReads = 0;
  const wallet = walletWith({
    ...missingAfterTimeout,
    getSignatureStatuses: async () => {
      statusReads++;
      return statusesOf(null);
    },
  });
  wallet["confirmationTimeoutMs"] = 1_200;
  wallet["signaturePollIntervalMs"] = 100;
  wallet["postTimeoutProbeBackoffMs"] = 0;
  const clock = useWalletConfirmationClock(wallet);
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(
      withinTestDeadline(wallet.confirmTransaction(signature), "missing status polling"),
    ).rejects.toBeInstanceOf(TransactionOutcomeUnknownError);
    // Twelve polls and the final check.
    expect(statusReads).toBe(13);
    expect(
      log.mock.calls.filter(([line]) => String(line).includes("returned no status result")),
    ).toEqual([[`⚠️ Transaction ${signature} returned no status result (poll 5, 400ms)`]]);
    expect(log.mock.calls).toContainEqual([
      `🔄 Performing final status check for ${signature} after 12 polls`,
    ]);
    expect(timers.delays).toEqual([]);
  } finally {
    error.mockRestore();
    log.mockRestore();
    clock.restore();
  }
});

test.each([
  [
    "processed",
    "rejects",
    `📊 Final status for ${signature}: processed (polls=3, history=enabled@8000ms, firstStatus=12000ms, networkRetries=0)`,
  ],
  [
    "confirmed",
    "resolves",
    `✅ Transaction ${signature} confirmed on final check (polls=3, history=enabled@8000ms, firstStatus=12000ms, networkRetries=0)`,
  ],
] as const)(
  "reports a final %s status after the history lookup started",
  async (confirmationStatus, outcome, finalLine) => {
    const responses = [null, null, null, status({ confirmationStatus })];
    const wallet = walletWith({
      ...missingAfterTimeout,
      getSignatureStatuses: async () => {
        const next = responses.shift();
        if (next === undefined) throw new Error("Unexpected fifth status lookup");
        return statusesOf(next);
      },
    });
    wallet["confirmationTimeoutMs"] = 8_400;
    wallet["signaturePollIntervalMs"] = 4_000;
    const clock = useWalletConfirmationClock(wallet);
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = withinTestDeadline(wallet.confirmTransaction(signature), "final status");
      if (outcome === "resolves") {
        await expect(result).resolves.toBeUndefined();
        expect(log.mock.calls.at(-1)).toEqual([finalLine]);
      } else {
        await expect(result).rejects.toBeInstanceOf(TransactionOutcomeUnknownError);
        expect(log.mock.calls).toContainEqual([finalLine]);
        expect(error.mock.calls).toContainEqual([
          `⏰ Transaction confirmation timeout for ${signature} after 8400ms (3 polls, history=enabled@8000ms, firstStatus=12000ms, networkRetries=0, postTimeoutProbe=missing)`,
        ]);
      }
      expect(responses).toEqual([]);
    } finally {
      error.mockRestore();
      log.mockRestore();
      clock.restore();
    }
  },
);

test("logs a final status without a label or a confirmation count as unknown", async () => {
  const wallet = walletWith({
    ...missingAfterTimeout,
    getSignatureStatuses: async () => statusesOf(status({ confirmationStatus: undefined })),
  });
  wallet["confirmationTimeoutMs"] = 0;
  const clock = useWalletConfirmationClock(wallet);
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(
      withinTestDeadline(wallet.confirmTransaction(signature), "unknown final status"),
    ).rejects.toBeInstanceOf(TransactionOutcomeUnknownError);
    expect(log.mock.calls).toContainEqual([
      `📊 Final status for ${signature}: unknown (polls=0, history=not-used, firstStatus=0ms, networkRetries=0)`,
    ]);
  } finally {
    error.mockRestore();
    log.mockRestore();
    clock.restore();
  }
});

// A landed transaction leaves the recent status cache after about 150 blocks. Past
// its blockhash deadline, only a history search tells it apart from a dropped one.
// A status that search finds must count as seen: a later empty read (a load-balanced
// RPC node without the transaction) must never turn it into "expired" and a resend.
const historySearch = { searchTransactionHistory: true };

/** Recent-cache reads are empty. History reads give `history` in order, then its last entry. */
function landedPastDeadline(history: Array<SignatureStatus | null>, rpc: Partial<Connection> = {}) {
  const lookups: unknown[] = [];
  let historyReads = 0;
  const wallet = walletWith({
    ...missingAfterTimeout,
    getSignatureStatuses: async (_signatures, options) => {
      lookups.push(options);
      if (options === undefined) return statusesOf(null);
      const answer = history[Math.min(historyReads, history.length - 1)] ?? null;
      historyReads += 1;
      return statusesOf(answer);
    },
    getEpochInfo: async () => epochAt(1_013n),
    ...rpc,
  });
  wallet["pendingSignatures"].set(signature, {
    blockhash: "blockhash",
    lastValidBlockHeight: 321,
    recordedAt: Date.now(),
  });
  return { wallet, lookups };
}

async function confirmQuietly(wallet: WalletManager) {
  const clock = useWalletConfirmationClock(wallet);
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const outcome = await withinTestDeadline(wallet.confirmTransaction(signature), "expiry").then(
      () => "confirmed",
      (thrown: unknown) => (thrown instanceof Error ? thrown.message : String(thrown)),
    );
    return {
      outcome,
      elapsed: clock.elapsed(),
      logs: log.mock.calls.map((call) => call[0]),
      warnings: warn.mock.calls.map((call) => call[0]),
      errors: error.mock.calls.map((call) => call[0]),
    };
  } finally {
    error.mockRestore();
    warn.mockRestore();
    log.mockRestore();
    clock.restore();
  }
}

test("a landed transaction that the expiry search finds confirms at once", async () => {
  const { wallet, lookups } = landedPastDeadline([status({ confirmationStatus: "finalized" })]);

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toBe("confirmed");
  // Four empty recent-cache polls, then the block height check at 1.2 s searches history.
  expect(lookups).toEqual([undefined, undefined, undefined, undefined, historySearch]);
  expect(result.logs.at(-1)).toBe(
    `✅ Transaction ${signature} confirmed in 1200ms (4 polls, history=enabled@1200ms, firstStatus=1200ms, networkRetries=0)`,
  );
});

test("a processed status from the expiry search rules out expiry while later reads are empty", async () => {
  const processed = status({ confirmationStatus: "processed" });
  const confirmed = status({ confirmationStatus: "confirmed" });
  // Five empty history reads (2 s) between the search and the confirmation.
  const { wallet } = landedPastDeadline([processed, null, null, null, null, null, confirmed]);

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toBe("confirmed");
  expect(result.errors).toEqual([]);
  expect(result.elapsed).toBe(3_600);
});

test("a failed status from the expiry search fails the transaction instead of expiring it", async () => {
  const failed = status({
    confirmationStatus: "confirmed",
    err: { InstructionError: [0n, "Custom"] },
  });
  const { wallet, lookups } = landedPastDeadline([failed]);

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toBe('Transaction failed: {"InstructionError":[0,"Custom"]}');
  expect(lookups).toEqual([undefined, undefined, undefined, undefined, historySearch]);
});

test("a failed expiry search warns and searches again at the next block height check", async () => {
  const finalized = status({ confirmationStatus: "finalized" });
  let searches = 0;
  const { wallet } = landedPastDeadline([finalized], {
    getSignatureStatuses: async (_signatures, options) => {
      if (options === undefined) return statusesOf(null);
      searches += 1;
      if (searches === 1) throw new Error("429 Too Many Requests");
      return statusesOf(finalized);
    },
  });

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toBe("confirmed");
  expect(result.warnings).toEqual([
    `⚠️ History search failed for ${signature}: 429 Too Many Requests`,
  ]);
  // The first search at 1.2 s fails. The next proof waits 2 s, so the check at 2.4 s skips it
  // and the check at 3.6 s finds the transaction.
  expect(result.elapsed).toBe(3_600);
});

test("a game creation that another RPC's history finds confirms even if that RPC then answers without it", async () => {
  let witnessReads = 0;
  const requests = stubRecoveryFetch(() =>
    // The witness finds it once, then only reports "processed", which the fallback ignores.
    witnessStatus(++witnessReads === 1 ? "confirmed" : "processed"),
  );
  const wallet = gameCreationWallet({
    ...missingAfterTimeout,
    getSignatureStatuses: async () => statusesOf(null),
    getEpochInfo: async () => epochAt(1_013n),
  });
  wallet["confirmationTimeoutMs"] = 45_000;

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toBe("confirmed");
  expect(requests).toHaveLength(1);
});

test("the expiry search does not claim history without getSignatureStatuses", async () => {
  let reads = 0;
  const wallet = walletWith({
    // Four empty polls; the fifth read is the expiry check's search.
    getSignatureStatus: async () => ({
      context,
      value: ++reads < 5 ? null : status({ confirmationStatus: "confirmed" }),
    }),
    getEpochInfo: async () => epochAt(1_013n),
  });
  wallet["pendingSignatures"].set(signature, {
    blockhash: "blockhash",
    lastValidBlockHeight: 321,
    recordedAt: Date.now(),
  });

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toBe("confirmed");
  expect(result.logs.at(-1)).toBe(
    `✅ Transaction ${signature} confirmed in 1200ms (4 polls, history=not-used, firstStatus=1200ms, networkRetries=0)`,
  );
});

// Review 3: one empty history read can come from a node that is behind or does not have
// the transaction. A resend after the deadline pays twice if the old transaction landed.
test("one empty history read before 8 s does not call a landed transaction expired", async () => {
  const finalized = status({ confirmationStatus: "finalized" });
  const { wallet, lookups } = landedPastDeadline([null, finalized]);

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toBe("confirmed");
  // The first read at 1.2 s is empty. The second, 2 s later, finds it.
  expect(lookups).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    historySearch,
    historySearch,
  ]);
  expect(result.elapsed).toBe(3_200);
  expect(result.errors).toEqual([]);
});

test("after 8 s, the poll's own empty history read does not call a landed transaction expired", async () => {
  const finalized = status({ confirmationStatus: "finalized" });
  let heightReads = 0;
  // The poll reads history from 8 s. The deadline passes at the eighth height check (9.6 s),
  // whose poll read is the fifth empty one. The next read is empty too, the one after finds it.
  const { wallet } = landedPastDeadline([null, null, null, null, null, null, finalized], {
    getEpochInfo: async () => epochAt(++heightReads < 8 ? 300n : 1_013n),
  });

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toBe("confirmed");
  expect(heightReads).toBe(8);
  expect(result.elapsed).toBe(11_600);
});

test("a dropped transaction is called expired after three empty history reads 2 s apart", async () => {
  const { wallet, lookups } = landedPastDeadline([null]);

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toBe(
    `Transaction ${signature} expired before confirmation (last valid block height 321, current 1013)`,
  );
  expect(lookups).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    historySearch,
    historySearch,
    historySearch,
  ]);
  // 4 s later than one read at the first block height check (1.2 s).
  expect(result.elapsed).toBe(5_200);
});

test("a failed read in the proof starts the proof again at the next block height check", async () => {
  let historyReads = 0;
  let heightReads = 0;
  const { wallet } = landedPastDeadline([null], {
    getSignatureStatuses: async (_signatures, options) => {
      if (options !== undefined && ++historyReads === 2) throw new Error("429 Too Many Requests");
      return statusesOf(null);
    },
    getEpochInfo: async () => {
      heightReads += 1;
      return epochAt(1_013n);
    },
  });

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toContain("expired before confirmation");
  expect(result.warnings).toEqual([
    `⚠️ History search failed for ${signature}: 429 Too Many Requests`,
  ]);
  // Empty at 1.2 s and failed at 3.2 s. The next proof waits 2 s, then reads empty at 6.0 s,
  // 8.0 s and 10.0 s.
  expect(historyReads).toBe(5);
  // A passed deadline stays passed, so the block height is read once.
  expect(heightReads).toBe(1);
  expect(result.elapsed).toBe(10_000);
});

/** A tracked transfer, not a game creation, with a primary and a second RPC. */
function transferWithWitness(rpc: Partial<Connection>) {
  const wallet = gameCreationWallet(rpc);
  wallet["pendingSignatures"].set(signature, {
    blockhash: "blockhash",
    lastValidBlockHeight: 100,
    recordedAt: Date.now(),
  });
  return wallet;
}

const emptyPrimary: Partial<Connection> = {
  ...missingAfterTimeout,
  getSignatureStatuses: async () => statusesOf(null),
  getEpochInfo: async () => epochAt(103n),
};

test("another RPC's history confirms any transaction past its deadline", async () => {
  const requests = stubRecoveryFetch(() => witnessStatus("finalized"));
  const wallet = transferWithWitness(emptyPrimary);

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toBe("confirmed");
  expect(requests).toEqual([
    {
      url: "http://witness-confirm.test",
      method: "getSignatureStatuses",
      params: [[signature], { searchTransactionHistory: true }],
    },
  ]);
});

test("empty answers from this RPC and another RPC prove the transaction was dropped", async () => {
  const requests = stubRecoveryFetch(() => ({
    context: { slot: Number(FRESH_SLOT) },
    value: [null],
  }));
  const wallet = transferWithWitness(emptyPrimary);

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toBe(
    `Transaction ${signature} expired before confirmation (last valid block height 100, current 103)`,
  );
  expect(requests).toHaveLength(3);
  expect(result.elapsed).toBe(4_000);
});

test("when no other RPC answers, the drop is not proven and nothing is resent", async () => {
  let requests = 0;
  globalThis.fetch = Object.assign(
    async () => {
      requests += 1;
      throw new TypeError("fetch failed");
    },
    { preconnect: originalFetch.preconnect },
  );
  const wallet = transferWithWitness(emptyPrimary);

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toBe(
    `Transaction confirmation timeout after 0ms. Transaction may still succeed - check signature ${signature}`,
  );
  expect(result.warnings).toContain(`⚠️ No other RPC answered the history search for ${signature}`);
  expect(requests).toBe(1);
  // An unproven drop is not a seen status, so the timeout log reports none.
  expect(result.errors).toContainEqual(
    expect.stringContaining("(0 polls, history=not-used, firstStatus=none,"),
  );
});

test("an RPC that rejects every history search ends as an unknown outcome, not a hard error", async () => {
  const unavailable = "Transaction history is not available from this node";
  const wallet = walletWith({
    ...missingAfterTimeout,
    getSignatureStatuses: async (_signatures, options) => {
      if (options !== undefined) throw new Error(unavailable);
      return statusesOf(null);
    },
    getEpochInfo: async () => epochAt(1_013n),
  });
  wallet["pendingSignatures"].set(signature, {
    blockhash: "blockhash",
    lastValidBlockHeight: 321,
    recordedAt: Date.now(),
  });
  wallet["confirmationTimeoutMs"] = 30_000;
  const clock = useWalletConfirmationClock(wallet);
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const failure = await withinTestDeadline(
      wallet.confirmTransaction(signature),
      "history rejected",
    ).catch((thrown: unknown) => thrown);
    // The proof fails at every block height check, and the poll's own read fails at 8 s.
    expect(failure).toBeInstanceOf(TransactionOutcomeUnknownError);
    expect(failure).toMatchObject({ message: unavailable, signature });
    expect(clock.elapsed()).toBe(8_000);
  } finally {
    error.mockRestore();
    warn.mockRestore();
    log.mockRestore();
    clock.restore();
  }
});

test("a reply from another RPC without a status list does not count as an empty answer", async () => {
  stubRecoveryFetch(() => null);
  const wallet = transferWithWitness(emptyPrimary);

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toBe(
    `Transaction confirmation timeout after 0ms. Transaction may still succeed - check signature ${signature}`,
  );
  expect(result.warnings).toContain(`⚠️ No other RPC answered the history search for ${signature}`);
});

test("a failed lookup of the other RPCs leaves the drop unproven", async () => {
  const wallet = transferWithWitness(emptyPrimary);
  wallet["rpcEndpointManager"] = fake<RpcEndpointManager>({
    getAllEndpoints: () => ["not a url"],
  });

  const result = await confirmQuietly(wallet);

  expect(result.outcome).toContain("Transaction may still succeed");
  expect(result.warnings).toEqual([`⚠️ History search failed for ${signature}: Invalid URL`]);
});
