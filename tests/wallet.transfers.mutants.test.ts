import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { type Connection, Keypair, PublicKey, SystemProgram } from "#solana";
import {
  AccountLayout,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createSyncNativeInstruction,
  getAssociatedTokenAddress,
  TokenAccountNotFoundError,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "#token";
import { WalletManager } from "../src/utils/wallet";
import { WSOL_MINT } from "../src/utils/token-registry";
import { fake, itemAt } from "./helpers/fakes";
import { stubInstantTimers } from "./helpers/timers";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const TELEGRAM_ID = 77n;
const WSOL = new PublicKey(WSOL_MINT);
const BLOCKHASH = PublicKey.default.toBase58();

/** A fixed on-curve key, so it can own token accounts. */
const keyFromSeed = (seed: number) => {
  for (let salt = 0; salt < 256; salt += 1) {
    const bytes = new Uint8Array(32);
    bytes[0] = seed;
    bytes[1] = salt;
    if (PublicKey.isOnCurve(bytes)) return new PublicKey(bytes);
  }
  throw new Error(`No on-curve key for seed ${seed}`);
};

const offCurveKey = () => {
  for (let seed = 1; seed < 255; seed += 1) {
    const candidate = new PublicKey(new Uint8Array(32).fill(seed));
    if (!PublicKey.isOnCurve(candidate.toBytes())) return candidate;
  }
  throw new Error("No off-curve key found");
};

const walletWith = (rpc: Record<string, unknown>) =>
  WalletManager.createForTest(MNEMONIC, {
    connection: fake<Connection>(rpc),
    tokenMetadataResolver: async () => ({ decimals: 6 }),
  });

/** A WSOL token account that holds `amount` lamports above its rent reserve. */
const wsolAccount = (owner: PublicKey, amount: bigint, rentReserve: bigint) => {
  const data = Buffer.alloc(AccountLayout.span);
  AccountLayout.encode(
    { mint: WSOL, owner, amount, state: 1, isNativeOption: 1, isNative: rentReserve },
    data,
  );
  return { owner: TOKEN_PROGRAM_ID, data, lamports: Number(amount + rentReserve) };
};

const feeRpc = (fee: number) => ({
  getLatestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 1 }),
  getFeeForMessage: async () => ({ context: { slot: 1 }, value: fee }),
});

const recordSends = (wallet: WalletManager) =>
  spyOn(wallet, "sendAndConfirmWithResubmits").mockResolvedValue("signature-1");

const lines = (spy: ReturnType<typeof spyOn>): string[] =>
  spy.mock.calls.map((call: unknown[]) => call.map(String).join(" "));

let timers: ReturnType<typeof stubInstantTimers>;
let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  timers = stubInstantTimers();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  timers.restore();
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

describe("associated token accounts", () => {
  test("rejects an off-curve owner", async () => {
    const wallet = walletWith({ getAccountInfo: async () => null });

    await expect(
      wallet.findOrCreateAssociatedTokenAccount(
        offCurveKey(),
        keyFromSeed(1),
        await Keypair.generate(),
      ),
    ).rejects.toThrow("Token owner is off curve");
  });

  test("adds no instruction for an account that exists", async () => {
    const wallet = walletWith({ getAccountInfo: async () => ({ owner: TOKEN_PROGRAM_ID }) });

    const result = await wallet.findOrCreateAssociatedTokenAccount(
      keyFromSeed(2),
      keyFromSeed(3),
      await Keypair.generate(),
    );

    expect(result.instructions).toEqual([]);
  });

  test("logs the failed account check before it plans the account", async () => {
    const owner = keyFromSeed(4);
    const mint = keyFromSeed(5);
    const wallet = walletWith({
      getAccountInfo: async () => {
        throw new Error("rpc error");
      },
    });

    const result = await wallet.findOrCreateAssociatedTokenAccount(
      owner,
      mint,
      await Keypair.generate(),
    );

    const address = await getAssociatedTokenAddress(mint, owner);
    expect(result.instructions).toHaveLength(1);
    expect(lines(errorSpy)).toEqual([
      `Error checking token account ${address.toBase58()}: Error: rpc error`,
    ]);
  });

  test("ensureAssociatedTokenAccount reports an existing account as not created", async () => {
    const wallet = walletWith({ getAccountInfo: async () => ({ owner: TOKEN_PROGRAM_ID }) });

    const result = await wallet.ensureAssociatedTokenAccount(
      keyFromSeed(6),
      keyFromSeed(7),
      await Keypair.generate(),
    );

    expect(result).toMatchObject({ instructions: [], isToken2022: false, created: false });
  });
});

