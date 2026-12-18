import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { GameDatabase } from "../src/utils/game-database";

test("Wrapped counts one confirmed tip per signature and preserves the original parties", () => {
  GameDatabase.resetForTesting();
  const db = GameDatabase.getInstance();
  const sqlite: unknown = Reflect.get(db, "db");
  if (!(sqlite instanceof Database)) throw new Error("Expected the SQLite fixture");
  const start = Math.floor(Date.now() / 1000);
  db.recordWrappedTip(" tip-a ", "111", "222");
  db.recordWrappedTip("tip-a", "333", "444");
  db.recordWrappedTip(" ", "111", "222");
  db.recordWrappedTip("tip-b", "222", "111");
  expect(
    sqlite
      .query(
        "SELECT signature, sender, recipient FROM wrapped_tips WHERE recorded_at >= ? ORDER BY signature",
      )
      .all(start),
  ).toEqual([
    { signature: "tip-a", sender: "111", recipient: "222" },
    { signature: "tip-b", sender: "222", recipient: "111" },
  ]);
});
