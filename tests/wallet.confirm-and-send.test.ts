import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Connection, Keypair, PublicKey } from "#solana";
import { TOKEN_PROGRAM_ID } from "#token";
import { WalletManager } from "../src/utils/wallet";
import { LAMPORTS_PER_SOL } from "../src/utils/constants";
import { fake } from "./helpers/fakes";
import { stubInstantTimers } from "./helpers/timers";
import { useWalletConfirmationClock } from "./helpers/wallet-confirmation-clock";
import { epochAt, FRESH_SLOT } from "./helpers/chain";

// Retry/backoff/poll sleeps are not under test here; run them instantly.
let instantTimers: ReturnType<typeof stubInstantTimers>;
beforeEach(() => {
  instantTimers = stubInstantTimers();
});
afterEach(() => instantTimers.restore());

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

class ConnConfirmOk implements Partial<Connection> {
  calls = 0;
  async getSignatureStatuses(_sig: string[]) {
    this.calls += 1;
    if (this.calls > 1) throw new Error("Unexpected second confirmed-status lookup");
    return { value: [{ confirmationStatus: "confirmed" }] } as any;
  }
}

class ConnConfirmErr implements Partial<Connection> {
  calls = 0;
  async getSignatureStatuses(_sig: string[]) {
    this.calls += 1;
    if (this.calls > 1) throw new Error("Unexpected second failed-status lookup");
    return {
      value: [{ err: { Custom: 1 }, confirmationStatus: "processed" }],
    } as any;
  }
}

class ConnSendMock implements Partial<Connection> {
  async getLatestBlockhash() {
    return { blockhash: "BH", lastValidBlockHeight: 1 } as any;
  }
  async sendTransaction() {
    return "SIG123456";
  }
}

