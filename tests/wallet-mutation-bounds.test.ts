import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from "#solana";
import { WalletManager } from "../src/utils/wallet";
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

    await expect(
      withinTestDeadline(wallet.confirmTransaction(signature), "confirmed wallet status"),
    ).resolves.toBeUndefined();
    expect(reads).toBe(1);
    expect(timers.delays).toEqual([]);
  },
);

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
