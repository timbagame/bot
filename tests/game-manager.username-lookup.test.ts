import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import { GameManager } from "../src/utils/game";
import { fake } from "./helpers/fakes";
import { makeDbStub, makeProgramStub, makeWalletStub } from "./helpers/game-manager";

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  GameManager.resetForTest();
  warn = spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  GameManager.resetForTest();
});

type Member = Record<string, unknown> | (() => never);

function setup(member: Member = {}, db: Record<string, unknown> = {}) {
  const lookups: unknown[][] = [];
  const deleted: string[] = [];
  const mapped: unknown[][] = [];
  const gm = GameManager.getInstance(
    makeProgramStub(),
    makeWalletStub(),
    makeDbStub({
      extra: {
        deleteUsernameMappingsForTelegramId: (id: string) => deleted.push(id),
        saveUsernameMapping: (...args: unknown[]) => mapped.push(args),
        ...db,
      },
    }),
  );
  const ctxFor = (chatId: unknown) =>
    fake<Context>({
      chat: chatId === undefined ? undefined : { id: chatId },
      api: {
        getChatMember: async (...args: unknown[]) => {
          lookups.push(args);
          if (typeof member === "function") member();
          return { user: member };
        },
      },
    });
  return { gm, ctx: ctxFor(1), ctxFor, lookups, deleted, mapped };
}

