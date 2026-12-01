import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from "#solana";
import { TransactionOutcomeUnknownError, WalletManager } from "../src/utils/wallet";
import { fake } from "./helpers/fakes";
import { stubInstantTimers, withinTestDeadline } from "./helpers/timers";
import { useWalletConfirmationClock } from "./helpers/wallet-confirmation-clock";

const mnemonic =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const signature = "bounded-wallet-test-signature";
let timers: ReturnType<typeof stubInstantTimers>;
beforeEach(() => {
  timers = stubInstantTimers();
});
afterEach(() => timers.restore());

const walletWith = (rpc: Partial<Connection>) =>
  WalletManager.createForTest(mnemonic, { connection: rpc as Connection });

test("serialized send stops after the three production attempts and keeps the latest error", async () => {
  const signer = await Keypair.generate();
  const message = new TransactionMessage({
    payerKey: signer.publicKey,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: [
      SystemProgram.transfer({
        fromPubkey: signer.publicKey,
        toPubkey: PublicKey.default,
        lamports: 1,
      }),
    ],
  }).compileToV0Message();
  const wire = Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
  let sends = 0;
  const wallet = walletWith({
    sendTransaction: async () => {
      sends++;
      if (sends > 3) return signature;
      throw new Error(`RPC send failed ${sends}`);
    },
    getSignatureStatus: async () => ({ context: { slot: 1n }, value: null }),
  });

  await expect(
    withinTestDeadline(wallet.signAndSendSerializedTransaction(wire, signer), "serialized send"),
  ).rejects.toThrow("Failed to send transaction: RPC send failed 3");
  expect(sends).toBe(3);
  expect(timers.delays).toEqual([1_000, 2_000]);
});

test("post-timeout status probing stops after three rate-limited reads", async () => {
  let reads = 0;
  const wallet = walletWith({
    getTransaction: async () => null,
    getSignatureStatus: async () => {
      reads++;
      if (reads > 3) return { context: { slot: 1n }, value: null };
      throw new Error("429 Too Many Requests");
    },
  });

  const result = withinTestDeadline(
    wallet["probeTransactionAfterTimeout"](signature),
    "status probe",
  );
  await expect(result).resolves.toBe("missing");
  expect(reads).toBe(3);
  expect(timers.delays).toEqual([250, 250]);
});

test.each(["confirmed", "finalized"] as const)(
  "finishes on the first %s status without polling again",
  async (confirmationStatus) => {
    let reads = 0;
    const wallet = walletWith({
      getSignatureStatuses: async () => {
        reads++;
        if (reads > 1) throw new Error("Unexpected second status lookup");
        return {
          context: { slot: 1n },
          value: [{ slot: 1n, confirmations: 2n, err: null, confirmationStatus }],
        };
      },
    });

    const clock = useWalletConfirmationClock(wallet);
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(
        withinTestDeadline(wallet.confirmTransaction(signature), "confirmed wallet status"),
      ).resolves.toBeUndefined();
      expect(reads).toBe(1);
      expect(clock.delays).toEqual([]);
      expect(timers.delays).toEqual([]);
      expect(log.mock.calls.at(-1)).toEqual([
        `✅ Transaction ${signature} confirmed in 0ms (1 polls, history=not-used, firstStatus=0ms, networkRetries=0)`,
      ]);
    } finally {
      log.mockRestore();
      clock.restore();
    }
  },
);

test("keeps the first status at zero milliseconds when a later poll confirms", async () => {
  const expectedStatuses = ["processed", "confirmed"] as const;
  let reads = 0;
  const wallet = walletWith({
    getSignatureStatuses: async () => {
      const confirmationStatus = expectedStatuses[reads++];
      if (!confirmationStatus) throw new Error("Unexpected third status lookup");
      return {
        context: { slot: 1n },
        value: [{ slot: 1n, confirmations: null, err: null, confirmationStatus }],
      };
    },
  });
  const clock = useWalletConfirmationClock(wallet);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await expect(
      withinTestDeadline(wallet.confirmTransaction(signature), "first observed status timestamp"),
    ).resolves.toBeUndefined();
    expect(reads).toBe(2);
    expect(clock.delays).toEqual([400]);
    expect(log.mock.calls.at(-1)).toEqual([
      `✅ Transaction ${signature} confirmed in 400ms (2 polls, history=not-used, firstStatus=0ms, networkRetries=0)`,
    ]);
  } finally {
    log.mockRestore();
    clock.restore();
  }
});

