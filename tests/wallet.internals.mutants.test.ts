import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connection, Keypair, PublicKey } from "#solana";
import { WalletManager } from "../src/utils/wallet";
import { DEFAULT_MAINNET_ENDPOINT } from "../src/utils/rpc-endpoints";
import { TOKEN_MINT_NOT_FOUND_LOG_COOLDOWN_MS } from "../src/utils/constants";
import { fake, type FakeMembers } from "./helpers/fakes";
import { stubInstantTimers, withinTestDeadline } from "./helpers/timers";

const mnemonic =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const RATE_LIMIT_MS = 500;
const THROTTLE_MAX_KEYS = 5_000;
const CONFIRMATION_TIMEOUT_MS = 45_000;

const walletWith = (rpc: FakeMembers<Connection> = {}, timeNow?: () => number) =>
  WalletManager.createForTest(mnemonic, { connection: fake<Connection>(rpc), timeNow });

/** Sets or removes environment variables for one test and restores them afterwards. */
function useEnv(names: string[]) {
  const saved = new Map(names.map((name) => [name, process.env[name]]));
  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

describe("RPC connection setup", () => {
  useEnv(["SOLANA_NETWORK", "SOLANA_WS_ENDPOINT"]);
  const ownConnection = () => WalletManager.createForTest(mnemonic, {}).getConnection();

  test("an empty SOLANA_NETWORK falls back to the default mainnet endpoint", () => {
    process.env.SOLANA_NETWORK = "";
    delete process.env["SOLANA_WS_ENDPOINT"];

    expect(ownConnection().rpcEndpoint).toBe(DEFAULT_MAINNET_ENDPOINT);
  });

  test("the connection uses confirmed commitment and the configured WebSocket endpoint", () => {
    process.env.SOLANA_NETWORK = "http://127.0.0.1:8899";
    process.env["SOLANA_WS_ENDPOINT"] = "ws://127.0.0.1:9900";

    const connection = ownConnection();

    expect(connection.rpcEndpoint).toBe("http://127.0.0.1:8899");
    expect(connection.commitment).toBe("confirmed");
    expect(Reflect.get(connection, "_commitment")).toBe("confirmed");
    expect(Reflect.get(connection, "_rpcWsEndpoint")).toBe("ws://127.0.0.1:9900");
  });

  test("without SOLANA_WS_ENDPOINT the WebSocket endpoint follows the RPC endpoint", () => {
    process.env.SOLANA_NETWORK = "http://127.0.0.1:8899";
    delete process.env["SOLANA_WS_ENDPOINT"];

    expect(Reflect.get(ownConnection(), "_rpcWsEndpoint")).toBe("ws://127.0.0.1:8900");
  });
});

test("resetForTest makes getInstance build a new wallet", () => {
  WalletManager.resetForTest();
  try {
    const first = WalletManager.getInstance(mnemonic, { connection: fake<Connection>() });
    expect(WalletManager.getInstance(mnemonic)).toBe(first);

    WalletManager.resetForTest();

    expect(WalletManager.getInstance(mnemonic, { connection: fake<Connection>() })).not.toBe(first);
  } finally {
    WalletManager.resetForTest();
  }
});

describe("per-key throttle", () => {
  let timers: ReturnType<typeof stubInstantTimers>;
  beforeEach(() => {
    timers = stubInstantTimers();
  });
  afterEach(() => timers.restore());

  const T = 1_000_000;
  function throttledWallet() {
    let now = T;
    const wallet = walletWith({}, () => now);
    return {
      wallet,
      times: wallet["lastCallTimeByKey"],
      setNow: (value: number) => {
        now = value;
      },
      throttle: (key: string) => withinTestDeadline(wallet["throttle"](key), `throttle ${key}`),
    };
  }
  async function throttleKeys(throttle: (key: string) => Promise<void>, count: number) {
    for (const index of Array(count).keys()) await throttle(`k${index}`);
  }

  test("a call exactly one interval later is recorded before a concurrent call reads it", async () => {
    const { setNow, throttle } = throttledWallet();
    await throttle("wallet");
    setNow(T + RATE_LIMIT_MS);

    await Promise.all([throttle("wallet"), throttle("wallet")]);

    expect(timers.delays).toEqual([RATE_LIMIT_MS]);
  });

  test("a repeated key moves to the newest end before stale keys are evicted", async () => {
    const { times, setNow, throttle } = throttledWallet();
    await throttle("repeat");
    await throttleKeys(throttle, THROTTLE_MAX_KEYS - 1);
    setNow(T + 600);
    await throttle("repeat");

    await throttle("newest");

    expect([...times.keys()]).toEqual(["repeat", "newest"]);
    expect(timers.delays).toEqual([]);
  });

  test("keys are kept while the map holds at most the key limit", async () => {
    const { times, setNow, throttle } = throttledWallet();
    await throttleKeys(throttle, THROTTLE_MAX_KEYS - 1);
    setNow(T + 600);

    await throttle("last");

    expect(times.size).toBe(THROTTLE_MAX_KEYS);
  });

  test("a key used exactly one interval ago is stale once the limit is passed", async () => {
    const { times, setNow, throttle } = throttledWallet();
    await throttleKeys(throttle, THROTTLE_MAX_KEYS);
    setNow(T + RATE_LIMIT_MS);

    await throttle("over-limit");

    expect([...times.keys()]).toEqual(["over-limit"]);
  });

  test("sleep schedules no timer for a zero or negative wait", async () => {
    const wallet = walletWith();

    await wallet["sleep"](0);
    await wallet["sleep"](-1);
    expect(timers.delays).toEqual([]);

    await wallet["sleep"](3);
    expect(timers.delays).toEqual([3]);
  });
});

test("pending signatures expire only after twice the confirmation timeout", () => {
  const wallet = walletWith();
  const pending = wallet["pendingSignatures"];
  const now = 10_000_000;
  const record = (name: string, age: number) =>
    pending.set(name, { blockhash: "hash", lastValidBlockHeight: 1, recordedAt: now - age });
  record("recent", CONFIRMATION_TIMEOUT_MS);
  record("at-window", CONFIRMATION_TIMEOUT_MS * 2);
  record("expired", CONFIRMATION_TIMEOUT_MS * 2 + 1);

  wallet["prunePendingSignatures"](now);

  expect([...pending.keys()]).toEqual(["recent", "at-window"]);
});

test("cached balances stay separate per user and match across id types", () => {
  const wallet = walletWith();
  wallet.setCachedNativeBalance(1n, 5);
  wallet.setCachedNativeBalance(2n, 7);

  expect(wallet.peekCachedNativeBalance(1n)).toBe(5);
  expect(wallet.peekCachedNativeBalance(2n)).toBe(7);

  wallet.clearCachedWalletData("1");
  expect(wallet.peekCachedNativeBalance(1n)).toBeUndefined();
  wallet.clearCachedWalletData(2);
  expect(wallet.peekCachedNativeBalance(2n)).toBeUndefined();
});

test("a missing mint warning repeats only after the cooldown on the injected clock", () => {
  const mint = "MissingMint1111111111111111111111111111111";
  const start = TOKEN_MINT_NOT_FOUND_LOG_COOLDOWN_MS * 10;
  let now = start;
  const wallet = walletWith({}, () => now);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    wallet["logMissingMintWarning"](mint);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(wallet["missingMintWarnings"].get(mint)).toBe(start);

    now = start + TOKEN_MINT_NOT_FOUND_LOG_COOLDOWN_MS - 1;
    wallet["logMissingMintWarning"](mint);
    expect(warn).toHaveBeenCalledTimes(1);

    now = start + TOKEN_MINT_NOT_FOUND_LOG_COOLDOWN_MS;
    wallet["logMissingMintWarning"](mint);
    expect(warn.mock.calls).toEqual([
      [`⚠️ Unsupported token mint detected: ${mint}`],
      [`⚠️ Unsupported token mint detected: ${mint}`],
    ]);
  } finally {
    warn.mockRestore();
  }
});

