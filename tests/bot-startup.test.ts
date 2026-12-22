import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { run } from "@grammyjs/runner";
import { PublicKey } from "#solana";
import {
  bot,
  botModule,
  callsTo,
  failApiMethod,
  overrideApiMethod,
  resetCalls,
  restoreStubs,
  stub,
  useBotHarness,
} from "./helpers/bot-harness";
import { FaucetDatabase, type FaucetRecord } from "../src/utils/faucet-database";
import { fake } from "./helpers/fakes";
import { contractCapabilities, contractVersion } from "../src/utils/contract-idl";
import { restoreContractVersion, withOtherContractVersion } from "./helpers/contract-version";
import {
  DEFAULT_TOKEN_MINT,
  DEFAULT_TOKEN_TICKER,
  TOKENS_LIST,
  FEE_SWEEP_INTERVAL_MS,
  EXPIRED_GAMES_CHECK_INTERVAL_MS,
  GAME_EXPIRATION_BUFFER_TIME,
  applyOracleBufferTime,
} from "../src/utils/constants";

useBotHarness();

type Intervals = Array<{ handler: () => unknown; ms: number }>;

let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
let originalGameManager: typeof botModule.gameManager;

beforeEach(async () => {
  resetCalls();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  originalGameManager = botModule.gameManager;
  botModule.__test_setGameManager({
    reloadGameMessages: async () => {},
    recoverPendingGameCreation: async () => false,
  } as any);
  let listenerId = 0;
  botModule.__test_setProgram({
    programId: new PublicKey("11111111111111111111111111111112"),
    addEventListener: async () => ++listenerId,
    removeEventListener: async () => {},
    account: { game: {} },
  } as any);
});