test.each(["finalized", null] as const)(
  "distinguishes the final status %p from an absent status throughout confirmation",
  async (finalStatus) => {
    const context = { slot: 1n };
    const historyLookups: Array<boolean | undefined> = [];
    const wallet = walletWith({
      getSignatureStatuses: async (_signatures, config) => {
        historyLookups.push(config?.searchTransactionHistory);
        if (historyLookups.length > 2) throw new Error("Unexpected third status lookup");
        const status =
          historyLookups.length === 2 && finalStatus
            ? { slot: 1n, confirmations: null, err: null, confirmationStatus: finalStatus }
            : null;
        return { context, value: [status] };
      },
      getTransaction: async () => null,
      getSignatureStatus: async () => ({ context, value: null }),
    });
    Object.defineProperty(wallet, "confirmationTimeoutMs", { value: 400 });
    const clock = useWalletConfirmationClock(wallet);
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = withinTestDeadline(
        wallet.confirmTransaction(signature),
        "final wallet status",
      );
      if (finalStatus) {
        await expect(result).resolves.toBeUndefined();
        expect(log.mock.calls.at(-1)).toEqual([
          `✅ Transaction ${signature} confirmed on final check (polls=1, history=not-used, firstStatus=400ms, networkRetries=0)`,
        ]);
      } else {
        await expect(result).rejects.toBeInstanceOf(TransactionOutcomeUnknownError);
        expect(error.mock.calls).toContainEqual([
          `⏰ Transaction confirmation timeout for ${signature} after 400ms (1 polls, history=not-used, firstStatus=none, networkRetries=0, postTimeoutProbe=missing)`,
        ]);
      }
      expect(historyLookups).toEqual([undefined, true]);
      expect(clock.delays).toEqual([400]);
    } finally {
      error.mockRestore();
      log.mockRestore();
      clock.restore();
    }
  },
);

test("missing status responses remain unknown until the history lookup confirms", async () => {
  const context = { slot: 1n };
  const responses = [
    undefined,
    { context },
    { context, value: [{ slot: 1n, confirmations: 0n, err: null, confirmationStatus: null }] },
    {
      context,
      value: [{ slot: 1n, confirmations: 1n, err: null, confirmationStatus: "confirmed" }],
    },
  ];
  const history: Array<boolean | undefined> = [];
  type ReadStatus = Connection["getSignatureStatuses"];
  const wallet = walletWith({
    getSignatureStatuses: async (_signatures, config) => {
      if (responses.length === 0) throw new Error("Unexpected fifth status lookup");
      history.push(config?.searchTransactionHistory);
      // Include the incomplete values that a broken provider adapter can return.
      return responses.shift() as Awaited<ReturnType<ReadStatus>>;
    },
  });
  Object.defineProperty(wallet, "signaturePollIntervalMs", { value: 4_000 });
  const clock = useWalletConfirmationClock(wallet);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await expect(
      withinTestDeadline(wallet.confirmTransaction(signature), "wallet history confirmation"),
    ).resolves.toBeUndefined();
    expect(history).toEqual([undefined, undefined, true, true]);
    expect(clock.delays).toEqual([4_000, 4_000, 4_000]);
    expect(log.mock.calls).toContainEqual([
      `📊 Transaction ${signature} status update (poll 3, 8000ms): unknown (0 confirmations)`,
    ]);
    expect(log.mock.calls.at(-1)).toEqual([
      `✅ Transaction ${signature} confirmed in 12000ms (4 polls, history=enabled@8000ms, firstStatus=8000ms, networkRetries=0)`,
    ]);
  } finally {
    log.mockRestore();
    clock.restore();
  }
});

test("waits once before using a confirmed post-timeout history result", async () => {
  let reads = 0;
  let probes = 0;
  const wallet = walletWith({
    getSignatureStatuses: async () => {
      reads++;
      return { context: { slot: 1n }, value: [null] };
    },
    getTransaction: async () => {
      probes++;
      return null;
    },
    getSignatureStatus: async () => ({
      context: { slot: 1n },
      value: { slot: 1n, confirmations: 2n, err: null, confirmationStatus: "confirmed" },
    }),
  });
  Object.defineProperty(wallet, "confirmationTimeoutMs", { value: 0 });

  await expect(
    withinTestDeadline(wallet.confirmTransaction(signature), "post-timeout backoff"),
  ).resolves.toBeUndefined();
  expect(reads).toBe(1);
  expect(probes).toBe(1);
  expect(timers.delays).toEqual([2_000]);
});

