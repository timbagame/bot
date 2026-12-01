import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import bs58 from "bs58";
import {
  Connection,
  Keypair,
  PublicKey,
  type SendOptions,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from "#solana";
import { TransactionOutcomeUnknownError, WalletManager } from "../src/utils/wallet";
import { fake, type FakeMembers } from "./helpers/fakes";
import { stubInstantTimers, withinTestDeadline } from "./helpers/timers";

const mnemonic =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const context = { slot: 1n };
const BLOCKHASH = PublicKey.default.toBase58();

let timers: ReturnType<typeof stubInstantTimers>;
beforeEach(() => {
  timers = stubInstantTimers();
});
afterEach(() => timers.restore());

const walletWith = (rpc: Partial<Connection>) =>
  WalletManager.createForTest(mnemonic, { connection: rpc as Connection });
/** For RPC answers that the web3 types do not allow, like a null fee response. */
const walletWithFake = (rpc: FakeMembers<Connection>) =>
  WalletManager.createForTest(mnemonic, { connection: fake<Connection>(rpc) });

const latestBlockhash: Connection["getLatestBlockhash"] = async () =>
  fake<Awaited<ReturnType<Connection["getLatestBlockhash"]>>>({
    blockhash: BLOCKHASH,
    lastValidBlockHeight: 100,
  });
const noStatus: Connection["getSignatureStatus"] = async () => ({ context, value: null });

const transfer = (from: PublicKey) =>
  SystemProgram.transfer({ fromPubkey: from, toPubkey: PublicKey.default, lamports: 1 });

const unsignedTransaction = (payer: PublicKey) =>
  new VersionedTransaction(
    new TransactionMessage({
      payerKey: payer,
      recentBlockhash: BLOCKHASH,
      instructions: [transfer(payer)],
    }).compileToV0Message(),
  );

type Sent = { tx: VersionedTransaction; options: SendOptions | undefined };

/** Records each send; `answer` returns a signature or throws. */
function recordSends(answer: (sent: Sent) => string) {
  const sends: Sent[] = [];
  const sendTransaction = async (tx: VersionedTransaction, options?: SendOptions) => {
    const sent = { tx, options };
    sends.push(sent);
    return answer(sent);
  };
  return { sends, sendTransaction: sendTransaction as Connection["sendTransaction"] };
}

async function sendWithFailure(failure: unknown) {
  const signer = await Keypair.generate();
  const { sends, sendTransaction } = recordSends(() => {
    throw failure;
  });
  const wallet = walletWith({
    getLatestBlockhash: latestBlockhash,
    getSignatureStatus: noStatus,
    sendTransaction,
  });
  const caught = await withinTestDeadline(
    wallet.sendTransaction([transfer(signer.publicKey)], [signer]).then(
      () => undefined,
      (error: unknown) => error,
    ),
    "failed send",
  );
  return { caught, sends };
}

test("sendTransaction sends with preflight, records the signature and prunes old ones", async () => {
  const signer = await Keypair.generate();
  const { sends, sendTransaction } = recordSends(() => "sent-signature");
  const wallet = walletWith({ getLatestBlockhash: latestBlockhash, sendTransaction });
  wallet["pendingSignatures"].set("stale-signature", {
    blockhash: BLOCKHASH,
    lastValidBlockHeight: 1,
    recordedAt: Date.now() - 100_000,
  });
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await expect(wallet.sendTransaction([transfer(signer.publicKey)], [signer])).resolves.toBe(
      "sent-signature",
    );
    expect(sends.map(({ options }) => options)).toEqual([
      { skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 3n },
    ]);
    expect(log.mock.calls).toContainEqual(["📤 Transaction sent: sent-signature"]);
    expect([...wallet["pendingSignatures"].keys()]).toEqual(["sent-signature"]);
  } finally {
    log.mockRestore();
  }
});