describe("wrapping SOL after an ATA creation race", () => {
  const sendResults = async (firstFailure: unknown) => {
    const wallet = walletWith();
    const payer = await Keypair.generate();
    spyOn(wallet, "findOrCreateAssociatedTokenAccount").mockResolvedValue({
      address: PublicKey.default,
      instructions: [],
    });
    let sends = 0;
    spyOn(wallet, "sendAndConfirmWithResubmits").mockImplementation(async () => {
      sends++;
      if (sends === 1) throw firstFailure;
      if (sends > 2) throw new Error("Unexpected third wrap send");
      return "wrap-signature";
    });
    const result = wallet.wrapSolWithKeypair({
      owner: payer.publicKey,
      payer,
      amountLamports: 1_000,
    });
    return { result, sends: () => sends };
  };

  test.each([
    ["an Error", new Error("Allocate: account Address already in use")],
    ["a thrown string", "Account exists already"],
  ])("%s that reports an existing account sends the wrap again", async (_name, failure) => {
    const { result, sends } = await sendResults(failure);

    await expect(result).resolves.toBe("wrap-signature");
    expect(sends()).toBe(2);
  });

  test.each([
    ["an Error", new Error("insufficient lamports")],
    ["an object with an ATA message", { message: "already in use" }],
    ["an empty value", undefined],
  ])("%s that does not report an existing account is rethrown", async (_name, failure) => {
    const { result, sends } = await sendResults(failure);

    await expect(result).rejects.toBe(failure);
    expect(sends()).toBe(1);
  });
});

