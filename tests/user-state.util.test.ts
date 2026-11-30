import { test, expect, spyOn } from "bun:test";
import {
  setUserState,
  getUserState,
  storePendingTransaction,
  getPendingTransaction,
  __test_getRawUserState,
  __test_clearUserState,
  __test_getRawPending,
  markInputSessionProcessing,
  clearInputSessionProcessing,
  setInputSession,
  getInputSession,
  clearInputSession,
} from "../src/utils/user-state";
import { INPUT_TIMEOUT_MS } from "../src/utils/constants";

test("user-state set/get with clear option", () => {
  setUserState("u1", { type: "x", messageId: 1 });
  const st = getUserState<any>("u1", false);
  expect(st?.type).toBe("x");
  const st2 = getUserState<any>("u1", true);
  expect(st2?.messageId).toBe(1);
  const st3 = getUserState<any>("u1", false);
  expect(st3).toBeUndefined();
});

test("pending transactions store/get with remove option", () => {
  storePendingTransaction("t1", { type: "send", userId: "u" });
  const tx = getPendingTransaction<any>("t1", true);
  expect(tx?.type).toBe("send");
  const tx2 = getPendingTransaction<any>("t1", false);
  expect(tx2).toBeUndefined();
});

test("default reads retain user state and consume pending transactions with the same key", () => {
  const key = "shared-user-and-transaction";
  try {
    setUserState(key, { type: "settings" });
    storePendingTransaction(key, { type: "swap" });
    expect(getUserState(key)).toMatchObject({ type: "settings" });
    expect(getPendingTransaction(key, false)).toMatchObject({ type: "swap" });
    expect(getPendingTransaction(key)).toMatchObject({ type: "swap" });
    expect(getPendingTransaction(key)).toBeUndefined();
    expect(getUserState(key)).toMatchObject({ type: "settings" });
    expect(getUserState(key, true)).toMatchObject({ type: "settings" });
    expect(getUserState(key)).toBeUndefined();
  } finally {
    getPendingTransaction(key);
    getUserState(key, true);
  }
});

test("setUserState prunes stale entries when adding new state", () => {
  const originalNow = Date.now;
  try {
    let now = 1000;
    Date.now = () => now;

    setUserState("stale", { type: "old" });
    expect(__test_getRawUserState("stale")).toBeDefined();

    now += 16 * 60 * 1000; // 16 minutes to ensure pruning
    Date.now = () => now;
    setUserState("fresh", { type: "new" });

    expect(__test_getRawUserState("stale")).toBeUndefined();
    const freshState = __test_getRawUserState("fresh");
    expect(freshState?.["type"]).toBe("new");
  } finally {
    Date.now = originalNow;
    __test_clearUserState("stale");
    __test_clearUserState("fresh");
  }
});

test("storePendingTransaction drops expired entries on new insert", () => {
  const originalNow = Date.now;
  try {
    let now = 5000;
    Date.now = () => now;

    storePendingTransaction("old", { intent: "swap" });
    expect(__test_getRawPending("old")).toBeDefined();

    now += 16 * 60 * 1000; // 16 minutes to ensure pruning
    Date.now = () => now;
    storePendingTransaction("current", { intent: "send" });

    expect(__test_getRawPending("old")).toBeUndefined();
    const current = getPendingTransaction<any>("current", false);
    expect(current?.["intent"]).toBe("send");
    getPendingTransaction("current", true);
  } finally {
    Date.now = originalNow;
  }
});

test("getters drop expired state without requiring new writes", () => {
  const originalNow = Date.now;
  try {
    let now = 1_000;
    Date.now = () => now;

    setUserState("reader", { flow: "send" });
    storePendingTransaction("pending", { intent: "swap" });

    now += INPUT_TIMEOUT_MS + 1;
    Date.now = () => now;

    expect(getUserState<any>("reader", false)).toBeUndefined();
    expect(__test_getRawUserState("reader")).toBeUndefined();

    expect(getPendingTransaction<any>("pending", false)).toBeUndefined();
    expect(__test_getRawPending("pending")).toBeUndefined();
  } finally {
    Date.now = originalNow;
    __test_clearUserState("reader");
  }
});

