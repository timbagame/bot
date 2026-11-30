import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GameManager } from "../src/utils/game";
import { makeTestGameManager } from "./helpers/fakes";

beforeEach(() => GameManager.resetForTest());
afterEach(() => GameManager.resetForTest());

describe("game creation request check", () => {
  const check = (chatId: number | undefined, messageId: number | undefined, stored: unknown) => {
    const reads: unknown[][] = [];
    const db =
      stored === "no reader"
        ? {}
        : {
            hasGameCreationRequest: (...args: unknown[]) => {
              reads.push(args);
              return stored;
            },
          };
    const gm = makeTestGameManager({ db });
    return { found: gm.hasGameCreationRequest(12n, chatId, messageId), reads };
  };

  test.each([
    ["no chat", undefined, 5],
    ["no message", 1, undefined],
  ])("a request without %s is not read", (_name, chatId, messageId) => {
    expect(check(chatId, messageId, true)).toEqual({ found: false, reads: [] });
  });

  test.each([
    ["a stored request", true, true],
    ["no stored request", false, false],
    ["an empty answer", undefined, false],
    ["a database without the reader", "no reader", false],
  ])("chat and message zero with %s", (_name, stored, found) => {
    const result = check(0, 0, stored);
    expect(result.found).toBe(found);
    expect(result.reads).toEqual(stored === "no reader" ? [] : [["12", 0, 0]]);
  });
});
