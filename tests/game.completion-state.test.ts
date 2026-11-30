import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import { GameManager } from "../src/utils/game";
import type { GameDatabase } from "../src/utils/game-database";
import type { TimbaProgram } from "../src/utils/timba-program";
import { fake, itemAt, makeTestGameManager, type FakeMembers } from "./helpers/fakes";

type UpdateRequest = Parameters<GameManager["isSupersededActiveGameMessageUpdate"]>[1];
import { TELEGRAM_USERNAME_CACHE_TTL_MS } from "../src/utils/constants";

const GAME = "BPFLoader1111111111111111111111111111111111";

// These tests check private ordering and cache rules one case at a time. Typed bracket
// access reaches them, so a renamed member or a changed signature breaks the build.
const makeManager = (
  db: FakeMembers<GameDatabase> = {},
  program: FakeMembers<TimbaProgram> = { account: { game: {} } },
) => makeTestGameManager({ program, db });

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  GameManager.resetForTest();
  warn = spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  GameManager.resetForTest();
});

describe("completion signature save", () => {
  const recorder = (extra: Record<string, unknown> = {}) => {
    const recorded: unknown[][] = [];
    const reads: string[] = [];
    const db = {
      getGame: (address: string) => {
        reads.push(address);
        return null;
      },
      recordGameCompletionFinance(this: unknown, ...args: unknown[]) {
        recorded.push([this === db, ...args]);
      },
      ...extra,
    };
    return { db, recorded, reads };
  };

  test.each([[undefined], [""]])("a missing signature (%p) reads and saves nothing", (sig) => {
    const { db, recorded, reads } = recorder();
    makeManager(db)["persistCompletionSignature"](GAME, 1, {
      status: "Completed",
      winnerSignature: sig,
    });
    expect(reads).toEqual([]);
    expect(recorded).toEqual([]);
  });

  // The update at generation 1 saves "sig" unless a newer update holds another signature.
  const newer: Array<[string, number, string | undefined, boolean]> = [
    ["a newer different signature blocks the save", 2, "other", false],
    ["an update of the same generation does not block the save", 1, "other", true],
    ["an older update does not block the save", 0, "other", true],
    ["a newer update without a signature does not block the save", 2, undefined, true],
    ["a newer update with the same signature does not block the save", 2, "sig", true],
  ];
  for (const source of ["latest request", "completion metadata"] as const) {
    test.each(newer)(`${source}: %s`, (_name, generation, winnerSignature, saved) => {
      const { db, recorded } = recorder();
      const gm = makeManager(db);
      const entry = { status: "Completed", generation, winnerSignature };
      if (source === "latest request") gm["latestGameMessageUpdateRequests"].set(GAME, entry);
      else gm["gameMessageCompletionMetadata"].set(GAME, entry);
      gm["persistCompletionSignature"](GAME, 1, { status: "Completed", winnerSignature: "sig" });
      expect(recorded).toEqual(saved ? [[true, GAME, { signature: "sig" }]] : []);
    });
  }

  test("a database without the finance writer is skipped without a read or warning", () => {
    const reads: string[] = [];
    const gm = makeManager({ getGame: (address: string) => reads.push(address) });
    gm["persistCompletionSignature"](GAME, 1, { status: "Completed", winnerSignature: "sig" });
    expect(reads).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  test("a database without a game reader still saves the signature", () => {
    const { db, recorded } = recorder({ getGame: undefined });
    makeManager(db)["persistCompletionSignature"](GAME, 1, {
      status: "Completed",
      winnerSignature: "sig",
    });
    expect(recorded).toEqual([[true, GAME, { signature: "sig" }]]);
    expect(warn).not.toHaveBeenCalled();
  });

  test("an empty stored signature does not block the save", () => {
    const { db, recorded } = recorder({ getGame: () => ({ completion_signature: "" }) });
    makeManager(db)["persistCompletionSignature"](GAME, 1, {
      status: "Completed",
      winnerSignature: "sig",
    });
    expect(recorded).toEqual([[true, GAME, { signature: "sig" }]]);
  });
});

describe("older completion update check", () => {
  // Generation 1 is the older update. Generation 2 is the newest generation.
  const supersededBy = (latest: UpdateRequest, request: Partial<UpdateRequest>) => {
    const gm = makeManager();
    gm["nextGameMessageUpdateGeneration"](GAME);
    gm["nextGameMessageUpdateGeneration"](GAME);
    gm["latestGameMessageUpdateRequests"].set(GAME, { generation: 2, ...latest });
    return gm["isSupersededActiveGameMessageUpdate"](GAME, { status: "Completed", ...request }, 1);
  };

  const cases: Array<[string, Partial<UpdateRequest>, Partial<UpdateRequest>, boolean]> = [
    ["a different winner", { winnerAddress: "w2" }, { winnerAddress: "w1" }, true],
    ["the same winner", { winnerAddress: "w2" }, { winnerAddress: "w2" }, false],
    ["no newer winner", {}, { winnerAddress: "w1" }, false],
    ["a different pot", { totalPot: 5 }, { totalPot: 4 }, true],
    ["the same pot", { totalPot: 5 }, { totalPot: 5 }, false],
    ["no newer pot", {}, { totalPot: 4 }, false],
    ["a different signature", { winnerSignature: "s2" }, { winnerSignature: "s1" }, true],
    ["the same signature", { winnerSignature: "s2" }, { winnerSignature: "s2" }, false],
    ["no newer signature", {}, { winnerSignature: "s1" }, false],
  ];
  test.each(cases)("a newer completion with %s", (_name, latest, request, expected) => {
    expect(supersededBy({ status: "Completed", ...latest }, request)).toBe(expected);
    expect(supersededBy({ status: "COMPLETED", ...latest }, request)).toBe(expected);
  });

  test("a newer active request never supersedes an older completion", () => {
    expect(supersededBy({ status: "Active", winnerAddress: "w2" }, { winnerAddress: "w1" })).toBe(
      false,
    );
  });

  test("a remembered request of the same generation does not supersede the update", () => {
    const gm = makeManager();
    gm["nextGameMessageUpdateGeneration"](GAME);
    gm["nextGameMessageUpdateGeneration"](GAME);
    gm["latestGameMessageUpdateRequests"].set(GAME, {
      generation: 1,
      status: "Completed",
      winnerAddress: "w2",
    });
    expect(
      gm["isSupersededActiveGameMessageUpdate"](
        GAME,
        { status: "Completed", winnerAddress: "w1" },
        1,
      ),
    ).toBe(false);
  });
});

describe("persisted terminal state", () => {
  const terminal = (game: unknown, requested = "Active", metadata?: Partial<UpdateRequest>) => {
    const gm = makeManager({ getGame: () => game });
    if (metadata) {
      gm["gameMessageCompletionMetadata"].set(GAME, {
        generation: 1,
        status: "Completed",
        ...metadata,
      });
    }
    return gm["getPersistedTerminalUpdate"](GAME, requested, "arg-w", 9, "arg-s");
  };
  const fromArgs = {
    status: "Completed" as const,
    winnerAddress: "arg-w",
    totalPot: 9,
    winnerSignature: "arg-s",
  };

  test.each([
    ["no game row", null],
    ["an active row", { status: "active" }],
    ["a row without a status", {}],
  ])("%s is not terminal for an active request", (_name, game) => {
    expect(terminal(game)).toBeNull();
  });

  test.each([
    ["a completed status", { status: "completed" }],
    ["an upper case completed status", { status: "COMPLETED" }],
    ["a winner without a completed status", { status: "active", winner_address: "db-w" }],
  ])("%s is terminal for an active request", (_name, game) => {
    expect(terminal(game)?.status).toBe("Completed");
  });

  test.each([["Completed"], ["COMPLETED"], ["completed"]])(
    "a %s request without a stored game uses its own fields",
    (requested) => {
      expect(terminal(null, requested)).toEqual(fromArgs);
    },
  );

  test("stored fields win over completion metadata and request fields", () => {
    expect(
      terminal(
        {
          status: "completed",
          winner_address: "db-w",
          total_amount: 0,
          completion_signature: "db-s",
        },
        "Active",
        { winnerAddress: "meta-w", totalPot: 7, winnerSignature: "meta-s" },
      ),
    ).toEqual({ status: "Completed", winnerAddress: "db-w", totalPot: 0, winnerSignature: "db-s" });
  });

  test("completion metadata wins over request fields", () => {
    expect(
      terminal({ status: "completed" }, "Active", {
        winnerAddress: "meta-w",
        totalPot: 7,
        winnerSignature: "meta-s",
      }),
    ).toEqual({
      status: "Completed",
      winnerAddress: "meta-w",
      totalPot: 7,
      winnerSignature: "meta-s",
    });
  });

  test("a stored pot counts only for a terminal row with a numeric amount", () => {
    expect(terminal({ status: "completed", total_amount: "5" })?.totalPot).toBe(9);
    expect(terminal({ status: "active", total_amount: 5 }, "Completed")?.totalPot).toBe(9);
    expect(terminal({ status: "completed", total_amount: 5 })?.totalPot).toBe(5);
  });
});

describe("recovery account read", () => {
  test.each([
    ["an account", { id: 1 }, { id: 1 }],
    ["a missing account", undefined, null],
  ])("a nullable read of %s", async (_name, account, expected) => {
    const gm = makeManager({}, { account: { game: { fetchNullable: async () => account } } });
    expect(await gm["fetchGameAccountForRecovery"](GAME)).toEqual(expected);
  });
});

describe("unavailable state recovery schedule", () => {
  type Scheduled = { callback: () => Promise<unknown>; delay: number; unrefs: number };
  let scheduled: Scheduled[];
  let original: typeof setTimeout;
  let withUnref: boolean;
  beforeEach(() => {
    scheduled = [];
    withUnref = true;
    original = globalThis.setTimeout;
    globalThis.setTimeout = ((callback: () => Promise<unknown>, delay?: number) => {
      const entry: Scheduled = { callback, delay: delay ?? 0, unrefs: 0 };
      scheduled.push(entry);
      return withUnref ? { unref: () => (entry.unrefs += 1) } : {};
    }) as unknown as typeof setTimeout;
  });
  afterEach(() => {
    globalThis.setTimeout = original;
  });

  const ctx = fake<Context>({ chat: { id: 77 } });

  test.each([
    ["a chat without an ID", {}, 0],
    ["a string chat ID", { chat: { id: "77" } }, 0],
    ["the last attempt", ctx, 3],
  ])("%s is not scheduled", (_name, context, attempt) => {
    const gm = makeManager({ getGame: () => ({}) });
    gm["scheduleUnavailableStateRecovery"](fake<Context>(context), GAME, "coinflip", attempt);
    expect(scheduled).toEqual([]);
    expect(gm["unavailableStateRecoveryTimers"].size).toBe(0);
  });

  test("each attempt uses its delay, is keyed by game and chat, and does not hold the process", () => {
    const delays: number[] = [];
    for (const attempt of [0, 1, 2]) {
      GameManager.resetForTest();
      const gm = makeManager({ getGame: () => ({}) });
      gm["scheduleUnavailableStateRecovery"](ctx, GAME, "coinflip", attempt);
      expect([...gm["unavailableStateRecoveryTimers"].keys()]).toEqual([`${GAME}:77`]);
      delays.push(itemAt(scheduled, -1).delay);
    }
    expect(delays).toEqual([1_000, 5_000, 15_000]);
    expect(scheduled.map((entry) => entry.unrefs)).toEqual([1, 1, 1]);
  });

  test("a timer without unref is still scheduled", () => {
    withUnref = false;
    const gm = makeManager({ getGame: () => ({}) });
    gm["scheduleUnavailableStateRecovery"](ctx, GAME, "coinflip");
    expect(scheduled).toHaveLength(1);
    expect(gm["unavailableStateRecoveryTimers"].size).toBe(1);
  });

  const afterRefresh = async (stored: unknown, refreshFails = false) => {
    let reads = 0;
    const gm = makeManager(
      { getGame: () => (reads++ === 0 ? { status: "active" } : stored) },
      { account: { game: { fetchNullable: async () => ({}) } } },
    );
    spyOn(gm, "updateGameMessageFromData").mockImplementation(async () => {
      if (refreshFails) throw new Error("synthetic refresh failure");
    });
    gm["scheduleUnavailableStateRecovery"](ctx, GAME, "coinflip");
    await itemAt(scheduled, 0).callback();
    return scheduled.slice(1).map((entry) => entry.delay);
  };

  test.each([
    ["an active game", { status: "active" }, [5_000]],
    ["a game without a status", {}, [5_000]],
    ["a missing game", null, [5_000]],
    ["a completed game", { status: "Completed" }, []],
    ["a game with a winner", { status: "active", winner_address: "w" }, []],
  ])("after a refresh, %s is checked again only while it is open", async (_n, stored, next) => {
    expect(await afterRefresh(stored)).toEqual(next);
  });

  test("a failed refresh is logged and tried again after the next delay", async () => {
    expect(await afterRefresh({ status: "completed" }, true)).toEqual([5_000]);
    expect(warn).toHaveBeenCalledWith(
      `Game state recovery attempt failed for ${GAME}:`,
      expect.any(Error),
    );
  });
});

describe("username cache keys", () => {
  test.each([
    ["the chat ID", { chat: { id: 5 }, from: { id: 6 } }, "5:t"],
    ["a zero chat ID", { chat: { id: 0 }, from: { id: 6 } }, "0:t"],
    ["the sender ID without a chat", { from: { id: 6 } }, "6:t"],
    ["the global scope without a chat or sender", {}, "global:t"],
  ])("a key uses %s", (_name, ctx, key) => {
    expect(makeManager()["buildUsernameCacheKey"](fake<Context>(ctx), "t")).toBe(key);
  });

  test("a tracked name key moves to the end without a copy", () => {
    const gm = makeManager();
    for (const key of ["a", "b", "a"]) gm["setCachedUsername"](key, "@n");
    expect(gm["usernameCacheKeys"]).toEqual(["b", "a"]);
    for (const key of ["x", "y", "x"]) gm["setCachedTelegramIdForUsername"](key, "1");
    expect(gm["usernameToIdCacheKeys"]).toEqual(["y", "x"]);
  });

  test("a failed name lookup is kept for at most 30 seconds", () => {
    const gm = makeManager();
    const ttl = spyOn(gm["usernameCache"], "setWithTTL");
    gm["setCachedUsername"]("a", null);
    gm["setCachedUsername"]("b", "@n");
    expect(ttl.mock.calls).toEqual([
      ["a", null, Math.min(TELEGRAM_USERNAME_CACHE_TTL_MS, 30_000)],
      ["b", "@n", TELEGRAM_USERNAME_CACHE_TTL_MS],
    ]);
    expect(TELEGRAM_USERNAME_CACHE_TTL_MS).toBeGreaterThan(30_000);
  });
});
