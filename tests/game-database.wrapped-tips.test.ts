import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { GameDatabase } from "../src/utils/game-database";

beforeEach(() => {
  GameDatabase.resetForTesting();
});

afterEach(() => {
  GameDatabase.resetForTesting();
});

test("Wrapped counts one confirmed tip per signature in milliseconds and preserves the original parties", () => {
  const db = GameDatabase.getInstance();
  const sqlite: unknown = Reflect.get(db, "db");
  if (!(sqlite instanceof Database)) throw new Error("Expected the SQLite fixture");

  const recordedAt = 1_700_000_000_123;
  const nowSpy = spyOn(Date, "now").mockReturnValue(recordedAt);
  try {
    db.recordWrappedTip(" tip-a ", "111", "222");
    db.recordWrappedTip("tip-a", "333", "444");
    db.recordWrappedTip(" ", "111", "222");
    db.recordWrappedTip("tip-b", "222", "111");
  } finally {
    nowSpy.mockRestore();
  }

  expect(
    sqlite
      .query(
        "SELECT signature, sender, recipient, recorded_at FROM wrapped_tips ORDER BY signature",
      )
      .all(),
  ).toEqual([
    { signature: "tip-a", sender: "111", recipient: "222", recorded_at: recordedAt },
    { signature: "tip-b", sender: "222", recipient: "111", recorded_at: recordedAt },
  ]);

  const indexes = sqlite
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'wrapped_tips' ORDER BY name",
    )
    .all()
    .map(({ name }) => name);
  expect(indexes).toContain("idx_wrapped_tips_sender_recorded_at");
  expect(indexes).toContain("idx_wrapped_tips_recipient_recorded_at");

  // Unique wallet mapping + exclusive end boundary for tip counts.
  db.savePlayerMapping("wallet-111", "111");
  db.savePlayerMapping("wallet-333-a", "333");
  db.savePlayerMapping("wallet-333-b", "333");
  expect(db.getWrappedPlayerContext("111", recordedAt, recordedAt + 1)).toEqual({
    wallet: "wallet-111",
    tips: { sent: 1, received: 1 },
  });
  expect(db.getWrappedPlayerContext("111", recordedAt + 1, recordedAt + 2)).toEqual({
    wallet: "wallet-111",
    tips: { sent: 0, received: 0 },
  });
  expect(db.getWrappedPlayerContext("333", recordedAt, recordedAt + 1)).toBeNull();
  expect(db.getWrappedPlayerContext("999", recordedAt, recordedAt + 1)).toBeNull();
  expect(db.reserveWrappedAnnouncement(-100)).toBe(true);
  expect(db.reserveWrappedAnnouncement(-100)).toBe(false);
});
