import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvmBotStore, type EvmAction } from "../src/evm/store";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "evm-store-boundaries-"));
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

const game = "0x1234";
const action = (id: string, kind: EvmAction["kind"], message: number): EvmAction => ({
  id,
  user: "123",
  chat: -99,
  message,
  kind,
  body: JSON.stringify({ game }),
  phase: "proposal",
  raw: null,
  hash: null,
});

test("only a successful create is available for a new game message", () => {
  const store = new EvmBotStore(":memory:", "test-deployment");
  try {
    const failedCreate = action("failed", "create", 4);
    const successfulJoin = action("joined", "join", 5);
    const successfulCreate = action("created", "create", 6);
    for (const candidate of [failedCreate, successfulJoin, successfulCreate]) store.add(candidate);

    store.finish({ ...failedCreate, phase: "failed" });
    store.finish({ ...successfulJoin, phase: "done" });
    expect(store.messages()).toEqual([]);
    store.finish({ ...successfulCreate, phase: "done" });

    const messages = store.messages();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ game, chat: -99, message: 6, body: "", creator: "123" });
    expect(store.action("failed")?.phase).toBe("failed");
  } finally {
    store.close();
  }
});

test("an existing EVM action keeps its route after a different network is selected", () => {
  const store = new EvmBotStore(":memory:", "test-deployment");
  try {
    store.add(action("old-evm", "create", 5));
    expect(store.commandNetwork("old-evm", "-99", "solana")).toBe("evm");
    expect(store.commandNetwork("new-solana", "-99", "solana")).toBe("solana");
    store.setNetwork("-99", "evm");
    expect(store.commandNetwork("new-solana", "-99")).toBe("solana");
  } finally {
    store.close();
  }
});

test("protects the database file and refuses missing query bindings", () => {
  const path = join(folder, "db.sqlite");
  writeFileSync(path, "", { mode: 0o644 });
  const store = new EvmBotStore(path, "test-deployment");
  try {
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(() => store.db.query("SELECT $deployment AS value").get({})).toThrow();
  } finally {
    store.close();
  }
});

test("a database without a recorded identity is refused and closed", () => {
  const path = join(folder, "db.sqlite");
  const db = new Database(path);
  try {
    db.exec("CREATE TABLE identity (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL);");
    db.exec(
      "CREATE TRIGGER refuse_identity BEFORE INSERT ON identity BEGIN SELECT RAISE(IGNORE); END;",
    );
  } finally {
    db.close();
  }
  const close = spyOn(Database.prototype, "close");
  try {
    expect(() => new EvmBotStore(path, "test-deployment")).toThrow(
      "EVM bot database deployment mismatch",
    );
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    close.mockRestore();
  }
});

test("a failed schema initialization closes the database and retains the SQLite error", () => {
  const path = join(folder, "db.sqlite");
  const db = new Database(path);
  try {
    db.exec("CREATE TABLE identity (value TEXT NOT NULL);");
  } finally {
    db.close();
  }
  const close = spyOn(Database.prototype, "close");
  try {
    expect(() => new EvmBotStore(path, "test-deployment")).toThrow(
      "table identity has 1 columns but 2 values were supplied",
    );
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    close.mockRestore();
  }
});

test("closing the EVM store releases its database handle", () => {
  const store = new EvmBotStore(":memory:", "test-deployment");
  const close = spyOn(store.db, "close");
  try {
    store.close();
    expect(close).toHaveBeenCalledTimes(1);
    expect(() => store.pending()).toThrow();
  } finally {
    const called = close.mock.calls.length > 0;
    close.mockRestore();
    if (!called) store.db.close();
  }
});
