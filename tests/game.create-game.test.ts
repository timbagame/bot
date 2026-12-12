import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import { getBase64EncodedWireTransaction, partiallySignTransactionWithSigners } from "@solana/kit";
import { __test_formatRateLimitWindow, GameManager } from "../src/utils/game";
import { Keypair, PublicKey, TransactionInstruction } from "#solana";
import { TOKEN_PROGRAM_ID } from "#token";
import { PDAManager } from "../src/utils/pda";
import { decodeGameTransaction } from "../src/utils/game-transaction";
import { getCachedPriceLookup } from "../src/utils/price-service";
import {
  GAME_CREATION_RATE_LIMIT_WINDOW_MS,
  MAX_ACTIVE_GAMES_PER_CREATOR,
  MAX_GAMES_PER_CREATOR_WINDOW,
  WSOL_MINT,
} from "../src/utils/constants";
import { contractCapabilities } from "../src/utils/contract-idl";
import { restoreContractVersion, withOtherContractVersion } from "./helpers/contract-version";
import { useInstantRecoveryBackoff } from "./helpers/timers";

useInstantRecoveryBackoff();

const TEST_ORACLE = await Keypair.generate();
const FIXED_PDA = new PublicKey("11111111111111111111111111111111");
const AMOUNT = 1_000_000;

async function signAsOracle(txBase64: string): Promise<string> {
  const signed = await partiallySignTransactionWithSigners(
    [TEST_ORACLE],
    decodeGameTransaction(txBase64),
  );
  return getBase64EncodedWireTransaction(signed);
}

function makeProgram(connection: any, accountOverrides: Record<string, unknown> = {}) {
  const programId = new PublicKey("BPFLoader1111111111111111111111111111111111");
  const captures: any = {};
  return {
    programId,
    provider: { connection },
    __captures: captures,
    methods: {
      createGame: (cfg: any) => ({
        accounts: (accs: any) => {
          captures.accounts = accs;
          captures.config = cfg;
          return {
            instruction: async () =>
              new TransactionInstruction({
                programId,
                keys: [
                  { pubkey: accs.game, isSigner: false, isWritable: true },
                  { pubkey: accs.creator, isSigner: true, isWritable: true },
                  { pubkey: accs.oracleOperator, isSigner: true, isWritable: false },
                ],
                data: Buffer.alloc(0),
              }),
          };
        },
      }),
      joinGame: () => ({
        accounts: (accs: any) => ({
          instruction: async () =>
            new TransactionInstruction({
              programId,
              keys: [
                { pubkey: accs.game, isSigner: false, isWritable: true },
                { pubkey: accs.player, isSigner: true, isWritable: true },
                {
                  pubkey: accs.oracleOperator ?? programId,
                  isSigner: Boolean(accs.oracleOperator),
                  isWritable: false,
                },
              ],
              data: Buffer.alloc(0),
            }),
        }),
      }),
    },
    account: {
      game: {
        fetch: async () => {
          const funds = captures.accounts.gameVaultCtx ?? captures.accounts.gameTokenCtx;
          return {
            creator: captures.accounts.creator,
            tokenMint: funds.tokenMint,
            gameType: captures.config.gameType,
            ticketAmount: captures.config.amount,
            totalAmount: captures.config.amount,
            maxTickets: captures.config.maxTickets,
            minTickets: captures.config.minTickets,
            ...accountOverrides,
          };
        },
      },
    },
  } as any;
}

type Harness = {
  gm: any;
  db: any;
  wallet: any;
  sendFullySigned: ReturnType<typeof vi.fn>;
};

type SetupOptions = {
  db?: Record<string, unknown>;
  wallet?: Record<string, unknown>;
  account?: Record<string, unknown>;
  tokenBalance?: number;
  solBalance?: number;
  gm?: Record<string, unknown>;
  confirm?: () => Promise<string>;
};

let originalGetGamePda: unknown;
let errorSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  originalGetGamePda = (PDAManager as any).getGamePDA;
  (PDAManager as any).getGamePDA = () => FIXED_PDA;
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  GameManager.resetForTest();
});

afterEach(() => {
  restoreContractVersion();
  (PDAManager as any).getGamePDA = originalGetGamePda;
  errorSpy.mockRestore();
  warnSpy.mockRestore();
  GameManager.resetForTest();
});

async function setup(options: SetupOptions = {}): Promise<Harness> {
  const connection = {
    getAccountInfo: async () => ({ owner: TOKEN_PROGRAM_ID }),
    getAccountInfoAndContext: async () => ({ value: null }),
    getParsedAccountInfo: async () => ({
      value: { data: { parsed: { info: { decimals: 6 } } } },
    }),
    getMinimumBalanceForRentExemption: async (size: number) => (size === 0 ? 890_880 : 1),
  } as any;
  const sendFullySigned = vi.fn(async () => "SIG");
  const wallet: any = {
    connection,
    getConnection: () => connection,
    getKeyPair: async () => await Keypair.generate(),
    getTokenMetadata: async () => ({ decimals: 6 }),
    getTokenBalance: async () => options.tokenBalance ?? 2_000_000,
    getBalance: async () => options.solBalance ?? 3_000_000,
    formatTokenBalance: (n: number, d: number) => (n / Math.pow(10, d)).toString(),
    formatSolBalance: (lamports: number) => (lamports / 1_000_000_000).toString(),
    getLatestBlockhash: async () => ({
      blockhash: PublicKey.default.toBase58(),
      lastValidBlockHeight: 1,
    }),
    sendFullySignedGameTransaction: sendFullySigned,
    ...options.wallet,
  };
  // Fill defaults into the caller's object so tests can keep asserting on their own handle.
  const db: any = options.db ?? {};
  const dbDefaults: Record<string, unknown> = {
    savePlayerMapping: () => {},
    saveGame: vi.fn(),
    saveGameParticipant: vi.fn(),
    countActiveGamesByCreator: () => 0,
    countRecentGamesByCreator: () => 0,
  };
  for (const [key, value] of Object.entries(dbDefaults)) {
    if (!(key in db)) db[key] = value;
  }
  const program = makeProgram(connection, options.account);
  const gm: any = GameManager.getInstance(program, wallet, db);
  gm.oracleClient = {
    requireTokenPolicy: async () => ({}),
    isHealthy: async () => true,
    generateGameSecrets: async () => ({
      randomHash: "f".repeat(64),
      oracleOperator: TEST_ORACLE.publicKey.toBase58(),
    }),
    signGameTransaction: signAsOracle,
    hexToBuffer: (hex: string) => Buffer.from(hex, "hex"),
  };
  gm.feeBudget = { getGameSafetyBufferLamports: async () => 800_000 };
  gm.getGameCreationRentLamports = async () => 0;
  gm.getNativeWalletReserveLamports = async () => 0;
  gm.resolveGameVaultAccounts = async () => ({
    tokenProgram: TOKEN_PROGRAM_ID,
    gameVault: (await Keypair.generate()).publicKey,
    gameVaultTokenAccount: (await Keypair.generate()).publicKey,
  });
  gm.deriveAta = async () => (await Keypair.generate()).publicKey;
  gm.confirmTransactionWithRecovery = options.confirm ?? (async () => "CONFIRMED_SIG");
  Object.assign(gm, options.gm);
  return { gm, db, wallet, sendFullySigned };
}

