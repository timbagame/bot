import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Connection } from "#solana";
import {
  collectErrorLogs,
  extractLamportsInfo,
  extractLamportsInfoFromError,
  extractSignature,
  isTransactionExpiredError,
  isTransactionTimeoutError,
  stringifyErrorDetail,
  stringifyUnknownError,
} from "../src/utils/errors/parser";

const connection = new Connection("http://localhost:8899");
const throwingGetter = (key: string, message = `cannot read ${key}`) =>
  Object.defineProperty({}, key, {
    enumerable: true,
    get() {
      throw new Error(message);
    },
  });

let debugSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  debugSpy = spyOn(console, "debug").mockImplementation(() => {});
});
afterEach(() => debugSpy.mockRestore());

test.each([
  ["null", null, "null", "Unknown error"],
  ["undefined", undefined, "undefined", "Unknown error"],
  ["an empty string", "", "", "Unknown error"],
  ["an explicit zero", 0, "0", "0"],
  ["an opaque symbol", Symbol("status"), "Symbol(status)", "Symbol(status)"],
  ["an object with no conversion", Object.create(null), "Unknown error", "Unknown error"],
  ["an object with empty text", { toString: () => "" }, "", "Unknown error"],
])("handles %s according to the caller's diagnostic policy", (_label, value, detail, fallback) => {
  expect(stringifyErrorDetail(value)).toBe(detail);
  expect(stringifyUnknownError(value)).toBe(fallback);
});

describe("collectErrorLogs", () => {
  test("ignores non-object errors", async () => {
    expect(await collectErrorLogs(null, new Set(), connection)).toEqual([]);
    expect(await collectErrorLogs(undefined, new Set(), connection)).toEqual([]);
    expect(await collectErrorLogs("insufficient lamports 1, need 2")).toEqual([]);
    const notAnError = Object.assign(() => {}, { logs: ["not an object"] });
    expect(await collectErrorLogs(notAnError)).toEqual([]);
  });

  test("collects string logs from every known field and skips other entries", async () => {
    const error = {
      logs: ["a", 1, "b"],
      logMessages: ["c"],
      transactionLogs: [false, "d"],
    };

    expect(await collectErrorLogs(error)).toEqual(["a", "b", "c", "d"]);
  });

  test("skips a log field that is not an array", async () => {
    const error = {
      logs: ["a", 1, "b"],
      logMessages: ["c"],
      transactionLogs: "not an array",
    };

    expect(await collectErrorLogs(error)).toEqual(["a", "b", "c"]);
  });

  test("walks data, error and cause chains without looping on cycles", async () => {
    let rootReads = 0;
    const shared = { logs: ["cause"] };
    const nested = { logs: ["error"], cause: undefined as unknown };
    const root = {
      logs: ["root"],
      data: { logs: ["data"], cause: shared },
      get error() {
        // Bound the test even when a mutant removes the cycle guard.
        if (rootReads > 1) throw new Error("would follow the cycle again");
        return nested;
      },
      cause: shared,
      getLogs: () => {
        rootReads += 1;
        return [];
      },
    };
    nested.cause = root;

    expect(await collectErrorLogs(root, new Set(), connection)).toEqual([
      "root",
      "data",
      "cause",
      "error",
    ]);
    expect(rootReads).toBe(1);
    expect(debugSpy).not.toHaveBeenCalled();
  });

  test("asks the error for logs only when a connection is supplied", async () => {
    let calls = 0;
    const error = {
      getLogs: async (conn: unknown) => {
        calls += 1;
        expect(conn).toBe(connection);
        return ["from rpc"];
      },
    };

    expect(await collectErrorLogs(error)).toEqual([]);
    expect(await collectErrorLogs(error, new Set(), connection)).toEqual(["from rpc"]);
    expect(calls).toBe(1);
  });

  test("accepts synchronous getLogs results", async () => {
    const error = { getLogs: () => ["sync"] };

    expect(await collectErrorLogs(error, new Set(), connection)).toEqual(["sync"]);
  });

  test("keeps going when getLogs rejects", async () => {
    const error = {
      logs: ["kept"],
      getLogs: async () => {
        throw new Error("rpc down");
      },
    };

    expect(await collectErrorLogs(error, new Set(), connection)).toEqual(["kept"]);
    expect(debugSpy).toHaveBeenCalledWith("Failed to extract logs from error", expect.any(Error));
  });

  test("survives a log field whose getter throws", async () => {
    const error = Object.assign(throwingGetter("logs"), { logMessages: ["kept"] });

    expect(await collectErrorLogs(error)).toEqual(["kept"]);
    expect(debugSpy).toHaveBeenCalledWith("Failed to read logs from error", expect.any(Error));
  });

  test("survives an array whose iteration throws", async () => {
    const hostile = new Proxy(["x"], {
      get(target, prop, receiver) {
        if (prop === Symbol.iterator) throw new Error("no iteration");
        return Reflect.get(target, prop, receiver);
      },
    });

    expect(await collectErrorLogs({ logs: hostile, logMessages: ["kept"] })).toEqual(["kept"]);
    expect(debugSpy).toHaveBeenCalledWith("Failed to process extracted logs", expect.any(Error));
  });

  test("does not read an empty nested field twice", async () => {
    const readFields: string[] = [];
    const error = {
      get data() {
        readFields.push("data");
        return null;
      },
      get cause() {
        readFields.push("cause");
        return false;
      },
      get error() {
        readFields.push("error");
        return "";
      },
    };
    expect(await collectErrorLogs(error)).toEqual([]);
    expect(readFields).toEqual(["data", "error", "cause"]);
  });

  test("reads each nested field once and follows the value it read", async () => {
    const readFields: string[] = [];
    const once = (key: string, value: { logs: string[] }) => () => {
      readFields.push(key);
      // A getter that gives its value only once, like a consumed cause.
      return readFields.filter((field) => field === key).length === 1 ? value : undefined;
    };
    const error = Object.defineProperties(
      {},
      {
        data: { get: once("data", { logs: ["from data"] }) },
        error: { get: once("error", { logs: ["from error"] }) },
        cause: { get: once("cause", { logs: ["from cause"] }) },
      },
    );

    expect(await collectErrorLogs(error)).toEqual(["from data", "from error", "from cause"]);
    expect(readFields).toEqual(["data", "error", "cause"]);
  });

  test.each([
    ["data", "Failed to read data from error"],
    ["error", "Failed to read nested error"],
    ["cause", "Failed to read error cause"],
  ])("survives a %s getter that throws", async (key, message) => {
    const error = Object.assign(throwingGetter(key), { logs: ["kept"] });

    expect(await collectErrorLogs(error)).toEqual(["kept"]);
    expect(debugSpy).toHaveBeenCalledWith(message, expect.any(Error));
  });

  test("survives a nested error that blows up while being inspected", async () => {
    const nested = throwingGetter("getLogs", "hostile nested");
    const error = { logs: ["outer"], cause: nested };

    expect(await collectErrorLogs(error, new Set(), connection)).toEqual(["outer"]);
    expect(debugSpy).toHaveBeenCalledWith("Failed to collect nested logs", expect.any(Error));
  });
});

