import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { BaseDatabase } from "../src/utils/base-database";

class ProbeDatabase extends BaseDatabase {
  constructor() {
    super(
      ":memory:",
      ["CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY, label TEXT)"],
      "Probe",
    );
  }

  cacheSize(): number {
    return (this as unknown as { statements: Map<string, unknown> }).statements.size;
  }

  cachedStatement(sql: string): unknown {
    return (this as unknown as { statements: Map<string, unknown> }).statements.get(sql);
  }

  insert(id: number, label: string) {
    return this.run("INSERT INTO probe (id, label) VALUES (?, ?)", [id, label], "inserting probe");
  }

  select(sql: string) {
    return this.all<{ n: number }>(sql, [], "selecting");
  }

  count(sql: string, params: Array<string | number> = []) {
    return this.getCount(sql, params, "counting probes");
  }

  unbound() {
    const insert = this.run("INSERT INTO probe VALUES (3, 'third')");
    return {
      insert,
      get: this.get<{ label: string }>("SELECT label FROM probe WHERE id = 3"),
      all: this.all<{ label: string }>("SELECT label FROM probe"),
      count: this.getCount("SELECT count(*) AS count FROM probe"),
    };
  }

  failWithDefaultLabel(method: "run" | "get" | "all" | "count") {
    const sql = "SELECT * FROM missing";
    switch (method) {
      case "run":
        return this.run(sql);
      case "get":
        return this.get(sql);
      case "all":
        return this.all(sql);
      case "count":
        return this.getCount(sql);
    }
  }

  close() {
    this.db.close();
  }
}

let db: ProbeDatabase;
let logSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  db = new ProbeDatabase();
});

afterEach(() => {
  db.close();
  errorSpy.mockRestore();
  logSpy.mockRestore();
});

describe("BaseDatabase statement cache", () => {
  test("reuses a compiled SQL statement on repeat reads", () => {
    const query = "SELECT 1 AS n";
    expect(db.select(query)).toEqual([{ n: 1 }]);
    const first = db.cachedStatement(query);
    expect(db.select(query)).toEqual([{ n: 1 }]);
    expect(db.cachedStatement(query)).toBe(first);
  });

  test("drops every cached statement once the cache reaches its limit and keeps working", () => {
    for (let i = 0; i < 256; i += 1) {
      expect(db.select(`SELECT ${i} AS n`)).toEqual([{ n: i }]);
    }
    expect(db.cacheSize()).toBe(256);
    const first = db.cachedStatement("SELECT 0 AS n") as { finalize: () => void };
    const finalizeSpy = spyOn(first, "finalize");

    // One more distinct statement overflows the cache: everything is finalized and cleared.
    expect(db.select("SELECT 999 AS n")).toEqual([{ n: 999 }]);

    expect(finalizeSpy).toHaveBeenCalledTimes(1);
    expect(db.cacheSize()).toBe(1);
    expect(db.cachedStatement("SELECT 0 AS n")).toBeUndefined();
    // A previously cached statement is re-prepared and still returns the right rows.
    expect(db.select("SELECT 0 AS n")).toEqual([{ n: 0 }]);
    expect(db.cacheSize()).toBe(2);
  });
});

describe("BaseDatabase.getCount", () => {
  test.each<["run" | "get" | "all" | "count", string]>([
    ["run", "running statement"],
    ["get", "executing query"],
    ["all", "executing query"],
    ["count", "executing count query"],
  ])("includes default operation context for a failed %s", (method, action) => {
    expect(() => db.failWithDefaultLabel(method)).toThrow("missing");
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toBe(`[Probe DB] Error during ${action}:`);
  });
  test("runs queries with no bindings or operation label", () => {
    const result = db.unbound();
    expect(result.insert.changes).toBe(1);
    expect(result.get).toEqual({ label: "third" });
    expect(result.all).toEqual([{ label: "third" }]);
    expect(result.count).toBe(1);
  });

  test("returns the count column, or zero when the query yields no row", () => {
    db.insert(1, "a");
    db.insert(2, "b");
    expect(db.count("SELECT COUNT(*) AS count FROM probe")).toBe(2);
    expect(db.count("SELECT 1 AS count WHERE 0")).toBe(0);
  });

  test("logs and rethrows when the underlying query fails", () => {
    expect(() => db.count("SELECT COUNT(*) AS count FROM missing_table")).toThrow(/missing_table/);
    const messages = errorSpy.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(messages).toHaveLength(1);
    expect(
      messages.some((m: string) => m.includes("[Probe DB] Error during counting probes:")),
    ).toBe(true);
  });
});

describe("BaseDatabase.normalizeParams", () => {
  test("treats undefined as no bindings and wraps a lone binding in an array", () => {
    const normalize = (
      db as unknown as { normalizeParams: (p: unknown) => unknown[] }
    ).normalizeParams.bind(db);
    expect(normalize(undefined)).toEqual([]);
    expect(normalize("x")).toEqual(["x"]);
    expect(normalize(["x", 1])).toEqual(["x", 1]);
  });

  test("handleError wraps non-Error values in an Error", () => {
    expect(() =>
      (db as unknown as { handleError: (op: string, e: unknown) => never }).handleError(
        "testing",
        "plain string",
      ),
    ).toThrow("plain string");
  });
});
