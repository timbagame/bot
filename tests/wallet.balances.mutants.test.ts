import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Connection, PublicKey, SystemProgram } from "#solana";
import {
  AccountLayout,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddress,
} from "#token";
import {
  WalletManager,
  type KnownTokenDefinition,
  type WalletTokenBalance,
  type WalletTokenCensus,
} from "../src/utils/wallet";
import type { TokenDatabase } from "../src/utils/token-database";
import { WSOL_MINT } from "../src/utils/token-registry";
import { fake, type FakeMembers } from "./helpers/fakes";
import { stubInstantTimers, withinTestDeadline } from "./helpers/timers";

const mnemonic =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const USER = 21n;
const context = { slot: 1n };
const METADATA_TIMEOUT_MS = 5_000;

const mintAddress = (fill: number) => new PublicKey(new Uint8Array(32).fill(fill)).toBase58();
const MINT_A = mintAddress(1);
const MINT_B = mintAddress(2);
const MINT_C = mintAddress(3);
const MINT_D = mintAddress(4);

let log: ReturnType<typeof spyOn<Console, "log">>;
let warn: ReturnType<typeof spyOn<Console, "warn">>;
let error: ReturnType<typeof spyOn<Console, "error">>;
beforeEach(() => {
  log = spyOn(console, "log").mockImplementation(() => {});
  warn = spyOn(console, "warn").mockImplementation(() => {});
  error = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  log.mockRestore();
  warn.mockRestore();
  error.mockRestore();
});

/** Each read is one second after the last one, so the per-wallet throttle never waits. */
function walletWith(rpc: FakeMembers<Connection>) {
  let now = 1_000_000_000_000;
  return WalletManager.createForTest(mnemonic, {
    connection: fake<Connection>(rpc),
    timeNow: () => (now += 1_000),
    tokenDb: fake<TokenDatabase>({ setTokenProgramId: () => {} }),
  });
}

const expireSoon = () => new Promise((resolve) => setTimeout(resolve, 5));

const known = (mint: string, ticker: string): KnownTokenDefinition => ({
  token_mint: mint,
  token_ticker: ticker,
  decimals: 6,
  token_program_id: TOKEN_PROGRAM_ID.toBase58(),
});

const parsedAccount = (mint: string, amount: string, fill: number) => ({
  pubkey: new PublicKey(new Uint8Array(32).fill(100 + fill)),
  account: { data: { parsed: { info: { mint, tokenAmount: { amount, decimals: 6 } } } } },
});

/** No ATA account exists, so discovery returns the given SPL token accounts. */
function discoveryRpc(accounts: ReturnType<typeof parsedAccount>[]) {
  const calls = { ata: 0, discovery: 0 };
  const rpc = {
    getMultipleAccountsInfo: async (keys: PublicKey[]) => {
      calls.ata++;
      return keys.map(() => null);
    },
    getParsedTokenAccountsByOwner: async (_owner: PublicKey, filter: { programId: PublicKey }) => {
      calls.discovery++;
      return { context, value: filter.programId.equals(TOKEN_PROGRAM_ID) ? accounts : [] };
    },
  };
  return { rpc, calls };
}

const balance = (mint: string, ticker: string): WalletTokenBalance => ({
  mint,
  ticker,
  balance: 1,
  decimals: 0,
  rawBalance: "1",
  lamports: 1n,
  formattedBalance: "1",
  decimalBalance: 1,
});

const tickers = (balances: WalletTokenBalance[]) =>
  balances.map((entry) => [entry.mint, entry.ticker]);

