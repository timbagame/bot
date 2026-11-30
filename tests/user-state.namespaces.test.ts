import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  __test_clearUserState,
  __test_listGameSetupSessions,
  __test_listInputSessions,
  clearAllGameSetupSessions,
  clearAllInputSessions,
  getGameSetupSession,
  getInputSession,
  getUserState,
  setInputSession,
  setUserState,
  upsertGameSetupSession,
} from "../src/utils/user-state";

beforeEach(() => {
  clearAllGameSetupSessions();
  clearAllInputSessions();
});

test("partial setup changes retain previous fields without exposing stored metadata", () => {
  upsertGameSetupSession("partial-game", { gameType: "coinflip", userBalance: 32 });
  upsertGameSetupSession("partial-game", { userBalance: 0 });

  expect(getGameSetupSession("partial-game")).toEqual({
    waitingFor: "setup",
    gameType: "coinflip",
    userBalance: 0,
  });
  expect(getGameSetupSession("unknown-game")).toBeUndefined();
});

test("separate prompt namespaces do not overwrite a generic colon-prefixed key", () => {
  const key = "shared-key";
  const plain = `:${key}`;
  try {
    setUserState(plain, { type: "unrelated" });
    upsertGameSetupSession(key, { gameType: "giveaway" });
    setInputSession(key, { type: "amount" });

    expect(getUserState(plain)).toMatchObject({ type: "unrelated" });
    expect(getGameSetupSession(key)?.gameType).toBe("giveaway");
    expect(getInputSession(key)).toEqual({ type: "amount" });
    __test_clearUserState(plain);
    expect(getUserState(plain)).toBeUndefined();
  } finally {
    __test_clearUserState(plain);
  }
});

test("session listings keep the exact expiry boundary but never return expired prompts", () => {
  const clock = spyOn(Date, "now").mockReturnValue(2_000_000);
  try {
    upsertGameSetupSession("game-prompt", { gameType: "giveaway" });
    setInputSession("value-prompt", { type: "amount" });
    clock.mockReturnValue(2_900_000);
    expect(__test_listGameSetupSessions().map(([key]) => key)).toEqual(["game-prompt"]);
    expect(__test_listInputSessions()).toEqual([["value-prompt", { type: "amount" }]]);
    clock.mockReturnValue(2_900_001);
    expect(__test_listGameSetupSessions()).toEqual([]);
    expect(__test_listInputSessions()).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

afterEach(() => {
  clearAllGameSetupSessions();
  clearAllInputSessions();
});

test("listing sessions of one namespace ignores entries of the other", () => {
  upsertGameSetupSession("cg-setup", { gameType: "coinflip" });
  setInputSession("cg-input", { type: "custom_amount" });

  const setups = __test_listGameSetupSessions();
  const inputs = __test_listInputSessions();

  expect(setups.map(([key]) => key)).toEqual(["cg-setup"]);
  expect(setups[0]![1]).toMatchObject({ gameType: "coinflip" });
  expect(inputs.map(([key]) => key)).toEqual(["cg-input"]);
  expect(inputs[0]![1]).toMatchObject({ type: "custom_amount" });
});
