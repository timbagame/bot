import { describe, expect, mock, test } from "bun:test";
import type { Context } from "grammy";
import type { Message } from "grammy/types";
import {
  findNamedUser,
  findNamedUsers,
  normalizeUsername,
  replaceCommandWord,
  resolveNamedUser,
  type UsernameDirectory,
} from "../src/utils/user-mention";
import { fake } from "./helpers/fakes";

type CommandMessage = Pick<Message, "text" | "entities">;

/** A command message. An entity here can lack fields that Telegram always sends. */
const command = (text: string | undefined, entities: object[]): CommandMessage =>
  fake<CommandMessage>({ text, entities });

const zed = { id: 1, is_bot: false, first_name: "Zed" };
const typed = (username: string) => ({ user: null, username, label: null });
const pickedZed = { user: zed, username: null, label: "Zed" };

describe("normalizeUsername", () => {
  test.each([
    ["  @Ana_B ", "ana_b"],
    ["BOB", "bob"],
    ["a@b", "a@b"],
    ["@@x", "@x"],
  ])("makes %j into %j", (username, normalized) => {
    expect(normalizeUsername(username)).toBe(normalized);
  });
});

describe("findNamedUser with an entity that has no usable place", () => {
  test("keeps the last word when a picked user has a negative offset", () => {
    const message = command("/cf 5 a", [
      { type: "text_mention", offset: -2, length: 1, user: zed },
    ]);

    expect(findNamedUser(message)).toEqual({
      ...pickedZed,
      args: ["/cf", "5", "a"],
      positions: [0, 1, 2],
    });
  });

  test("names a picked user by their first name when the message has no text", () => {
    const message = command(undefined, [{ type: "text_mention", offset: 0, length: 3, user: zed }]);

    expect(findNamedUser(message)).toEqual({ ...pickedZed, args: [], positions: [] });
    expect(findNamedUsers(message)).toEqual({ users: [pickedZed], args: [], positions: [] });
  });

  test("skips an empty entry before the mention", () => {
    const text = "/cf 5 @ana";
    const message = fake<CommandMessage>({
      text,
      entities: [null, { type: "mention", offset: 6, length: 4 }],
    });

    expect(findNamedUser(message)).toEqual({
      user: null,
      username: "@ana",
      label: "@ana",
      args: ["/cf", "5"],
      positions: [0, 1],
    });
  });
});

describe("findNamedUsers with a picked user that covers no word", () => {
  test("takes the word where a picked user with a length of zero starts", () => {
    const message = command("/cf 5 Zed TIMBA", [
      { type: "text_mention", offset: 6, length: 0, user: zed },
    ]);

    expect(findNamedUsers(message)).toEqual({
      users: [pickedZed],
      args: ["/cf", "5", "TIMBA"],
      positions: [0, 1, 3],
    });
  });

  test.each([
    ["without a length", { type: "text_mention", offset: 5, user: zed }],
    ["over one space", { type: "text_mention", offset: 5, length: 1, user: zed }],
  ])("puts a picked user that starts on the space between two words last, %s", (_name, entity) => {
    expect(findNamedUsers(command("/cf 5 @ana", [entity]))).toEqual({
      users: [typed("@ana"), pickedZed],
      args: ["/cf", "5"],
      positions: [0, 1],
    });
  });
});

describe("resolveNamedUser with a stored id that is not a positive whole number", () => {
  const ctx = fake<Context>({ chat: { id: -100 }, api: { getChatMember: mock() } });
  const named = { user: null, username: "@rival" };

  test.each(["12a", "a12", "-5", "0", 77])("refuses the stored id %j", async (stored) => {
    const directory = fake<UsernameDirectory>({ findTelegramIdByUsername: () => stored });

    expect(await resolveNamedUser(ctx, named, 4242n, directory)).toEqual({ kind: "unusable_id" });
  });
});

describe("replaceCommandWord with an entity next to the word", () => {
  test("moves an entity that starts where the replaced word ends", () => {
    const message = command("/cf 5 USDC", [
      { type: "bold", offset: 4, length: 1 },
      { type: "bold", offset: 5, length: 5 },
    ]);

    expect(replaceCommandWord(message, 1, "500")).toEqual({
      text: "/cf 500 USDC",
      entities: [
        { type: "bold", offset: 4, length: 1 },
        { type: "bold", offset: 7, length: 5 },
      ],
    });
  });
});