test("a plain send error is reported as an unknown outcome with the error as its cause", async () => {
  const failure = new Error("socket closed");
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const { caught, sends } = await sendWithFailure(failure);
    expect(caught).toBeInstanceOf(TransactionOutcomeUnknownError);
    expect(caught).toHaveProperty("cause", failure);
    expect(sends).toHaveLength(3);
    expect(log.mock.calls).toContainEqual([
      "ℹ️ Caught error in sendTransaction is NOT SendTransactionError (Type: Error)",
    ]);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  } finally {
    error.mockRestore();
    warn.mockRestore();
    log.mockRestore();
  }
});

test.each([
  ["null", () => null],
  ["an object without a prototype", () => Object.create(null)],
])("a send that rejects with %s is reported as an unknown outcome", async (_label, failure) => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const { caught } = await sendWithFailure(failure());
    expect(caught).toBeInstanceOf(TransactionOutcomeUnknownError);
    expect(log.mock.calls).toContainEqual([
      "ℹ️ Caught error in sendTransaction is NOT SendTransactionError (Type: undefined)",
    ]);
  } finally {
    log.mockRestore();
  }
});

/** Stands in for the web3 SendTransactionError, which the wallet matches by name. */
class SendTransactionError extends Error {
  constructor(public readonly logs: string[]) {
    super("Simulation failed");
  }
}

test.each([
  [
    "from getLogs",
    () =>
      Object.assign(new Error("Simulation failed"), { getLogs: async () => ["Program log: A"] }),
    "Program log: A",
  ],
  ["from the logs field", () => new SendTransactionError(["Program log: B"]), "Program log: B"],
])("prints the simulation logs %s and rethrows the send error", async (_label, failure, line) => {
  const failureInstance = failure();
  const error = spyOn(console, "error").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { caught } = await sendWithFailure(failureInstance);
    expect(caught).toBe(failureInstance);
    expect(error.mock.calls).toEqual([
      ["\n========================================"],
      ["🔍 TRANSACTION SIMULATION LOGS found:"],
      [line],
      ["========================================\n"],
    ]);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    error.mockRestore();
  }
});

test("the compute unit simulation uses the cached blockhash", async () => {
  const payer = await Keypair.generate();
  const cachedBlockhash = (await Keypair.generate()).publicKey.toBase58();
  const simulated: string[] = [];
  const wallet = walletWithFake({
    simulateTransaction: async (tx: VersionedTransaction) => {
      simulated.push(tx.message.recentBlockhash);
      return { context, value: { err: null, logs: [], unitsConsumed: 1_000 } };
    },
  });
  wallet["blockhashCache"] = {
    blockhash: cachedBlockhash,
    lastValidBlockHeight: 1,
    timestamp: Date.now(),
  };

  await expect(
    wallet["simulateComputeUnits"]([transfer(payer.publicKey)], payer.publicKey),
  ).resolves.toBe(1_000);
  expect(simulated).toEqual([cachedBlockhash]);
});

