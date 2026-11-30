import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Keypair, PublicKey, SystemProgram, Transaction } from "#solana";

import { OracleClient, OraclePolicyError, formatOraclePolicyError } from "../src/utils/oracle";
import { oracleResponse, TEST_GAME_ADDRESS } from "./helpers/oracle-response";

const realFetch = globalThis.fetch;
const realToken = process.env["ORACLE_API_TOKEN"];
const newOracleClient = (): OracleClient => new (OracleClient as any)();

beforeEach(() => {
  process.env["ORACLE_API_TOKEN"] = "test-oracle-token";
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realToken === undefined) delete process.env["ORACLE_API_TOKEN"];
  else process.env["ORACLE_API_TOKEN"] = realToken;
});

const tokenPolicy = (overrides: Record<string, unknown> = {}) => ({
  mint: TEST_GAME_ADDRESS,
  enabled: true,
  minimumAmountRaw: "100",
  acceptedMinimumAmountRaw: "95",
  revision: 3,
  effectiveAt: "2026-09-02T00:00:00.000Z",
  ...overrides,
});

describe("Oracle token policy", () => {
  test("loads authenticated policies and applies the five-percent grace band", async () => {
    let request: { url: string; init?: RequestInit } | undefined;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      request = { url, init };
      return new Response(JSON.stringify(oracleResponse({ policies: [tokenPolicy()] })), {
        status: 200,
      });
    }) as any;

    const client = newOracleClient();
    client.setOracleUrl("http://oracle.test");

    expect((await client.requireTokenPolicy(TEST_GAME_ADDRESS, 95n)).revision).toBe(3);
    expect(request?.url).toBe("http://oracle.test/token-policies");
    expect(new Headers(request?.init?.headers).get("Authorization")).toBe(
      "Bearer test-oracle-token",
    );

    await expect(client.requireTokenPolicy(TEST_GAME_ADDRESS, 94n)).rejects.toMatchObject({
      name: "OraclePolicyError",
      code: "amount_below_minimum",
      details: {
        minimumAmountRaw: "100",
        acceptedMinimumAmountRaw: "95",
        revision: 3,
      },
    });
  });

  test("fails closed for unsupported, disabled, and unavailable policies", async () => {
    let client = newOracleClient();
    client.setOracleUrl("http://oracle.test");

    globalThis.fetch = (async () =>
      new Response(JSON.stringify(oracleResponse({ policies: [] })), { status: 200 })) as any;
    await expect(client.requireTokenPolicy(TEST_GAME_ADDRESS)).rejects.toMatchObject({
      code: "unsupported_mint",
    });

    client = newOracleClient();
    client.setOracleUrl("http://oracle.test");
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify(oracleResponse({ policies: [tokenPolicy({ enabled: false })] })),
        { status: 200 },
      )) as any;
    await expect(client.requireTokenPolicy(TEST_GAME_ADDRESS)).rejects.toMatchObject({
      code: "token_disabled",
    });

    client = newOracleClient();
    client.setOracleUrl("http://oracle.test");
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ...oracleResponse({}),
          success: false,
          error: "policy database unavailable",
        }),
        { status: 503 },
      )) as any;
    await expect(client.requireTokenPolicy(TEST_GAME_ADDRESS)).rejects.toMatchObject({
      code: "policy_unavailable",
    });
  });

  test("caches successful policy reads and coalesces concurrent requests", async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      await Promise.resolve();
      return new Response(JSON.stringify(oracleResponse({ policies: [tokenPolicy()] })), {
        status: 200,
      });
    }) as any;

    const client = newOracleClient();
    client.setOracleUrl("http://oracle.test");

    const [first, second] = await Promise.all([
      client.getTokenPolicies(),
      client.getTokenPolicies(),
    ]);
    const cached = await client.getTokenPolicies();

    expect(requests).toBe(1);
    expect(first).toEqual(second);
    expect(cached).toEqual(first);
  });

  const replyWithRevision = (revision: number) =>
    Response.json(oracleResponse({ policies: [tokenPolicy({ revision })] }));
  const waitForReply = (reply: Promise<Response>): typeof globalThis.fetch =>
    Object.assign(() => reply, { preconnect: realFetch.preconnect });

  test("reloads policies exactly five seconds after a successful response", async () => {
    let now = 1_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const fetch = spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected Oracle policy request"))
      .mockResolvedValueOnce(replyWithRevision(3))
      .mockResolvedValueOnce(replyWithRevision(4));
    const client = newOracleClient();
    client.setOracleUrl("http://oracle.test");
    try {
      expect((await client.getTokenPolicies())[0]?.revision).toBe(3);
      now += 4_999;
      expect((await client.getTokenPolicies())[0]?.revision).toBe(3);
      expect(fetch).toHaveBeenCalledTimes(1);
      now++;
      expect((await client.getTokenPolicies())[0]?.revision).toBe(4);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
      fetch.mockRestore();
    }
  });

  test.each(["before", "after"] as const)(
    "discards a superseded response that arrives %s the new policy",
    async (order) => {
      const firstReply = Promise.withResolvers<Response>();
      const otherReply = Promise.withResolvers<Response>();
      const newReply = Promise.withResolvers<Response>();
      const fetch = spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("Unexpected Oracle policy request"))
        .mockImplementationOnce(waitForReply(firstReply.promise))
        .mockImplementationOnce(waitForReply(otherReply.promise))
        .mockImplementationOnce(waitForReply(newReply.promise));
      const client = newOracleClient();
      client.setOracleUrl("http://first.test");
      const older = client.getTokenPolicies();
      client.setOracleUrl("http://other.test");
      const other = client.getTokenPolicies();
      client.setOracleUrl("http://first.test");
      const newest = client.getTokenPolicies();
      try {
        for (let tick = 0; tick < 12; tick++) await Promise.resolve();
        expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
          "http://first.test/token-policies",
          "http://other.test/token-policies",
          "http://first.test/token-policies",
        ]);
        otherReply.resolve(replyWithRevision(4));
        await other;

        if (order === "before") {
          firstReply.resolve(replyWithRevision(3));
          await older;
          const follower = client.getTokenPolicies();
          newReply.resolve(replyWithRevision(5));
          expect((await follower)[0]?.revision).toBe(5);
        } else {
          newReply.resolve(replyWithRevision(5));
          await newest;
          firstReply.resolve(replyWithRevision(3));
          await older;
        }
        expect((await client.getTokenPolicies())[0]?.revision).toBe(5);
        expect(fetch).toHaveBeenCalledTimes(3);
      } finally {
        firstReply.resolve(replyWithRevision(3));
        otherReply.resolve(replyWithRevision(4));
        newReply.resolve(replyWithRevision(5));
        await Promise.allSettled([older, other, newest]);
        fetch.mockRestore();
      }
    },
  );

  test("refreshes pending policies when setting the same Oracle URL again", async () => {
    const olderReply = Promise.withResolvers<Response>();
    const fetch = spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected Oracle policy request"))
      .mockImplementationOnce(waitForReply(olderReply.promise))
      .mockResolvedValueOnce(replyWithRevision(5));
    const client = newOracleClient();
    client.setOracleUrl("http://oracle.test");
    const older = client.getTokenPolicies();
    client.setOracleUrl("http://oracle.test");
    const newer = client.getTokenPolicies();
    try {
      olderReply.resolve(replyWithRevision(3));
      expect((await newer)[0]?.revision).toBe(5);
      expect((await client.getTokenPolicies())[0]?.revision).toBe(5);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      await Promise.allSettled([older, newer]);
      fetch.mockRestore();
    }
  });

  test("preserves a typed signing rejection without exposing server text", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ...oracleResponse({}),
          success: false,
          error: "internal policy detail",
          code: "token_disabled",
          mint: TEST_GAME_ADDRESS,
          revision: 4,
        }),
        { status: 422 },
      )) as any;

    const payer = await Keypair.generate();
    const recipient = (await Keypair.generate()).publicKey;
    const transaction = new Transaction({
      feePayer: payer.publicKey,
      recentBlockhash: PublicKey.default.toBase58(),
    }).add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: recipient,
        lamports: 1,
      }),
    );

    const client = newOracleClient();
    client.setOracleUrl("http://oracle.test");

    try {
      await client.signGameTransaction(
        Buffer.from(
          await transaction.serialize({ requireAllSignatures: false, verifySignatures: false }),
        ).toString("base64"),
      );
      throw new Error("Expected signing to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(OraclePolicyError);
      expect(error).toMatchObject({ code: "token_disabled", details: { revision: 4 } });
      expect(formatOraclePolicyError(error)).toBe(
        "❌ This token is temporarily disabled for new games.",
      );
      expect(formatOraclePolicyError(error)).not.toContain("internal policy detail");
    }
  });
});
