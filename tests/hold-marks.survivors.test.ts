import { expect, test } from "bun:test";
import { pruneHoldMarks, type HoldMarkStore } from "../src/services/hold-marks";

test("pruneHoldMarks leaves the store alone for a blank wallet, even after a full scan", () => {
  const calls: string[] = [];
  const store: HoldMarkStore = {
    get: () => undefined,
    set: () => {},
    listMints: (wallet) => {
      calls.push(`list:${wallet}`);
      return ["MintA"];
    },
    delete: (wallet, mint) => {
      calls.push(`delete:${wallet}:${mint}`);
    },
  };

  pruneHoldMarks("   ", [], store, { complete: true, scannedMints: ["MintA"] });
  expect(calls).toEqual([]);

  pruneHoldMarks(" wallet ", [], store, { complete: true });
  expect(calls).toEqual(["list:wallet", "delete:wallet:MintA"]);
});
