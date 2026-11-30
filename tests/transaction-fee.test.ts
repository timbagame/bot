import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Connection } from "#solana";
import { getConfirmedTransactionFeeLamports } from "../src/utils/transaction-fee";

let warnSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warnSpy.mockRestore());

const connectionReturning = (value: unknown) => ({
  getTransaction: mock(async () => value),
});

describe("getConfirmedTransactionFeeLamports", () => {
  test("returns the confirmed fee and asks for versioned transactions", async () => {
    const connection = connectionReturning({ meta: { fee: 5000 } });

    expect(await getConfirmedTransactionFeeLamports(connection as any, "sig")).toBe(5000);
    expect(connection.getTransaction).toHaveBeenCalledWith("sig", {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
  });

  test("accepts a zero fee", async () => {
    expect(
      await getConfirmedTransactionFeeLamports(
        connectionReturning({ meta: { fee: 0 } }) as any,
        "s",
      ),
    ).toBe(0);
  });

  test("returns null without calling RPC when there is no signature", async () => {
    const connection = connectionReturning({ meta: { fee: 1 } });

    expect(await getConfirmedTransactionFeeLamports(connection as any, undefined)).toBeNull();
    expect(await getConfirmedTransactionFeeLamports(connection as any, "")).toBeNull();
    expect(connection.getTransaction).not.toHaveBeenCalled();
  });

  test("returns null when the connection cannot fetch transactions", async () => {
    expect(await getConfirmedTransactionFeeLamports({} as any, "sig")).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("reads the exact fee through the real Solana client without a live request", async () => {
    const signature = "1".repeat(64);
    const publicKey = "11111111111111111111111111111111";
    let calls = 0;
    let request: { id: string; method: unknown; params: unknown } | undefined;
    const fetch = Object.assign(
      async (_input: string | URL | Request, init?: RequestInit) => {
        calls++;
        if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
        const payload: { id: string; method: unknown; params: unknown } = JSON.parse(init.body);
        request = payload;
        return Response.json({
          jsonrpc: "2.0",
          id: payload.id,
          result: {
            slot: 10,
            version: "legacy",
            transaction: {
              signatures: [signature],
              message: {
                accountKeys: [publicKey],
                header: {
                  numRequiredSignatures: 1,
                  numReadonlySignedAccounts: 0,
                  numReadonlyUnsignedAccounts: 0,
                },
                instructions: [],
                recentBlockhash: publicKey,
              },
            },
            meta: { err: null, fee: 7_500, preBalances: [10_000], postBalances: [2_500] },
          },
        });
      },
      { preconnect: () => {} },
    );
    const connection = new Connection("https://rpc.example", { fetch });

    const fee = await getConfirmedTransactionFeeLamports(connection, signature);
    expect(calls).toBe(1);
    expect(warnSpy.mock.calls).toEqual([]);
    expect(request).toMatchObject({
      method: "getTransaction",
      params: [signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }],
    });
    expect(fee).toBe(7_500);
  });

  test.each([
    ["zero", 0n, 0],
    ["the largest safe integer", 9_007_199_254_740_991n, Number.MAX_SAFE_INTEGER],
    ["one above the safe integer range", 9_007_199_254_740_992n, null],
    ["the largest chain fee field", 18_446_744_073_709_551_615n, null],
    ["a negative integer", -1n, null],
  ] as const)("handles a bigint fee of %s without rounding", async (_label, fee, expected) => {
    const connection = connectionReturning({ meta: { fee } });
    const rpc = connection as unknown as Pick<Connection, "getTransaction">;

    expect(await getConfirmedTransactionFeeLamports(rpc, "sig")).toBe(expected);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test.each([
    ["missing transaction", null],
    ["missing meta", {}],
    ["null meta", { meta: null }],
    ["non-numeric fee", { meta: { fee: "5000" } }],
    ["negative fee", { meta: { fee: -1 } }],
    ["fractional fee", { meta: { fee: 1.5 } }],
    ["unsafe integer fee", { meta: { fee: Number.MAX_SAFE_INTEGER + 1 } }],
  ])("returns null for a %s", async (_label, value) => {
    expect(
      await getConfirmedTransactionFeeLamports(connectionReturning(value) as any, "sig"),
    ).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("returns null and warns when the RPC call fails", async () => {
    const error = new Error("rpc down");
    const connection = {
      getTransaction: async () => {
        throw error;
      },
    };

    expect(await getConfirmedTransactionFeeLamports(connection as any, "sig")).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith("Unable to read network fee for sig:", error);
  });
});