describe("buildUnwrapWsolPlan", () => {
  test("rejects an off-curve owner", async () => {
    const wallet = walletWith({ getAccountInfo: async () => null });

    await expect(
      wallet.buildUnwrapWsolPlan({ owner: offCurveKey(), payer: await Keypair.generate() }),
    ).rejects.toThrow("Token owner is off curve");
  });

  test("reads the WSOL account at confirmed commitment", async () => {
    const owner = keyFromSeed(8);
    const reads: unknown[][] = [];
    const wallet = walletWith({
      getAccountInfo: async (...args: unknown[]) => {
        reads.push(args);
        return wsolAccount(owner, 1_000n, 2_000n);
      },
    });

    await wallet.buildUnwrapWsolPlan({ owner, payer: await Keypair.generate() });

    const address = await getAssociatedTokenAddress(WSOL, owner);
    expect(reads).toEqual([[address, "confirmed"]]);
  });

  test("keeps the lookup error as the cause when no WSOL account exists", async () => {
    const wallet = walletWith({ getAccountInfo: async () => null });
    const owner = keyFromSeed(9);
    const address = await getAssociatedTokenAddress(WSOL, owner);

    const failure = await wallet
      .buildUnwrapWsolPlan({ owner, payer: await Keypair.generate() })
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof Error && failure.message).toBe("No WSOL account found to unwrap.");
    expect(failure instanceof Error && failure.cause).toBeInstanceOf(TokenAccountNotFoundError);
    expect(failure).toMatchObject({
      cause: expect.objectContaining({ message: `Token account ${address} was not found` }),
    });
  });

  test("rejects a zero unwrap amount", async () => {
    const owner = keyFromSeed(10);
    const wallet = walletWith({ getAccountInfo: async () => wsolAccount(owner, 1_000n, 2_000n) });

    await expect(
      wallet.buildUnwrapWsolPlan({ owner, payer: await Keypair.generate(), amountLamports: 0 }),
    ).rejects.toThrow("Unwrap amount must be greater than zero.");
  });

  test("a partial unwrap closes the account, recreates it and moves the rest back", async () => {
    const owner = keyFromSeed(11);
    const payer = await Keypair.generate();
    const wallet = walletWith({ getAccountInfo: async () => wsolAccount(owner, 1_000n, 2_000n) });

    const plan = await wallet.buildUnwrapWsolPlan({ owner, payer, amountLamports: 400 });

    const address = await getAssociatedTokenAddress(WSOL, owner);
    expect(plan.instructions.map((instruction) => instruction.programId)).toEqual([
      TOKEN_PROGRAM_ID,
      TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID,
      SystemProgram.programId,
      TOKEN_PROGRAM_ID,
    ]);
    expect(plan.instructions[3]).toEqual(
      SystemProgram.transfer({ fromPubkey: owner, toPubkey: address, lamports: 600 }),
    );
    expect(plan.instructions[4]).toEqual(createSyncNativeInstruction(address));
    expect(plan).toMatchObject({
      unwrapLamports: 400,
      remainingLamports: 600,
      payerRentLamports: 2_000,
    });
  });
});

describe("wrapSolWithKeypair", () => {
  test("sends the wrap with its operation label", async () => {
    const wallet = walletWith({ getAccountInfo: async () => ({ owner: TOKEN_PROGRAM_ID }) });
    const sends = recordSends(wallet);
    const payer = await Keypair.generate();

    await wallet.wrapSolWithKeypair({ owner: payer.publicKey, payer, amountLamports: 1_000 });

    const [instructions, signers, options] = itemAt(sends.mock.calls, 0);
    expect(instructions).toHaveLength(2);
    expect(signers).toEqual([payer]);
    expect(options).toEqual({ operationLabel: "Wrap SOL" });
  });
});

