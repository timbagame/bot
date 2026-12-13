import { describe, test, expect, beforeAll, beforeEach, afterEach, mock, spyOn } from "bun:test";
import { PublicKey, Keypair, type Connection } from "#solana";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GameData } from "../src/types";
import type { TimbaProgram } from "../src/utils/timba-program";
import { fake } from "./helpers/fakes";

process.env["NODE_ENV"] = "test";
process.env["MNEMONIC"] ??= "test test test test test test test test test test test junk";
process.env["TELEGRAM_TOKEN"] ??= "TEST_TELEGRAM_TOKEN";
process.env["SOLANA_NETWORK"] ??= "http://localhost:8899";
process.env["BOT_DB_DIR"] ??= mkdtempSync(join(tmpdir(), "timba-bot-tests-"));

const botModulePromise = import("../src/bot");

const createTestGameAddress = async () => (await Keypair.generate()).publicKey.toBase58();

const checkedHistory = <T>(records: T[]) => {
  const invalidOffsets: number[] = [];
  const rejectNegativeOffset = (offset: number) => {
    if (offset >= 0) return;
    invalidOffsets.push(offset);
    throw new RangeError("Completion history read moved backwards");
  };
  const rows = new Proxy(records, {
    get(target, property, receiver) {
      if (property !== "slice") return Reflect.get(target, property, receiver);
      return (offset: number, end: number) => {
        rejectNegativeOffset(offset);
        return new Proxy(target.slice(offset, end), {
          get(window, index, windowReceiver) {
            if (typeof index === "string" && /^-\d+$/.test(index)) {
              rejectNegativeOffset(Number(index));
            }
            return Reflect.get(window, index, windowReceiver);
          },
        });
      };
    },
  });
  return { rows, invalidOffsets };
};

const createCompletionEvent = (
  gameAddress: string,
  overrides: Partial<Record<string, unknown>> = {},
) => ({
  name: "GameCompleted",
  data: {
    gameKey: {
      toBase58: () => gameAddress,
    },
    winner: {
      toBase58: () => "WinnerPubkey",
    },
    winnerAmount: {
      toNumber: () => 24_000,
    },
    feeAmount: {
      toNumber: () => 240,
      toString: () => "240",
    },
    ...overrides,
  },
});