describe("WalletManager confirmTransaction and sendTransaction", () => {
  test("confirmTransaction resolves when status is confirmed", async () => {
    const wm = WalletManager.createForTest(MNEMONIC, {
      connection: new ConnConfirmOk() as any,
      fetch: globalThis.fetch as any,
      timeNow: () => Date.now(),
    });
    await wm.confirmTransaction("FAKESIG");
  });

  test("confirmTransaction throws when status has err", async () => {
    const wm = WalletManager.createForTest(MNEMONIC, {
      connection: new ConnConfirmErr() as any,
      fetch: globalThis.fetch as any,
      timeNow: () => Date.now(),
    });
    await expect(wm.confirmTransaction("FAKESIG")).rejects.toThrow(/Transaction failed/);
  });

  test("sendTransaction throws without signers", async () => {
    const wm = WalletManager.createForTest(MNEMONIC, {
      connection: new ConnSendMock() as any,
      fetch: globalThis.fetch as any,
      timeNow: () => Date.now(),
    });
    await expect(wm.sendTransaction([], [] as any)).rejects.toThrow(/No signers provided/);
  });

  test("transferSol delegates to sendTransaction and returns signature", async () => {
    const wm = WalletManager.createForTest(MNEMONIC, {
      connection: new ConnSendMock() as any,
      fetch: globalThis.fetch as any,
      timeNow: () => Date.now(),
    });
    (wm as any).sendAndConfirmWithResubmits = async () => "ABCDEF12";
    const sig = await wm.transferSol(
      1n,
      (await Keypair.generate()).publicKey,
      LAMPORTS_PER_SOL / 2,
    );
    expect(sig).toBe("ABCDEF12");
  });

  test.each(["429 Too Many Requests", "read timeout"])(
    "retries '%s' once after two slots",
    async (message) => {
      let calls = 0;
      const conn = {
        getSignatureStatuses: async () => {
          calls += 1;
          if (calls === 1) throw new Error(message);
          if (calls > 2) throw new Error("Unexpected third retry-status lookup");
          return { value: [{ confirmationStatus: "confirmed" }] };
        },
        getEpochInfo: async () => epochAt(1),
      };
      const wm = WalletManager.createForTest(MNEMONIC, {
        connection: conn as unknown as Connection,
      });
      const clock = useWalletConfirmationClock(wm);
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        await wm.confirmTransaction("FAKESIG");
        expect(calls).toBe(2);
        expect(clock.delays).toEqual([800]);
        expect(clock.elapsed()).toBe(800);
        expect(warn.mock.calls).toEqual([
          ["⚠️ Network issue checking FAKESIG (poll 1, 0ms), retrying with longer delay"],
        ]);
        expect(log.mock.calls.at(-1)).toEqual([
          "✅ Transaction FAKESIG confirmed in 800ms (2 polls, history=not-used, firstStatus=800ms, networkRetries=1)",
        ]);
      } finally {
        warn.mockRestore();
        log.mockRestore();
        clock.restore();
      }
    },
  );

  test("confirmTransaction throws when blockhash expires", async () => {
    const conn: any = {
      getSignatureStatuses: async () => ({ context: { slot: FRESH_SLOT }, value: [null] }),
      getEpochInfo: async () => epochAt(105),
    };
    const wm = WalletManager.createForTest(MNEMONIC, {
      connection: conn,
      fetch: globalThis.fetch as any,
      timeNow: () => Date.now(),
    });

    (wm as any).pendingSignatures.set("EXPIREME", {
      blockhash: "BH",
      lastValidBlockHeight: 100,
      recordedAt: Date.now() - 10_000,
    });

    const clock = useWalletConfirmationClock(wm);
    try {
      await expect(wm.confirmTransaction("EXPIREME")).rejects.toThrow(
        /expired before confirmation/,
      );
      // The block height check at 1.2 s, then three empty history reads 2 s apart.
      expect(clock.elapsed()).toBe(5_200);
    } finally {
      clock.restore();
    }
  });

  // Seen on a real validator: the send RPC hung for about 310 s, so the landed
  // transaction had left the recent status cache. The bot called it expired
  // and the caller paid the withdrawal a second time.
  test("confirmTransaction searches history before it calls a landed transaction expired", async () => {
    const lookups: unknown[] = [];
    const conn = fake<Connection>({
      getSignatureStatuses: async (_sigs: string[], options?: unknown) => {
        lookups.push(options);
        return {
          context: { slot: FRESH_SLOT },
          value: [options === undefined ? null : { confirmationStatus: "finalized", err: null }],
        };
      },
      getEpochInfo: async () => epochAt(1_013),
    });
    const wm = WalletManager.createForTest(MNEMONIC, {
      connection: conn,
      timeNow: () => Date.now(),
    });
    wm["pendingSignatures"].set("LANDEDLONGAGO", {
      blockhash: "BH",
      lastValidBlockHeight: 321,
      recordedAt: Date.now() - 310_000,
    });

    const clock = useWalletConfirmationClock(wm);
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await wm.confirmTransaction("LANDEDLONGAGO");
      const recent = undefined;
      const history = { searchTransactionHistory: true };
      // Four recent-cache polls. The block height check at 1.2 s searches
      // history and confirms from the status it finds.
      expect(lookups).toEqual([recent, recent, recent, recent, history]);
      expect(log.mock.calls.at(-1)).toEqual([
        "✅ Transaction LANDEDLONGAGO confirmed in 1200ms (4 polls, history=enabled@1200ms, firstStatus=1200ms, networkRetries=0)",
      ]);
      expect(wm["pendingSignatures"].has("LANDEDLONGAGO")).toBe(false);
    } finally {
      log.mockRestore();
      clock.restore();
    }
  });

  test("after 8 s, a dropped transaction still needs three spaced history reads of its own", async () => {
    const lookups: unknown[] = [];
    let heightReads = 0;
    const conn = fake<Connection>({
      getSignatureStatuses: async (_sigs: string[], options?: unknown) => {
        lookups.push(options);
        return { context: { slot: FRESH_SLOT }, value: [null] };
      },
      // Height checks run at 1.2 s, 2.4 s and so on. The seventh, at 8.4 s, is the first after
      // the history search starts at 8 s.
      getEpochInfo: async () => epochAt(++heightReads < 7 ? 100 : 105),
    });
    const wm = WalletManager.createForTest(MNEMONIC, {
      connection: conn,
      timeNow: () => Date.now(),
    });
    wm["pendingSignatures"].set("DROPPED", {
      blockhash: "BH",
      lastValidBlockHeight: 100,
      recordedAt: Date.now(),
    });

    const clock = useWalletConfirmationClock(wm);
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(wm.confirmTransaction("DROPPED")).rejects.toThrow(/expired before confirmation/);
      expect(clock.elapsed()).toBe(12_400);
      // Twenty recent-cache polls and two history polls. The poll's own empty history read
      // at 8.4 s does not count: three more reads, 2 s apart, decide the expiry.
      expect(lookups).toEqual([
        ...Array.from({ length: 20 }, () => undefined),
        ...Array.from({ length: 5 }, () => ({ searchTransactionHistory: true })),
      ]);
    } finally {
      error.mockRestore();
      log.mockRestore();
      clock.restore();
    }
  });

  test("the final check reports expiry only after three spaced history reads", async () => {
    const lookups: unknown[] = [];
    let lookupsAtFinalCheck: number | null = null;
    const conn = fake<Connection>({
      getSignatureStatuses: async (_sigs: string[], options?: unknown) => {
        lookups.push(options);
        return { context: { slot: FRESH_SLOT }, value: [null] };
      },
      // The blockhash stays valid for the whole 45 s poll, then expires.
      getEpochInfo: async () => epochAt(clock.elapsed() < 45_000 ? 100 : 105),
    });
    const wm = WalletManager.createForTest(MNEMONIC, {
      connection: conn,
      timeNow: () => Date.now(),
    });
    wm["pendingSignatures"].set("DROPPEDLATE", {
      blockhash: "BH",
      lastValidBlockHeight: 100,
      recordedAt: Date.now(),
    });

    const clock = useWalletConfirmationClock(wm);
    const log = spyOn(console, "log").mockImplementation((message: unknown) => {
      if (String(message).startsWith("🔄 Performing final status check")) {
        lookupsAtFinalCheck = lookups.length;
      }
    });
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(wm.confirmTransaction("DROPPEDLATE")).rejects.toThrow(
        "Transaction DROPPEDLATE expired before confirmation (last valid block height 100, current 105)",
      );
      // The final status read, then the three reads of the proof that it was dropped.
      expect(lookupsAtFinalCheck).not.toBeNull();
      expect(lookups.slice(lookupsAtFinalCheck ?? 0)).toEqual(
        Array.from({ length: 4 }, () => ({ searchTransactionHistory: true })),
      );
      expect(error.mock.calls).toContainEqual([
        "⛔ Transaction DROPPEDLATE expired before confirmation (last valid block height 100, current 105)",
      ]);
    } finally {
      error.mockRestore();
      log.mockRestore();
      clock.restore();
    }
  });

  test("probeTransactionAfterTimeout accepts versioned transactions", async () => {
    const probeOptions: any[] = [];
    const conn: any = {
      getTransaction: async (_sig: string, options: any) => {
        probeOptions.push(options);
        if (options?.maxSupportedTransactionVersion === 0) {
          throw new Error("Restricted to legacy transactions");
        }
        return { meta: { err: null } };
      },
      getSignatureStatus: async () => ({ context: { slot: FRESH_SLOT }, value: [null] }),
    };

    const wm = WalletManager.createForTest(MNEMONIC, {
      connection: conn,
      fetch: globalThis.fetch as any,
      timeNow: () => Date.now(),
    });

    (wm as any).postTimeoutProbeRetryDelayMs = 0;
    const result = await (wm as any).probeTransactionAfterTimeout("SIGV1");

    expect(result).toBe("found");
    expect(probeOptions[0]?.maxSupportedTransactionVersion).toBeUndefined();
  });

  test("probeTransactionAfterTimeout retries when getTransaction is rate limited", async () => {
    let attempts = 0;
    const conn: any = {
      getTransaction: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("429 Too Many Requests");
        }
        return { meta: { err: null } };
      },
      getSignatureStatus: async () => ({ context: { slot: FRESH_SLOT }, value: [null] }),
    };

    const wm = WalletManager.createForTest(MNEMONIC, {
      connection: conn,
      fetch: globalThis.fetch as any,
      timeNow: () => Date.now(),
    });

    (wm as any).postTimeoutProbeRetryDelayMs = 0;
    (wm as any).postTimeoutProbeMaxAttempts = 3;

    const result = await (wm as any).probeTransactionAfterTimeout("SIG429");

    expect(result).toBe("found");
    expect(attempts).toBeGreaterThanOrEqual(2);
  });

  test("confirmTransaction resolves after timeout when post-timeout probe finds confirmation", async () => {
    let statusCalls = 0;
    let probeCalls = 0;
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map((item) => String(item)).join(" "));
    };

    const conn: any = {
      getSignatureStatuses: async () => {
        statusCalls += 1;
        return { context: { slot: FRESH_SLOT }, value: [null] };
      },
      getEpochInfo: async () => epochAt(50),
      getTransaction: async () => {
        probeCalls += 1;
        return { meta: { err: null } };
      },
      getSignatureStatus: async () => ({ context: { slot: FRESH_SLOT }, value: null }),
    };

    const wm = WalletManager.createForTest(MNEMONIC, {
      connection: conn,
      fetch: globalThis.fetch as any,
      timeNow: () => Date.now(),
    });

    (wm as any).confirmationTimeoutMs = 20;
    (wm as any).signaturePollIntervalMs = 5;
    (wm as any).postTimeoutProbeBackoffMs = 0;
    (wm as any).postTimeoutProbeRetryDelayMs = 0;
    (wm as any).postTimeoutProbeMaxAttempts = 1;

    (wm as any).pendingSignatures.set("TIMEOUT_SIG", {
      blockhash: "BH",
      lastValidBlockHeight: 100,
      recordedAt: Date.now() - 5,
    });

    const clock = useWalletConfirmationClock(wm);
    try {
      await wm.confirmTransaction("TIMEOUT_SIG");
    } finally {
      clock.restore();
      console.log = originalLog;
    }

    expect(statusCalls).toBe(5); // Four in-window polls and one final lookup at 20ms.
    expect(clock.delays).toEqual([5, 5, 5, 5]);
    expect(probeCalls).toBe(1);
    expect((wm as any).pendingSignatures.has("TIMEOUT_SIG")).toBe(false);
    expect(logs.some((entry) => entry.includes("Post-timeout probe recovered"))).toBe(true);
  });

  test("confirmTransaction throws timeout error when probes cannot find signature", async () => {
    const conn: any = {
      getSignatureStatuses: async () => ({ context: { slot: FRESH_SLOT }, value: [null] }),
      getEpochInfo: async () => epochAt(50),
      getTransaction: async () => null,
      getSignatureStatus: async () => ({ context: { slot: FRESH_SLOT }, value: null }),
    };

    const wm = WalletManager.createForTest(MNEMONIC, {
      connection: conn,
      fetch: globalThis.fetch as any,
      timeNow: () => Date.now(),
    });

    (wm as any).confirmationTimeoutMs = 20;
    (wm as any).signaturePollIntervalMs = 5;
    (wm as any).postTimeoutProbeBackoffMs = 0;
    (wm as any).postTimeoutProbeRetryDelayMs = 0;
    (wm as any).postTimeoutProbeMaxAttempts = 1;

    (wm as any).pendingSignatures.set("MISSING_SIG", {
      blockhash: "BH",
      lastValidBlockHeight: 100,
      recordedAt: Date.now() - 5,
    });

    const errors: string[] = [];
    const originalError = console.error;
    const originalWarn = console.warn;
    console.error = (...args: unknown[]) => {
      errors.push(args.map((item) => String(item)).join(" "));
    };
    console.warn = (...args: unknown[]) => {
      errors.push(args.map((item) => String(item)).join(" "));
    };

    const clock = useWalletConfirmationClock(wm);
    try {
      await expect(wm.confirmTransaction("MISSING_SIG")).rejects.toThrow(
        /Transaction confirmation timeout/,
      );
    } finally {
      clock.restore();
      console.error = originalError;
      console.warn = originalWarn;
    }

    expect(errors.some((entry) => entry.includes("postTimeoutProbe=missing"))).toBe(true);
  });

  test("getTokenBalance returns 0 on generic error", async () => {
    const mint = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    const conn: any = {
      getAccountInfo: async (pk: PublicKey) => {
        if (pk.equals(mint)) {
          return {
            owner: TOKEN_PROGRAM_ID,
            data: Buffer.alloc(0),
            executable: false,
            lamports: 0,
          } as any;
        }
        throw new Error("unexpected");
      },
    };
    const wm = WalletManager.createForTest(MNEMONIC, {
      connection: conn,
      fetch: globalThis.fetch as any,
      timeNow: () => Date.now(),
    });
    const val = await wm.getTokenBalance(1n, mint.toBase58());
    expect(val).toBe(0);
  });
});