describe("unwrapSolWithKeypair sponsorship", () => {
  test.each([0, 0.5, -3, 0n, -1n])(
    "an admin top-up of %p is not sponsored and needs no operator",
    async (adminTopUpLamports) => {
      const wallet = walletWith({});

      await expect(
        wallet.unwrapSolWithKeypair({
          owner: keyFromSeed(12),
          payer: await Keypair.generate(),
          adminTopUpLamports,
        }),
      ).rejects.toThrow("Unwrap owner signer must match the WSOL owner.");
    },
  );

  test.each([1, 1.5, 1n])(
    "an admin top-up of %p is sponsored and needs an operator",
    async (adminTopUpLamports) => {
      const wallet = walletWith({});

      await expect(
        wallet.unwrapSolWithKeypair({
          owner: keyFromSeed(13),
          payer: await Keypair.generate(),
          adminTopUpLamports,
        }),
      ).rejects.toThrow("Operator keypair required when sponsoring WSOL unwrap fees.");
    },
  );

  const sponsoredUnwrap = async ({
    wsol,
    nativeBalance,
    fee = 5_000,
    feeError,
  }: {
    wsol: bigint;
    nativeBalance?: number;
    fee?: number;
    feeError?: Error;
  }) => {
    const user = await Keypair.generate();
    const operator = await Keypair.generate();
    const balanceReads: PublicKey[] = [];
    const wallet = walletWith({
      ...feeRpc(fee),
      ...(feeError
        ? {
            getFeeForMessage: async () => {
              throw feeError;
            },
          }
        : {}),
      getAccountInfo: async () => wsolAccount(user.publicKey, wsol, 0n),
      getBalance: async (owner: PublicKey) => {
        balanceReads.push(owner);
        if (nativeBalance === undefined) throw new Error("Unexpected native balance read");
        return nativeBalance;
      },
    });
    const sends = recordSends(wallet);
    const result = wallet.unwrapSolWithKeypair({
      owner: user.publicKey,
      payer: user,
      adminTopUpLamports: 1n,
      operatorKeypair: operator,
    });
    return { user, operator, balanceReads, sends, result };
  };

  test("reimburses the operator with the estimated fee for the whole transaction", async () => {
    const { user, operator, balanceReads, sends, result } = await sponsoredUnwrap({
      wsol: 5_000n,
    });

    await expect(result).resolves.toMatchObject({ amountLamports: 5_000, remainingLamports: 0 });
    // Proceeds equal to the fee need no native SOL.
    expect(balanceReads).toEqual([]);
    const [instructions, signers, options] = itemAt(sends.mock.calls, 0);
    expect(instructions.at(-1)).toEqual(
      SystemProgram.transfer({
        fromPubkey: user.publicKey,
        toPubkey: operator.publicKey,
        lamports: 5_000,
      }),
    );
    expect(signers).toEqual([operator, user]);
    expect(options).toEqual({ operationLabel: "Unwrap WSOL", maxResubmits: 0 });
  });

  test("does not fall back to a default fee", async () => {
    const { result, sends } = await sponsoredUnwrap({
      wsol: 5_000n,
      feeError: new Error("fee RPC down"),
    });

    await expect(result).rejects.toThrow("Unable to estimate the sponsored transaction fee.");
    expect(sends).not.toHaveBeenCalled();
  });

  test("native SOL can cover exactly the rest of the fee", async () => {
    const { balanceReads, result } = await sponsoredUnwrap({ wsol: 1_000n, nativeBalance: 4_000 });

    await expect(result).resolves.toMatchObject({ amountLamports: 1_000 });
    expect(balanceReads).toHaveLength(1);
  });

  test("an empty native balance cannot cover the rest of the fee", async () => {
    const { result } = await sponsoredUnwrap({ wsol: 1_000n, nativeBalance: 0 });

    await expect(result).rejects.toThrow(
      "Unwrap proceeds and native SOL are insufficient to reimburse the sponsored network fee.",
    );
  });
});

describe("transferToken", () => {
  test("rejects a mint that does not exist and warns about it", async () => {
    const mint = keyFromSeed(14).toBase58();
    const wallet = walletWith({ getAccountInfo: async () => null });

    await expect(wallet.transferToken(TELEGRAM_ID, keyFromSeed(15), 1, mint)).rejects.toThrow(
      `Token mint ${mint} was not found`,
    );
    expect(lines(warnSpy)).toEqual([`⚠️ Unsupported token mint detected: ${mint}`]);
  });

  test("sends an SPL transfer with both account creations first", async () => {
    const mint = keyFromSeed(16);
    const wallet = walletWith({
      getAccountInfo: async (address: PublicKey) =>
        address.equals(mint) ? { owner: TOKEN_PROGRAM_ID } : null,
    });
    const sends = recordSends(wallet);
    const sender = await wallet.getKeyPair(TELEGRAM_ID);

    await wallet.transferToken(TELEGRAM_ID, keyFromSeed(17), 1, mint.toBase58());

    expect(lines(logSpy)).toContain(
      `🔍 Token ${mint.toBase58()} is SPL Token, using program ${TOKEN_PROGRAM_ID.toBase58()}`,
    );
    const [instructions, signers, options] = itemAt(sends.mock.calls, 0);
    expect(instructions.map((instruction) => instruction.programId)).toEqual([
      ASSOCIATED_TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID,
      TOKEN_PROGRAM_ID,
    ]);
    expect(signers).toEqual([sender]);
    expect(options).toEqual({ operationLabel: "Token transfer", onPrepared: undefined });
  });

  test("a prepared Token-2022 transfer is sent once", async () => {
    const mint = keyFromSeed(18);
    // The mint and both token accounts exist.
    const wallet = walletWith({ getAccountInfo: async () => ({ owner: TOKEN_2022_PROGRAM_ID }) });
    const sends = recordSends(wallet);
    const onPrepared = async () => {};

    await wallet.transferToken(TELEGRAM_ID, keyFromSeed(19), 1, mint.toBase58(), onPrepared);

    expect(lines(logSpy)).toContain(
      `🔍 Token ${mint.toBase58()} is Token-2022, using program ${TOKEN_2022_PROGRAM_ID.toBase58()}`,
    );
    const [instructions, , options] = itemAt(sends.mock.calls, 0);
    expect(instructions.map((instruction) => instruction.programId)).toEqual([
      TOKEN_2022_PROGRAM_ID,
    ]);
    expect(options).toEqual({ operationLabel: "Token transfer", onPrepared, maxResubmits: 0 });
  });
});