function create(
  gm: any,
  overrides: {
    gameType?: "coinflip" | "giveaway";
    parsed?: Record<string, unknown>;
    options?: Record<string, unknown>;
    chatId?: number | undefined;
    timeout?: number;
    requestTimestampMs?: number;
  } = {},
) {
  return gm.createGame(
    overrides.gameType ?? "coinflip",
    {
      amount: AMOUNT,
      tokenMint: PublicKey.default.toBase58(),
      tokenTicker: "TIMBA",
      isSol: false,
      ...overrides.parsed,
    },
    2,
    2,
    overrides.timeout ?? 60,
    1n,
    { isPrivate: false, ...overrides.options },
    "chatId" in overrides ? overrides.chatId : 8300,
    overrides.requestTimestampMs,
  );
}

const durableDb = (extra: Record<string, unknown> = {}): any => ({
  savePendingGameCreation: vi.fn(),
  claimPendingGameCreationSubmission: vi.fn(() => ({ acquired: true })),
  finishPendingGameCreationSubmission: vi.fn(() => true),
  ...extra,
});

describe("createGame early guards", () => {
  test("rejects a native SOL stake that was not explicitly requested as native", async () => {
    const { gm, wallet } = await setup();
    const getKeyPair = vi.spyOn(wallet, "getKeyPair");
    const result = await create(gm, { parsed: { isSol: true, requestedNativeSol: false } });
    expect(result.success).toBe(false);
    expect(result.error).toContain("Native SOL games must be routed through WSOL");
    expect(getKeyPair).not.toHaveBeenCalled();
  });

  test("rejects a request that is already being handled", async () => {
    const { gm, wallet } = await setup();
    const getKeyPair = vi.spyOn(wallet, "getKeyPair");
    gm.activeCreationRequestKeys.add("1:8300:55");
    const result = await create(gm, { options: { replyToMessageId: 55 } });
    expect(result).toEqual({
      success: false,
      error: "This game request is already being handled.",
    });
    expect(getKeyPair).not.toHaveBeenCalled();
    // The in-flight request that owns the key is left untouched.
    expect(gm.activeCreationRequestKeys.has("1:8300:55")).toBe(true);
  });
});

describe("createGame pending-creation persistence", () => {
  test("records the creation message against the prepared pending record", async () => {
    const setPendingCreationMessage = vi.fn();
    const db = durableDb({ setPendingCreationMessage });
    const { gm } = await setup({ db });
    const result = await create(gm, { options: { creationMessageId: 4242 } });
    expect(result.success).toBe(true);
    expect(setPendingCreationMessage).toHaveBeenCalledWith(FIXED_PDA.toBase58(), 4242);
  });

  test("writes the confirmed state conditionally and survives a failing state write", async () => {
    const setPendingGameCreationStateIfCurrent = vi.fn(() => {
      throw new Error("synthetic state write failure");
    });
    const db = durableDb({ setPendingGameCreationStateIfCurrent });
    const { gm } = await setup({ db });
    const result = await create(gm);
    expect(result.success).toBe(true);
    expect(setPendingGameCreationStateIfCurrent).toHaveBeenCalledTimes(1);
    const [address, expected, state, extra] = (setPendingGameCreationStateIfCurrent.mock.calls[0] ??
      []) as unknown[] as [string, string[], string, Record<string, unknown>];
    expect(address).toBe(FIXED_PDA.toBase58());
    expect(expected).toEqual(["submitted", "unknown", "confirmed"]);
    expect(state).toBe("confirmed");
    expect(extra).toMatchObject({
      clearSubmissionLease: true,
      expectedSignature: expect.any(String),
    });
    expect(errorSpy).toHaveBeenCalledWith(
      `Failed to update pending game creation state for ${FIXED_PDA.toBase58()}`,
      expect.objectContaining({ message: "synthetic state write failure" }),
    );
  });

  test("falls back to the plain state setter and logs when it throws", async () => {
    const setPendingGameCreationState = vi.fn(() => {
      throw new Error("synthetic setter failure");
    });
    const db = durableDb({ setPendingGameCreationState });
    const { gm } = await setup({ db });
    const result = await create(gm);
    expect(result.success).toBe(true);
    expect(setPendingGameCreationState).toHaveBeenCalledWith(
      FIXED_PDA.toBase58(),
      "confirmed",
      expect.objectContaining({ error: null }),
    );
    expect(errorSpy).toHaveBeenCalledWith(
      `Failed to update pending game creation state for ${FIXED_PDA.toBase58()}`,
      expect.objectContaining({ message: "synthetic setter failure" }),
    );
  });

  test("rewrites the whole record on older databases and logs when that fails", async () => {
    let writes = 0;
    const savePendingGameCreation = vi.fn((input: { state: string }) => {
      writes += 1;
      if (writes > 1) throw new Error(`synthetic rewrite failure for ${input.state}`);
    });
    const db = durableDb({ savePendingGameCreation });
    const { gm } = await setup({ db });
    const result = await create(gm);
    expect(result.success).toBe(true);
    expect(savePendingGameCreation).toHaveBeenCalledTimes(2);
    expect(savePendingGameCreation).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: "confirmed" }),
    );
    expect(errorSpy).toHaveBeenCalledWith(
      `Failed to update pending game creation for ${FIXED_PDA.toBase58()}`,
      expect.objectContaining({ message: "synthetic rewrite failure for confirmed" }),
    );
  });

  test("keeps the unknown state when confirmation fails after broadcast", async () => {
    const setPendingGameCreationState = vi.fn();
    const db = durableDb({ setPendingGameCreationState });
    const { gm } = await setup({
      db,
      confirm: async () => {
        throw new Error("synthetic confirmation failure");
      },
    });
    const result = await create(gm);
    expect(result).toEqual({
      success: false,
      gameAddress: FIXED_PDA.toBase58(),
      confirmedSignature: expect.any(String),
    });
    expect(setPendingGameCreationState).toHaveBeenCalledWith(
      FIXED_PDA.toBase58(),
      "unknown",
      expect.objectContaining({ error: "synthetic confirmation failure" }),
    );
    expect(db.saveGame).not.toHaveBeenCalled();
  });

  test("leaves a replaced intent to its durable worker instead of hydrating it", async () => {
    const db = durableDb({
      getPendingGameCreation: () => ({ transaction_signature: "REPLACEMENT_SIG" }),
    });
    const { gm } = await setup({ db });
    const result = await create(gm);
    expect(result).toEqual({
      success: false,
      gameAddress: FIXED_PDA.toBase58(),
      confirmedSignature: "REPLACEMENT_SIG",
    });
    expect(db.saveGame).not.toHaveBeenCalled();
    expect(db.saveGameParticipant).not.toHaveBeenCalled();
  });
});

