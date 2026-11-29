import { afterEach, expect, spyOn, test } from "bun:test";
import { INPUT_TIMEOUT_MS } from "../src/utils/constants";
import {
  clearAllGameSetupSessions,
  clearAllInputSessions,
  findInputSession,
  getGameSetupSession,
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