describe("transferSol", () => {
  test("sends one transfer, and only once when it is prepared", async () => {
    const wallet = walletWith({});
    const sends = recordSends(wallet);
    const sender = await wallet.getKeyPair(TELEGRAM_ID);
    const destination = keyFromSeed(20);
    const onPrepared = async () => {};

    await wallet.transferSol(TELEGRAM_ID, destination, 10);
    await wallet.transferSol(TELEGRAM_ID, destination, 10, onPrepared);

    const transfer = SystemProgram.transfer({
      fromPubkey: sender.publicKey,
      toPubkey: destination,
      lamports: 10,
    });
    expect(sends.mock.calls).toEqual([
      [[transfer], [sender], { operationLabel: "SOL transfer", onPrepared: undefined }],
      [[transfer], [sender], { operationLabel: "SOL transfer", onPrepared, maxResubmits: 0 }],
    ]);
  });
});

describe("getTransactionOutcome", () => {
  const outcomeFor = async (value: unknown) => {
    const reads: unknown[][] = [];
    const wallet = walletWith({
      getSignatureStatus: async (...args: unknown[]) => {
        reads.push(args);
        return { context: { slot: 1 }, value };
      },
    });
    return { outcome: await wallet.getTransactionOutcome("sig"), reads };
  };

  test("searches the transaction history", async () => {
    const { reads } = await outcomeFor(null);

    expect(reads).toEqual([["sig", { searchTransactionHistory: true }]]);
  });

  test("maps the status to an outcome", async () => {
    expect((await outcomeFor(null)).outcome).toBe("unknown");
    expect((await outcomeFor({ err: null, confirmationStatus: "processed" })).outcome).toBe(
      "unknown",
    );
    expect((await outcomeFor({ err: null, confirmationStatus: "confirmed" })).outcome).toBe(
      "confirmed",
    );
    expect((await outcomeFor({ err: null, confirmationStatus: "finalized" })).outcome).toBe(
      "confirmed",
    );
  });
});

describe("withdrawAllSol", () => {
  const withdrawWallet = (balance: number) =>
    walletWith({ ...feeRpc(5_000), getBalance: async () => balance });

  test("sends the balance minus the transfer fee and logs each step", async () => {
    const wallet = withdrawWallet(1_000_000_000);
    const sends = recordSends(wallet);
    const user = await wallet.getKeyPair(TELEGRAM_ID);
    const destination = keyFromSeed(21);

    const result = await wallet.withdrawAllSol(TELEGRAM_ID, destination);

    expect(result).toEqual({
      signature: "signature-1",
      nativeLamportsSent: 999_995_000,
      wsolLamportsSent: 0,
      totalLamportsSent: 999_995_000,
    });
    expect(sends.mock.calls).toEqual([
      [
        [
          SystemProgram.transfer({
            fromPubkey: user.publicKey,
            toPubkey: destination,
            lamports: 999_995_000,
          }),
        ],
        [user],
        { operationLabel: "Withdraw SOL" },
      ],
    ]);
    expect(lines(logSpy)).toEqual([
      "[Withdraw SOL] Native balance 1000000000 lamports (1.000000000 SOL)",
      "[Withdraw SOL] Estimated fee with transfer: 5000 lamports (0.000005000 SOL)",
      "[Withdraw SOL] Transfer plan: native 999995000 lamports (0.999995000 SOL)",
      "[Withdraw SOL] Sent withdraw-all transaction signature-1",
    ]);
  });

  test("rejects a balance that only covers the fee", async () => {
    const wallet = withdrawWallet(5_000);
    const sends = recordSends(wallet);

    await expect(wallet.withdrawAllSol(TELEGRAM_ID, keyFromSeed(22))).rejects.toThrow(
      "Not enough SOL to cover the transaction fee.",
    );
    expect(sends).not.toHaveBeenCalled();
  });
});