describe("ticker metadata for wallet token balances", () => {
  test("only tokens without a usable ticker load metadata, and wrapped SOL never does", async () => {
    const { rpc } = discoveryRpc([
      parsedAccount(MINT_A, "10", 1),
      parsedAccount(MINT_B, "20", 2),
      parsedAccount(MINT_C, "30", 3),
      parsedAccount(WSOL_MINT, "40", 4),
    ]);
    const wallet = walletWith(rpc);
    // A token row from storage can miss its ticker.
    const noTicker: KnownTokenDefinition = JSON.parse(
      JSON.stringify({ token_mint: MINT_B, decimals: 6 }),
    );
    const metadata = spyOn(wallet, "getFullTokenMetadata").mockImplementation(async (mint) => ({
      decimals: 6,
      symbol: `M${mint.slice(0, 3)}`,
    }));

    const result = await wallet.getAllWalletTokenBalances(USER, [
      known(MINT_A, " unknown "),
      noTicker,
      known(MINT_C, "REAL"),
      known(WSOL_MINT, ""),
    ]);

    expect(metadata.mock.calls.map(([mint]) => mint)).toEqual([MINT_A, MINT_B]);
    expect(tickers(result)).toEqual([
      [MINT_A, `M${MINT_A.slice(0, 3)}`],
      [MINT_B, `M${MINT_B.slice(0, 3)}`],
      [MINT_C, "REAL"],
      [WSOL_MINT, "WSOL"],
    ]);
  });

  test("a metadata lookup that never settles times out and keeps the stored ticker", async () => {
    const timers = stubInstantTimers((delayMs) => delayMs === METADATA_TIMEOUT_MS);
    try {
      const { rpc } = discoveryRpc([parsedAccount(MINT_A, "10", 1)]);
      const wallet = walletWith(rpc);
      spyOn(wallet, "getFullTokenMetadata").mockImplementation(() => new Promise(() => {}));

      const result = await withinTestDeadline(
        wallet.getAllWalletTokenBalances(USER, [known(MINT_A, "UNKNOWN")]),
        "metadata timeout",
      );

      expect(tickers(result)).toEqual([[MINT_A, "UNKNOWN"]]);
      expect(timers.delays).toContain(METADATA_TIMEOUT_MS);
      const timeouts = error.mock.calls.filter(([message]) =>
        String(message).startsWith(`❌ Error fetching metadata for ${MINT_A}`),
      );
      expect(timeouts.length).toBeGreaterThan(0);
      for (const [, reason] of timeouts) {
        expect(reason).toEqual(new Error("Token metadata lookup timed out"));
      }
    } finally {
      timers.restore();
    }
  });

  test("a finished metadata lookup cancels its timeout timer", async () => {
    const setTimer = spyOn(globalThis, "setTimeout");
    const clearTimer = spyOn(globalThis, "clearTimeout");
    try {
      const { rpc } = discoveryRpc([parsedAccount(MINT_A, "10", 1)]);
      const wallet = walletWith(rpc);
      spyOn(wallet, "getFullTokenMetadata").mockResolvedValue({ decimals: 6, symbol: "AAA" });

      await wallet.getAllWalletTokenBalances(USER, [known(MINT_A, "UNKNOWN")]);

      const timeoutTimers = setTimer.mock.calls.flatMap(([, delayMs], index) =>
        delayMs === METADATA_TIMEOUT_MS ? [setTimer.mock.results[index]?.value] : [],
      );
      expect(timeoutTimers.length).toBeGreaterThan(0);
      const cleared: unknown[] = clearTimer.mock.calls.map(([timer]) => timer);
      for (const timer of timeoutTimers) expect(cleared).toContain(timer);
    } finally {
      setTimer.mockRestore();
      clearTimer.mockRestore();
    }
  });

  test("discovered tokens load their metadata together before the balances are built", async () => {
    const timers = stubInstantTimers((delayMs) => delayMs === METADATA_TIMEOUT_MS);
    try {
      const { rpc } = discoveryRpc([
        parsedAccount(MINT_A, "10", 1),
        parsedAccount(MINT_B, "20", 2),
      ]);
      const wallet = walletWith(rpc);
      // Each lookup settles only once both lookups have started.
      const bothStarted = Promise.withResolvers<void>();
      let started = 0;
      spyOn(wallet, "getFullTokenMetadata").mockImplementation(async (mint) => {
        started++;
        if (started === 2) bothStarted.resolve();
        await bothStarted.promise;
        return { decimals: 6, symbol: mint === MINT_A ? "AAA" : "BBB" };
      });

      const result = await withinTestDeadline(
        wallet.getAllWalletTokenBalances(USER, [
          known(MINT_A, "UNKNOWN"),
          known(MINT_B, "UNKNOWN"),
        ]),
        "concurrent metadata prefetch",
      );

      expect(tickers(result)).toEqual([
        [MINT_A, "AAA"],
        [MINT_B, "BBB"],
      ]);
    } finally {
      timers.restore();
    }
  });
});

