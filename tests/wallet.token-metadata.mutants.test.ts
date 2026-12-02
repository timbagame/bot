import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getMintEncoder } from "@solana-program/token";
import { type Connection, PublicKey } from "#solana";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "#token";
import { WalletManager } from "../src/utils/wallet";
import { fake } from "./helpers/fakes";
import { stubInstantTimers } from "./helpers/timers";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

const mintFromSeed = (seed: number) => {
  const bytes = new Uint8Array(32);
  bytes[0] = seed;
  bytes[31] = seed;
  return new PublicKey(bytes);
};

/** A plain mint account with no Token-2022 extensions. */
const mintAccount = (owner: PublicKey, decimals = 6, isInitialized = true) => ({
  owner,
  lamports: 1,
  executable: false,
  data: Uint8Array.from(
    getMintEncoder().encode({
      mintAuthority: null,
      supply: 0n,
      decimals,
      isInitialized,
      freezeAuthority: null,
    }),
  ),
});

/** Jupiter search answers "not found", so metadata falls back to the mint decimals. */
const notFound = async () => ({ ok: false, status: 404, json: async () => null });

const walletWith = (rpc: Record<string, unknown>, timeNow?: () => number) =>
  WalletManager.createForTest(MNEMONIC, {
    connection: fake<Connection>(rpc),
    fetch: notFound,
    ...(timeNow ? { timeNow } : {}),
  });

let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

describe("getTokenTransferSafety", () => {
  test("a mint that does not exist has no warnings", async () => {
    const wallet = walletWith({ getAccountInfo: async () => null });

    expect(await wallet.getTokenTransferSafety(mintFromSeed(1).toBase58())).toEqual({
      warnings: [],
    });
  });

  test("reads a Token-2022 mint at confirmed commitment and allows it without extensions", async () => {
    const mint = mintFromSeed(2);
    const reads: unknown[][] = [];
    const wallet = walletWith({
      getAccountInfo: async (...args: unknown[]) => {
        reads.push(args);
        return mintAccount(TOKEN_2022_PROGRAM_ID);
      },
    });

    expect(await wallet.getTokenTransferSafety(mint.toBase58())).toEqual({ warnings: [] });
    expect(reads).toEqual([[mint], [mint, "confirmed"]]);
  });
});

describe("reviewTokenTransfer", () => {
  test.each([TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID])(
    "reads decimals from the confirmed mint owned by %s",
    async (owner) => {
      const mint = mintFromSeed(8);
      const reads: unknown[][] = [];
      const wallet = walletWith({
        getAccountInfo: async (...args: unknown[]) => {
          reads.push(args);
          return mintAccount(owner, 22);
        },
      });
      expect(await wallet.reviewTokenTransfer(mint.toBase58())).toEqual({
        decimals: 22,
        warnings: [],
      });
      expect(reads).toEqual([[mint, "confirmed"]]);
    },
  );

  test("does not review a missing or uninitialized mint", async () => {
    const mint = mintFromSeed(9).toBase58();
    const missing = walletWith({ getAccountInfo: async () => null });
    await expect(missing.reviewTokenTransfer(mint)).rejects.toThrow(
      `Token mint ${mint} was not found`,
    );
    const uninitialized = walletWith({
      getAccountInfo: async () => mintAccount(TOKEN_PROGRAM_ID, 6, false),
    });
    await expect(uninitialized.reviewTokenTransfer(mint)).rejects.toThrow(
      "Invalid token mint account",
    );
  });

  test("reviews different mints without waiting on the same mint's throttle", async () => {
    const timers = stubInstantTimers((delayMs) => delayMs > 0 && delayMs <= 500);
    try {
      const wallet = walletWith(
        { getAccountInfo: async () => mintAccount(TOKEN_PROGRAM_ID) },
        () => 1_000_000,
      );
      const first = mintFromSeed(10).toBase58();
      await wallet.reviewTokenTransfer(first);
      await wallet.reviewTokenTransfer(mintFromSeed(11).toBase58());
      expect(timers.delays).toEqual([]);
      await wallet.reviewTokenTransfer(first);
      expect(timers.delays).toEqual([500]);
    } finally {
      timers.restore();
    }
  });
});

describe("getTokenMetadata", () => {
  const parsedDecimals = (decimals: number) => ({
    getAccountInfo: async () => null,
    getParsedAccountInfo: async () => ({ value: { data: { parsed: { info: { decimals } } } } }),
  });

  test("without a local resolver goes straight to the chain lookup", async () => {
    const wallet = walletWith(parsedDecimals(9));

    expect(await wallet.getTokenMetadata(mintFromSeed(3).toBase58())).toEqual({ decimals: 9 });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("throttles each mint on its own key", async () => {
    // Record only throttle-sized waits. Cache expiry timers are much longer.
    const timers = stubInstantTimers((delayMs) => delayMs <= 500);
    try {
      const wallet = walletWith(parsedDecimals(9), () => 1_000_000);

      await wallet.getTokenMetadata(mintFromSeed(4).toBase58());
      await wallet.getTokenMetadata(mintFromSeed(5).toBase58());

      expect(timers.delays).toEqual([]);
    } finally {
      timers.restore();
    }
  });

  test("logs and wraps a failure", async () => {
    const mint = mintFromSeed(6).toBase58();
    const wallet = walletWith(parsedDecimals(9));
    const failure = new Error("cache full");
    spyOn(wallet["tokenMetadataCache"], "setWithTTL").mockImplementation(() => {
      throw failure;
    });

    await expect(wallet.getTokenMetadata(mint)).rejects.toThrow(
      "Failed to get token metadata: cache full",
    );
    expect(errorSpy.mock.calls).toEqual([[`Error getting token metadata for ${mint}:`, failure]]);
  });
});

describe("fetchMintDecimals", () => {
  test("reads the mint account when the RPC has no parsed account reader", async () => {
    const mint = mintFromSeed(7).toBase58();
    const wallet = walletWith({ getAccountInfo: async () => mintAccount(TOKEN_PROGRAM_ID, 4) });

    expect(await wallet["fetchMintDecimals"](mint)).toBe(4);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
