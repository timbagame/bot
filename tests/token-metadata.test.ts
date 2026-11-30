import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { getMetadataAccountDataSerializer } from "@metaplex-foundation/mpl-token-metadata";
import type { Connection, PublicKey } from "#solana";
import { resolveTokenMetadata } from "../src/utils/token-metadata";

const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const none = { __option: "None" } as const;

const metaplexAccount = (symbol: string, name: string) => ({
  data: getMetadataAccountDataSerializer().serialize({
    updateAuthority: MINT,
    mint: MINT,
    name,
    symbol,
    uri: "",
    sellerFeeBasisPoints: 0,
    creators: none,
    primarySaleHappened: false,
    isMutable: true,
    editionNonce: none,
    tokenStandard: none,
    collection: none,
    uses: none,
    collectionDetails: none,
    programmableConfig: none,
  } as any),
  executable: false,
  lamports: 1,
  owner: MINT,
});

const connectionWith = (account: unknown) => ({
  getAccountInfo: mock(async (_address: PublicKey) => account),
});

const jupiterFetch = (entries: unknown[] | null) =>
  mock(async () =>
    entries === null ? new Response("down", { status: 503 }) : Response.json(entries),
  );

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

describe("resolveTokenMetadata", () => {
  test("prefers on-chain Metaplex metadata and strips null padding", async () => {
    const fetch = jupiterFetch([]);
    const connection = connectionWith(metaplexAccount(" \0USDC\0 ", " \0USD Coin\0 "));

    const result = await resolveTokenMetadata({
      connection: connection as unknown as Connection,
      mintAddress: MINT,
      fetch,
      getDecimals: async () => 6,
    });

    expect(result).toEqual({ symbol: "USDC", name: "USD Coin", decimals: 6 });
    expect(connection.getAccountInfo).toHaveBeenCalledTimes(1);
    expect(String(connection.getAccountInfo.mock.calls[0]?.[0])).toBe(
      "5x38Kp4hvdomTCnCrAny4UtMUt5rQBdB6px2K1Ui45Wq",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  test("uses the symbol as the name when the Metaplex name is blank", async () => {
    const result = await resolveTokenMetadata({
      connection: connectionWith(metaplexAccount("BONK", "  ")) as any,
      mintAddress: MINT,
      defaultDecimals: 5,
    });

    expect(result).toEqual({ symbol: "BONK", name: "BONK", decimals: 5 });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("ignores an UNKNOWN Metaplex symbol and falls back to Jupiter", async () => {
    const fetch = jupiterFetch([{ id: MINT, symbol: "USDC", name: "", decimals: 6 }]);

    const result = await resolveTokenMetadata({
      connection: connectionWith(metaplexAccount("UNKNOWN", "Mystery")) as any,
      mintAddress: MINT,
      fetch,
    });

    expect(result).toEqual({ symbol: "USDC", name: "USDC", decimals: 6 });
  });

  test.each([
    ["an empty symbol", ""],
    ["only padding", " \0\0 "],
  ] as const)("falls back without a decode error for %s", async (_label, symbol) => {
    const fetch = jupiterFetch([{ id: MINT, symbol: "USDC", name: "USD Coin", decimals: 6 }]);
    const connection = connectionWith(metaplexAccount(symbol, "Ignored on-chain name"));

    expect(
      await resolveTokenMetadata({
        connection: connection as unknown as Connection,
        mintAddress: MINT,
        fetch,
      }),
    ).toEqual({ symbol: "USDC", name: "USD Coin", decimals: 6 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(logSpy).not.toHaveBeenCalled();
  });

  test("falls back after an invalid encoded metadata record and keeps the decode diagnostic", async () => {
    const connection = connectionWith({ data: new Uint8Array([0]) });
    const fetch = jupiterFetch([{ id: MINT, symbol: "USDC", name: "USD Coin", decimals: 6 }]);
    const result = await resolveTokenMetadata({
      connection: connection as unknown as Connection,
      mintAddress: MINT,
      fetch,
    });

    expect(result).toEqual({ symbol: "USDC", name: "USD Coin", decimals: 6 });
    expect(logSpy.mock.calls).toEqual([
      ["Metaplex metadata not available for", MINT, expect.any(Error)],
    ]);
    expect(logSpy.mock.calls[0]?.[2]).toMatchObject({ name: "UnexpectedAccountError" });
  });

  test("does not use another mint's ticker or decimals after its metadata account is unavailable", async () => {
    const result = await resolveTokenMetadata({
      connection: connectionWith(null) as unknown as Connection,
      mintAddress: MINT,
      fetch: jupiterFetch([
        { id: "EPjfWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "OTHER", decimals: 4 },
      ]),
      defaultDecimals: 9,
    });
    expect(result).toEqual({ decimals: 9 });
  });

  test("survives a failing metadata RPC lookup", async () => {
    const connection = {
      getAccountInfo: async () => {
        throw new Error("rpc down");
      },
    };

    const result = await resolveTokenMetadata({
      connection: connection as any,
      mintAddress: MINT,
      fetch: jupiterFetch(null),
      defaultDecimals: 9,
    });

    expect(result).toEqual({ decimals: 9 });
    expect(logSpy.mock.calls[0]?.[0]).toBe("Metaplex metadata not available for");
  });

  test("an invalid mint address skips Metaplex without throwing", async () => {
    const connection = connectionWith(null);

    const result = await resolveTokenMetadata({
      connection: connection as any,
      mintAddress: "not-a-mint",
      fetch: jupiterFetch(null),
    });

    expect(result).toEqual({ decimals: 0 });
    expect(connection.getAccountInfo).not.toHaveBeenCalled();
  });

  test("runs hooks in order, skipping ones that fail or return nothing", async () => {
    const calls: string[] = [];
    const fetch = jupiterFetch([]);

    const result = await resolveTokenMetadata({
      connection: connectionWith(null) as any,
      mintAddress: MINT,
      fetch,
      hooks: [
        async () => {
          calls.push("throws");
          throw new Error("hook broke");
        },
        async () => {
          calls.push("empty");
          return null;
        },
        async (context) => {
          calls.push("hit");
          expect(context.mintAddress).toBe(MINT);
          expect(context.fetch).toBe(fetch);
          return { symbol: "HOOK", decimals: 4 };
        },
        async () => {
          calls.push("never");
          return null;
        },
      ],
    });

    expect(result).toEqual({ symbol: "HOOK", decimals: 4 });
    expect(calls).toEqual(["throws", "empty", "hit"]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toBe(`Token metadata hook failed for ${MINT}:`);
    expect(fetch).not.toHaveBeenCalled();
  });

  test("hooks can resolve decimals through the shared cache", async () => {
    const getDecimals = mock(async () => 8);

    const result = await resolveTokenMetadata({
      connection: connectionWith(null) as any,
      mintAddress: MINT,
      getDecimals,
      hooks: [
        async (context) => {
          const first = await context.ensureDecimals();
          const second = await context.ensureDecimals();
          expect(second).toBe(first);
          return { symbol: "X", decimals: first };
        },
      ],
    });

    expect(result.decimals).toBe(8);
    expect(getDecimals).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["a missing account", null],
    ["an account without data", { data: null }],
  ] as const)("falls back to decimals without a decode error for %s", async (_label, account) => {
    const fetch = jupiterFetch([]);
    const result = await resolveTokenMetadata({
      connection: connectionWith(account) as unknown as Connection,
      mintAddress: MINT,
      fetch,
      getDecimals: async () => 2,
    });

    expect(result).toEqual({ decimals: 2 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(logSpy).not.toHaveBeenCalled();
  });

  test.each([
    ["a negative value", -1],
    ["a fractional value", 9.5],
    ["a value outside the mint byte range", 256],
  ] as const)("uses a valid RPC scale when metadata gives %s", async (_label, invalid) => {
    const getDecimals = mock(async () => 9);
    const result = await resolveTokenMetadata({
      connection: connectionWith(null) as unknown as Connection,
      mintAddress: MINT,
      fetch: jupiterFetch([{ id: MINT, symbol: "USDC", name: "USD Coin", decimals: invalid }]),
      getDecimals,
    });
    expect(result).toEqual({ symbol: "USDC", name: "USD Coin", decimals: 9 });
    expect(getDecimals).toHaveBeenCalledTimes(1);
  });

  test("uses the default decimals when the resolver fails or returns nothing useful", async () => {
    for (const getDecimals of [
      async () => null,
      async () => Number.NaN,
      async () => -1,
      async () => 256,
      async () => 9.5,
      async () => {
        throw new Error("mint missing");
      },
    ]) {
      const result = await resolveTokenMetadata({
        connection: connectionWith(null) as any,
        mintAddress: MINT,
        fetch: jupiterFetch(null),
        getDecimals,
        defaultDecimals: 3,
      });
      expect(result).toEqual({ decimals: 3 });
    }
    expect(warnSpy.mock.calls[0]?.[0]).toBe(`Token metadata decimals resolver failed for ${MINT}:`);
  });
});