describe("wallet token census and cache", () => {
  test("no known tokens means no RPC read and an incomplete census", async () => {
    const { rpc, calls } = discoveryRpc([parsedAccount(MINT_A, "10", 1)]);
    const wallet = walletWith(rpc);
    const censuses: WalletTokenCensus[] = [];

    const result = await wallet.getAllWalletTokenBalances(USER, [], {
      onCensus: (census) => censuses.push(census),
    });

    expect(result).toEqual([]);
    expect(calls).toEqual({ ata: 0, discovery: 0 });
    expect(censuses).toEqual([{ complete: false, heldMints: [], scannedMints: [] }]);
  });

  test("discovery reports every scanned mint and only the held ones as held", async () => {
    const { rpc } = discoveryRpc([parsedAccount(MINT_A, "10", 1), parsedAccount(MINT_B, "0", 2)]);
    const wallet = walletWith(rpc);
    const censuses: WalletTokenCensus[] = [];

    const result = await wallet.getAllWalletTokenBalances(
      USER,
      [known(MINT_A, "AAA"), known(MINT_B, "BBB")],
      { onCensus: (census) => censuses.push(census) },
    );

    expect(tickers(result)).toEqual([[MINT_A, "AAA"]]);
    expect(censuses).toEqual([
      { complete: true, heldMints: [MINT_A], scannedMints: [MINT_A, MINT_B] },
    ]);
    expect(log.mock.calls).toContainEqual([
      `🔍 Getting token accounts for user: ${USER}, pubkey: ${(await wallet.getPublicKey(USER)).toBase58()}`,
    ]);
  });

  test("a wallet without token accounts is not cached as empty", async () => {
    const { rpc, calls } = discoveryRpc([]);
    const wallet = walletWith(rpc);

    expect(await wallet.getAllWalletTokenBalances(USER, [known(MINT_A, "AAA")])).toEqual([]);

    expect(wallet.peekCachedWalletTokenBalances(USER)).toBeUndefined();
    expect(log.mock.calls).toContainEqual([`❌ No token accounts found for user ${USER}`]);
    await wallet.getAllWalletTokenBalances(USER, [known(MINT_A, "AAA")]);
    expect(calls.discovery).toBe(4);
  });

  test("a successful read is cached, and forceFresh reads again", async () => {
    const { rpc, calls } = discoveryRpc([parsedAccount(MINT_A, "10", 1)]);
    const wallet = walletWith(rpc);
    const tokens = [known(MINT_A, "AAA")];

    const first = await wallet.getAllWalletTokenBalances(USER, tokens);
    expect(wallet.peekCachedWalletTokenBalances(USER)).toEqual(first);
    expect(await wallet.getAllWalletTokenBalances(USER, tokens)).toEqual(first);
    expect(calls.ata).toBe(1);

    wallet.setCachedWalletTokenBalances(USER, [balance(MINT_A, "OLD")]);
    const fresh = await wallet.getAllWalletTokenBalances(USER, tokens, { forceFresh: true });

    expect(tickers(fresh)).toEqual([[MINT_A, "AAA"]]);
    expect(calls.ata).toBe(2);
  });

  test.each([
    ["a thrown string", "rpc down"],
    ["an empty rejection", undefined],
  ])("%s from the RPC read returns no balances", async (_name, failure) => {
    const wallet = walletWith({
      getMultipleAccountsInfo: async () => {
        throw failure;
      },
    });
    const censuses: WalletTokenCensus[] = [];

    const result = await wallet.getAllWalletTokenBalances(USER, [known(MINT_A, "AAA")], {
      onCensus: (census) => censuses.push(census),
    });

    expect(result).toEqual([]);
    expect(censuses).toEqual([{ complete: false, heldMints: [], scannedMints: [] }]);
  });
});