describe("extractLamportsInfoFromError", () => {
  test("returns the first insufficient-lamports line from nested logs", async () => {
    const error = {
      logs: ["Program log: starting"],
      cause: {
        logs: ["Transfer: insufficient lamports 100, need 250", "insufficient lamports 1, need 2"],
      },
    };

    expect(await extractLamportsInfoFromError(error)).toEqual({ current: 100, needed: 250 });
  });

  test("returns null when no log mentions lamports", async () => {
    expect(await extractLamportsInfoFromError({ logs: ["ok"] })).toBeNull();
    expect(await extractLamportsInfoFromError(undefined)).toBeNull();
  });
});

describe("message helpers", () => {
  test("extractLamportsInfo parses the counts case-insensitively", () => {
    expect(extractLamportsInfo("Insufficient Lamports 5, need 10")).toEqual({
      current: 5,
      needed: 10,
    });
    expect(extractLamportsInfo("insufficient funds")).toBeNull();
  });

  test("timeout and expiry detection", () => {
    expect(isTransactionTimeoutError("transaction was not confirmed in 30s")).toBe(true);
    expect(isTransactionTimeoutError("Transaction Was Not Confirmed")).toBe(false);
    expect(isTransactionExpiredError("block height exceeded: last valid block height 5")).toBe(
      true,
    );
    expect(isTransactionExpiredError("expired")).toBe(false);
  });

  test("extractSignature prefers labelled signatures and falls back to bare base58", () => {
    const sig = "5".repeat(44);
    const bare = "A".repeat(86);

    expect(extractSignature(`failed: signature ${sig}`)).toBe(sig);
    expect(extractSignature(`failed: Check signature ${sig}, or inspect ${bare}`)).toBe(sig);
    expect(extractSignature(`failed: Check signature ${"5".repeat(43)}, or inspect ${bare}`)).toBe(
      bare,
    );
    expect(extractSignature(`failed: Check signature ${"-".repeat(44)}`)).toBeNull();
    expect(extractSignature(`bare over the limit: ${"A".repeat(89)}`)).toBeNull();
    expect(extractSignature(`see ${bare} for details`)).toBe(bare);
    expect(extractSignature("short 123")).toBeNull();
  });
});
