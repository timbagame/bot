import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Keypair, PublicKey } from "#solana";
import { ProtocolHttpError } from "@timbagame/protocol/common";
import { OracleClient, OraclePolicyError } from "../src/utils/oracle";
import { GameDatabase } from "../src/utils/game-database";
import type { WalletManager } from "../src/utils/wallet";
import { resetTestDatabase } from "./helpers/database";
import { fake } from "./helpers/fakes";
import {
  oracleResponse,
  TEST_GAME_ADDRESS,
  TEST_OPERATOR_ADDRESS,
} from "./helpers/oracle-response";

const ORACLE_URL = "http://oracle.test";
const realFetch = globalThis.fetch;
const realToken = process.env["ORACLE_API_TOKEN"];
const realUrl = process.env["ORACLE_API_URL"];

// The constructor is private: the bot only uses the shared instance. A test needs its own.
const OracleClientForTest = OracleClient as unknown as new () => OracleClient;
const newOracleClient = (): OracleClient => {
  const client = new OracleClientForTest();
  client.setOracleUrl(ORACLE_URL);
  return client;
};

interface SeenRequest {
  url: string;
  init: RequestInit | undefined;
}

/** Answers every request with `reply` and records what was asked. */
const answerWith = (reply: () => Response | Promise<Response>): SeenRequest[] => {
  const seen: SeenRequest[] = [];
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init });
      return reply();
    },
    { preconnect: realFetch.preconnect },
  );
  return seen;
};

const failWith = (thrown: unknown): void => {
  answerWith(() => {
    throw thrown;
  });
};

const apiError = (status: number, extra: Record<string, unknown> = {}): Response =>
  Response.json(
    { ...oracleResponse({}), success: false, error: "server detail", ...extra },
    {
      status,
    },
  );

const restoreEnv = (name: string, value: string | undefined): void => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  process.env["ORACLE_API_TOKEN"] = "test-oracle-token";
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  globalThis.fetch = realFetch;
  restoreEnv("ORACLE_API_TOKEN", realToken);
  restoreEnv("ORACLE_API_URL", realUrl);
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

describe("a new Oracle client", () => {
  test("uses the configured Oracle URL", () => {
    process.env["ORACLE_API_URL"] = "http://configured-oracle.test";
    expect(new OracleClientForTest().getOracleUrl()).toBe("http://configured-oracle.test");
  });

  test.each([
    ["is not set", undefined],
    ["is empty", ""],
  ])("uses the local Oracle when the URL %s", (_case, value) => {
    restoreEnv("ORACLE_API_URL", value);
    expect(new OracleClientForTest().getOracleUrl()).toBe("http://localhost:3001");
  });

  test("reads games from the bot's game database", async () => {
    resetTestDatabase("games.sqlite");
    GameDatabase.resetForTesting();
    const operator = await Keypair.generate();
    const client = new OracleClientForTest();
    Object.assign(client, {
      wallet: fake<WalletManager>({ getOperatorKeypair: async () => operator }),
    });
    GameDatabase.getInstance().saveGame(
      TEST_GAME_ADDRESS,
      "41",
      100,
      "coinflip",
      undefined,
      undefined,
      2,
      2,
      -100123,
    );

    expect(await client.authorizePlayer(new PublicKey(TEST_GAME_ADDRESS), -100123, 9n)).toEqual({
      authorized: true,
      operatorKeypair: operator,
    });
  });
});

describe("request headers", () => {
  test("the public health check carries no API token", async () => {
    const seen = answerWith(() => Response.json(oracleResponse({ status: "healthy" })));

    expect(await newOracleClient().isHealthy()).toBe(true);

    expect(seen).toHaveLength(1);
    expect(new Headers(seen[0]?.init?.headers).has("Authorization")).toBe(false);
  });

  test("an authenticated request without a configured token carries no Authorization", async () => {
    delete process.env["ORACLE_API_TOKEN"];
    const seen = answerWith(() =>
      Response.json(
        oracleResponse({
          randomHash: "ab".repeat(32),
          gameAddress: TEST_GAME_ADDRESS,
          oracleOperator: TEST_OPERATOR_ADDRESS,
        }),
      ),
    );

    await newOracleClient().generateGameSecrets();

    expect(new Headers(seen[0]?.init?.headers).has("Authorization")).toBe(false);
  });
});