describe("stale wallet token balances after an RPC error", () => {
  const failingWallet = (onRead: (wallet: WalletManager) => void = () => {}) => {
    const holder: { wallet?: WalletManager } = {};
    const wallet = walletWith({
      getMultipleAccountsInfo: async () => {
        if (holder.wallet) onRead(holder.wallet);
        throw new Error("rpc down");
      },
    });
    holder.wallet = wallet;
    return wallet;
  };
  const withStaleCache = async (wallet: WalletManager) => {
    wallet.setCachedWalletTokenBalances(USER, [balance(MINT_D, "OLD")], 1);
    await expireSoon();
  };

  test("stale balances are used only when the caller allows them", async () => {
    const wallet = failingWallet();
    await withStaleCache(wallet);

    expect(await wallet.getAllWalletTokenBalances(USER, [known(MINT_A, "AAA")])).toEqual([]);
  });

  test("forceFresh refuses stale balances even when they are allowed", async () => {
    const wallet = failingWallet();
    await withStaleCache(wallet);

    const result = await wallet.getAllWalletTokenBalances(USER, [known(MINT_A, "AAA")], {
      forceFresh: true,
      allowStaleOnError: true,
    });

    expect(result).toEqual([]);
  });

  test("allowed stale balances are returned with the newest program hints", async () => {
    // Another request detects the mint as Token-2022 while this read is failing.
    const wallet = failingWallet((current) =>
      current["mintProgramCache"].set(MINT_A, {
        programId: TOKEN_2022_PROGRAM_ID,
        isToken2022: true,
      }),
    );
    await withStaleCache(wallet);
    const tokens = [known(MINT_A, "AAA")];

    const result = await wallet.getAllWalletTokenBalances(USER, tokens, {
      allowStaleOnError: true,
    });

    expect(tickers(result)).toEqual([[MINT_D, "OLD"]]);
    expect(tokens[0]?.token_program_id).toBe(TOKEN_2022_PROGRAM_ID.toBase58());
    const owner = (await wallet.getPublicKey(USER)).toBase58();
    expect(warn.mock.calls).toContainEqual([
      `⚠️ Using stale token balances for ${owner} after RPC error:`,
      new Error("rpc down"),
    ]);
  });
});

describe("native SOL balance after an RPC error", () => {
  const failingWallet = () =>
    walletWith({
      getBalance: async () => {
        throw new Error("rpc down");
      },
    });

  test("a stale balance is not used by default", async () => {
    const wallet = failingWallet();
    wallet.setCachedNativeBalance(USER, 5, 1);
    await expireSoon();

    await expect(wallet.getBalance(USER)).rejects.toThrow("rpc down");
  });

  test("forceFresh refuses a cached balance even when stale balances are allowed", async () => {
    const wallet = failingWallet();
    wallet.setCachedNativeBalance(USER, 5);

    await expect(
      wallet.getBalance(USER, { forceFresh: true, allowStaleOnError: true }),
    ).rejects.toThrow("rpc down");
  });

  test("an allowed stale balance that does not exist rethrows the error", async () => {
    const wallet = failingWallet();

    await expect(wallet.getBalance(USER, { allowStaleOnError: true })).rejects.toThrow("rpc down");
  });
});