test("reports bigint confirmation counts while polling and on the final status check", async () => {
  const pendingCounts = [0n, 2n, 3n];
  const wallet = walletWith({
    getSignatureStatuses: async () => {
      const confirmations = pendingCounts.shift();
      if (confirmations === undefined) throw new Error("Unexpected fourth status lookup");
      return {
        context: { slot: 1n },
        value: [{ slot: 1n, confirmations, err: null, confirmationStatus: "processed" }],
      };
    },
    getTransaction: async () => null,
    getSignatureStatus: async () => ({
      context: { slot: 1n },
      value: { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    }),
  });
  Object.defineProperty(wallet, "confirmationTimeoutMs", { value: 800 });
  const clock = useWalletConfirmationClock(wallet);
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(
      withinTestDeadline(wallet.confirmTransaction(signature), "polling confirmation diagnostics"),
    ).resolves.toBeUndefined();
    expect(pendingCounts).toEqual([]);
    expect(
      log.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("📊")),
    ).toEqual([
      `📊 Transaction ${signature} status update (poll 1, 0ms): processed (0 confirmations)`,
      `📊 Transaction ${signature} status update (poll 2, 400ms): processed (2 confirmations)`,
      `📊 Final status for ${signature}: processed (3 confirmations) (polls=2, history=not-used, firstStatus=0ms, networkRetries=0)`,
    ]);
  } finally {
    error.mockRestore();
    log.mockRestore();
    clock.restore();
  }
});

test("leaves the confirmation count out of the log when the status has none", async () => {
  const statuses = [
    { slot: 1n, err: null, confirmationStatus: "processed" },
    { slot: 1n, confirmations: 3n, err: null, confirmationStatus: "confirmed" },
  ];
  let reads = 0;
  const wallet = walletWith({
    getSignatureStatuses: async () => {
      const status = statuses[reads++];
      if (!status) throw new Error("Unexpected third status lookup");
      return fake<Awaited<ReturnType<Connection["getSignatureStatuses"]>>>({
        context: { slot: 1n },
        value: [status],
      });
    },
  });
  const clock = useWalletConfirmationClock(wallet);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await expect(
      withinTestDeadline(wallet.confirmTransaction(signature), "status without confirmations"),
    ).resolves.toBeUndefined();
    expect(log.mock.calls.filter(([line]) => String(line).includes("status update"))).toEqual([
      [`📊 Transaction ${signature} status update (poll 1, 0ms): processed`],
      [`📊 Transaction ${signature} status update (poll 2, 400ms): confirmed (3 confirmations)`],
    ]);
  } finally {
    log.mockRestore();
    clock.restore();
  }
});

test("a status lookup that rejects without an error object ends as an unknown outcome", async () => {
  const wallet = walletWith({
    getSignatureStatuses: async () => {
      throw null;
    },
  });
  const clock = useWalletConfirmationClock(wallet);
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const failure = await withinTestDeadline(
      wallet.confirmTransaction(signature),
      "null status error",
    ).catch((thrown: unknown) => thrown);
    expect(failure).toBeInstanceOf(TransactionOutcomeUnknownError);
    expect(failure).toMatchObject({ message: "null", cause: null, signature });
  } finally {
    error.mockRestore();
    clock.restore();
  }
});

test.each([4_321, 4_321n])("uses the RPC fee estimate %p", async (fee) => {
  const payer = await Keypair.generate();
  const wallet = walletWith({
    getLatestBlockhash: async () =>
      fake<Awaited<ReturnType<Connection["getLatestBlockhash"]>>>({
        blockhash: PublicKey.default.toBase58(),
        lastValidBlockHeight: 100n,
      }),
    getFeeForMessage: async () =>
      fake<Awaited<ReturnType<Connection["getFeeForMessage"]>>>({
        context: { slot: 1n },
        value: fee,
      }),
  });
  const instruction = SystemProgram.transfer({
    fromPubkey: payer.publicKey,
    toPubkey: PublicKey.default,
    lamports: 1,
  });

  expect(await wallet["estimateFee"](payer.publicKey, [instruction])).toBe(4_321);
});
