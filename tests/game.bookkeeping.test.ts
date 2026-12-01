import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { Context } from "grammy";
import {
  GameManager,
  __test_categorizeGame as categorizeGame,
  __test_coerceLamportValue as coerceLamportValue,
  __test_formatCompactDate as formatCompactDate,
  __test_isDefinitiveGameCreationFailure as isDefinitiveGameCreationFailure,
} from "../src/utils/game";
import { fake, makeTestGameManager } from "./helpers/fakes";

beforeEach(() => {
  GameManager.resetForTest();
});
afterEach(() => {
  GameManager.resetForTest();
});

describe("game module helpers", () => {
  test("lamport values ignore spaces around integer text", () => {
    expect(coerceLamportValue(" 12 ")).toBe(12n);
    expect(coerceLamportValue({ toString: () => " 7 " })).toBe(7n);
  });

  test("an object without toString is read through toNumber", () => {
    const value = Object.assign(Object.create(null) as object, { toNumber: () => 9.8 });
    expect(coerceLamportValue(value)).toBe(9n);
  });

  test("toNumber must give a finite number", () => {
    const read = (result: unknown) =>
      coerceLamportValue(Object.assign(Object.create(null) as object, { toNumber: () => result }));
    // Math.trunc would turn this text into 5, but text is not a number.
    expect(read("5")).toBeNull();
    expect(read(Number.POSITIVE_INFINITY)).toBeNull();
    expect(read(Number.NaN)).toBeNull();
  });

  test("only error messages, strings, causes and logs mark a definitive creation failure", () => {
    expect(isDefinitiveGameCreationFailure(new Error("Simulation failed"))).toBe(true);
    // A plain object is not an Error, so its message is not read.
    expect(isDefinitiveGameCreationFailure({ message: "Simulation failed" })).toBe(false);
    // A function is not an object, so its cause and logs are not read.
    const withLogs = Object.assign(() => undefined, { logs: ["custom program error"] });
    expect(isDefinitiveGameCreationFailure(withLogs)).toBe(false);
    expect(isDefinitiveGameCreationFailure({ logs: ["custom program error"] })).toBe(true);
  });

  test("a game someone else won is lost, even for its creator", () => {
    const game = { winner_address: "someone-else", creator_telegram_id: "1" };
    expect(categorizeGame(game, "1", "me")).toBe("lost");
    expect(categorizeGame({ winner_address: "", creator_telegram_id: "1" }, "1", "me")).toBe(
      "created",
    );
    expect(categorizeGame({ winner_address: "me", creator_telegram_id: "1" }, "1", "me")).toBe(
      "won",
    );
  });

  test("a compact date shows the local day, short month and 24-hour time without a comma", () => {
    const timestamp = new Date(2025, 11, 19, 21, 7).getTime();
    expect(formatCompactDate(timestamp)).toBe("19 Dec 21:07");
  });
});

describe("GameManager creation request bookkeeping", () => {
  test("in-flight creations count down one at a time", () => {
    const gm = makeTestGameManager();
    gm["incrementInFlightCreations"]("7");
    gm["incrementInFlightCreations"]("7");
    gm["incrementInFlightCreations"]("7");

    gm["decrementInFlightCreations"]("7");
    expect(gm["inFlightGameCreations"].get("7")).toBe(2);
    gm["decrementInFlightCreations"]("7");
    expect(gm["inFlightGameCreations"].get("7")).toBe(1);
    gm["decrementInFlightCreations"]("7");
    expect(gm["inFlightGameCreations"].has("7")).toBe(false);
  });

  test("pruning keeps a timestamp exactly at the window start", () => {
    const gm = makeTestGameManager();
    gm["trackPendingCreationRequest"]("7", 999);
    gm["trackPendingCreationRequest"]("7", 1_000);

    expect(gm["prunePendingCreationRequests"]("7", 1_000)).toBe(1);
    expect(gm["pendingCreationRequests"].get("7")).toEqual([1_000]);
  });

  test("clearing removes only the matching timestamp", () => {
    const gm = makeTestGameManager();
    gm["trackPendingCreationRequest"]("7", 5_000);
    gm["trackPendingCreationRequest"]("7", 6_000);

    gm["clearPendingCreationRequest"]("7", 7_000);
    expect(gm["pendingCreationRequests"].get("7")).toEqual([5_000, 6_000]);

    gm["clearPendingCreationRequest"]("7", 6_000);
    expect(gm["pendingCreationRequests"].get("7")).toEqual([5_000]);
  });
});