describe("single token balance", () => {
  const MINT = new PublicKey(MINT_A);

  const tokenAccount = (owner: PublicKey, amount: bigint) => {
    const data = Buffer.alloc(AccountLayout.span);
    AccountLayout.encode({ mint: MINT, owner, amount, state: 1 }, data);
    return { owner: TOKEN_PROGRAM_ID, data, lamports: 1, executable: false };
  };

  /** The account reads return the given results in order, and record their commitment. */
  async function tokenWallet(reads: Array<"missing" | bigint | Error>) {
    const commitments: unknown[] = [];
    const holder: { owner?: PublicKey } = {};
    const wallet = walletWith({
      getAccountInfo: async (_address: PublicKey, commitment: unknown) => {
        commitments.push(commitment);
        const next = reads.shift();
        if (next === undefined) throw new Error("Unexpected account read");
        if (next instanceof Error) throw next;
        if (next === "missing" || !holder.owner) return null;
        return tokenAccount(holder.owner, next);
      },
    });
    wallet["mintProgramCache"].set(MINT_A, { programId: TOKEN_PROGRAM_ID, isToken2022: false });
    const owner = await wallet.getPublicKey(USER);
    holder.owner = owner;
    const ata = (await getAssociatedTokenAddress(MINT, owner, false, TOKEN_PROGRAM_ID)).toBase58();
    return { wallet, owner: owner.toBase58(), ata, commitments };
  }

  test("an existing account is read with confirmed commitment", async () => {
    const { wallet, commitments } = await tokenWallet([42n]);

    expect(await wallet.getTokenBalance(USER, MINT_A)).toBe(42);
    expect(commitments).toEqual(["confirmed"]);
  });

  test("an owner that is not on the curve is refused before any account read", async () => {
    const { wallet, commitments } = await tokenWallet([42n]);
    const [offCurve] = await PublicKey.findProgramAddress([Buffer.from("vault")], TOKEN_PROGRAM_ID);
    spyOn(wallet, "getPublicKey").mockResolvedValue(offCurve);

    await expect(wallet.getTokenBalance(USER, MINT_A)).rejects.toThrow("Token owner is off curve");
    expect(commitments).toEqual([]);
  });

  test("a missing account without createIfMissing is reported and reads as zero", async () => {
    const { wallet, owner, ata } = await tokenWallet(["missing"]);

    expect(await wallet.getTokenBalance(USER, MINT_A)).toBe(0);
    expect(log.mock.calls).toEqual([[`Token account ${ata} not found for user ${owner}`]]);
  });

  test("createIfMissing reads an account that appeared meanwhile with confirmed commitment", async () => {
    const { wallet, ata, commitments } = await tokenWallet(["missing", 7n]);
    const ensure = spyOn(wallet, "findOrCreateAssociatedTokenAccount").mockResolvedValue({
      address: new PublicKey(ata),
      instructions: [],
    });

    expect(await wallet.getTokenBalance(USER, MINT_A, { createIfMissing: true })).toBe(7);
    expect(commitments).toEqual(["confirmed", "confirmed"]);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(log.mock.calls).toContainEqual([
      `Attempting to create token account ${ata} automatically...`,
    ]);
  });

  test("createIfMissing creates the account and reads it with confirmed commitment", async () => {
    const { wallet, owner, ata, commitments } = await tokenWallet(["missing", 9n]);
    const payer = await wallet.getKeyPair(USER);
    spyOn(wallet, "findOrCreateAssociatedTokenAccount").mockResolvedValue({
      address: new PublicKey(ata),
      instructions: [
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: payer.publicKey,
          lamports: 1,
        }),
      ],
    });
    const send = spyOn(wallet, "sendTransaction").mockResolvedValue("create-signature");
    const confirm = spyOn(wallet, "confirmTransaction").mockResolvedValue();

    expect(await wallet.getTokenBalance(USER, MINT_A, { createIfMissing: true })).toBe(9);
    expect(commitments).toEqual(["confirmed", "confirmed"]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith("create-signature");
    expect(log.mock.calls).toContainEqual([`🆕 Creating token account ${ata} for user ${owner}`]);
  });

  test("a failed account creation is reported and reads as zero", async () => {
    const { wallet, owner, ata } = await tokenWallet(["missing"]);
    const failure = new Error("create failed");
    spyOn(wallet, "findOrCreateAssociatedTokenAccount").mockRejectedValue(failure);

    expect(await wallet.getTokenBalance(USER, MINT_A, { createIfMissing: true })).toBe(0);
    expect(error.mock.calls).toEqual([
      [`Error creating token account ${ata} for user ${owner}:`, failure],
    ]);
  });

  test("a mint that is no longer found before creation reads as zero without an error", async () => {
    const { wallet } = await tokenWallet(["missing"]);
    const detections = [{ programId: TOKEN_PROGRAM_ID, isToken2022: false }, null];
    wallet["resolveTokenProgram"] = async () => detections.shift() ?? null;
    const ensure = spyOn(wallet, "findOrCreateAssociatedTokenAccount");

    expect(await wallet.getTokenBalance(USER, MINT_A, { createIfMissing: true })).toBe(0);
    expect(detections).toEqual([]);
    expect(ensure).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  test("another read error is reported and reads as zero", async () => {
    const failure = new Error("rpc down");
    const { wallet, owner } = await tokenWallet([failure]);

    expect(await wallet.getTokenBalance(USER, MINT_A)).toBe(0);
    expect(error.mock.calls).toEqual([[`Error getting token balance for ${owner}:`, failure]]);
  });
});