test("a rebroadcast that every RPC accepts logs no failure", async () => {
  const sent: Array<{ bytes: string; options: unknown }> = [];
  const wallet = walletWith({
    rpcEndpoint: "http://rebroadcast-send.test",
    sendRawTransaction: async (bytes, options) => {
      sent.push({ bytes: Buffer.from(bytes).toString("base64"), options });
      return "signature";
    },
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await wallet["rebroadcastTransaction"]("AQID");
    expect(sent).toEqual([{ bytes: "AQID", options: { skipPreflight: true, maxRetries: 0n } }]);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("a resubmit uses the default operation label in its logs", async () => {
  const signer = await Keypair.generate();
  const wallet = walletWith({});
  const sent = ["first", "second"];
  const confirmed: string[] = [];
  wallet.sendTransaction = async () => sent.shift() ?? "unexpected";
  wallet.confirmTransaction = async (signature) => {
    confirmed.push(signature);
    if (signature === "first") throw new Error("Transaction confirmation timeout");
  };
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(
      wallet.sendAndConfirmWithResubmits([transfer(signer.publicKey)], [signer]),
    ).resolves.toBe("second");
    expect(confirmed).toEqual(["first", "second"]);
    expect(warn.mock.calls).toEqual([
      ["♻️ Transaction resubmit 1/2 after failure: Transaction confirmation timeout"],
    ]);
    expect(log.mock.calls).toEqual([["✅ Transaction confirmed after 1 resubmit: second"]]);
  } finally {
    warn.mockRestore();
    log.mockRestore();
  }
});

test("an empty initial signature sends a new transaction, and skipConfirmation does not confirm it", async () => {
  const signer = await Keypair.generate();
  const wallet = walletWith({});
  let sends = 0;
  wallet.sendTransaction = async () => {
    sends++;
    return "sent-signature";
  };
  wallet.confirmTransaction = async () => {
    throw new Error("skipConfirmation must not confirm");
  };

  await expect(
    wallet.sendAndConfirmWithResubmits([transfer(signer.publicKey)], [signer], {
      initialSignature: "",
      skipConfirmation: true,
    }),
  ).resolves.toBe("sent-signature");
  expect(sends).toBe(1);
});

test("a missing fee estimate without a fallback names the missing estimate as the cause", async () => {
  const payer = await Keypair.generate();
  const wallet = walletWithFake({
    getLatestBlockhash: latestBlockhash,
    getFeeForMessage: async () => null,
  });

  const caught = await wallet["estimateFee"](payer.publicKey, [transfer(payer.publicKey)], {
    allowFallback: false,
  }).catch((error: unknown) => error);
  expect(caught).toBeInstanceOf(Error);
  expect(caught).toHaveProperty("message", "Unable to estimate the sponsored transaction fee.");
  expect(caught).toHaveProperty(
    "cause",
    expect.objectContaining({ message: "RPC returned no transaction fee estimate." }),
  );
});

async function unwrapShortfall(balance: number, fee: () => Promise<unknown>) {
  const user = await Keypair.generate();
  const wallet = walletWithFake({
    getBalance: async () => balance,
    getLatestBlockhash: latestBlockhash,
    getFeeForMessage: fee,
  });
  spyOn(wallet, "buildUnwrapWsolPlan").mockResolvedValue(
    fake<Awaited<ReturnType<WalletManager["buildUnwrapWsolPlan"]>>>({
      instructions: [transfer(user.publicKey)],
    }),
  );
  return wallet.getUnwrapFeeShortfall(user);
}

const feeOf = (value: number) => async () => ({ context, value });

test("the unwrap fee shortfall rejects a negative native balance", async () => {
  await expect(unwrapShortfall(-1, feeOf(5_000))).rejects.toThrow(
    "Unable to determine native SOL balance for unwrap fees.",
  );
});

test("the unwrap fee shortfall does not use the fallback fee when the estimate fails", async () => {
  await expect(
    unwrapShortfall(0, async () => {
      throw new Error("fee RPC down");
    }),
  ).rejects.toThrow("Unable to estimate the sponsored transaction fee.");
});

test("a zero unwrap fee needs no top-up", async () => {
  await expect(unwrapShortfall(0, feeOf(0))).resolves.toBe(0);
});

test("a serialized transaction is signed by the signer and sent without preflight", async () => {
  const signer = await Keypair.generate();
  const wire = Buffer.from(unsignedTransaction(signer.publicKey).serialize()).toString("base64");
  const { sends, sendTransaction } = recordSends(() => "serialized-signature");
  const wallet = walletWith({ sendTransaction });
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await expect(wallet.signAndSendSerializedTransaction(wire, signer)).resolves.toBe(
      "serialized-signature",
    );
    expect(sends.map(({ options }) => options)).toEqual([
      { skipPreflight: true, preflightCommitment: "processed", maxRetries: 5n },
    ]);
    const sentSignature = sends[0]?.tx.signatures[0];
    expect(sentSignature?.some((byte) => byte !== 0)).toBe(true);
    expect(log.mock.calls).toEqual([["📤 Serialized transaction sent: serialized-signature"]]);
  } finally {
    log.mockRestore();
  }
});

test("a serialized send error without a message is reported as such", async () => {
  const signer = await Keypair.generate();
  const wire = Buffer.from(unsignedTransaction(signer.publicKey).serialize()).toString("base64");
  const failure = Object.defineProperty(new Error("hidden"), "message", { value: undefined });
  const { sendTransaction } = recordSends(() => {
    throw failure;
  });
  const wallet = walletWith({ getSignatureStatus: noStatus, sendTransaction });
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(
      withinTestDeadline(wallet.signAndSendSerializedTransaction(wire, signer), "serialized send"),
    ).rejects.toThrow("Failed to send transaction: undefined");
    expect(error.mock.calls).toEqual([
      ["Error signing and sending serialized transaction:", failure],
    ]);
  } finally {
    error.mockRestore();
  }
});

test("a versioned send without options uses preflight at confirmed commitment", async () => {
  const signer = await Keypair.generate();
  const { sends, sendTransaction } = recordSends(() => "signature");
  const wallet = walletWith({ sendTransaction });

  await expect(
    wallet["sendVersionedTransactionWithRetry"](unsignedTransaction(signer.publicKey)),
  ).resolves.toBe("signature");
  expect(sends.map(({ options }) => options)).toEqual([
    { skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 3n },
  ]);
});

test("a versioned send makes only the requested number of attempts", async () => {
  const signer = await Keypair.generate();
  const { sends, sendTransaction } = recordSends(() => {
    throw new Error("send failed");
  });
  const wallet = walletWith({ sendTransaction });

  await expect(
    wallet["sendVersionedTransactionWithRetry"](unsignedTransaction(signer.publicKey), {
      retryAttempts: 1,
    }),
  ).rejects.toThrow("send failed");
  expect(sends).toHaveLength(1);
});

test("a send whose signature has a zero byte is still recovered from a confirmed status", async () => {
  const signer = await Keypair.generate();
  const tx = unsignedTransaction(signer.publicKey);
  const signature = new Uint8Array(64).fill(7);
  signature[0] = 0;
  tx.signatures[0] = signature;
  const { sends, sendTransaction } = recordSends(() => {
    throw new Error("response lost");
  });
  const lookups: string[] = [];
  const wallet = walletWith({
    sendTransaction,
    getSignatureStatus: async (lookup) => {
      lookups.push(lookup);
      return {
        context,
        value: { slot: 1n, confirmations: null, err: null, confirmationStatus: "confirmed" },
      };
    },
  });

  await expect(wallet["sendVersionedTransactionWithRetry"](tx)).resolves.toBe(
    bs58.encode(signature),
  );
  expect(sends).toHaveLength(1);
  expect(lookups).toEqual([bs58.encode(signature)]);
});

test("an unsigned versioned send does not look up a status for its empty signature", async () => {
  const signer = await Keypair.generate();
  const { sendTransaction } = recordSends(() => {
    throw new Error("send failed");
  });
  let lookups = 0;
  const wallet = walletWith({
    sendTransaction,
    getSignatureStatus: async () => {
      lookups++;
      return {
        context,
        value: { slot: 1n, confirmations: null, err: null, confirmationStatus: "confirmed" },
      };
    },
  });

  await expect(
    withinTestDeadline(
      wallet["sendVersionedTransactionWithRetry"](unsignedTransaction(signer.publicKey)),
      "unsigned send",
    ),
  ).rejects.toThrow("send failed");
  expect(lookups).toBe(0);
  expect(bs58.encode(unsignedTransaction(signer.publicKey).signatures[0] ?? [])).toMatch(/^1+$/);
});

test.each([null, undefined])("the friendly error message handles %p", (error) => {
  const wallet = walletWith({});
  expect(wallet.getFriendlyErrorMessage(error)).toBe(
    "An error occurred while joining the game. Please try again.",
  );
});
