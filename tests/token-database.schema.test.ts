import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { TokenDatabase } from "../src/utils/token-database";
import { getTestDatabasePath, resetTestDatabase } from "./helpers/database";

const dbPath = () => getTestDatabasePath("tokens.sqlite");

const withRawDatabase = (fn: (raw: Database) => void) => {
  const raw = new Database(dbPath(), { create: true });
  try {
    fn(raw);
  } finally {
    raw.close();
  }
};

const dropKnownTokens = (raw: Database) => {
  const existing = raw
    .query("SELECT type FROM sqlite_master WHERE name = 'known_tokens'")
    .get() as { type: string } | null;
  if (existing?.type === "view") raw.run("DROP VIEW known_tokens");
  else if (existing) raw.run("DROP TABLE known_tokens");
};

beforeEach(() => {
  TokenDatabase.resetForTesting();
  withRawDatabase(dropKnownTokens);
});

afterEach(() => {
  TokenDatabase.resetForTesting();
  // Leave the file with the current schema for other test files sharing it.
  withRawDatabase(dropKnownTokens);
  TokenDatabase.getInstance();
  TokenDatabase.resetForTesting();
  resetTestDatabase("tokens.sqlite");
});

describe("TokenDatabase known_tokens schema upgrade", () => {
  test("adds token_program_id to a legacy table and keeps existing rows", () => {
    withRawDatabase((raw) => {
      raw.run(
        `CREATE TABLE known_tokens (
          token_mint TEXT PRIMARY KEY,
          token_ticker TEXT NOT NULL,
          decimals INTEGER NOT NULL,
          added_at INTEGER NOT NULL
        )`,
      );
      raw.run("INSERT INTO known_tokens VALUES ('legacy-mint', 'OLD', 6, 1)");
    });

    const db = TokenDatabase.getInstance();

    expect(db.getKnownTokenByTicker("OLD")).toMatchObject({
      token_mint: "legacy-mint",
      decimals: 6,
      token_program_id: null,
    });
    db.setTokenProgramId("legacy-mint", "fake-program-id");
    expect(db.getKnownTokenByTicker("OLD")?.token_program_id).toBe("fake-program-id");
  });

  test("logs instead of throwing when the schema cannot be upgraded", () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      // A view named known_tokens makes CREATE TABLE IF NOT EXISTS a no-op, and SQLite
      // refuses to add a column to a view, so the upgrade fails.
      withRawDatabase((raw) => {
        raw.run(
          "CREATE VIEW known_tokens AS SELECT 'm' AS token_mint, 'T' AS token_ticker, 1 AS decimals, 1 AS added_at",
        );
      });

      expect(() => TokenDatabase.getInstance()).not.toThrow();

      expect(errorSpy).toHaveBeenCalledWith(
        "[Token DB] Error during adding token_program_id column to known_tokens:",
        expect.any(Error),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "Failed to ensure known_tokens schema:",
        expect.any(Error),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("does not attempt a migration when the token program column already exists", () => {
    withRawDatabase((raw) => {
      raw.run(`CREATE TABLE known_tokens (
        token_mint TEXT PRIMARY KEY,
        token_ticker TEXT NOT NULL,
        decimals INTEGER NOT NULL,
        added_at INTEGER NOT NULL,
        token_program_id TEXT
      )`);
      raw.run("INSERT INTO known_tokens VALUES ('present-mint', 'OLD', 6, 1, 'saved-program')");
    });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const db = TokenDatabase.getInstance();
      expect(db.getKnownTokenByMint("present-mint")?.token_program_id).toBe("saved-program");
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  test("identifies a failure while reading the known tokens schema", () => {
    withRawDatabase((raw) => {
      raw.run("CREATE VIEW known_tokens AS SELECT * FROM missing_imported_tokens");
    });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() => TokenDatabase.getInstance()).not.toThrow();
      expect(errors.mock.calls).toEqual([
        ["[Token DB] Error during reading known_tokens schema:", expect.any(Error)],
        ["Failed to ensure known_tokens schema:", expect.any(Error)],
      ]);
      expect(errors.mock.calls[0]?.[1]).toBe(errors.mock.calls[1]?.[1]);
    } finally {
      errors.mockRestore();
    }
  });
});

test("a token added with a program keeps it through a lookup, ordered list and count", () => {
  const db = TokenDatabase.getInstance();
  db.addKnownToken("z-mint", "ZED", 6);
  db.addKnownToken("a-mint", "ALPHA", 9, "program-for-alpha");

  expect(db.getKnownTokenByTicker("aLpHa")).toMatchObject({
    token_mint: "a-mint",
    token_ticker: "ALPHA",
    decimals: 9,
    token_program_id: "program-for-alpha",
  });
  expect(db.getKnownTokenByMint("z-mint")?.token_program_id).toBeNull();
  expect(db.getAllKnownTokens().map((token) => token.token_mint)).toEqual(["a-mint", "z-mint"]);
  expect(db.getTokenCount()).toBe(2);
});

test("SQLite failures keep the error and identify the token operation that failed", () => {
  const db = TokenDatabase.getInstance();
  withRawDatabase((raw) => raw.run("DROP TABLE known_tokens"));
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const operations = [
      ["adding known token", () => db.addKnownToken("test-mint", "TEST", 6)],
      ["setting known token program id", () => db.setTokenProgramId("test-mint", "test-program")],
      ["getting known token by ticker", () => db.getKnownTokenByTicker("TEST")],
      ["getting known token by mint", () => db.getKnownTokenByMint("test-mint")],
      ["getting all known tokens", () => db.getAllKnownTokens()],
      ["getting token count", () => db.getTokenCount()],
      ["removing known token", () => db.removeKnownToken("test-mint")],
    ] as const;

    for (const [operation, action] of operations) {
      expect(action).toThrow(/no such table: known_tokens/);
      expect(error.mock.calls.at(-1)).toEqual([
        `[Token DB] Error during ${operation}:`,
        expect.any(Error),
      ]);
    }
  } finally {
    error.mockRestore();
  }
});
