import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Connection, Keypair, PublicKey, TransactionInstruction } from "#solana";
import { TransactionOutcomeUnknownError, WalletManager } from "../src/utils/wallet";
import { stubInstantTimers } from "./helpers/timers";

// Retry/backoff/poll sleeps are not under test here; run them instantly.
let instantTimers: ReturnType<typeof stubInstantTimers>;
beforeEach(() => {
  instantTimers = stubInstantTimers();
});
afterEach(() => instantTimers.restore());

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

class ResubmitConnection implements Partial<Connection> {
  public sendCalls = 0;

  async getLatestBlockhash() {
    return {
      blockhash: (await Keypair.generate()).publicKey.toBase58(),
      lastValidBlockHeight: 100 + this.sendCalls,
    } as any;
  }

  async sendTransaction() {
    this.sendCalls += 1;
    return this.sendCalls === 1 ? "SIG1" : `SIG${this.sendCalls}`;
  }
}

describe("WalletManager sendAndConfirmWithResubmits", () => {
  test("does not resubmit after a failure that is not a confirmation timeout", async () => {
    const connection = new ResubmitConnection();
    const wallet = WalletManager.createForTest(MNEMONIC, {
      connection: connection as unknown as Connection,
    });
    const failure = new Error("Transaction failed: insufficient funds");
    const confirm = spyOn(wallet, "confirmTransaction").mockRejectedValue(failure);
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const instruction = new TransactionInstruction({
        programId: PublicKey.default,
        keys: [],
        data: Buffer.alloc(0),
      });
      await expect(
        wallet.sendAndConfirmWithResubmits([instruction], [await Keypair.generate()], {
          operationLabel: "Test claim",
          maxResubmits: 2,
        }),
      ).rejects.toBe(failure);
      expect(connection.sendCalls).toBe(1);
      expect(confirm).toHaveBeenCalledTimes(1);
    } finally {
      confirm.mockRestore();
      log.mockRestore();
    }
  });

  test.each([0, 1, 2] as const)(
    "reports the confirmed signature after %i resubmits",
    async (retries) => {
      const connection = new ResubmitConnection();
      const wallet = WalletManager.createForTest(MNEMONIC, {
        connection: connection as unknown as Connection,
      });
      let checked = 0;
      const confirm = spyOn(wallet, "confirmTransaction").mockImplementation(async (signature) => {
        checked += 1;
        if (checked <= retries) throw new Error(`Transaction ${signature} timed out`);
      });
      const log = spyOn(console, "log").mockImplementation(() => {});
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const signers = [await Keypair.generate()];
        const instruction = new TransactionInstruction({
          programId: PublicKey.default,
          keys: [],
          data: Buffer.alloc(0),
        });
        const result = await wallet.sendAndConfirmWithResubmits([instruction], signers, {
          operationLabel: "Test claim",
          maxResubmits: 2,
        });
        expect(result).toBe(`SIG${retries + 1}`);
        expect(connection.sendCalls).toBe(retries + 1);
        expect(confirm.mock.calls).toEqual(
          Array.from({ length: retries + 1 }, (_, index) => [`SIG${index + 1}`]),
        );
        const namedLogs = (calls: unknown[][]) =>
          calls.filter(([value]) => typeof value === "string" && value.includes("Test claim"));
        expect(namedLogs(warn.mock.calls)).toEqual(
          Array.from({ length: retries }, (_, index) => [
            `♻️ Test claim resubmit ${index + 1}/2 after failure: Transaction SIG${index + 1} timed out`,
          ]),
        );
        expect(namedLogs(log.mock.calls)).toEqual(
          retries === 0
            ? []
            : [
                [
                  `✅ Test claim confirmed after ${retries} ${retries === 1 ? "resubmit" : "resubmits"}: SIG${retries + 1}`,
                ],
              ],
        );
      } finally {
        confirm.mockRestore();
        log.mockRestore();
        warn.mockRestore();
      }
    },
  );

  test("re-signs and confirms on blockhash expiry", async () => {
    const connection = new ResubmitConnection();
    const wallet = WalletManager.createForTest(MNEMONIC, {
      connection: connection as any,
      fetch: globalThis.fetch as any,
      timeNow: () => Date.now(),
    });

    const observedSignatures: string[] = [];
    let confirmCalls = 0;

    (wallet as any).confirmTransaction = async (signature: string) => {
      confirmCalls += 1;
      observedSignatures.push(signature);
      if (confirmCalls === 1) {
        throw new Error(
          `Transaction ${signature} expired before confirmation (last valid block height 100, current 105)`,
        );
      }
      expect(signature).toBe("SIG2");
    };

    const ix = new TransactionInstruction({
      programId: (await Keypair.generate()).publicKey,
      keys: [],
      data: Buffer.alloc(0),
    });

    const finalSignature = await wallet.sendAndConfirmWithResubmits(
      [ix],
      [await Keypair.generate()],
      {
        operationLabel: "Test transaction",
      },
    );

    expect(finalSignature).toBe("SIG2");
    expect(confirmCalls).toBe(2);
    expect(connection.sendCalls).toBe(2);
    expect(observedSignatures).toEqual(["SIG1", "SIG2"]);
  });

  test("does not sign again when confirmation could not determine the original outcome", async () => {
    const wallet = WalletManager.createForTest(MNEMONIC, {
      connection: new ResubmitConnection() as unknown as Connection,
    });
    const pending = new TransactionOutcomeUnknownError(
      "initial",
      "Transaction confirmation timeout",
    );
    const confirm = spyOn(wallet, "confirmTransaction")
      .mockResolvedValue(undefined)
      .mockRejectedValueOnce(pending);
    const send = spyOn(wallet, "sendTransaction").mockResolvedValue("replacement");
    const ix = new TransactionInstruction({
      programId: PublicKey.default,
      keys: [],
      data: Buffer.alloc(0),
    });
    const signer = await Keypair.generate();
    try {
      await expect(
        wallet.sendAndConfirmWithResubmits([ix], [signer], { initialSignature: "initial" }),
      ).rejects.toBe(pending);
      expect(pending).toMatchObject({ lastSignature: "initial" });
      expect(confirm.mock.calls).toEqual([["initial"]]);
      expect(send).not.toHaveBeenCalled();
    } finally {
      send.mockRestore();
      confirm.mockRestore();
    }
  });

  test.each([1, 0.5])("surfaces error after exhausting %p resubmits", async (maxResubmits) => {
    const connection = new ResubmitConnection();
    const wallet = WalletManager.createForTest(MNEMONIC, {
      connection: connection as any,
      fetch: globalThis.fetch as any,
      timeNow: () => Date.now(),
    });

    const confirmed: string[] = [];
    (wallet as any).confirmTransaction = async (signature: string) => {
      confirmed.push(signature);
      if (confirmed.length <= 2) throw new Error(`Transaction ${signature} timed out`);
    };

    const ix = new TransactionInstruction({
      programId: (await Keypair.generate()).publicKey,
      keys: [],
      data: Buffer.alloc(0),
    });

    await expect(
      wallet.sendAndConfirmWithResubmits([ix], [await Keypair.generate()], {
        operationLabel: "Failing transaction",
        maxResubmits,
      }),
    ).rejects.toMatchObject({ message: "Transaction SIG2 timed out", lastSignature: "SIG2" });
    expect(confirmed).toEqual(["SIG1", "SIG2"]);
    expect(connection.sendCalls).toBe(2);
  });

  test.each([0, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "keeps the original error and sends nothing else for retry limit %p",
    async (maxResubmits) => {
      const connection = new ResubmitConnection();
      const wallet = WalletManager.createForTest(MNEMONIC, {
        connection: connection as unknown as Connection,
      });
      const err = new Error("initial transaction timed out");
      const confirm = spyOn(wallet, "confirmTransaction")
        .mockResolvedValue(undefined)
        .mockRejectedValueOnce(err);
      const send = spyOn(wallet, "sendTransaction").mockResolvedValue("UNEXPECTED");
      const ix = new TransactionInstruction({
        programId: PublicKey.default,
        keys: [],
        data: Buffer.alloc(0),
      });
      const signer = { publicKey: PublicKey.default } as unknown as Keypair;
      try {
        await expect(
          wallet.sendAndConfirmWithResubmits([ix], [signer], {
            initialSignature: "initial",
            maxResubmits,
          }),
        ).rejects.toBe(err);
        expect(err).toMatchObject({ lastSignature: "initial" });
        expect(confirm.mock.calls).toEqual([["initial"]]);
        expect(send).not.toHaveBeenCalled();
      } finally {
        confirm.mockRestore();
        send.mockRestore();
      }
    },
  );

  test.each([
    ["plain message", "provider unavailable", "provider unavailable"],
    ["null error", null, "null"],
    ["numeric message", { message: 429 }, "429"],
    ["non-callable lowercase conversion", { message: { toLowerCase: 42 } }, "[object Object]"],
    ["unprintable message", { message: Object.create(null) }, "Unknown error"],
  ])("keeps the original cause and signature for %s", async (_label, providerFailure, message) => {
    const wallet = WalletManager.createForTest(MNEMONIC, {
      connection: new ResubmitConnection() as unknown as Connection,
    });
    const confirm = spyOn(wallet, "confirmTransaction")
      .mockResolvedValue(undefined)
      .mockRejectedValueOnce(providerFailure);
    const send = spyOn(wallet, "sendTransaction").mockResolvedValue("UNEXPECTED");
    const ix = new TransactionInstruction({
      programId: PublicKey.default,
      keys: [],
      data: Buffer.alloc(0),
    });
    const signer = { publicKey: PublicKey.default } as unknown as Keypair;
    try {
      const failure = await wallet
        .sendAndConfirmWithResubmits([ix], [signer], {
          initialSignature: "initial",
        })
        .catch((error: unknown) => error);
      expect(failure).toMatchObject({ message, lastSignature: "initial" });
      expect(failure instanceof Error && failure.cause).toBe(providerFailure);
      expect(send).not.toHaveBeenCalled();
    } finally {
      send.mockRestore();
      confirm.mockRestore();
    }
  });
});