describe("operator keypair file", () => {
  useEnv(["OPERATOR_KEYPAIR_PATH", "ADMIN_KEYPAIR_PATH"]);
  const savedCwd = process.cwd();
  let directory: string;
  const writeKey = async (file: string, mode: number) => {
    const keypair = await Keypair.generate();
    writeFileSync(file, JSON.stringify(Array.from(keypair.secretKey)));
    chmodSync(file, mode);
    return keypair;
  };
  const loadError = async (wallet: WalletManager) => {
    const error = await wallet.getOperatorKeypair().then(
      () => undefined,
      (reason: unknown) => reason,
    );
    if (!(error instanceof Error)) throw new Error("Expected getOperatorKeypair to fail");
    return error;
  };

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "operator-key-mutants-"));
    delete process.env.OPERATOR_KEYPAIR_PATH;
    delete process.env.ADMIN_KEYPAIR_PATH;
  });
  afterEach(() => {
    process.chdir(savedCwd);
    rmSync(directory, { recursive: true, force: true });
  });

  test("the legacy admin-keypair.json in the working directory is used when no operator file exists", async () => {
    const keypair = await writeKey(join(directory, "admin-keypair.json"), 0o600);
    process.chdir(directory);

    const loaded = await walletWith().getOperatorKeypair();

    expect(loaded.publicKey.toBase58()).toBe(keypair.publicKey.toBase58());
  });

  test("ADMIN_KEYPAIR_PATH is trimmed", async () => {
    const file = join(directory, "admin.json");
    const keypair = await writeKey(file, 0o600);
    process.env.ADMIN_KEYPAIR_PATH = `  ${file}  `;

    const loaded = await walletWith().getOperatorKeypair();

    expect(loaded.publicKey.toBase58()).toBe(keypair.publicKey.toBase58());
  });

  test("a missing file keeps the ENOENT error as the cause", async () => {
    const file = join(directory, "missing.json");
    process.env.OPERATOR_KEYPAIR_PATH = file;

    const error = await loadError(walletWith());

    expect(error.message).toBe(`Operator keypair file not found at ${file}`);
    expect(error.cause).toMatchObject({ code: "ENOENT" });
  });

  test("an unreadable file names the operator keypair in the cause", async () => {
    const file = join(directory, "open.json");
    await writeKey(file, 0o644);
    process.env.OPERATOR_KEYPAIR_PATH = file;

    const error = await loadError(walletWith());

    expect(error.message).toBe(
      "Failed to load operator keypair. Set OPERATOR_KEYPAIR_PATH or provide operator-keypair.json.",
    );
    expect(error.cause).toMatchObject({
      message: "Operator keypair has insecure permissions (644); use 400 or 600",
    });
  });
});
