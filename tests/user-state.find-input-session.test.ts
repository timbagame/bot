import { afterEach, expect, spyOn, test } from "bun:test";
import { INPUT_TIMEOUT_MS } from "../src/utils/constants";
import {
  clearAllGameSetupSessions,
  clearAllInputSessions,
  findInputSession,
  getGameSetupSession,
  getInputSession,
  isInputSessionReplyOnly,
  markInputSessionReplyOnly,
  setInputSession,
  upsertGameSetupSession,
} from "../src/utils/user-state";

afterEach(() => {
  clearAllInputSessions();
});

test("findInputSession returns the newest matching prompt", () => {
  setInputSession("chat_old", {
    type: "chat_defaults",
    chatId: 10,
    initiatorId: "20",
    setting: "video_coinflip",
  });
  setInputSession("chat_other_user", {
    type: "chat_defaults",
    chatId: 10,
    initiatorId: "30",
    setting: "video_buy_alerts",
  });
  setInputSession("chat_new", {
    type: "chat_defaults",
    chatId: 10,
    initiatorId: "20",
    setting: "video_buy_alerts",
  });

  const found = findInputSession(
    (_key, session) =>
      session.type === "chat_defaults" &&
      session.chatId === 10 &&
      session.initiatorId === "20" &&
      typeof session["setting"] === "string" &&
      session["setting"].startsWith("video_"),
  );

  expect(found?.key).toBe("chat_new");
  expect(found?.session["setting"]).toBe("video_buy_alerts");
});

test("selects the last matching prompt on a clock tie without inspecting other namespaces", () => {
  const clock = spyOn(Date, "now").mockReturnValue(10_000);
  try {
    setInputSession("expired", { type: "send" });
    clock.mockReturnValue(10_010);
    setInputSession("first", { type: "send", messageId: 1 });
    upsertGameSetupSession("first", {});
    setInputSession("latest", { type: "send", messageId: 2 });
    setInputSession("wrong-kind", { type: "withdraw" });
    clock.mockReturnValue(10_001 + INPUT_TIMEOUT_MS);

    const candidates: string[] = [];
    const selected = findInputSession((key, session) => {
      candidates.push(key);
      return session.type === "send";
    });

    expect(candidates).toEqual(["first", "latest", "wrong-kind"]);
    expect(selected).toEqual({ key: "latest", session: { type: "send", messageId: 2 } });
    clearAllInputSessions();
    expect(findInputSession(() => true)).toBeUndefined();
    expect(getGameSetupSession("first")).toMatchObject({ waitingFor: "setup", gameType: "" });
  } finally {
    clearAllGameSetupSessions();
    clock.mockRestore();
  }
});

test("a prompt that is set again is newer than one set between the two writes", () => {
  const clock = spyOn(Date, "now").mockReturnValue(20_000);
  try {
    setInputSession("first", { type: "send", messageId: 1 });
    clock.mockReturnValue(20_010);
    setInputSession("second", { type: "send", messageId: 2 });
    clock.mockReturnValue(20_020);
    setInputSession("first", { type: "send", messageId: 3 });

    expect(findInputSession((_key, session) => session.type === "send")).toEqual({
      key: "first",
      session: { type: "send", messageId: 3 },
    });
  } finally {
    clock.mockRestore();
  }
});

test("markInputSessionReplyOnly marks an open prompt and never opens a closed one", () => {
  setInputSession("chat_open", { type: "chat_defaults", chatId: 10, initiatorId: "20" });

  markInputSessionReplyOnly("chat_open");
  markInputSessionReplyOnly("chat_closed");

  const open = getInputSession("chat_open");
  expect(open && isInputSessionReplyOnly(open)).toBe(true);
  expect(getInputSession("chat_closed")).toBeUndefined();
});
