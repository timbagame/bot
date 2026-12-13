import { describe, expect, test } from "bun:test";
import { HoldMarksDatabase } from "../src/utils/hold-marks-database";
import { STATEMENT_FAILURE, useDatabaseErrorHarness } from "./helpers/database-errors";

describe("HoldMarksDatabase error context", () => {
  const { failStatement, errorLabels, logCalls, track } = useDatabaseErrorHarness(
    "hold-marks-database-error-context",
  );

  const open = (): HoldMarksDatabase =>
    track(Reflect.construct(HoldMarksDatabase, []) as HoldMarksDatabase);

  test("names the database when it opens", () => {
    open();

    expect(logCalls()).toEqual([["HoldMarks database initialized"]]);
  });

  /** The step name, a part of its SQL, and the call that runs it. */
  const cases: Array<[string, string, (db: HoldMarksDatabase) => unknown]> = [
    ["get hold mark", "WHERE wallet = ? AND mint = ?", (db) => db.getPrice("wallet", "mint")],
    ["set hold mark", "INSERT INTO hold_marks", (db) => db.setPrice("wallet", "mint", 2)],
    ["list hold marks", "FROM hold_marks WHERE wallet = ?", (db) => db.listMints("wallet")],
    ["delete hold mark", "DELETE FROM hold_marks", (db) => db.deleteMark("wallet", "mint")],
  ];

  test.each(cases)("a failed statement is logged as %s", (operation, part, action) => {
    const db = open();
    failStatement(part);

    expect(() => action(db)).toThrow(STATEMENT_FAILURE);

    expect(errorLabels()).toEqual([`[HoldMarks DB] Error during ${operation}:`]);
  });
});