describe("createGame submission admission", () => {
  test("refuses to broadcast when the intent was never durably prepared", async () => {
    const db = durableDb();
    const { gm, sendFullySigned } = await setup({ db });
    const result = await create(gm, { chatId: undefined });
    expect(result.success).toBe(false);
    expect(db.savePendingGameCreation).not.toHaveBeenCalled();
    expect(db.claimPendingGameCreationSubmission).not.toHaveBeenCalled();
    expect(sendFullySigned).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      "Failed to finish confirmed game creation",
      expect.objectContaining({ gameAddress: FIXED_PDA.toBase58() }),
      expect.objectContaining({
        message: "Game creation intent was not durably prepared before broadcast",
      }),
    );
  });

  test("fails closed when the database persists intents but cannot admit a submission", async () => {
    const db = durableDb({ claimPendingGameCreationSubmission: undefined });
    const { gm, sendFullySigned } = await setup({ db });
    const result = await create(gm);
    expect(result.success).toBe(false);
    expect(db.savePendingGameCreation).toHaveBeenCalledTimes(1);
    expect(sendFullySigned).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      "Failed to finish confirmed game creation",
      expect.anything(),
      expect.objectContaining({ message: "Durable game submission admission is unavailable" }),
    );
  });

  test("treats a double that loses its persistence writer after preparing as having no durable obligation", async () => {
    const db: any = durableDb({ claimPendingGameCreationSubmission: undefined });
    db.savePendingGameCreation = vi.fn(() => {
      // Simulates a database double whose pending writer is gone by admission time.
      delete db.savePendingGameCreation;
    });
    const { gm, sendFullySigned } = await setup({ db });
    const result = await create(gm);
    expect(result.success).toBe(true);
    expect(sendFullySigned).toHaveBeenCalledTimes(1);
    // Later state writes skip the missing writer instead of failing on it.
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test.each([
    [
      { acquired: false, reason: "lease_held" },
      "Game creation submission was not admitted (lease_held)",
    ],
    [undefined, "Game creation submission was not admitted (unavailable)"],
  ])("does not broadcast when admission is denied (%p)", async (claim, message) => {
    const db = durableDb({ claimPendingGameCreationSubmission: vi.fn(() => claim) });
    const { gm, sendFullySigned } = await setup({ db });
    const result = await create(gm);
    expect(result.success).toBe(false);
    expect(sendFullySigned).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      "Failed to finish confirmed game creation",
      expect.anything(),
      expect.objectContaining({ message }),
    );
  });

  test("never writes an unconditional state after a send when the lease cannot be finished", async () => {
    const setPendingGameCreationState = vi.fn();
    const db = durableDb({
      finishPendingGameCreationSubmission: undefined,
      setPendingGameCreationState,
    });
    const { gm } = await setup({ db });
    const result = await create(gm);
    expect(result.success).toBe(true);
    const states = setPendingGameCreationState.mock.calls.map((call) => (call as unknown[])[1]);
    expect(states).toEqual(["confirmed"]);
  });

  test("reports a thrown lease finish and keeps the creation recoverable", async () => {
    const finishPendingGameCreationSubmission = vi.fn(() => {
      throw new Error("synthetic finish failure");
    });
    const db = durableDb({ finishPendingGameCreationSubmission });
    const { gm } = await setup({ db });
    const result = await create(gm);
    // The broadcast still succeeded, so the foreground creation completes.
    expect(result.success).toBe(true);
    expect(errorSpy).toHaveBeenCalledWith(
      `Failed to finish pending game creation submission for ${FIXED_PDA.toBase58()}`,
      expect.objectContaining({ message: "synthetic finish failure" }),
    );
  });
});