describe("GameManager instance", () => {
  test("a new instance after a reset, and a confirmed default connection", () => {
    const gm = makeTestGameManager();
    expect(gm["cachedConnection"]?.commitment).toBe("confirmed");
    expect(makeTestGameManager()).not.toBe(gm);
  });

  test("clearing the recovery timers cancels each one", async () => {
    const gm = makeTestGameManager();
    const fired = mock(() => undefined);
    gm["unavailableStateRecoveryTimers"].set("game:1", setTimeout(fired, 5));

    gm["clearUnavailableStateRecoveryTimers"]();
    expect(gm["unavailableStateRecoveryTimers"].size).toBe(0);
    await Bun.sleep(20);
    expect(fired).not.toHaveBeenCalled();
  });
});

describe("GameManager message update queue", () => {
  const deferred = () => {
    let resolve = () => {};
    let reject = (_error: Error) => {};
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  test("updates for one game run one after another", async () => {
    const gm = makeTestGameManager();
    const order: string[] = [];
    const first = deferred();
    const a = gm["enqueueGameMessageUpdate"]("game", async () => {
      order.push("a start");
      await first.promise;
      order.push("a end");
    });
    const b = gm["enqueueGameMessageUpdate"]("game", async () => {
      order.push("b");
    });
    await Bun.sleep(1);
    expect(order).toEqual(["a start"]);
    first.resolve();
    await Promise.all([a, b]);
    expect(order).toEqual(["a start", "a end", "b"]);
    expect(gm["gameMessageUpdateQueues"].has("game")).toBe(false);
  });

  test.each([
    ["finishes", false],
    ["fails", true],
  ])("an earlier update that %s does not drop the queue of a later one", async (_name, fails) => {
    const gm = makeTestGameManager();
    const order: string[] = [];
    const first = deferred();
    const second = deferred();
    const a = gm["enqueueGameMessageUpdate"]("game", () => first.promise);
    const b = gm["enqueueGameMessageUpdate"]("game", async () => {
      order.push("b start");
      await second.promise;
      order.push("b end");
    });
    if (fails) first.reject(new Error("edit failed"));
    else first.resolve();
    await a.catch(() => undefined);
    await Bun.sleep(1);
    expect(order).toEqual(["b start"]);

    const c = gm["enqueueGameMessageUpdate"]("game", async () => {
      order.push("c");
    });
    await Bun.sleep(1);
    expect(order).toEqual(["b start"]);
    second.resolve();
    await Promise.all([b, c]);
    expect(order).toEqual(["b start", "b end", "c"]);
  });
});

describe("GameManager remembered message update requests", () => {
  test("a request with the same generation replaces the remembered one", () => {
    const gm = makeTestGameManager();
    gm["rememberGameMessageUpdateRequest"]("game", 2, { status: "Active" });
    gm["rememberGameMessageUpdateRequest"]("game", 2, { status: "Refreshing" });

    expect(gm["latestGameMessageUpdateRequests"].get("game")).toEqual({
      status: "Refreshing",
      generation: 2,
    });
    expect(gm["gameMessageCompletionMetadata"].has("game")).toBe(false);
  });

  test("a completion with the same generation replaces the remembered winner", () => {
    const gm = makeTestGameManager();
    gm["rememberGameMessageUpdateRequest"]("game", 1, { status: "Completed", winnerAddress: "A" });
    gm["rememberGameMessageUpdateRequest"]("game", 1, { status: "Completed", winnerAddress: "B" });

    expect(gm["gameMessageCompletionMetadata"].get("game")?.winnerAddress).toBe("B");
  });
});

describe("GameManager username caches", () => {
  const ctx = fake<Context>({ chat: { id: 5 } });

  const managerWithDb = () => {
    const db = {
      saveUsernameMapping: mock((_name: string, _id: string, _display: string) => undefined),
      deleteUsernameMapping: mock((_name: string | null, _id: string) => undefined),
      deleteUsernameMappingsForTelegramId: mock((_id: string) => undefined),
      findTelegramIdByUsername: mock((_name: string): string | null => null),
    };
    return { gm: makeTestGameManager({ db }), db };
  };

  test("a handle is stored once, and again only after its display name changed", () => {
    const { gm, db } = managerWithDb();
    gm["rememberTelegramUsername"]("1", "Bob", true);
    gm["rememberTelegramUsername"]("1", "Bob", true);
    expect(db.saveUsernameMapping).toHaveBeenCalledTimes(1);
    expect(gm["usernameHints"].get("1")).toBe("Bob");

    gm["rememberTelegramUsername"]("1", "Bobby", false);
    gm["rememberTelegramUsername"]("1", "Bob", true);
    expect(db.saveUsernameMapping).toHaveBeenCalledTimes(2);
  });

  test("ids and names are trimmed, and other input is not remembered", () => {
    const { gm } = managerWithDb();
    gm["rememberTelegramUsername"](" 1 ", " Ann ");
    expect(gm["usernameHints"].get("1")).toBe("Ann");

    gm["rememberTelegramUsername"]("2", "   ");
    gm["rememberTelegramUsername"]("a3", "Cid");
    gm["rememberTelegramUsername"]("4a", "Dee");
    expect([...gm["usernameHints"].keys()]).toEqual(["1"]);
  });

  test("priming trims the id and skips ids that are not numbers", () => {
    const { gm } = managerWithDb();
    gm.primeUsernameCache(ctx, " 1 ", "Ann");
    gm.primeUsernameCache(ctx, "a2", "Bea");
    gm.primeUsernameCache(ctx, "3a", "Cid");

    expect(gm["usernameCacheKeys"]).toEqual(["5:1"]);
  });

  test("a name lookup removes spaces after the @", () => {
    const { gm } = managerWithDb();
    expect(gm["normalizeUsernameForLookup"]("@ Bob ")).toBe("bob");
    expect(gm["normalizeUsernameForLookup"]("  ")).toBeNull();
    expect(gm["normalizeUsernameForLookup"]("@")).toBeNull();
  });

  test("a direct name cache write needs a numeric id", () => {
    const { gm } = managerWithDb();
    gm["cacheTelegramIdForUsername"]("a1", "bob");
    gm["cacheTelegramIdForUsername"]("1", "@");
    expect(gm["usernameToIdCacheKeys"]).toEqual([]);
  });

  test("a missed database lookup is not cached", () => {
    const { gm } = managerWithDb();
    expect(gm.findTelegramIdByUsername("bob")).toBeNull();
    expect(gm["usernameToIdCacheKeys"]).toEqual([]);
  });

  test("evicting one account keeps the names of other accounts and the kept name", () => {
    const { gm } = managerWithDb();
    gm["setCachedTelegramIdForUsername"]("ann", "1");
    gm["setCachedTelegramIdForUsername"]("old", "1");
    gm["setCachedTelegramIdForUsername"]("bob", "2");

    gm["evictTelegramUsernameCache"]("1", "ann");
    expect(gm["usernameToIdCacheKeys"]).toEqual(["ann", "bob"]);
    expect(gm["normalizedUsernameToIdCache"].get("old")).toBeUndefined();
  });

  test("clearing an account drops its names and its display hint", () => {
    const { gm, db } = managerWithDb();
    gm["rememberTelegramUsername"]("1", "Ann");
    gm["setCachedTelegramIdForUsername"]("ann", "1");

    gm.clearTelegramUsernames("1");
    expect(db.deleteUsernameMappingsForTelegramId).toHaveBeenCalledWith("1");
    expect(gm["usernameHints"].has("1")).toBe(false);
    expect(gm["usernameToIdCacheKeys"]).toEqual([]);
  });

  test("invalidating a name drops only the cache entry of the same account", () => {
    const { gm, db } = managerWithDb();
    gm["setCachedTelegramIdForUsername"]("ann", "1");
    gm["setCachedTelegramIdForUsername"]("bob", "2");

    gm.invalidateUsernameMapping("@  ", "1");
    expect(db.deleteUsernameMapping).not.toHaveBeenCalled();

    gm.invalidateUsernameMapping("@Bob", "1");
    expect(db.deleteUsernameMapping).toHaveBeenCalledWith("bob", "1");
    expect(gm["normalizedUsernameToIdCache"].get("bob")).toBe("2");

    gm.invalidateUsernameMapping("Ann", "1");
    expect(gm["normalizedUsernameToIdCache"].get("ann")).toBeUndefined();
    expect(gm["usernameToIdCacheKeys"]).toEqual(["bob"]);
  });
});