afterEach(async () => {
  await botModule.__test_resetProgramEventState();
  botModule.__test_setGameManager(originalGameManager);
  botModule.__test_resetProgram();
  restoreStubs();
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

const logged = (spy: ReturnType<typeof spyOn>, text: string) =>
  spy.mock.calls.some((call: unknown[]) => String(call[0]).includes(text));

/** The first argument of each call, as text. */
const lines = (spy: ReturnType<typeof spyOn>) =>
  spy.mock.calls.map((call: unknown[]) => String(call[0]));

const createRuntime = (overrides: Record<string, unknown> = {}) => {
  const intervals: Intervals = [];
  const signals = new Map<string, () => void>();
  const exits: number[] = [];
  const served: Array<{ port: number; fetch: (request: Request) => Promise<Response> }> = [];
  const serverStop = mock(() => {});
  const handleStop = mock(async () => {});
  let resolveTask: () => void = () => {};
  let rejectTask: (error: Error) => void = () => {};
  const task = new Promise<void>((resolve, reject) => {
    resolveTask = resolve;
    rejectTask = reject;
  });
  const runtime = {
    setupProgram: async () => {},
    setInterval: (handler: () => unknown, ms: number) => {
      intervals.push({ handler, ms });
      return 0;
    },
    serve: (options: any) => {
      served.push(options);
      return { stop: serverStop };
    },
    runBot: () => ({ stop: handleStop, task: () => task, size: () => 0 }),
    onSignal: (signal: string, handler: () => void) => signals.set(signal, handler),
    exit: (code: number) => exits.push(code),
    feeSweeperEnabled: true,
    ...overrides,
  };
  return {
    runtime: runtime as any,
    intervals,
    signals,
    exits,
    served,
    serverStop,
    handleStop,
    resolveTask: () => resolveTask(),
    rejectTask: (error: Error) => rejectTask(error),
    interval: (ms: number) => intervals.find((entry) => entry.ms === ms)!,
  };
};

describe("startBot", () => {
  test("registers commands, schedules background jobs and serves the internal API", async () => {
    const env = createRuntime();
    process.env.BOT_INTERNAL_PORT = "4555";
    try {
      await botModule.startBot(env.runtime);
    } finally {
      delete process.env.BOT_INTERNAL_PORT;
    }

    const scopes = callsTo("setMyCommands").map((call) => call.payload.scope?.type ?? "default");
    expect(scopes).toEqual(["default", "all_private_chats", "all_group_chats"]);
    expect(env.intervals.map((entry) => entry.ms)).toEqual([
      3_000,
      60_000,
      FEE_SWEEP_INTERVAL_MS,
      24 * 60 * 60 * 1000,
      EXPIRED_GAMES_CHECK_INTERVAL_MS,
    ]);
    expect(env.served[0]!.port).toBe(4555);
    expect(env.served[0]!.fetch).toBe(botModule.handleInternalApiRequest);
    expect(
      Object.values(botModule.__test_getProgramEventListenerState()).every((id) => id !== null),
    ).toBe(true);
    expect([...env.signals.keys()]).toEqual(["SIGINT", "SIGTERM"]);

    env.resolveTask();
    await Bun.sleep(0);
    expect(logged(logSpy, "Bot runner task completed")).toBe(true);
    // The faucet database logs its first open, which another test can cause before this one.
    const startLogs = lines(logSpy).filter(
      (line: string) => line !== "Faucet database initialized",
    );
    expect(startLogs).toEqual([
      "Starting bot...",
      "Registered bot commands in the Telegram command menu",
      "Reloaded game message mappings from database",
      "Setting up GameCreated event listener...",
      "GameCreated event listener set up successfully",
      "Setting up GameCompleted event listener...",
      "GameCompleted event listener set up successfully",
      "Setting up PlayerJoined event listener...",
      "PlayerJoined event listener set up successfully",
      "Setting up PlayerRefunded event listener...",
      "PlayerRefunded event listener set up successfully",
      "Program event listeners set up successfully",
      "Finance history backfill worker scheduled",
      "Buy alert feed synchronized",
      `🧹 Automated fee sweeper enabled (interval: ${FEE_SWEEP_INTERVAL_MS / 60_000} min)`,
      "🗑️ Database cleanup scheduled (interval: 24h, threshold: 30 days)",
      "🤖 Bot internal API listening on port 4555",
      "Starting bot with concurrent processing...",
      "🏁 Bot runner task completed",
    ]);
    logSpy.mockClear();

    env.signals.get("SIGTERM")!();
    await Bun.sleep(5);
    expect(lines(logSpy).at(0)).toBe("\n🛑 Received SIGTERM, shutting down gracefully...");
    expect(lines(logSpy).at(-1)).toBe("✅ Bot stopped successfully");
    expect(env.handleStop).toHaveBeenCalledTimes(1);
    expect(env.serverStop).toHaveBeenCalledTimes(1);
    expect(env.exits).toEqual([0]);
  });

  test("a stop waits for updates in progress, also after a second signal", async () => {
    // The real runner: its stop() ends the polling and does not wait for the handlers.
    const { promise: paid, resolve: finishPayment } = Promise.withResolvers<void>();
    const { promise: received, resolve: receive } = Promise.withResolvers<void>();
    const batches = [[{ update_id: 1 }]];
    const steps: string[] = [];
    const env = createRuntime({
      runBot: () =>
        run({
          api: {
            getUpdates: async (_options: unknown, signal: AbortSignal) =>
              batches.shift() ??
              new Promise((_, reject) => signal.addEventListener("abort", () => reject("stopped"))),
          },
          handleUpdate: async () => {
            receive();
            await paid;
            steps.push("payment finished");
          },
          errorHandler: () => {},
        } as any),
      exit: (code: number) => steps.push(`exit ${code}`),
    });
    const evmStop = mock(() => {
      steps.push("services stopped");
    });
    botModule.__test_setEvmRuntime({ stop: evmStop } as any);
    const waits: number[] = [];
    botModule.__test_setSleepImplementation(async (ms) => {
      if (ms === 70_000) return new Promise(() => {});
      waits.push(ms);
      env.signals.get("SIGINT")!();
      if (waits.length === 3) finishPayment();
      await Bun.sleep(0);
    });
    try {
      await botModule.startBot(env.runtime);
      await received;
      env.signals.get("SIGTERM")!();
      await Bun.sleep(20);
      expect(steps).toEqual(["payment finished", "services stopped", "exit 0"]);
      expect(waits).toEqual([100, 100, 100]);
      expect(logged(logSpy, "Received SIGINT")).toBe(false);
      expect(logged(errorSpy, "in progress")).toBe(false);
    } finally {
      botModule.__test_resetSleepImplementation();
      botModule.__test_setEvmRuntime(undefined);
    }
  });

  test("a stop confirms and finishes an update that arrives with it", async () => {
    const { promise: fetched, resolve: deliver } = Promise.withResolvers<unknown[]>();
    const { promise: paid, resolve: finishPayment } = Promise.withResolvers<void>();
    const steps: string[] = [];
    overrideApiMethod("getUpdates", (payload) => {
      if (payload.timeout !== 0) return fetched;
      steps.push(`asked for ${payload.limit} from ${payload.offset}`);
      return [];
    });
    const env = createRuntime({
      runBot: () =>
        run({
          api: bot.api,
          handleUpdate: async (update: any) => {
            steps.push(`started ${update.update_id}`);
            await bot.handleUpdate(update);
            await paid;
            steps.push("payment finished");
          },
          errorHandler: () => {},
        } as any),
      exit: (code: number) => steps.push(`exit ${code}`),
    });

    await botModule.startBot(env.runtime);
    deliver([{ update_id: 41 }]);
    env.signals.get("SIGTERM")!();
    await Bun.sleep(20);
    expect(steps).toEqual(["started 41", "asked for 1 from 42"]);
    finishPayment();
    await Bun.sleep(150);
    expect(steps.slice(2)).toEqual(["payment finished", "exit 0"]);
  });

  test("a stop waits for the confirmation, also when Telegram refuses it", async () => {
    const { promise: answer, resolve: refuse } = Promise.withResolvers<unknown>();
    overrideApiMethod("getUpdates", () => answer);
    const env = createRuntime();
    await botModule.startBot(env.runtime);
    env.signals.get("SIGTERM")!();
    await Bun.sleep(20);
    expect(logged(logSpy, "Telling Telegram which updates arrived")).toBe(true);
    expect(env.exits).toEqual([]);
    refuse({ ok: false, error_code: 500, description: "Internal Server Error" });
    await Bun.sleep(20);
    expect(callsTo("getUpdates")).toHaveLength(1);
    expect(logged(errorSpy, "Could not confirm the last updates with Telegram")).toBe(true);
    expect(env.exits).toEqual([0]);
  });

  test("a stop leaves Telegram alone after another bot took over the polling", async () => {
    const env = createRuntime({
      runBot: () => ({ stop: async () => {}, task: () => undefined, size: () => 0 }),
    });
    await botModule.startBot(env.runtime);
    env.signals.get("SIGTERM")!();
    await Bun.sleep(20);
    expect(callsTo("getUpdates")).toEqual([]);
    expect(env.exits).toEqual([0]);
  });

  test.each([
    ["updates that never finish", async () => {}, 2],
    ["a runner that never stops", () => new Promise<void>(() => {}), 0],
  ])("a stop gives up on %s, before Podman kills the bot", async (_name, stop, size) => {
    const { promise: limit, resolve: reachLimit } = Promise.withResolvers<void>();
    const limits: number[] = [];
    let checks = 0;
    botModule.__test_setSleepImplementation(async (ms) => {
      if (ms !== 100) {
        limits.push(ms);
        return limit;
      }
      checks += 1;
      await Bun.sleep(0);
    });
    const env = createRuntime({
      runBot: () => ({ stop, task: () => undefined, size: () => size }),
    });
    try {
      await botModule.startBot(env.runtime);
      env.signals.get("SIGTERM")!();
      await Bun.sleep(20);
      expect(env.exits).toEqual([]);
      reachLimit();
      await Bun.sleep(20);
      expect(limits).toEqual([70_000]);
      expect(lines(errorSpy)).toContain(`⚠️ Stopping with ${size} update(s) in progress`);
      expect(env.exits).toEqual([0]);
      const checked = checks;
      await Bun.sleep(20);
      expect(checks).toBe(checked);
    } finally {
      botModule.__test_resetSleepImplementation();
    }
  });

  test("a second signal still reaches the bot instead of ending it", () => {
    const handler = mock(() => {});
    botModule.__test_onSignal("SIGTERM", handler);
    try {
      process.emit("SIGTERM");
      process.emit("SIGTERM");
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      process.off("SIGTERM", handler);
    }
  });

  test("a failing shutdown exits with an error code, and a failed runner is logged", async () => {
    const env = createRuntime();
    env.handleStop.mockImplementation(async () => {
      throw new Error("stop failed");
    });

    await botModule.startBot(env.runtime);
    env.rejectTask(new Error("polling crashed"));
    const sigint = env.signals.get("SIGINT");
    if (!sigint) throw new Error("expected SIGINT handler");
    sigint();
    await Bun.sleep(5);

    expect(env.exits).toEqual([1]);
    expect(logged(errorSpy, "Error during shutdown")).toBe(true);
    expect(logged(errorSpy, "Bot runner task failed")).toBe(true);
  });

  test("continues when the command menu cannot be registered", async () => {
    failApiMethod("setMyCommands", "Bad Request: too many commands");
    const env = createRuntime();

    await botModule.startBot(env.runtime);

    expect(logged(errorSpy, "Failed to register bot commands")).toBe(true);
    expect(env.served).toHaveLength(1);
  });

  test("does not start when the program client cannot be set up", async () => {
    const env = createRuntime({
      setupProgram: async () => {
        throw new Error("no operator key");
      },
    });

    await botModule.startBot(env.runtime);

    expect(logged(errorSpy, "Failed to set up program client")).toBe(true);
    expect(env.served).toEqual([]);
    expect(env.intervals).toEqual([]);
  });

  test("skips the fee sweeper when it is disabled", async () => {
    const env = createRuntime({ feeSweeperEnabled: false });

    await botModule.startBot(env.runtime);

    expect(env.intervals.some((entry) => entry.ms === FEE_SWEEP_INTERVAL_MS)).toBe(false);
    expect(logged(logSpy, "Automated fee sweeper disabled")).toBe(true);
  });

  test("scheduled jobs report their outcome and never throw", async () => {
    const env = createRuntime();
    await botModule.startBot(env.runtime);
    const faucets = FaucetDatabase.getInstance();
    const gameDb = botModule.__test_getGameDatabase();

    const expire = spyOn(faucets, "expireDue").mockReturnValue([{ id: 1 }] as any);
    stub(bot.api, "editMessageText", (async () => true) as any);
    await env.interval(60_000).handler();
    expect(logged(logSpy, "Expired 1 faucet")).toBe(true);
    expire.mockImplementation(() => {
      throw new Error("db locked");
    });
    await env.interval(60_000).handler();
    expect(logged(errorSpy, "Faucet expiry check failed")).toBe(true);
    expire.mockRestore();

    await env.interval(FEE_SWEEP_INTERVAL_MS).handler();
    expect(logged(errorSpy, "Automated fee sweep failed")).toBe(true);

    const cleanup = spyOn(gameDb, "cleanupOldGames").mockReturnValue({
      gamesDeleted: 2,
      participantsDeleted: 5,
    } as any);
    env.interval(24 * 60 * 60 * 1000).handler();
    expect(logged(logSpy, "removed 2 games and 5 participants")).toBe(true);
    cleanup.mockImplementation(() => {
      throw new Error("disk full");
    });
    env.interval(24 * 60 * 60 * 1000).handler();
    expect(logged(errorSpy, "Database cleanup failed")).toBe(true);
    cleanup.mockRestore();
  });

  test("the scheduled jobs log a count only when something changed", async () => {
    const env = createRuntime();
    await botModule.startBot(env.runtime);
    const faucets = FaucetDatabase.getInstance();
    const gameDb = botModule.__test_getGameDatabase();
    stub(bot.api, "editMessageText", async () => true);
    const lines = (text: string) =>
      logSpy.mock.calls
        .map((call: unknown[]) => String(call[0]))
        .filter((line: string) => line.includes(text));

    const expired = spyOn(faucets, "expireDue");
    for (const count of [0, 1, 2]) {
      expired.mockReturnValue(Array.from({ length: count }, (_, id) => fake<FaucetRecord>({ id })));
      await env.interval(60_000).handler();
    }
    expect(lines("Expired")).toEqual(["⌛ Expired 1 faucet", "⌛ Expired 2 faucets"]);
    expired.mockRestore();

    const cleanup = spyOn(gameDb, "cleanupOldGames");
    for (const [games, participants] of [
      [0, 0],
      [0, 3],
      [2, 0],
    ] as const) {
      cleanup.mockReturnValue({ gamesDeleted: games, participantsDeleted: participants });
      env.interval(24 * 60 * 60 * 1000).handler();
    }
    expect(lines("Database cleanup:")).toEqual([
      "🧹 Database cleanup: removed 0 games and 3 participants older than 30 days",
      "🧹 Database cleanup: removed 2 games and 0 participants older than 30 days",
    ]);
    cleanup.mockRestore();
  });
});

describe("autoStartBot", () => {
  test("starts the bot everywhere except under tests", () => {
    const start = mock(async () => {});

    botModule.autoStartBot("test", start);
    expect(start).not.toHaveBeenCalled();

    botModule.autoStartBot("production", start);
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe("expired game sweep", () => {
  test("cancels expired games and cleans up games whose account is gone", async () => {
    const expired = new PublicKey("So11111111111111111111111111111111111111112").toBase58();
    const orphan = new PublicKey("SysvarC1ock11111111111111111111111111111111").toBase58();
    const gameDb = botModule.__test_getGameDatabase();
    const completed: Array<[string, string]> = [];
    let batch = 0;
    stub(gameDb as any, "getGamesExpiringBefore", () =>
      batch++ === 0
        ? [
            { game_address: expired, status: "active" },
            { game_address: orphan, status: "active" },
          ]
        : [],
    );
    stub(gameDb as any, "getGame", (address: string) => ({
      game_address: address,
      status: "active",
    }));
    stub(gameDb as any, "getGameMessages", () => [{ chatId: -900, messageId: 5 }]);
    stub(gameDb as any, "completeGame", (address: string, winner: string) => {
      completed.push([address, winner]);
    });
    const handleExpiredGame = mock(async () => true);
    const updates: Array<[string, string, string | undefined]> = [];
    botModule.__test_setGameManager({
      reloadGameMessages: async () => {},
      recoverPendingGameCreation: async () => false,
      handleExpiredGame,
      getActiveGameMessages: () => new Map(),
      updateGameMessageFromData: async (
        _ctx: unknown,
        address: string,
        status: string,
        winner?: string,
      ) => {
        updates.push([address, status, winner]);
        if (address === orphan) throw new Error("message deleted");
      },
    } as any);
    botModule.__test_setProgram({
      programId: new PublicKey("11111111111111111111111111111112"),
      addEventListener: async () => 1,
      removeEventListener: async () => {},
      account: {
        game: {
          fetchMultiple: async () => [{ ticketsCount: 1, maxTickets: 2, expired: true }, null],
        },
      },
    } as any);
    stub(botModule.wallet as any, "getBlockchainTime", async () => 1_000);
    const isExpired = spyOn(
      (await import("../src/utils/game")).GameManager,
      "isExpired",
    ).mockImplementation((account: any) => account.expired === true);
    botModule.__test_setCompletionHistoryFetcher(async () => null);
    try {
      const env = createRuntime();
      await botModule.startBot(env.runtime);

      // Registered after the faucet expiry job, which may share the same period.
      const scans = env.intervals.filter((entry) => entry.ms === EXPIRED_GAMES_CHECK_INTERVAL_MS);
      await scans.at(-1)!.handler();

      expect((handleExpiredGame.mock.calls[0] as any[])[0].toBase58()).toBe(expired);
      expect(isExpired.mock.calls.map((call: unknown[]) => call[1])).toEqual([1_000]);
      expect(completed).toEqual([
        [expired, "cancelled"],
        [orphan, "cancelled"],
      ]);
      expect(updates).toEqual([
        [expired, "Completed", "cancelled"],
        [orphan, "Completed", "cancelled"],
      ]);
      expect(logged(warnSpy, `Could not update message for game ${orphan}:`)).toBe(true);
    } finally {
      isExpired.mockRestore();
      botModule.__test_resetCompletionHistoryFetcher();
    }
  });
});

describe("internal API", () => {
  test("Wrapped endpoints reject missing internal credentials and lookupWrappedIdentity reads DBs", async () => {
    for (const path of ["share", "identity"]) {
      const get = await botModule.handleInternalApiRequest(
        new Request("http://bot/internal/wrapped/" + path),
      );
      expect(get.status).toBe(404);
    }
    const shareRes = await botModule.handleInternalApiRequest(
      new Request("http://bot/internal/wrapped/share", { method: "POST" }),
    );
    expect(shareRes.status).toBe(403);
    const idRes = await botModule.handleInternalApiRequest(
      new Request("http://bot/internal/wrapped/identity", { method: "POST" }),
    );
    expect(idRes.status).toBe(403);

    const db = botModule.__test_getGameDatabase();
    const { TokenDatabase } = await import("../src/utils/token-database");
    const tokenDb = TokenDatabase.getInstance();
    db.clearForTesting();
    tokenDb.clearForTesting();
    try {
      expect(botModule.lookupWrappedIdentity("42", Date.UTC(2026, 6, 1) / 1000)).toBeNull();
      db.savePlayerMapping("wallet-42", "42");
      const cutoff = Date.UTC(2026, 6, 1);
      const clock = spyOn(Date, "now").mockReturnValue(cutoff - 1);
      try {
        db.recordWrappedTip("included", "42", "43");
        clock.mockReturnValue(cutoff);
        db.recordWrappedTip("excluded", "43", "42");
      } finally {
        clock.mockRestore();
      }
      tokenDb.addKnownToken("CustomMint111111111111111111111111111111111", "TKA", 6);
      expect(botModule.lookupWrappedIdentity("42", cutoff / 1000)).toEqual({
        wallet: "wallet-42",
        tips: { sent: 1, received: 0 },
        tokens: { CustomMint111111111111111111111111111111111: ["TKA", 6] },
      });
    } finally {
      db.clearForTesting();
      tokenDb.clearForTesting();
    }
  });
  const post = (body: unknown) =>
    botModule.handleInternalApiRequest(
      new Request("http://bot/internal/completed", {
        method: "POST",
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );

  test("reports health", async () => {
    const response = await botModule.handleInternalApiRequest(new Request("http://bot/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(response.headers.get("content-type")).toBe("application/json");
  });

  test("unknown routes and methods are not found", async () => {
    const notFound = await botModule.handleInternalApiRequest(new Request("http://bot/nope"));
    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toEqual({ error: "Not found" });
    expect(
      (await botModule.handleInternalApiRequest(new Request("http://bot/internal/completed")))
        .status,
    ).toBe(404);
    expect(
      (
        await botModule.handleInternalApiRequest(
          new Request("http://bot/health", { method: "POST" }),
        )
      ).status,
    ).toBe(404);
  });

  test("rejects invalid completion notifications", async () => {
    const response = await post({ gameAddress: "x" });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid completion notification" });
  });

  test("processes valid completion notifications", async () => {
    const handled: unknown[][] = [];
    botModule.__test_setProcessGameCompletionHandler((async (...args: unknown[]) => {
      handled.push(args);
    }) as any);
    try {
      const response = await post({
        gameAddress: "So11111111111111111111111111111111111111112",
        winnerAddress: "11111111111111111111111111111112",
        winnerTxSignature: "5".repeat(88),
        totalPot: 10,
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true });
      expect(handled[0]!.slice(0, 2)).toEqual([
        "So11111111111111111111111111111111111111112",
        "11111111111111111111111111111112",
      ]);
    } finally {
      botModule.__test_resetProcessGameCompletionHandler();
    }
  });

  test("malformed JSON is an internal error", async () => {
    const response = await post("{not json");
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Internal server error" });
    expect(lines(errorSpy)).toEqual(["Error handling /internal/completed:"]);
  });
});

describe("program setup", () => {
  let saved: {
    tokenManager: any;
    swaps: ReturnType<typeof botModule.__test_getSwapManagers>;
    oracleBuffer: number;
  };
  beforeEach(() => {
    saved = {
      tokenManager: botModule.__test_getTokenManager(),
      swaps: botModule.__test_getSwapManagers(),
      oracleBuffer: GAME_EXPIRATION_BUFFER_TIME,
    };
  });
  afterEach(() => {
    restoreContractVersion();
    botModule.__test_setTokenManager(saved.tokenManager);
    botModule.__test_setSwapManagers(saved.swaps);
    applyOracleBufferTime(saved.oracleBuffer);
  });

  const setup = async (options: {
    oracle?: Record<string, unknown> | Error;
    addToken?: (mint: string, ticker: string) => Promise<boolean>;
    createProgram?: () => unknown;
  }) => {
    const timbaProgram = await import("../src/utils/timba-program");
    const tokenManagerModule = await import("../src/utils/token-manager");
    const gameModule = await import("../src/utils/game");
    const oracleModule = await import("../src/utils/oracle");
    const readyListeners: unknown[] = [];
    const fakeProgram = {
      programId: new PublicKey("11111111111111111111111111111112"),
      account: {
        oracle: {
          fetch: async () => {
            if (options.oracle instanceof Error) throw options.oracle;
            return {
              operator: new PublicKey("11111111111111111111111111111113"),
              ...options.oracle,
            };
          },
        },
        gameToken: { fetch: async () => ({ minAmount: 2_000_000 }) },
      },
    };
    const added: string[] = [];
    const spies = [
      spyOn(timbaProgram, "createTimbaProgram").mockImplementation(
        (options.createProgram ?? (() => fakeProgram)) as any,
      ),
      spyOn(tokenManagerModule.TokenManager, "getInstance").mockReturnValue({
        addToken: async (mint: string, ticker: string) => {
          added.push(ticker);
          return options.addToken ? options.addToken(mint, ticker) : true;
        },
      } as any),
      spyOn(gameModule.GameManager, "getInstance").mockReturnValue({
        setGameMessageReadyListener: (listener: unknown) => readyListeners.push(listener),
      } as any),
      spyOn(oracleModule.OracleClient.getInstance(), "requireTokenPolicy").mockResolvedValue({
        minimumAmountRaw: "3000000",
        revision: 4,
      } as any),
    ];
    try {
      const outcome = await botModule.__test_setupProgram().then(
        () => "ok",
        (error: Error) => error,
      );
      return { outcome, added, readyListeners };
    } finally {
      for (const spy of spies) spy.mockRestore();
      botModule.__test_setGameManager(originalGameManager);
    }
  };

  test("initialises managers, tokens and oracle limits", async () => {
    const { outcome, added, readyListeners } = await setup({
      oracle: { maxTickets: 40n, oracleBufferTime: 30 },
    });

    expect(outcome).toBe("ok");
    expect(added.length).toBeGreaterThan(1);
    expect(readyListeners).toHaveLength(1);
    // The listener flushes player events that were waiting for a game card.
    botModule.__test_enqueuePendingPlayerEvent("ReadyGame", {
      event: { gameKey: { toString: () => "ReadyGame" } } as any,
      eventName: "PlayerJoined",
      receivedAt: Date.now(),
    });
    (readyListeners[0] as (address: string) => void)("ReadyGame");
    await Bun.sleep(0);
    expect(
      logged(warnSpy, "Message targets still unavailable for ReadyGame; will retry pending events"),
    ).toBe(true);
    botModule.__test_clearPendingPlayerEvents();
    expect(String(botModule.program.programId.toBase58())).toBe("11111111111111111111111111111112");
    expect(botModule.__test_getSwapManagers().swapManager).toBeDefined();
    expect(logged(logSpy, "Oracle max tickets set to 40")).toBe(true);
    expect(logged(logSpy, "Oracle buffer time set to 30 seconds")).toBe(true);
    expect(logged(logSpy, "token minimum:")).toBe(true);
  });

  const checkSetupLogs = async (): Promise<void> => {
    await setup({ oracle: { maxTickets: 40n, oracleBufferTime: 30 } });

    expect(lines(logSpy)).toEqual([
      `Using Timba contract ABI ${contractVersion}`,
      "Initialized Timba program: 11111111111111111111111111111112",
      `Initialized TokenManager with default token: ${DEFAULT_TOKEN_TICKER}`,
      "Initialized SwapManager",
      "Initializing approved tokens...",
      `Added default token: ${DEFAULT_TOKEN_TICKER}`,
      ...TOKENS_LIST.map((token) => `Added approved token: ${token.ticker}`),
      expect.stringMatching(/^Initialized token database with \d+ tokens$/),
      "Oracle found, operator: 11111111111111111111111111111113",
      "Oracle max tickets set to 40",
      "Oracle buffer time set to 30 seconds (~30s)",
      // Contract 0.2.0 reads the minimum from the game token account. Contract 0.3.0 reads it
      // from the Oracle token policy.
      ...(contractCapabilities.gameTokenAccount
        ? [`${contractVersion} token minimum: 2 ${DEFAULT_TOKEN_TICKER}`]
        : [
            `✅ Oracle token-policy minimum for ${DEFAULT_TOKEN_MINT}: 3 (revision 4)`,
            `${contractVersion} token minimum: 3 ${DEFAULT_TOKEN_TICKER}`,
          ]),
    ]);
  };

  test("each step of the setup is logged", checkSetupLogs);

  test("each step of the setup is logged on the other contract version", async () => {
    const ownVersion = contractVersion;
    await withOtherContractVersion(async () => {
      expect(contractVersion).not.toBe(ownVersion);
      await checkSetupLogs();
    });
  });

  test("keeps previous oracle limits when the values are unreadable", async () => {
    await setup({ oracle: { maxTickets: "lots", oracleBufferTime: null } });

    expect(logged(warnSpy, "Unable to determine oracle max tickets")).toBe(true);
    expect(logged(warnSpy, "Unable to determine oracle buffer time")).toBe(true);
  });

  test("tolerates a missing oracle and tokens that cannot be added", async () => {
    const { outcome } = await setup({
      oracle: new Error("not found"),
      addToken: async (_mint, ticker) => {
        if (ticker === "USDC") throw new Error("rpc down");
        return false;
      },
    });

    expect(outcome).toBe("ok");
    expect(logged(logSpy, "Oracle not found")).toBe(true);
    expect(logged(warnSpy, "Could not add approved token USDC")).toBe(true);
    expect(
      lines(logSpy).filter((line: string) => line.startsWith("Added approved token")),
    ).toHaveLength(0);
  });

  test("a token list that cannot even add the default token is only logged", async () => {
    await setup({
      oracle: new Error("not found"),
      addToken: async () => {
        throw new Error("db locked");
      },
    });

    expect(logged(warnSpy, "Error initializing approved tokens")).toBe(true);
  });

  test("fails loudly when the program client cannot be created", async () => {
    const { outcome } = await setup({
      createProgram: () => {
        throw new Error("bad IDL");
      },
    });

    expect((outcome as Error).message).toBe("bad IDL");
    expect(lines(errorSpy)).toEqual([
      "Error initializing Timba program:",
      "Set OPERATOR_KEYPAIR_PATH or provide operator-keypair.json in the project root directory.",
    ]);
  });
});

describe("startBot services", () => {
  const services = () => {
    const gameDb = botModule.__test_getGameDatabase();
    return {
      lightningStart: spyOn(botModule.__test_lightningDeposits, "start").mockImplementation(
        () => {},
      ),
      lightningStop: spyOn(botModule.__test_lightningDeposits, "stop").mockImplementation(() => {}),
      financeStart: spyOn(botModule.__test_financeBackfillWorker, "start").mockImplementation(
        () => {},
      ),
      financeStop: spyOn(botModule.__test_financeBackfillWorker, "stop").mockImplementation(
        () => {},
      ),
      alertsStart: spyOn(botModule.__test_buyAlertService, "start").mockImplementation(() => {}),
      alertsStop: spyOn(botModule.__test_buyAlertService, "stop").mockImplementation(() => {}),
      recovery: spyOn(gameDb, "resumeGameCreationRecovery").mockImplementation(() => {}),
    };
  };
  let spies: ReturnType<typeof services>;

  beforeEach(() => {
    spies = services();
  });

  afterEach(() => {
    for (const spy of Object.values(spies)) spy.mockRestore();
  });

  const started = () =>
    Object.fromEntries(Object.entries(spies).map(([name, spy]) => [name, spy.mock.calls.length]));

  test("starting runs each background service once, and a signal stops them", async () => {
    const env = createRuntime();

    await botModule.startBot(env.runtime);

    expect(started()).toEqual({
      lightningStart: 1,
      lightningStop: 0,
      financeStart: 1,
      financeStop: 0,
      alertsStart: 1,
      alertsStop: 0,
      recovery: 1,
    });

    const sigint = env.signals.get("SIGINT");
    if (!sigint) throw new Error("expected SIGINT handler");
    sigint();
    await Bun.sleep(5);

    expect(started()).toEqual({
      lightningStart: 1,
      lightningStop: 1,
      financeStart: 1,
      financeStop: 1,
      alertsStart: 1,
      alertsStop: 1,
      recovery: 1,
    });
    expect(env.exits).toEqual([0]);
  });

  test("the private and group menus each leave out the other chat type's command", async () => {
    await botModule.startBot(createRuntime().runtime);

    const menus = callsTo("setMyCommands").map((call) =>
      (call.payload.commands as Array<{ command: string }>).map((entry) => entry.command),
    );
    expect(menus).toHaveLength(3);
    const [all, privateMenu, groupMenu] = menus;
    if (!all) throw new Error("expected all-commands menu");
    expect(all).toContain("deposit");
    expect(all).toContain("leaderboard");
    expect(privateMenu).toEqual(all.filter((command) => command !== "leaderboard"));
    expect(groupMenu).toEqual(all.filter((command) => command !== "deposit"));
  });

  test("the internal API listens on port 3002 by default", async () => {
    const env = createRuntime();
    const previousPort = process.env.BOT_INTERNAL_PORT;
    delete process.env.BOT_INTERNAL_PORT;
    try {
      await botModule.startBot(env.runtime);

      expect(env.served.map((server) => server.port)).toEqual([3002]);
    } finally {
      if (previousPort === undefined) delete process.env.BOT_INTERNAL_PORT;
      else process.env.BOT_INTERNAL_PORT = previousPort;
    }
  });

  test("the RPC failover listener is watched from start until shutdown", async () => {
    const cleanup = mock(() => {});
    const watch = mock(() => cleanup);
    stub(botModule.wallet, "onRpcEndpointChange", watch);
    const env = createRuntime();

    await botModule.startBot(env.runtime);
    expect(watch).toHaveBeenCalledTimes(1);

    const sigterm = env.signals.get("SIGTERM");
    if (!sigterm) throw new Error("expected SIGTERM handler");
    sigterm();
    await Bun.sleep(5);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(env.exits).toEqual([0]);
  });

  test("shutdown stops the EVM runtime", async () => {
    const stop = mock(() => {});
    botModule.__test_setEvmRuntime(
      fake<NonNullable<ReturnType<typeof botModule.createEvmRuntime>>>({ stop }),
    );
    const env = createRuntime();

    try {
      await botModule.startBot(env.runtime);
      expect(stop).not.toHaveBeenCalled();

      const sigterm = env.signals.get("SIGTERM");
      if (!sigterm) throw new Error("expected SIGTERM handler");
      sigterm();
      await Bun.sleep(5);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(env.exits).toEqual([0]);
    } finally {
      botModule.__test_setEvmRuntime(undefined);
    }
  });

  test("shutdown still succeeds when the RPC failover listener could not be attached", async () => {
    stub(botModule.wallet, "onRpcEndpointChange", () => {
      throw new Error("no endpoint manager");
    });
    const env = createRuntime();

    await botModule.startBot(env.runtime);
    const sigterm = env.signals.get("SIGTERM");
    if (!sigterm) throw new Error("expected SIGTERM handler");
    sigterm();
    await Bun.sleep(5);

    expect(env.exits).toEqual([0]);
  });

  test("a runner that is not running has no task to watch", async () => {
    const env = createRuntime({
      runBot: () => ({ stop: async () => {}, task: () => undefined, size: () => 0 }),
    });

    await botModule.startBot(env.runtime);

    expect(logged(errorSpy, "Failed to set up program client")).toBe(false);
    expect([...env.signals.keys()]).toEqual(["SIGINT", "SIGTERM"]);
  });
});

describe("update polling", () => {
  test("asks Telegram for messages and button presses only", () => {
    expect(botModule.__test_botRunnerOptions).toEqual({
      runner: { fetch: { allowed_updates: ["message", "callback_query"] } },
    });
  });
});