describe("createGame funding checks", () => {
  test("warns about pending deposits when a wrapped SOL stake is still short", async () => {
    const { gm } = await setup({
      gm: {
        ensureWrappedSolBalance: async () => ({
          success: true,
          tokenBalance: AMOUNT - 1,
          solBalance: 3_000_000,
        }),
      },
    });
    const result = await create(gm, {
      parsed: { tokenMint: WSOL_MINT, tokenTicker: "WSOL", isSol: true, requestedNativeSol: true },
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain("Not enough WSOL");
    expect(result.error).toContain("wait for confirmation before trying again");
  });

  test("explains the shortfall when the balance only covers the stake", async () => {
    const swap = vi.fn();
    const { gm } = await setup({
      tokenBalance: AMOUNT,
      solBalance: 100_000,
      gm: { swapManager: { performJustInTimeSolSwap: swap } },
    });
    const result = await create(gm);
    expect(result.success).toBe(false);
    expect(result.error).toContain("You need about");
    expect(result.error).toContain("Your 1 TIMBA balance only covers the stake");
    expect(result.error).toContain("Add SOL or create a smaller game.");
    expect(swap).not.toHaveBeenCalled();
  });

  test("reports when the swap leaves too few tokens for the stake", async () => {
    let tokenCalls = 0;
    const { gm, sendFullySigned } = await setup({
      solBalance: 100_000,
      wallet: {
        getTokenBalance: async () => {
          tokenCalls += 1;
          return tokenCalls === 1 ? AMOUNT + 5_000 : AMOUNT - 5_000;
        },
      },
      gm: {
        swapManager: { performJustInTimeSolSwap: async () => ({ swapped: true }) },
      },
    });
    const result = await create(gm);
    expect(result.success).toBe(false);
    expect(result.error).toBe(
      "Swap completed but only 0.995 TIMBA remain, which is below the required 1. Please top up your tokens and try again.",
    );
    expect(sendFullySigned).not.toHaveBeenCalled();
  });

  test("creates the game when the swap leaves exactly the stake", async () => {
    let tokenCalls = 0;
    const { gm, sendFullySigned } = await setup({
      wallet: {
        getTokenBalance: async () => {
          tokenCalls += 1;
          return tokenCalls === 1 ? AMOUNT + 5_000 : AMOUNT;
        },
        getBalance: async (_id: bigint, opts?: { forceFresh?: boolean }) =>
          opts?.forceFresh ? 3_000_000 : 100_000,
      },
      gm: {
        swapManager: { performJustInTimeSolSwap: async () => ({ swapped: true }) },
      },
    });
    const result = await create(gm);
    expect(result.success).toBe(true);
    expect(sendFullySigned).toHaveBeenCalledTimes(1);
  });

  test("reports when the swap still leaves too little SOL", async () => {
    const getBalance = vi.fn(async (_id: bigint, opts?: { forceFresh?: boolean }) =>
      opts?.forceFresh ? 200_000 : 100_000,
    );
    const { gm, sendFullySigned } = await setup({
      tokenBalance: AMOUNT + 500_000,
      wallet: { getBalance },
      gm: {
        swapManager: { performJustInTimeSolSwap: async () => ({ swapped: true }) },
      },
    });
    const result = await create(gm);
    expect(result.success).toBe(false);
    expect(result.error).toContain("You need about 0.0006 SOL more to create this game.");
    expect(getBalance).toHaveBeenLastCalledWith(1n, { forceFresh: true });
    expect(sendFullySigned).not.toHaveBeenCalled();
  });
});

describe("createGame confirmed-account verification", () => {
  const mismatch = (message: string, account: Record<string, unknown> | (() => any)) =>
    [message, account] as const;

  test.each([
    mismatch("Confirmed game creator does not match the requesting wallet", {
      creator: { equals: () => false },
    }),
    mismatch("Confirmed game token mint does not match the requested token", {
      tokenMint: { equals: () => false },
    }),
    mismatch("Confirmed game account does not match the requested configuration", {
      maxTickets: 9,
    }),
    mismatch("Confirmed game account does not match the requested configuration", {
      gameType: { giveaway: {} },
    }),
    mismatch("Confirmed game account does not match the requested configuration", {
      ticketAmount: AMOUNT + 1,
    }),
    mismatch("Confirmed game account does not match the requested configuration", {
      minTickets: 3,
    }),
    mismatch("Confirmed game timeout does not match the requested configuration", {
      timeout: 61,
    }),
    mismatch("Confirmed game visibility does not match the requested configuration", {
      isPrivate: true,
    }),
  ])("rejects hydration when %s", async (message, account) => {
    const setPendingGameCreationState = vi.fn();
    const db = durableDb({ setPendingGameCreationState });
    const { gm } = await setup({
      db,
      account: account as Record<string, unknown>,
    });
    // creator/tokenMint of the default account are real keys, so only override those fields.
    const result = await create(gm);
    expect(result).toEqual({
      success: false,
      gameAddress: FIXED_PDA.toBase58(),
      confirmedSignature: "CONFIRMED_SIG",
    });
    expect(db.saveGame).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      "Failed to finish confirmed game creation",
      expect.anything(),
      expect.objectContaining({ message }),
    );
  });

  test.each([
    ["no timeout or visibility", { timeout: null, isPrivate: null }],
    ["the requested timeout and visibility", { timeout: 60, isPrivate: false }],
    ["limits stored as text", { maxTickets: "2", minTickets: "2", timeout: "60" }],
  ])("accepts a confirmed account with %s", async (_label, account) => {
    const db = durableDb();
    const { gm } = await setup({ db, account });
    const result = await create(gm);
    expect(result.success).toBe(true);
    expect(db.saveGame).toHaveBeenCalledTimes(1);
  });

  test("stores the on-chain creation timing and forwards it to the pending record", async () => {
    const setPendingGameCreationChainTiming = vi.fn();
    const db = durableDb({ setPendingGameCreationChainTiming });
    const { gm } = await setup({
      db,
      account: { createdAt: 1_700_000_000, timeout: 60 },
    });
    const result = await create(gm);
    expect(result.success).toBe(true);
    expect(setPendingGameCreationChainTiming).toHaveBeenCalledWith(
      FIXED_PDA.toBase58(),
      1_700_000_000_000,
      1_700_000_060_000,
      expect.any(Number),
    );
    const saveArgs = db.saveGame.mock.calls[0] as unknown[];
    expect(saveArgs.slice(-2)).toEqual([1_700_000_060_000, 1_700_000_000_000]);
  });

  test.each([
    ["a missing creation time", { createdAt: undefined, timeout: 60 }],
    ["a zero creation time", { createdAt: 0, timeout: 60 }],
    ["a negative creation time", { createdAt: -5, timeout: 60 }],
    ["an unreadable creation time", { createdAt: "soon", timeout: 60 }],
    ["a missing timeout", { createdAt: 1_700_000_000, timeout: undefined }],
  ])("keeps the requested timing when the account has %s", async (_label, account) => {
    const setPendingGameCreationChainTiming = vi.fn();
    const db = durableDb({ setPendingGameCreationChainTiming });
    const { gm } = await setup({ db, account });
    const result = await create(gm);
    expect(result.success).toBe(true);
    expect(setPendingGameCreationChainTiming).not.toHaveBeenCalled();
    const saveArgs = db.saveGame.mock.calls[0] as unknown[];
    expect(saveArgs.slice(-2)).toEqual([undefined, undefined]);
  });

  test("saves the chain timing when the database has no pending timing writer", async () => {
    const db = durableDb();
    const { gm } = await setup({ db, account: { createdAt: 1_700_000_000, timeout: 60 } });
    const result = await create(gm);
    expect(result.success).toBe(true);
    const saveArgs = db.saveGame.mock.calls[0] as unknown[];
    expect(saveArgs.slice(-2)).toEqual([1_700_000_060_000, 1_700_000_000_000]);
  });

  test("a failed hydration keeps the pending creation confirmed with its error", async () => {
    const setPendingGameCreationState = vi.fn();
    const db = durableDb({ setPendingGameCreationState });
    const { gm } = await setup({ db, account: { maxTickets: 9 } });
    const result = await create(gm);
    expect(result.success).toBe(false);
    expect(setPendingGameCreationState.mock.calls.at(-1)).toEqual([
      FIXED_PDA.toBase58(),
      "confirmed",
      expect.objectContaining({
        error: "Confirmed game account does not match the requested configuration",
      }),
    ]);
  });

  test("a failure before confirmation returns a user error and logs the game type", async () => {
    const failure = new Error("synthetic metadata failure");
    const db = durableDb();
    const { gm } = await setup({
      db,
      wallet: {
        getTokenMetadata: async () => {
          throw failure;
        },
      },
    });
    const result = await create(gm, { gameType: "giveaway" });
    expect(Object.keys(result).sort()).toEqual(["error", "success"]);
    expect(result.success).toBe(false);
    expect(typeof result.error).toBe("string");
    expect(result.error.length).toBeGreaterThan(0);
    expect(errorSpy).toHaveBeenCalledWith("Error in creating giveaway game:", failure);
    expect(db.saveGame).not.toHaveBeenCalled();
  });

  test("remembers the price used for the stake against the new game", async () => {
    const mint = (await Keypair.generate()).publicKey.toBase58();
    const { gm } = await setup();
    const result = await create(gm, {
      parsed: { tokenMint: mint, priceLookup: { price: 0.25, identifier: "fake-price" } },
    });
    expect(result.success).toBe(true);
    expect(gm.gamePriceCache.get(FIXED_PDA.toBase58())).toMatchObject({
      price: 0.25,
      identifier: "fake-price",
      tokenMint: mint,
    });
    expect(getCachedPriceLookup({ tokenMint: mint })?.price).toBe(0.25);
  });

  test("caches the price against WSOL for native SOL stakes", async () => {
    const { gm } = await setup({
      gm: {
        ensureWrappedSolBalance: async () => ({
          success: true,
          tokenBalance: 2_000_000,
          solBalance: 3_000_000,
        }),
      },
    });
    const result = await create(gm, {
      parsed: {
        tokenMint: WSOL_MINT,
        tokenTicker: "WSOL",
        isSol: true,
        requestedNativeSol: true,
        priceLookup: { price: 150, identifier: "fake-sol" },
      },
    });
    expect(result.success).toBe(true);
    expect(gm.gamePriceCache.get(FIXED_PDA.toBase58())).toMatchObject({
      price: 150,
      tokenMint: WSOL_MINT,
    });
  });
});

describe("createGame creator join", () => {
  const watchJoin = (gm: any) => {
    const joinGame = vi.spyOn(gm.program.methods, "joinGame");
    const buildJoinAccounts = vi.spyOn(gm, "buildJoinAccounts");
    return { joinGame, buildJoinAccounts };
  };

  test.each([
    ["public", false],
    ["private", true],
  ])("a %s giveaway does not join its creator", async (_label, isPrivate) => {
    const { gm, db } = await setup();
    const { joinGame, buildJoinAccounts } = watchJoin(gm);

    const result = await create(gm, { gameType: "giveaway", options: { isPrivate } });

    expect(result.success).toBe(true);
    expect(joinGame).not.toHaveBeenCalled();
    expect(buildJoinAccounts).not.toHaveBeenCalled();
    expect(db.saveGameParticipant).not.toHaveBeenCalled();
    expect(result.autoJoinResult).toBeUndefined();
  });

  test.each([
    ["public", false],
    ["private", true],
  ])("a %s coinflip joins its creator in the same transaction", async (_label, isPrivate) => {
    const { gm, db } = await setup();
    const { joinGame, buildJoinAccounts } = watchJoin(gm);

    const result = await create(gm, { gameType: "coinflip", options: { isPrivate } });

    expect(result.success).toBe(true);
    expect(joinGame).toHaveBeenCalledTimes(1);
    expect(buildJoinAccounts).toHaveBeenCalledTimes(1);
    expect(db.saveGameParticipant).toHaveBeenCalledTimes(1);
    expect(db.saveGameParticipant).toHaveBeenCalledWith(
      FIXED_PDA.toBase58(),
      "1",
      expect.any(String),
      expect.objectContaining({ status: "confirmed", joinSignature: "CONFIRMED_SIG" }),
    );
    expect(result.autoJoinResult).toEqual({ success: true });
  });
});

const DEFINITIVE_FAILURE = "Transaction simulation failed: custom program error";
const failingSend = (message: string) =>
  vi.fn(async () => {
    throw new Error(message);
  });
/** A database double whose pending writer and lease helpers are gone after the prepared write. */
const writerLosingDb = (extra: Record<string, unknown> = {}): any => {
  const db: any = durableDb({ claimPendingGameCreationSubmission: undefined, ...extra });
  db.savePendingGameCreation = vi.fn(() => {
    delete db.savePendingGameCreation;
  });
  return db;
};
const confirmedShape = { success: false, gameAddress: FIXED_PDA.toBase58() };

describe("createGame request checks", () => {
  test("the native SOL error explains both lines", async () => {
    const { gm } = await setup();
    const result = await create(gm, { parsed: { isSol: true, requestedNativeSol: false } });
    expect(result).toEqual({
      success: false,
      error:
        "❌ Native SOL games must be routed through WSOL.\n" +
        "Please retry using SOL (auto-wrapped) or another SPL token.",
    });
  });

  test("a game without a visibility choice is private", async () => {
    const db = durableDb();
    const { gm } = await setup({ db });
    const result = await create(gm, { gameType: "giveaway", options: { isPrivate: undefined } });
    expect(result.success).toBe(true);
    expect(gm.program.__captures.config.isPrivate).toBe(true);
    expect(db.savePendingGameCreation.mock.calls[0][0].isPrivate).toBe(true);
  });

  test("a reply without a chat has no request key", async () => {
    const { gm } = await setup();
    gm.activeCreationRequestKeys.add("1:undefined:55");
    const result = await create(gm, { chatId: undefined, options: { replyToMessageId: 55 } });
    expect(result.success).toBe(true);
  });

  test("the request key and the game address are held only while the creation runs", async () => {
    let held: unknown[] = [];
    const { gm } = await setup({
      wallet: {
        sendFullySignedGameTransaction: vi.fn(async () => {
          held = [
            gm.activeCreationRequestKeys.has("1:8300:55"),
            gm.foregroundCreationGames.has(FIXED_PDA.toBase58()),
          ];
          return "SIG";
        }),
      },
    });
    const result = await create(gm, { options: { replyToMessageId: 55 } });
    expect(result.success).toBe(true);
    expect(held).toEqual([true, true]);
    expect([...gm.activeCreationRequestKeys]).toEqual([]);
    expect([...gm.foregroundCreationGames]).toEqual([]);
  });

  test("a creation without a reply holds no request key", async () => {
    const { gm } = await setup();
    await create(gm);
    expect(gm.activeCreationRequestKeys.size).toBe(0);
  });

  test("a request that the database already holds is refused", async () => {
    const { gm, sendFullySigned } = await setup({ gm: { hasGameCreationRequest: () => true } });
    const result = await create(gm, { options: { replyToMessageId: 55 } });
    expect(result).toEqual({
      success: false,
      error: "This game request has already been submitted.",
    });
    expect(sendFullySigned).not.toHaveBeenCalled();
  });

  test("the active game limit counts the games in flight", async () => {
    const { gm } = await setup({
      db: { countActiveGamesByCreator: () => MAX_ACTIVE_GAMES_PER_CREATOR - 1 },
      gm: { getInFlightCreations: () => 2 },
    });
    const result = await create(gm);
    expect(result.error).toBe(
      `Active game limit reached. You currently have ${MAX_ACTIVE_GAMES_PER_CREATOR + 1} active games (maximum ${MAX_ACTIVE_GAMES_PER_CREATOR}). Finish or cancel an existing game before creating a new one.`,
    );
  });

  const rateLimitText = (total: number) =>
    `Game creation rate limit reached. You have ${total} game creations in the last ${__test_formatRateLimitWindow(
      GAME_CREATION_RATE_LIMIT_WINDOW_MS,
    )} (maximum ${MAX_GAMES_PER_CREATOR_WINDOW}). Please wait before creating a new game.`;

  test.each([
    ["no pending requests", 0, ""],
    ["a pending request", 1, " Some requests are still processing."],
  ])("the rate limit message with %s", async (_label, pending, suffix) => {
    const { gm } = await setup({
      db: { countRecentGamesByCreator: () => MAX_GAMES_PER_CREATOR_WINDOW },
      gm: { prunePendingCreationRequests: () => pending },
    });
    const result = await create(gm);
    expect(result).toEqual({
      success: false,
      error: rateLimitText(MAX_GAMES_PER_CREATOR_WINDOW + pending) + suffix,
    });
  });
});

describe("createGame prepared record", () => {
  test("the prepared record holds the whole request", async () => {
    const db = durableDb();
    const { gm } = await setup({ db });
    const requestTimestampMs = Date.now() - 5_000;
    const result = await create(gm, {
      options: { replyToMessageId: 55 },
      requestTimestampMs,
    });
    expect(result.success).toBe(true);
    expect(db.savePendingGameCreation.mock.calls[0][0]).toEqual({
      gameAddress: FIXED_PDA.toBase58(),
      creatorTelegramId: "1",
      creatorDisplayName: null,
      amount: AMOUNT,
      gameType: "coinflip",
      tokenMint: PublicKey.default.toBase58(),
      tokenTicker: "TIMBA",
      maxPlayers: 2,
      minPlayers: 2,
      chatId: 8300,
      timeoutSeconds: 60,
      expiresAt: requestTimestampMs + 60_000,
      transactionSignature: expect.any(String),
      state: "prepared",
      isPrivate: false,
      transactionBlockhash: PublicKey.default.toBase58(),
      lastValidBlockHeight: 1,
      signedTransactionBase64: expect.any(String),
      replyToMessageId: 55,
    });
  });

  test("a request time before 1970 counts from zero", async () => {
    const db = durableDb();
    const { gm } = await setup({ db });
    await create(gm, { requestTimestampMs: -5_000 });
    expect(db.savePendingGameCreation.mock.calls[0][0]).toMatchObject({
      expiresAt: 60_000,
      replyToMessageId: null,
    });
  });

  test("a creation without a creation message records no message", async () => {
    const setPendingCreationMessage = vi.fn();
    const { gm } = await setup({ db: durableDb({ setPendingCreationMessage }) });
    expect((await create(gm)).success).toBe(true);
    expect(setPendingCreationMessage).not.toHaveBeenCalled();
  });

  test("a database without a creation message writer still creates the game", async () => {
    const { gm } = await setup({ db: durableDb() });
    const result = await create(gm, { options: { creationMessageId: 4242 } });
    expect(result.success).toBe(true);
  });

  test("a game in chat 0 is never prepared and so never sent", async () => {
    const db = durableDb();
    const { gm, sendFullySigned } = await setup({ db });
    const result = await create(gm, { chatId: 0 });
    expect(result).toEqual({ ...confirmedShape, confirmedSignature: expect.any(String) });
    expect(db.savePendingGameCreation).not.toHaveBeenCalled();
    expect(sendFullySigned).not.toHaveBeenCalled();
  });

  test("a denied admission keeps the prepared record as it is", async () => {
    const setPendingGameCreationStateIfCurrent = vi.fn();
    const db = durableDb({
      claimPendingGameCreationSubmission: vi.fn(() => ({ acquired: false, reason: "lease_held" })),
      setPendingGameCreationStateIfCurrent,
    });
    const { gm } = await setup({ db });
    await create(gm);
    expect(db.savePendingGameCreation).toHaveBeenCalledTimes(1);
    expect(setPendingGameCreationStateIfCurrent).not.toHaveBeenCalled();
  });

  test("a database without pending records logs no state write", async () => {
    const { gm } = await setup();
    expect((await create(gm)).success).toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe("createGame submission lease", () => {
  test("the lease runs for two minutes and is finished as submitted", async () => {
    const setPendingGameCreationStateIfCurrent = vi.fn();
    const db = durableDb({ setPendingGameCreationStateIfCurrent });
    const { gm } = await setup({ db });
    expect((await create(gm)).success).toBe(true);
    const [address, leaseId, expiresAt, now] = db.claimPendingGameCreationSubmission.mock.calls[0];
    expect(address).toBe(FIXED_PDA.toBase58());
    expect(typeof leaseId).toBe("string");
    expect(expiresAt - now).toBeGreaterThan(119_000);
    expect(expiresAt - now).toBeLessThanOrEqual(120_000);
    expect(db.finishPendingGameCreationSubmission).toHaveBeenCalledWith(
      FIXED_PDA.toBase58(),
      leaseId,
      "submitted",
      { error: null, now: expect.any(Number) },
    );
    // A finished lease is not sent again with the confirmed state.
    expect(setPendingGameCreationStateIfCurrent).toHaveBeenCalledWith(
      FIXED_PDA.toBase58(),
      expect.anything(),
      "confirmed",
      expect.objectContaining({ submissionLeaseId: null }),
    );
  });

  test("a lease that is not finished stays with the confirmed state", async () => {
    const setPendingGameCreationStateIfCurrent = vi.fn();
    const db = durableDb({
      setPendingGameCreationStateIfCurrent,
      finishPendingGameCreationSubmission: vi.fn(() => false),
    });
    const { gm } = await setup({ db });
    expect((await create(gm)).success).toBe(true);
    const leaseId = db.claimPendingGameCreationSubmission.mock.calls[0][1];
    expect(setPendingGameCreationStateIfCurrent).toHaveBeenCalledWith(
      FIXED_PDA.toBase58(),
      expect.anything(),
      "confirmed",
      expect.objectContaining({ submissionLeaseId: leaseId }),
    );
  });

  test("a failed send finishes the lease as unknown with the error", async () => {
    const db = durableDb();
    const { gm } = await setup({
      db,
      wallet: { sendFullySignedGameTransaction: failingSend("rpc down") },
    });
    const result = await create(gm);
    expect(result).toEqual({ ...confirmedShape, confirmedSignature: expect.any(String) });
    expect(db.finishPendingGameCreationSubmission).toHaveBeenCalledWith(
      FIXED_PDA.toBase58(),
      expect.any(String),
      "unknown",
      { error: "rpc down", now: expect.any(Number) },
    );
  });

  test("a send that fails for sure on a database without pending records returns the error", async () => {
    const { gm } = await setup({
      wallet: { sendFullySignedGameTransaction: failingSend(DEFINITIVE_FAILURE) },
    });
    const result = await create(gm);
    expect(Object.keys(result).sort()).toEqual(["error", "success"]);
    expect(result.success).toBe(false);
  });

  test("a send that may have landed on a database without pending records keeps the game", async () => {
    const { gm } = await setup({
      wallet: { sendFullySignedGameTransaction: failingSend("rpc down") },
    });
    const result = await create(gm);
    expect(result).toEqual({ ...confirmedShape, confirmedSignature: expect.any(String) });
  });

  test.each([
    ["has no lease finish", { finishPendingGameCreationSubmission: undefined }],
    [
      "fails to finish the lease",
      {
        finishPendingGameCreationSubmission: vi.fn(() => {
          throw new Error("synthetic finish failure");
        }),
      },
    ],
  ])("a send that fails for sure on a database that %s stays submitted", async (_label, extra) => {
    const setPendingGameCreationStateIfCurrent = vi.fn();
    const db = durableDb({ setPendingGameCreationStateIfCurrent, ...extra });
    const { gm } = await setup({
      db,
      wallet: { sendFullySignedGameTransaction: failingSend(DEFINITIVE_FAILURE) },
    });
    const result = await create(gm);
    expect(result).toEqual({ ...confirmedShape, confirmedSignature: expect.any(String) });
    expect(setPendingGameCreationStateIfCurrent.mock.calls.map((call) => call[2])).toEqual([
      "submitted",
    ]);
  });

  test("a database without a lease finish logs no finish error", async () => {
    const { gm } = await setup({
      db: durableDb({ finishPendingGameCreationSubmission: undefined }),
    });
    expect((await create(gm)).success).toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("a writer-losing double without a lease writes each state itself", async () => {
    const setPendingGameCreationStateIfCurrent = vi.fn();
    const { gm } = await setup({ db: writerLosingDb({ setPendingGameCreationStateIfCurrent }) });
    expect((await create(gm)).success).toBe(true);
    expect(setPendingGameCreationStateIfCurrent.mock.calls.map((call) => call[2])).toEqual([
      "submitted",
      "confirmed",
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("a writer-losing double that fails for sure clears the lease and returns the error", async () => {
    const setPendingGameCreationStateIfCurrent = vi.fn();
    const { gm } = await setup({
      db: writerLosingDb({ setPendingGameCreationStateIfCurrent }),
      wallet: { sendFullySignedGameTransaction: failingSend(DEFINITIVE_FAILURE) },
    });
    const result = await create(gm);
    expect(Object.keys(result).sort()).toEqual(["error", "success"]);
    expect(setPendingGameCreationStateIfCurrent).toHaveBeenCalledTimes(1);
    expect(setPendingGameCreationStateIfCurrent.mock.calls[0]).toEqual([
      FIXED_PDA.toBase58(),
      ["submitted", "unknown"],
      "failed",
      {
        error: DEFINITIVE_FAILURE,
        now: expect.any(Number),
        clearSubmissionLease: true,
        submissionLeaseId: null,
        expectedSignature: expect.any(String),
      },
    ]);
  });
});

describe("createGame confirmation", () => {
  test("the confirmation waits once for the creation", async () => {
    const confirm = vi.fn(async () => "CONFIRMED_SIG");
    const { gm } = await setup({ confirm });
    expect((await create(gm)).success).toBe(true);
    expect(confirm).toHaveBeenCalledWith("SIG", FIXED_PDA, "Game creation", undefined, undefined, {
      retryDelays: [],
    });
  });

  test("a failed confirmation writes the unknown state once", async () => {
    const setPendingGameCreationStateIfCurrent = vi.fn();
    const db = durableDb({ setPendingGameCreationStateIfCurrent });
    const { gm } = await setup({
      db,
      confirm: async () => {
        throw new Error("synthetic confirmation failure");
      },
    });
    await create(gm);
    expect(setPendingGameCreationStateIfCurrent.mock.calls).toEqual([
      [
        FIXED_PDA.toBase58(),
        ["submitted", "unknown"],
        "unknown",
        {
          error: "synthetic confirmation failure",
          now: expect.any(Number),
          clearSubmissionLease: false,
          submissionLeaseId: null,
          expectedSignature: expect.any(String),
        },
      ],
    ]);
  });

  test("a failure after the send and before the confirmed state keeps it submitted", async () => {
    const setPendingGameCreationStateIfCurrent = vi.fn();
    const db = durableDb({
      setPendingGameCreationStateIfCurrent,
      getPendingGameCreation: () => {
        throw new Error("synthetic read failure");
      },
    });
    const { gm } = await setup({ db });
    const result = await create(gm);
    expect(result).toEqual({ ...confirmedShape, confirmedSignature: expect.any(String) });
    expect(setPendingGameCreationStateIfCurrent.mock.calls.map((call) => call[2])).toEqual([
      "submitted",
    ]);
  });

  test("a pending record with the same signature is this creation", async () => {
    const db = durableDb({ getPendingGameCreation: () => ({ transaction_signature: "SIG" }) });
    const { gm } = await setup({ db });
    const result = await create(gm);
    expect(result.success).toBe(true);
    expect(db.saveGame).toHaveBeenCalledTimes(1);
  });
});

describe("createGame funding inputs", () => {
  const checksTokenPolicy = async () => {
    const requireTokenPolicy = vi.fn(async (_mint: string, _amount: bigint) => ({}));
    const { gm } = await setup();
    gm.oracleClient.requireTokenPolicy = requireTokenPolicy;
    expect((await create(gm)).success).toBe(true);
    expect(requireTokenPolicy.mock.calls).toEqual(
      contractCapabilities.oracleTokenPolicy
        ? [[PublicKey.default.toBase58(), BigInt(AMOUNT)]]
        : [],
    );
  };

  test("the oracle token policy is checked only when the contract has it", checksTokenPolicy);

  test("the token policy check follows the other contract version too", () =>
    withOtherContractVersion(checksTokenPolicy));

  test("a native SOL request wraps SOL for the creation", async () => {
    const ensureWrappedSolBalance = vi.fn(async () => ({
      success: false,
      error: "synthetic wrap failure",
    }));
    const { gm } = await setup({ gm: { ensureWrappedSolBalance } });
    const result = await create(gm, { parsed: { requestedNativeSol: true } });
    expect(result).toEqual({ success: false, error: "synthetic wrap failure" });
    expect(ensureWrappedSolBalance).toHaveBeenCalledWith(
      1n,
      AMOUNT,
      2_000_000,
      3_000_000,
      "create",
      expect.any(Number),
    );
  });

  test("the funding plan uses the balances after the wrap", async () => {
    const { gm } = await setup({
      gm: {
        ensureWrappedSolBalance: async () => ({
          success: true,
          tokenBalance: AMOUNT,
          solBalance: 100_000,
        }),
      },
    });
    const result = await create(gm, {
      parsed: { tokenMint: WSOL_MINT, tokenTicker: "WSOL", isSol: true, requestedNativeSol: true },
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain("Your 1 WSOL balance only covers the stake");
  });

  test("a token stake that is short does not mention SOL deposits", async () => {
    const { gm } = await setup({ tokenBalance: AMOUNT / 2 });
    const result = await create(gm);
    expect(result).toEqual({
      success: false,
      error:
        "❌ Not enough TIMBA. You have 0.5 but need 1. Add more TIMBA or lower the amount and try again.",
    });
    expect(warnSpy.mock.calls.map((call: unknown[]) => call[0])).toContainEqual(
      expect.stringMatching(
        /^⚠️ Token balance check failed \(TIMBA\)\. have=0\.5 TIMBA, need=1TIMBA, detected SOL=\S+$/,
      ),
    );
  });

  test("a token balance equal to the stake is enough", async () => {
    const { gm } = await setup({ tokenBalance: AMOUNT });
    expect((await create(gm)).success).toBe(true);
  });

  test("the swap names the game it funds", async () => {
    const performJustInTimeSolSwap = vi.fn(async (_request: { logContext: string }) => ({
      swapped: false,
    }));
    const { gm } = await setup({
      solBalance: 100_000,
      gm: { swapManager: { performJustInTimeSolSwap } },
    });
    const result = await create(gm, { gameType: "giveaway" });
    expect(result.error).toBe(
      "Unable to top up SOL balance automatically. Add SOL manually and try again.",
    );
    expect(performJustInTimeSolSwap).toHaveBeenCalledWith(
      expect.objectContaining({ logContext: "create giveaway game" }),
    );
  });

  test("a fresh SOL balance equal to the need is enough after a swap", async () => {
    const { gm: planner } = await setup();
    const required = planner.buildGameFundingPlan({
      currentSolLamports: 100_000,
      gameDepositLamports: 0,
      feeSafetyReserveLamports: 800_000,
      retainedWalletReserveLamports: 0,
      stakeRaw: AMOUNT,
      tokenBalanceRaw: AMOUNT + 500_000,
    }).requiredSolLamports;
    GameManager.resetForTest();
    const { gm } = await setup({
      tokenBalance: AMOUNT + 500_000,
      wallet: {
        getBalance: async (_id: bigint, opts?: { forceFresh?: boolean }) =>
          opts?.forceFresh ? required : 100_000,
      },
      gm: { swapManager: { performJustInTimeSolSwap: async () => ({ swapped: true }) } },
    });
    expect((await create(gm)).success).toBe(true);
  });

  test("the creator wallet is mapped to the player", async () => {
    const savePlayerMapping = vi.fn();
    const { gm } = await setup({ db: { savePlayerMapping } });
    expect((await create(gm)).success).toBe(true);
    expect(savePlayerMapping).toHaveBeenCalledWith(expect.any(String), "1");
  });
});

describe("createGame creator join signer", () => {
  /** A join instruction whose third key is the player, so the public placeholder shows. */
  const captureJoin = (gm: any) => {
    const captured: { instruction?: TransactionInstruction } = {};
    gm.program.methods.joinGame = () => ({
      accounts: (accs: any) => ({
        instruction: async () => {
          captured.instruction = new TransactionInstruction({
            programId: gm.program.programId,
            keys: [
              { pubkey: accs.game, isSigner: false, isWritable: true },
              { pubkey: accs.player, isSigner: true, isWritable: true },
              { pubkey: accs.oracleOperator ?? accs.player, isSigner: true, isWritable: false },
            ],
            data: Buffer.alloc(0),
          });
          return captured.instruction;
        },
      }),
    });
    return captured;
  };

  test("a public coinflip puts the program placeholder in the oracle signer slot", async () => {
    const { gm } = await setup();
    const captured = captureJoin(gm);
    expect((await create(gm)).success).toBe(true);
    expect(captured.instruction?.keys[2]).toEqual({
      pubkey: gm.program.programId,
      isSigner: false,
      isWritable: false,
    });
  });

  test("a private coinflip keeps the oracle signer", async () => {
    const { gm } = await setup();
    const captured = captureJoin(gm);
    expect((await create(gm, { options: { isPrivate: true } })).success).toBe(true);
    expect(captured.instruction?.keys[2]).toEqual({
      pubkey: TEST_ORACLE.publicKey,
      isSigner: true,
      isWritable: false,
    });
  });
});