describe("generateGameSecrets", () => {
  test("logs the hash the Oracle committed to", async () => {
    answerWith(() =>
      Response.json(
        oracleResponse({
          randomHash: "cd".repeat(32),
          gameAddress: TEST_GAME_ADDRESS,
          oracleOperator: TEST_OPERATOR_ADDRESS,
        }),
      ),
    );

    await newOracleClient().generateGameSecrets();

    expect(logSpy.mock.calls).toEqual([
      [`✅ Generated random hash from oracle: ${"cd".repeat(32)}`],
    ]);
  });

  test("logs the failure and keeps it as the cause", async () => {
    const failure = new Error("connection refused");
    failWith(failure);

    const error = await newOracleClient()
      .generateGameSecrets()
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Oracle API unavailable: connection refused");
    expect((error as Error).cause).toBe(failure);
    expect(errorSpy.mock.calls).toEqual([
      ["❌ Error requesting random hash from oracle:", failure],
    ]);
  });
});

describe("signGameTransaction rejections", () => {
  test.each(["unsupported_mint", "token_disabled", "amount_below_minimum", "policy_unavailable"])(
    "turns a %s rejection into a policy error with its details and cause",
    async (code) => {
      answerWith(() =>
        apiError(422, {
          code,
          mint: TEST_GAME_ADDRESS,
          minimumAmountRaw: "100",
          acceptedMinimumAmountRaw: "95",
          revision: 7,
        }),
      );

      const error = await newOracleClient()
        .signGameTransaction("dW5zaWduZWQ=")
        .then(
          () => undefined,
          (thrown: unknown) => thrown,
        );

      expect(error).toBeInstanceOf(OraclePolicyError);
      const policyError = error as OraclePolicyError;
      expect(policyError.code).toBe(code as OraclePolicyError["code"]);
      expect(policyError.message).toBe("server detail");
      expect(policyError.details).toEqual({
        mint: TEST_GAME_ADDRESS,
        minimumAmountRaw: "100",
        acceptedMinimumAmountRaw: "95",
        revision: 7,
      });
      expect(policyError.cause).toBeInstanceOf(ProtocolHttpError);
    },
  );

  test("keeps the HTTP error for a status the contract does not describe", async () => {
    answerWith(() => new Response("teapot", { status: 418 }));

    const error = await newOracleClient()
      .signGameTransaction("dW5zaWduZWQ=")
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );

    expect(error).toBeInstanceOf(ProtocolHttpError);
    expect((error as ProtocolHttpError).status).toBe(418);
  });

  test("keeps the HTTP error for a failure that is not a policy rejection", async () => {
    answerWith(() => apiError(500));

    const error = await newOracleClient()
      .signGameTransaction("dW5zaWduZWQ=")
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );

    expect(error).toBeInstanceOf(ProtocolHttpError);
    expect((error as ProtocolHttpError).status).toBe(500);
  });
});