test("markInputSessionProcessing refuses to lock a missing input session", () => {
  const key = "missing-session_1";
  __test_clearUserState(`input_session:${key}`);

  expect(markInputSessionProcessing(key, "locker")).toBe(false);
  expect(__test_getRawUserState(`input_session:${key}`)).toBeUndefined();
});

test("keeps state and a pending transaction at the 15-minute boundary", () => {
  const clock = spyOn(Date, "now").mockReturnValue(1_000_000);
  try {
    setUserState("expiry-user", { type: "send" });
    storePendingTransaction("expiry-tx", { type: "swap" });
    clock.mockReturnValue(1_900_000);
    setUserState("expiry-user-other", { type: "other" });
    storePendingTransaction("expiry-tx-other", { type: "other" });
    expect(getUserState("expiry-user")).toMatchObject({ type: "send" });
    expect(getPendingTransaction("expiry-tx", false)).toMatchObject({ type: "swap" });

    clock.mockReturnValue(1_900_001);
    expect(getUserState("expiry-user")).toBeUndefined();
    expect(getPendingTransaction("expiry-tx", false)).toBeUndefined();
  } finally {
    clock.mockRestore();
    for (const id of ["expiry-user", "expiry-user-other"]) __test_clearUserState(id);
    for (const id of ["expiry-tx", "expiry-tx-other"]) getPendingTransaction(id);
  }
});

test("refuses a duplicate delivery of the reply while the first copy is processing", () => {
  const key = "duplicate-prompt";
  try {
    setInputSession(key, { type: "send" });
    expect(markInputSessionProcessing(key, "same-message")).toBe(true);
    expect(markInputSessionProcessing(key, "same-message")).toBe(false);
    expect(markInputSessionProcessing(key, "later-message")).toBe(false);
    clearInputSessionProcessing(key, "same-message");
    expect(markInputSessionProcessing(key, "later-message")).toBe(true);
  } finally {
    clearInputSession(key);
  }
});

test("does not give an expired prompt a processing lock", () => {
  const key = "expired-prompt";
  const clock = spyOn(Date, "now").mockReturnValue(1_000_000);
  try {
    setInputSession(key, { type: "send" });
    clock.mockReturnValue(1_900_001);
    expect(markInputSessionProcessing(key, "late-message")).toBe(false);
    expect(getInputSession(key)).toBeUndefined();
  } finally {
    clock.mockRestore();
    clearInputSession(key);
  }
});

test("an old reply cannot release the lock on a replacement prompt", () => {
  const key = "replacement-prompt";
  try {
    setInputSession(key, { type: "send" });
    expect(markInputSessionProcessing(key, "old-reply")).toBe(true);
    setInputSession(key, { type: "swap" });
    expect(markInputSessionProcessing(key, "new-reply")).toBe(true);
    clearInputSession(key, "old-reply");
    expect(getInputSession(key)?.type).toBe("swap");
    clearInputSessionProcessing(key, "old-reply");
    expect(getInputSession(key)).toEqual({
      type: "swap",
      processing: true,
      processingBy: "new-reply",
    });
    expect(markInputSessionProcessing(key, "another-reply")).toBe(false);
    clearInputSessionProcessing(key, "new-reply");
    expect(getInputSession(key)).toEqual({ type: "swap" });
  } finally {
    clearInputSession(key);
  }
});

test("a late reply may try to clear a prompt that is already gone", () => {
  const key = "finished-prompt";
  expect(getInputSession(key)).toBeUndefined();
  expect(() => clearInputSession(key, "late-reply")).not.toThrow();
  expect(getInputSession(key)).toBeUndefined();
});