describe("Game completion recovery", () => {
  let botModule: Awaited<typeof botModulePromise>;

  beforeAll(async () => {
    botModule = await botModulePromise;
  });

  beforeEach(() => {
    botModule.__test_setProgram({
      programId: new PublicKey("32Jr4JnXWvqq9GqPQynkooHsszaucUUvZfNLh2hdX2L5"),
      coder: {} as any,
    } as any);
  });

  afterEach(() => {
    botModule.__test_resetCompletionHistoryFetcher();
    botModule.__test_resetProcessGameCompletionHandler();
    botModule.__test_resetCompletionEventParserFactory();
    botModule.__test_resetCompletionJobs();
    botModule.__test_resetProgram();
  });

  test("parses completion data from logs", async () => {
    const gameAddress = await createTestGameAddress();
    const fakeParser = {
      *parseLogs(_logs: string[]) {
        yield createCompletionEvent(gameAddress);
      },
    } as any;

    const parsed = botModule.__test_parseCompletionEventFromLogs(
      ["Program log"],
      fakeParser,
      gameAddress,
    );

    expect(parsed).toEqual({
      winnerAddress: "WinnerPubkey",
      totalPot: 24_240,
      feeAmountRaw: "240",
      winnerAmount: 24_000,
    });
  });

  test("skips unrelated or incomplete events while parsing logs", async () => {
    const gameAddress = await createTestGameAddress();
    const events = [
      { name: "playerJoined", data: {} },
      { name: "gameCompleted" },
      createCompletionEvent("OtherGame"),
      createCompletionEvent(gameAddress, { winner: { toBase58: () => "" } }),
      createCompletionEvent(gameAddress, {
        winner: "PlainWinner",
        winnerAmount: {
          toNumber: () => {
            throw new Error("53 bits");
          },
          toString: () => "9007199254740993",
        },
        feeAmount: undefined,
      }),
    ];

    const parsed = botModule.__test_parseCompletionEventFromLogs(
      ["Program log"],
      { parseLogs: () => events } as any,
      gameAddress,
    );

    expect(parsed).toEqual({
      winnerAddress: "PlainWinner",
      // Parsed from the string form, so it matches Number() of that string.
      totalPot: Number("9007199254740993"),
      winnerAmount: Number("9007199254740993"),
      feeAmountRaw: undefined,
    });
  });

  test.each(["GameCompleted", "gameCompleted"] as const)(
    "accepts %s after an empty event and an unrelated game event",
    async (name) => {
      const gameAddress = await createTestGameAddress();
      const wrongEvent = {
        ...createCompletionEvent(gameAddress, { winner: "WrongWinner" }),
        name: "PlayerJoined",
      };
      const rightEvent = {
        ...createCompletionEvent(gameAddress, { winner: "ActualWinner" }),
        name,
      };
      const parser = {
        parseLogs: () => [null, wrongEvent, rightEvent],
      } as unknown as Parameters<typeof botModule.__test_parseCompletionEventFromLogs>[1];

      expect(
        botModule.__test_parseCompletionEventFromLogs(["Program log"], parser, gameAddress),
      ).toEqual({
        winnerAddress: "ActualWinner",
        totalPot: 24_240,
        feeAmountRaw: "240",
        winnerAmount: 24_000,
      });
    },
  );

  test("accepts plain and bigint amounts and ignores unreadable ones", async () => {
    const gameAddress = await createTestGameAddress();
    const parse = (overrides: Record<string, unknown>) =>
      botModule.__test_parseCompletionEventFromLogs(
        ["Program log"],
        { parseLogs: () => [createCompletionEvent(gameAddress, overrides)] } as any,
        gameAddress,
      );

    expect(parse({ winnerAmount: 100, feeAmount: 5n })).toMatchObject({
      totalPot: 105,
      winnerAmount: 100,
      feeAmountRaw: "5",
    });
    expect(parse({ winnerAmount: "100", feeAmount: { toString: () => "n/a" } })).toMatchObject({
      totalPot: undefined,
      winnerAmount: undefined,
      feeAmountRaw: "n/a",
    });
    expect(parse({ winnerAmount: null, feeAmount: null })).toMatchObject({
      totalPot: undefined,
      feeAmountRaw: "",
    });
  });

  test("empty logs have no completion event", () => {
    expect(
      botModule.__test_parseCompletionEventFromLogs([], { parseLogs: () => [] } as any, "Game"),
    ).toBeNull();
    expect(
      botModule.__test_parseCompletionEventFromLogs(null, { parseLogs: () => [] } as any, "Game"),
    ).toBeNull();
  });

  test("the default parser reads events for the configured program", async () => {
    const gameAddress = await createTestGameAddress();
    const history = checkedHistory([{ signature: "sig-1" }]);
    const connectionStub = {
      getSignaturesForAddress: async () => history.rows,
      getTransaction: async () => ({ meta: { logMessages: ["Program log: nothing here"] } }),
    };
    const originalGetConnection = botModule.wallet.getConnection.bind(botModule.wallet);
    botModule.wallet.getConnection = () => connectionStub as any;
    try {
      expect(await botModule.__test_fetchCompletionDetailsFromHistory(gameAddress)).toBeNull();
      expect(history.invalidOffsets).toEqual([]);
    } finally {
      botModule.wallet.getConnection = originalGetConnection;
    }
  });

  test("history lookups without a program, signatures or transactions find nothing", async () => {
    const gameAddress = await createTestGameAddress();
    const originalGetConnection = botModule.wallet.getConnection.bind(botModule.wallet);
    let history = checkedHistory<{ signature?: string }>([]);
    botModule.wallet.getConnection = () =>
      ({
        getSignaturesForAddress: async () => history.rows,
        getTransaction: async () => null,
      }) as any;
    try {
      expect(await botModule.__test_fetchCompletionDetailsFromHistory(gameAddress)).toBeNull();
      expect(history.invalidOffsets).toEqual([]);

      history = checkedHistory([{ signature: "" }, { signature: "missing-tx" }]);
      expect(await botModule.__test_fetchCompletionDetailsFromHistory(gameAddress)).toBeNull();
      expect(history.invalidOffsets).toEqual([]);

      botModule.__test_setProgram(undefined);
      expect(await botModule.__test_fetchCompletionDetailsFromHistory(gameAddress)).toBeNull();
    } finally {
      botModule.wallet.getConnection = originalGetConnection;
    }
  });

  test("completion details omit the network fee when the transaction has none", async () => {
    const gameAddress = await createTestGameAddress();
    const originalGetConnection = botModule.wallet.getConnection.bind(botModule.wallet);
    botModule.wallet.getConnection = () =>
      ({
        getSignaturesForAddress: async () => [{ signature: "no-fee" }],
        getTransaction: async () => ({ meta: { logMessages: ["Program log"] } }),
      }) as any;
    botModule.__test_setCompletionEventParserFactory(
      () => ({ parseLogs: () => [createCompletionEvent(gameAddress)] }) as any,
    );
    try {
      const details = await botModule.__test_fetchCompletionDetailsFromHistory(gameAddress);
      expect(details).not.toHaveProperty("networkFeeLamports");
      expect(details?.signature).toBe("no-fee");
    } finally {
      botModule.wallet.getConnection = originalGetConnection;
    }
  });

  test("RPC failures while reconstructing history are logged", async () => {
    const gameAddress = await createTestGameAddress();
    const originalGetConnection = botModule.wallet.getConnection.bind(botModule.wallet);
    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    botModule.wallet.getConnection = () =>
      ({
        getSignaturesForAddress: async () => {
          throw new Error("429 Too Many Requests");
        },
      }) as any;
    try {
      expect(await botModule.__test_fetchCompletionDetailsFromHistory(gameAddress)).toBeNull();
      expect(errors[0]?.[0]).toBe(`Error reconstructing completion history for ${gameAddress}:`);
    } finally {
      console.error = originalError;
      botModule.wallet.getConnection = originalGetConnection;
    }
  });

  test("fetches completion details from transaction history", async () => {
    const gameAddress = await createTestGameAddress();
    const connectionStub = {
      getSignaturesForAddress: async () => [
        {
          signature: "completion-signature",
        },
      ],
      getTransaction: async () => ({
        meta: {
          logMessages: ["Program log"],
          fee: 7_000,
        },
      }),
    };

    const originalGetConnection = botModule.wallet.getConnection.bind(botModule.wallet);

    botModule.wallet.getConnection = () => connectionStub as any;

    botModule.__test_setCompletionEventParserFactory(
      () =>
        ({
          *parseLogs(_logs: string[]) {
            yield createCompletionEvent(gameAddress);
          },
        }) as any,
    );

    try {
      const details = await botModule.__test_fetchCompletionDetailsFromHistory(gameAddress);

      expect(details).toEqual({
        winnerAddress: "WinnerPubkey",
        totalPot: 24_240,
        signature: "completion-signature",
        feeAmountRaw: "240",
        networkFeeLamports: 7_000,
        winnerAmount: 24_000,
      });
    } finally {
      botModule.wallet.getConnection = originalGetConnection;
    }
  });

  test("fetch completion history continues after empty batches", async () => {
    const gameAddress = await createTestGameAddress();
    const history = checkedHistory(
      Array.from({ length: 6 }, (_, index) => ({ signature: `completion-${index}` })),
    );

    const transactionResponses: Array<{ meta: { logMessages: string[] } } | null> = [
      null,
      null,
      null,
      null,
      {
        meta: {
          logMessages: ["Program log for completion-4"],
        },
      },
      null,
    ];

    let txCallCount = 0;

    const connectionStub = {
      getSignaturesForAddress: async () => history.rows,
      getTransaction: async () => {
        const response = transactionResponses[txCallCount];
        txCallCount += 1;
        return response ?? null;
      },
    };

    const originalGetConnection = botModule.wallet.getConnection.bind(botModule.wallet);

    botModule.wallet.getConnection = () => connectionStub as any;

    botModule.__test_setCompletionEventParserFactory(
      () =>
        ({
          *parseLogs(logs: string[] = []) {
            if (logs.some((message) => message.includes("completion-4"))) {
              yield createCompletionEvent(gameAddress);
            }
          },
        }) as any,
    );

    try {
      const details = await botModule.__test_fetchCompletionDetailsFromHistory(gameAddress);

      expect(history.invalidOffsets).toEqual([]);
      expect(details).toEqual({
        winnerAddress: "WinnerPubkey",
        totalPot: 24_240,
        signature: "completion-4",
        feeAmountRaw: "240",
        winnerAmount: 24_000,
      });
    } finally {
      botModule.wallet.getConnection = originalGetConnection;
    }
  });

  test("cleanup uses reconstructed completion details", async () => {
    const gameAddress = await createTestGameAddress();
    const gameDb = botModule.__test_getGameDatabase();
    const completionCalls: Array<[string, string, number | undefined, string | undefined]> = [];
    const historyCalls: string[] = [];

    const originalGetGame = gameDb.getGame.bind(gameDb);
    const originalCompleteGame = gameDb.completeGame.bind(gameDb);

    const stubGameRecord: GameData = {
      game_address: gameAddress,
      creator_telegram_id: "creator",
      amount: 12_000,
      created_at: Date.now(),
      status: "active",
      winner_address: undefined,
      completed_at: undefined,
      message_id: undefined,
      chat_id: undefined,
      game_type: "coinflip",
      token_mint: "Mint",
      token_ticker: "TIMBA",
      max_players: 2,
      min_players: 2,
    };

    const gameDbAny = gameDb as unknown as {
      getGame: typeof gameDb.getGame;
      completeGame: typeof gameDb.completeGame;
    };

    gameDbAny.getGame = (address: string) => {
      if (address === gameAddress) {
        return stubGameRecord as any;
      }
      return originalGetGame(address);
    };

    gameDbAny.completeGame = (address: string, winner: string, completedAt?: number) => {
      if (address === gameAddress) {
        stubGameRecord.status = "completed";
        stubGameRecord.winner_address = winner;
        stubGameRecord.completed_at = completedAt ?? Date.now();
        return;
      }
      originalCompleteGame(address, winner, completedAt);
    };

    botModule.__test_setCompletionHistoryFetcher(async () => {
      historyCalls.push(gameAddress);
      return {
        winnerAddress: "RecoveredWinner",
        totalPot: 42_000,
        signature: "sig123",
      };
    });

    botModule.__test_setProcessGameCompletionHandler(
      async (address, winner, totalPot, signature) => {
        completionCalls.push([address, winner, totalPot, signature]);
        gameDbAny.completeGame(address, winner, Date.now());
      },
    );

    try {
      await botModule.__test_cleanupOrphanedGame(gameAddress);
    } finally {
      gameDbAny.getGame = originalGetGame;
      gameDbAny.completeGame = originalCompleteGame;
    }

    expect(historyCalls).toEqual([gameAddress]);
    expect(completionCalls).toEqual([[gameAddress, "RecoveredWinner", 42_000, "sig123"]]);

    expect(stubGameRecord.status).toBe("completed");
    expect(stubGameRecord.winner_address).toBe("RecoveredWinner");
  });

  test.each([
    ["a game the bot does not know", undefined],
    ["a completed game", { status: "completed" }],
  ] as const)("cleanup leaves %s alone", async (_name, record) => {
    const gameAddress = await createTestGameAddress();
    const gameDb = botModule.__test_getGameDatabase();
    const gameDbAny = gameDb as unknown as {
      getGame: (address: string) => unknown;
      completeGame: (address: string) => void;
    };
    const originalGetGame = gameDbAny.getGame;
    const originalCompleteGame = gameDbAny.completeGame;
    const completed: string[] = [];
    const historyCalls: string[] = [];
    gameDbAny.getGame = (address) => (address === gameAddress ? record : originalGetGame(address));
    gameDbAny.completeGame = (address) => {
      completed.push(address);
    };
    botModule.__test_setCompletionHistoryFetcher(async (address: string) => {
      historyCalls.push(address);
      return null;
    });

    try {
      await botModule.__test_cleanupOrphanedGame(gameAddress);
    } finally {
      gameDbAny.getGame = originalGetGame;
      gameDbAny.completeGame = originalCompleteGame;
    }

    expect(historyCalls).toEqual([]);
    expect(completed).toEqual([]);
  });

  test("cleanup skips when completion is already running", async () => {
    const gameAddress = await createTestGameAddress();
    const gameDb = botModule.__test_getGameDatabase();
    const gameDbAny = gameDb as unknown as {
      getGame: typeof gameDb.getGame;
      completeGame: typeof gameDb.completeGame;
    };

    const originalGetGame = gameDb.getGame.bind(gameDb);
    const originalCompleteGame = gameDb.completeGame.bind(gameDb);

    const stubGameRecord: GameData = {
      game_address: gameAddress,
      creator_telegram_id: "creator",
      amount: 12_000,
      created_at: Date.now(),
      status: "active",
      winner_address: undefined,
      completed_at: undefined,
      message_id: undefined,
      chat_id: undefined,
      game_type: "coinflip",
      token_mint: "Mint",
      token_ticker: "TIMBA",
      max_players: 2,
      min_players: 2,
    };

    gameDbAny.getGame = (address: string) => {
      if (address === gameAddress) {
        return stubGameRecord as any;
      }
      return originalGetGame(address);
    };

    gameDbAny.completeGame = (address: string, winner: string, completedAt?: number) => {
      if (address === gameAddress) {
        stubGameRecord.status = "completed";
        stubGameRecord.winner_address = winner;
        stubGameRecord.completed_at = completedAt ?? Date.now();
        return;
      }
      originalCompleteGame(address, winner, completedAt);
    };

    const completionCalls: Array<
      [string, string | undefined, number | undefined, string | undefined]
    > = [];
    let releaseCompletion: (() => void) | undefined;

    botModule.__test_setProcessGameCompletionHandler(
      async (address, winner, totalPot, signature) => {
        completionCalls.push([address, winner, totalPot, signature]);
        await new Promise<void>((resolve) => {
          releaseCompletion = () => resolve();
        });
        gameDbAny.completeGame(address, winner ?? "cancelled", Date.now());
      },
    );

    botModule.__test_setCompletionHistoryFetcher(async () => ({
      winnerAddress: "RecoveredWinner",
      totalPot: 42_000,
      signature: "sig123",
    }));

    try {
      const inFlight = botModule.__test_runProcessGameCompletion(
        gameAddress,
        "RecoveredWinner",
        42_000,
        "sig123",
      );

      expect(botModule.__test_isCompletionJobActive(gameAddress)).toBe(true);

      await botModule.__test_cleanupOrphanedGame(gameAddress);

      expect(completionCalls).toEqual([[gameAddress, "RecoveredWinner", 42_000, "sig123"]]);

      if (releaseCompletion) {
        releaseCompletion();
      }
      await inFlight;
      releaseCompletion = undefined;

      expect(botModule.__test_isCompletionJobActive(gameAddress)).toBe(false);
      expect(stubGameRecord.status).toBe("completed");
      expect(stubGameRecord.winner_address).toBe("RecoveredWinner");
    } finally {
      gameDbAny.getGame = originalGetGame;
      gameDbAny.completeGame = originalCompleteGame;
      if (releaseCompletion) {
        releaseCompletion();
      }
    }
  });
});