describe("token policy errors", () => {
  const policy = (overrides: Record<string, unknown> = {}) => ({
    mint: TEST_GAME_ADDRESS,
    enabled: true,
    minimumAmountRaw: "100",
    acceptedMinimumAmountRaw: "95",
    revision: 3,
    effectiveAt: "2026-09-02T00:00:00.000Z",
    ...overrides,
  });
  const rejection = async (policies: unknown[], amountRaw?: bigint): Promise<OraclePolicyError> => {
    answerWith(() => Response.json(oracleResponse({ policies })));
    const error = await newOracleClient()
      .requireTokenPolicy(TEST_GAME_ADDRESS, amountRaw)
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
    expect(error).toBeInstanceOf(OraclePolicyError);
    return error as OraclePolicyError;
  };

  test("a token without a policy is named in the rejection", async () => {
    const error = await rejection([]);

    expect(error.code).toBe("unsupported_mint");
    expect(error.message).toBe("Token is not supported");
    expect(error.details).toEqual({ mint: TEST_GAME_ADDRESS });
  });

  test("a disabled token is rejected with its mint and policy revision", async () => {
    const error = await rejection([policy({ enabled: false })]);

    expect(error.code).toBe("token_disabled");
    expect(error.message).toBe("Token is disabled");
    expect(error.details).toEqual({ mint: TEST_GAME_ADDRESS, revision: 3 });
  });

  test("an amount below the grace band is rejected with both minimums", async () => {
    const error = await rejection([policy()], 94n);

    expect(error.code).toBe("amount_below_minimum");
    expect(error.message).toBe("Amount is below the token minimum");
    expect(error.details).toEqual({
      mint: TEST_GAME_ADDRESS,
      minimumAmountRaw: "100",
      acceptedMinimumAmountRaw: "95",
      revision: 3,
    });
  });

  test("an unreachable Oracle is reported as an unavailable policy, with the cause", async () => {
    const failure = new Error("connection refused");
    failWith(failure);

    const error = await newOracleClient()
      .getTokenPolicies()
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );

    expect(error).toBeInstanceOf(OraclePolicyError);
    const policyError = error as OraclePolicyError;
    expect(policyError.code).toBe("policy_unavailable");
    expect(policyError.message).toBe("Unable to load the Oracle token policy");
    expect(policyError.details).toEqual({});
    expect(policyError.cause).toBe(failure);
  });
});

describe("getStats", () => {
  test("warns with the failure when the Oracle cannot answer", async () => {
    const failure = new Error("connection refused");
    failWith(failure);

    expect(await newOracleClient().getStats()).toBeNull();
    expect(warnSpy.mock.calls).toEqual([["Error fetching oracle stats:", failure]]);
  });
});

describe("isHealthy", () => {
  test("asks with a five-second deadline and logs the answer", async () => {
    const deadline = new AbortController().signal;
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline);
    const seen = answerWith(
      () =>
        new Response(JSON.stringify(oracleResponse({ status: "healthy" })), {
          status: 200,
          statusText: "Fine",
        }),
    );
    try {
      expect(await newOracleClient().isHealthy()).toBe(true);

      expect(timeout.mock.calls).toEqual([[5000]]);
      expect(seen[0]?.init?.signal).toBe(deadline);
      expect(logSpy.mock.calls).toEqual([
        [`🔍 Checking Oracle health at: ${ORACLE_URL}/health`],
        ["🔍 Oracle health response: 200 Fine"],
      ]);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
    }
  });

  test("an Oracle that answers with a server error is not healthy", async () => {
    answerWith(() => apiError(500));

    expect(await newOracleClient().isHealthy()).toBe(false);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  const failureLog = (thrown: unknown): Promise<unknown[][]> => {
    failWith(thrown);
    return newOracleClient()
      .isHealthy()
      .then((healthy) => {
        expect(healthy).toBe(false);
        return errorSpy.mock.calls as unknown[][];
      });
  };
  const logged = (fields: Record<string, unknown>): unknown[][] => [
    ["❌ Oracle health check failed:", { url: `${ORACLE_URL}/health`, ...fields }],
  ];

  test("logs the message, type and code of a network error", async () => {
    const refused = Object.assign(new TypeError("connect refused"), { code: "ECONNREFUSED" });

    expect(await failureLog(refused)).toEqual(
      logged({ error: "connect refused", type: "TypeError", code: "ECONNREFUSED" }),
    );
  });

  test("logs an error without a code", async () => {
    expect(await failureLog(new Error("plain failure"))).toEqual(
      logged({ error: "plain failure", type: "Error", code: undefined }),
    );
  });

  test.each([
    ["a number", 5, "5", "Number"],
    ["null", null, "null", "object"],
    ["undefined", undefined, "undefined", "undefined"],
  ])("logs a thrown value that is %s", async (_case, thrown, text, type) => {
    expect(await failureLog(thrown)).toEqual(logged({ error: text, type, code: undefined }));
  });

  test("logs a thrown object that has no constructor, with its code", async () => {
    const bare: unknown = Object.assign(Object.create(null), {
      code: "EBARE",
      toString: () => "bare failure",
    });

    expect(await failureLog(bare)).toEqual(
      logged({ error: "bare failure", type: "object", code: "EBARE" }),
    );
  });
});

describe("requestGameCompletion", () => {
  test("asks with a three-second deadline", async () => {
    const deadline = new AbortController().signal;
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline);
    const seen = answerWith(() =>
      Response.json(
        oracleResponse({
          gameAddress: TEST_GAME_ADDRESS,
          status: "completed",
          txHash: "1".repeat(64),
          winnerAddress: TEST_OPERATOR_ADDRESS,
          totalPot: 1,
        }),
      ),
    );
    try {
      expect(await newOracleClient().requestGameCompletion(TEST_GAME_ADDRESS)).toBe(true);

      expect(timeout.mock.calls).toEqual([[3000]]);
      expect(seen[0]?.init?.signal).toBe(deadline);
    } finally {
      timeout.mockRestore();
    }
  });

  test.each(["The operation timed out: timeout", "This operation was aborted", "Abort requested"])(
    "stays quiet when the wake-up fails with %p",
    async (message) => {
      failWith(new Error(message));

      expect(await newOracleClient().requestGameCompletion(TEST_GAME_ADDRESS)).toBe(false);
      expect(warnSpy).not.toHaveBeenCalled();
    },
  );

  test("warns about any other wake-up failure", async () => {
    const failure = new Error("connection refused");
    failWith(failure);

    expect(await newOracleClient().requestGameCompletion(TEST_GAME_ADDRESS)).toBe(false);
    expect(warnSpy.mock.calls).toEqual([
      [`Oracle completion wake-up failed for ${TEST_GAME_ADDRESS}:`, failure],
    ]);
  });
});

