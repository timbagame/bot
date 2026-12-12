import { Database } from "bun:sqlite";
import { afterEach, beforeEach, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type SpyHandle = { mock: { calls: unknown[][] }; mockClear(): void; mockRestore(): void };

export const STATEMENT_FAILURE = "test statement failure";

export interface DatabaseErrorHarness {
  /** The folder that holds the database files of the current test. */
  dir(): string;
  /** Prepares each statement as usual, except the one that contains `part`, which fails. */
  failStatement(part: string): void;
  /** The first argument of each `console.error` call since the last `failStatement`. */
  errorLabels(): unknown[];
  /** The arguments of each `console.log` call since the last `clearLog`. */
  logCalls(): unknown[][];
  clearLog(): void;
  /** Closes the database after the test. */
  track<T extends { clearForTesting(): void }>(database: T): T;
}

/**
 * Each statement names its step in the operator error log. A missing or wrong name hides which
 * read or write failed. This harness gives each test its own database folder, silences the
 * console, and makes one statement fail at a time so that the test can read the log.
 */
export function useDatabaseErrorHarness(prefix: string): DatabaseErrorHarness {
  let dir = "";
  let originalDir: string | undefined;
  let logSpy: SpyHandle;
  let errorSpy: SpyHandle;
  let prepareSpy: SpyHandle | undefined;
  const opened: Array<{ db: Database }> = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
    originalDir = process.env["BOT_DB_DIR"];
    process.env["BOT_DB_DIR"] = dir;
    logSpy = spyOn(console, "log").mockImplementation(() => {});
    errorSpy = spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    prepareSpy?.mockRestore();
    prepareSpy = undefined;
    for (const database of opened.splice(0)) database.db.close();
    logSpy.mockRestore();
    errorSpy.mockRestore();
    if (originalDir === undefined) delete process.env["BOT_DB_DIR"];
    else process.env["BOT_DB_DIR"] = originalDir;
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    dir: () => dir,
    failStatement(part) {
      const prepare = Database.prototype.prepare;
      errorSpy.mockClear();
      prepareSpy?.mockRestore();
      prepareSpy = spyOn(Database.prototype, "prepare").mockImplementation(function (
        this: Database,
        sql: string,
        ...rest: unknown[]
      ) {
        if (sql.includes(part)) throw new Error(STATEMENT_FAILURE);
        return Reflect.apply(prepare, this, [sql, ...rest]);
      } as Database["prepare"]);
    },
    errorLabels: () => errorSpy.mock.calls.map((call) => call[0]),
    logCalls: () => logSpy.mock.calls,
    clearLog: () => logSpy.mockClear(),
    track(database) {
      opened.push(database as unknown as { db: Database });
      return database;
    },
  };
}