describe("completion history reads", () => {
  type ParserFactory = Parameters<typeof botModule.__test_setCompletionEventParserFactory>[0];
  type Parser = ReturnType<ParserFactory>;
  let botModule: Awaited<typeof botModulePromise>;
  let gameAddress: string;

  const TX_OPTIONS = { commitment: "confirmed", maxSupportedTransactionVersion: 0 };
  const PROGRAM_ID = "32Jr4JnXWvqq9GqPQynkooHsszaucUUvZfNLh2hdX2L5";

  /** A chain where each signature maps to its transaction (null when not found). */
  const useHistory = (transactions: Record<string, { meta: unknown } | null>) => {
    const getSignaturesForAddress = mock(async (_address: PublicKey, _options: unknown) =>
      Object.keys(transactions).map((signature) => ({ signature })),
    );
    const getTransaction = mock(
      async (signature: string, _options: unknown) => transactions[signature] ?? null,
    );
    spyOn(botModule.wallet, "getConnection").mockReturnValue(
      fake<Connection>({ getSignaturesForAddress, getTransaction }),
    );
    return { getSignaturesForAddress, getTransaction };
  };

  /** The log lines of a transaction in which the program completed the game. */
  const completionLogs = (game: string, winner: PublicKey) => {
    const payload = Buffer.alloc(100);
    Buffer.from([103, 26, 106, 108, 240, 191, 179, 120]).copy(payload, 0);
    new PublicKey(game).toBuffer().copy(payload, 8);
    winner.toBuffer().copy(payload, 40);
    payload.writeUInt32LE(1, 72);
    payload.writeBigUInt64LE(24_000n, 76);
    payload.writeBigUInt64LE(240n, 84);
    payload.writeBigUInt64LE(100n, 92);
    return [
      `Program ${PROGRAM_ID} invoke [1]`,
      `Program data: ${payload.toString("base64")}`,
      `Program ${PROGRAM_ID} success`,
    ];
  };

  /** Finds the completion only in logs that contain "completed". */
  const useParser = () =>
    botModule.__test_setCompletionEventParserFactory(() =>
      fake<Parser>({
        parseLogs: (logs: string[]) =>
          logs.includes("completed") ? [createCompletionEvent(gameAddress)] : [],
      }),
    );

  beforeAll(async () => {
    botModule = await botModulePromise;
  });

  beforeEach(async () => {
    gameAddress = await createTestGameAddress();
    botModule.__test_setProgram(fake<TimbaProgram>({ programId: new PublicKey(PROGRAM_ID) }));
    useParser();
  });

  afterEach(() => {
    mock.restore();
    botModule.__test_resetCompletionEventParserFactory();
    botModule.__test_resetProgram();
  });

  test("without a program, the history is not read", async () => {
    const history = useHistory({ done: { meta: { logMessages: ["completed"] } } });
    botModule.__test_setProgram(undefined);

    expect(await botModule.__test_fetchCompletionDetailsFromHistory(gameAddress)).toBeNull();
    expect(history.getSignaturesForAddress).not.toHaveBeenCalled();
  });

  test("the last 25 signatures are read 4 at a time, up to the batch with the completion", async () => {
    const history = useHistory({
      s0: { meta: { logMessages: ["other"] } },
      s1: { meta: { logMessages: ["completed"], fee: 5_000 } },
      s2: { meta: { logMessages: ["other"] } },
      s3: { meta: { logMessages: ["other"] } },
      s4: { meta: { logMessages: ["completed"] } },
    });

    const details = await botModule.__test_fetchCompletionDetailsFromHistory(gameAddress);

    expect(details).toMatchObject({ signature: "s1", networkFeeLamports: 5_000 });
    const [address, options] = history.getSignaturesForAddress.mock.calls[0] ?? [];
    expect(String(address?.toBase58())).toBe(gameAddress);
    expect(options).toEqual({ limit: 25 });
    expect(history.getTransaction.mock.calls).toEqual([
      ["s0", TX_OPTIONS],
      ["s1", TX_OPTIONS],
      ["s2", TX_OPTIONS],
      ["s3", TX_OPTIONS],
    ]);
  });

  test("after a reset, the parser reads the real program logs", async () => {
    const winner = (await Keypair.generate()).publicKey;
    useHistory({
      fake: { meta: { logMessages: ["completed"] } },
      done: { meta: { logMessages: completionLogs(gameAddress, winner), fee: 5_000 } },
    });

    botModule.__test_resetCompletionEventParserFactory();

    expect(await botModule.__test_fetchCompletionDetailsFromHistory(gameAddress)).toEqual({
      winnerAddress: winner.toBase58(),
      totalPot: 24_240,
      winnerAmount: 24_000,
      feeAmountRaw: "240",
      signature: "done",
      networkFeeLamports: 5_000,
    });
  });

  describe("cleanup of a game that is gone from the chain", () => {
    let completeGame: ReturnType<typeof spyOn>;
    let logSpy: ReturnType<typeof spyOn>;

    /** The log lines about this game, in order. */
    const gameLogs = () =>
      logSpy.mock.calls
        .map((call: unknown[]) => String(call[0]))
        .filter((line: string) => line.includes(gameAddress));

    beforeEach(() => {
      const gameDb = botModule.__test_getGameDatabase();
      spyOn(gameDb, "getGame").mockReturnValue(
        fake<GameData>({ game_address: gameAddress, status: "active" }),
      );
      completeGame = spyOn(gameDb, "completeGame").mockImplementation(() => {});
      logSpy = spyOn(console, "log").mockImplementation(() => {});
    });

    afterEach(() => {
      botModule.__test_resetCompletionHistoryFetcher();
      botModule.__test_resetProcessGameCompletionHandler();
      botModule.__test_resetCompletionJobs();
    });

    test("without a completion in the history, the game is cancelled", async () => {
      const history = useHistory({});
      botModule.__test_setCompletionHistoryFetcher(async () => {
        throw new Error("the replaced history fetcher was used");
      });
      botModule.__test_resetCompletionHistoryFetcher();

      await botModule.__test_cleanupOrphanedGame(gameAddress);

      expect(history.getSignaturesForAddress).toHaveBeenCalledTimes(1);
      expect(completeGame.mock.calls).toEqual([[gameAddress, "cancelled", expect.any(Number)]]);
      expect(gameLogs()).toEqual([
        `🧹 Cleaning up orphaned game ${gameAddress}`,
        `✅ Successfully cleaned up orphaned game ${gameAddress}`,
      ]);
    });

    test("a completion found in the history is processed in place of the cancel", async () => {
      const processed: unknown[][] = [];
      botModule.__test_setCompletionHistoryFetcher(async () => ({
        winnerAddress: "RecoveredWinner",
        totalPot: 42_000,
        signature: "sig123",
        feeAmountRaw: "240",
        networkFeeLamports: 5_000,
        winnerAmount: 41_760,
      }));
      botModule.__test_setProcessGameCompletionHandler(async (...args) => {
        processed.push(args);
      });

      await botModule.__test_cleanupOrphanedGame(gameAddress);

      expect(processed).toEqual([[gameAddress, "RecoveredWinner", 42_000, "sig123", 41_760]]);
      expect(completeGame).not.toHaveBeenCalled();
      expect(gameLogs()).toEqual([
        `🧹 Cleaning up orphaned game ${gameAddress}`,
        `♻️ Reconstructed completion for ${gameAddress} from transaction history`,
      ]);
    });

    test("a completion that already runs is not replayed", async () => {
      let release = () => {};
      const running = new Promise<void>((resolve) => {
        release = resolve;
      });
      const processed: string[] = [];
      botModule.__test_setCompletionHistoryFetcher(async () => ({
        winnerAddress: "RecoveredWinner",
        totalPot: 42_000,
        signature: "sig123",
      }));
      botModule.__test_setProcessGameCompletionHandler(async (address) => {
        processed.push(address);
        await running;
      });
      const inFlight = botModule.__test_runProcessGameCompletion(
        gameAddress,
        "RecoveredWinner",
        42_000,
        "sig123",
      );

      try {
        await botModule.__test_cleanupOrphanedGame(gameAddress);
      } finally {
        release();
        await inFlight;
      }

      expect(processed).toEqual([gameAddress]);
      expect(completeGame).not.toHaveBeenCalled();
      expect(gameLogs()).toEqual([
        `🧹 Cleaning up orphaned game ${gameAddress}`,
        `♻️ Reconstructed completion for ${gameAddress} from transaction history`,
        `⏳ Skipping duplicate completion processing for ${gameAddress}; job already in-flight`,
        `⏳ Skipping orphaned cleanup replay for ${gameAddress}; completion already running`,
      ]);
    });
  });

  test("a blank signature, a missing transaction and a transaction without meta are skipped", async () => {
    const history = useHistory({
      "": { meta: { logMessages: ["completed"] } },
      missing: null,
      "no-meta": { meta: null },
      done: { meta: { logMessages: ["completed"], fee: 7_000 } },
    });

    const details = await botModule.__test_fetchCompletionDetailsFromHistory(gameAddress);

    expect(details).toMatchObject({ signature: "done", networkFeeLamports: 7_000 });
    expect(history.getTransaction.mock.calls.map(([signature]) => signature)).toEqual([
      "missing",
      "no-meta",
      "done",
    ]);
  });
});