test("recovers a lost submission response only for the exact confirmed transaction", async () => {
  let prepared = "";
  let submitted = 0;
  const wm = WalletManager.createForTest(MNEMONIC, {
    connection: {
      getLatestBlockhash: async () => ({
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 100,
      }),
      sendTransaction: async () => {
        submitted++;
        throw new Error("response lost");
      },
      getSignatureStatus: async (signature: string) => {
        expect(signature).toBe(prepared);
        return { value: { confirmationStatus: "confirmed", err: null } };
      },
    } as any,
  });
  const signature = await wm.sendTransaction([], [await Keypair.generate()], {
    onPrepared: (s) => {
      prepared = s;
    },
  });
  expect(signature).toBe(prepared);
  expect(submitted).toBe(1);
});

test.each([null, { confirmationStatus: "confirmed", err: { Custom: 1 } }])(
  "does not turn an unknown or failed transaction into submission success: %j",
  async (status) => {
    const wm = WalletManager.createForTest(MNEMONIC, {
      connection: {
        getLatestBlockhash: async () => ({
          blockhash: "11111111111111111111111111111111",
          lastValidBlockHeight: 100,
        }),
        sendTransaction: async () => {
          throw new Error("response lost");
        },
        getSignatureStatus: async () => ({ value: status }),
      } as any,
    });
    await expect(wm.sendTransaction([], [await Keypair.generate()])).rejects.toThrow(
      "submission outcome is unknown",
    );
  },
);