describe("Telegram name lookup", () => {
  test.each([["12a"], ["a12"], ["abc"], [""]])("the invalid ID %p is not looked up", async (id) => {
    const { gm, ctx, lookups } = setup({ username: "bob" });
    expect(await gm.getUsernameFromTelegramId(ctx, id)).toBeNull();
    expect(lookups).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test.each([[null], [undefined]])("a chat ID of %p is not looked up", async (chatId) => {
    const { gm, ctxFor, lookups } = setup({ username: "bob" });
    expect(await gm.getUsernameFromTelegramId(ctxFor(chatId), "5")).toBeNull();
    expect(lookups).toEqual([]);
  });

  test("a chat ID of zero is looked up with the numeric player ID", async () => {
    const { gm, ctxFor, lookups } = setup({ username: "bob" });
    expect(await gm.getUsernameFromTelegramId(ctxFor(0), " 5 ")).toBe("@bob");
    expect(lookups).toEqual([[0, 5]]);
  });

  test.each([
    ["a trimmed handle", { username: "  bob  " }, "@bob"],
    [
      "the full name without a handle",
      { username: "   ", first_name: " Ann ", last_name: " Lee " },
      "Ann Lee",
    ],
    ["the first name alone", { first_name: "Ann" }, "Ann"],
    ["the last name alone", { first_name: 5, last_name: "Lee" }, "Lee"],
    ["nothing without names", { username: 7, first_name: "  " }, null],
  ])("a member resolves to %s", async (_name, member, expected) => {
    const { gm, ctx } = setup(member);
    expect(await gm.getUsernameFromTelegramId(ctx, "5")).toBe(expected);
  });

  test("a handle is saved as a mapping and keeps the old mappings", async () => {
    const { gm, ctx, deleted, mapped } = setup({ username: "Bob" });
    await gm.getUsernameFromTelegramId(ctx, "5");
    expect(mapped).toEqual([["bob", "5", "@Bob"]]);
    expect(deleted).toEqual([]);
  });

  test("a member without a handle clears old mappings and is only a hint", async () => {
    const { gm, ctx, ctxFor, deleted, mapped } = setup({ first_name: "Ann" });
    await gm.getUsernameFromTelegramId(ctx, "5");
    expect(deleted).toEqual(["5"]);
    expect(mapped).toEqual([]);
    // Another chat reads the hint without a network lookup.
    expect(await gm.getUsernameFromTelegramId(ctxFor(2), "5", { allowNetworkLookup: false })).toBe(
      "Ann",
    );
  });

  test("a member without any name is not remembered", async () => {
    const { gm, ctx, ctxFor } = setup({});
    await gm.getUsernameFromTelegramId(ctx, "5");
    expect(warn).not.toHaveBeenCalled();
    expect(
      await gm.getUsernameFromTelegramId(ctxFor(2), "5", { allowNetworkLookup: false }),
    ).toBeNull();
  });

  test("a remembered hint wins over the stored name when the lookup fails", async () => {
    const { gm, ctx, ctxFor, lookups } = setup(
      () => {
        throw new Error("synthetic lookup failure");
      },
      { getPlayerDisplayName: () => "Stored" },
    );
    gm.primeUsernameCache(ctx, "5", "Hint", false);
    // Another chat has no cached name, so it looks up and falls back to the hint.
    expect(await gm.getUsernameFromTelegramId(ctxFor(9), "5")).toBe("Hint");
    expect(lookups).toHaveLength(1);
  });

  test("a failed lookup remembers the fallback again when the hints were cleared meanwhile", async () => {
    let fail: (reason: Error) => void = () => undefined;
    const pending = new Promise<never>((_resolve, reject) => {
      fail = reject;
    });
    const { gm, ctx, ctxFor } = setup();
    ctx.api.getChatMember = async () => pending;
    gm.primeUsernameCache(ctxFor(3), "5", "Hint", false);
    const lookup = gm.getUsernameFromTelegramId(ctx, "5");
    // Another lookup found no handle and cleared the hints while this one waits.
    gm.clearTelegramUsernames("5");
    fail(new Error("synthetic lookup failure"));
    expect(await lookup).toBe("Hint");
    expect(await gm.getUsernameFromTelegramId(ctxFor(2), "5", { allowNetworkLookup: false })).toBe(
      "Hint",
    );
  });

  test("a failed lookup falls back to the stored name and caches it", async () => {
    const { gm, ctx, lookups } = setup(
      () => {
        throw new Error("synthetic lookup failure");
      },
      { getPlayerDisplayName: () => "Stored" },
    );
    expect(await gm.getUsernameFromTelegramId(ctx, "5")).toBe("Stored");
    expect(await gm.getUsernameFromTelegramId(ctx, "5")).toBe("Stored");
    expect(lookups).toHaveLength(1);
  });

  test("a failed lookup without a fallback is logged and returns nothing", async () => {
    const failure = new Error("synthetic lookup failure");
    const { gm, ctx } = setup(() => {
      throw failure;
    });
    expect(await gm.getUsernameFromTelegramId(ctx, "5")).toBeNull();
    expect(warn).toHaveBeenCalledWith("Error getting username for Telegram ID 5:", failure);
  });
});

describe("game creator name", () => {
  const KEY = "BPFLoader1111111111111111111111111111111111";
  const creator = async (info: unknown, member: Member = { username: "bob" }) => {
    const { gm, ctx, lookups } = setup(member, { getCreatorInfo: () => info });
    return { name: await gm.getGameCreatorUsername(ctx, "GAME"), lookups };
  };

  test("a creator with a padded Telegram ID uses the Telegram name", async () => {
    expect(await creator({ telegramId: " 5 ", publicKey: KEY })).toEqual({
      name: "@bob",
      lookups: [[1, 5]],
    });
  });

  test.each([["12a"], ["a12"], [""]])(
    "a creator ID of %p is not looked up and shows the short address",
    async (telegramId) => {
      expect(await creator({ telegramId, publicKey: KEY })).toEqual({
        name: "BPFL…1111",
        lookups: [],
      });
      // The ID is rejected here, not by the name lookup, which would log a warning.
      expect(warn).not.toHaveBeenCalled();
    },
  );

  test("a creator without a Telegram name shows the short address", async () => {
    expect((await creator({ telegramId: "5", publicKey: KEY }, {})).name).toBe("BPFL…1111");
  });

  test.each([
    ["no creator row", null],
    ["a creator without a name or key", { telegramId: "5", publicKey: null }],
  ])("%s is unknown", async (_name, info) => {
    expect((await creator(info, {})).name).toBe("Unknown");
  });
});