describe("authorizePlayer refusals", () => {
  const CHAT_ID = -100777;
  const gamePda = new PublicKey(TEST_GAME_ADDRESS);
  let keyReads = 0;

  type StoredGame = NonNullable<ReturnType<GameDatabase["getGame"]>>;
  const clientFor = (game: { chat_id: number | null } | null): OracleClient => {
    const client = newOracleClient();
    Object.assign(client, {
      gameDb: fake<GameDatabase>({
        getGame: () => (game === null ? null : fake<StoredGame>(game)),
        getGameChallenge: () => null,
      }),
      wallet: fake<WalletManager>({
        getOperatorKeypair: async () => {
          keyReads += 1;
          return Keypair.generate();
        },
      }),
    });
    return client;
  };

  beforeEach(() => {
    keyReads = 0;
  });

  test("refuses a game the bot does not know, before reading the operator key", async () => {
    expect(await clientFor(null).authorizePlayer(gamePda, CHAT_ID, 9n)).toEqual({
      authorized: false,
      error: "Game not found in database",
    });
    expect(keyReads).toBe(0);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("refuses a player from another chat, before reading the operator key", async () => {
    expect(await clientFor({ chat_id: -100888 }).authorizePlayer(gamePda, CHAT_ID, 9n)).toEqual({
      authorized: false,
      error: "Player not in same chat as game creator",
    });
    expect(keyReads).toBe(0);
  });

  test.each([
    ["no chat", null],
    ["chat 0", 0],
  ])("refuses a game stored with %s, even for a matching chat", async (_case, chatId) => {
    expect(await clientFor({ chat_id: chatId }).authorizePlayer(gamePda, chatId ?? 0, 9n)).toEqual({
      authorized: false,
      error: "Player not in same chat as game creator",
    });
    expect(keyReads).toBe(0);
  });

  test("logs a failed lookup and answers with a retry message", async () => {
    const failure = new Error("database is locked");
    const client = newOracleClient();
    Object.assign(client, {
      gameDb: fake<GameDatabase>({
        getGame: () => {
          throw failure;
        },
      }),
    });

    expect(await client.authorizePlayer(gamePda, CHAT_ID, 9n)).toEqual({
      authorized: false,
      error: "Unable to authorize this private-game join. Please try again shortly.",
    });
    expect(errorSpy.mock.calls).toEqual([["Error authorizing player:", failure]]);
  });
});
