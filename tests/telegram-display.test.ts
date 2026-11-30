import { expect, test } from "bun:test";
import {
  getTelegramUserDisplayName,
  sanitizeTelegramDisplayName,
  sanitizeTelegramDisplayNameWithoutMention,
} from "../src/utils/telegram-display";

test.each([
  [null, "Player"],
  [undefined, "Player"],
  [" \t ", "Player"],
  ["  Ada  ", "Ada"],
  ["@ada", "@ada"],
] as const)("normalizes a display name from %p", (name, expected) => {
  expect(sanitizeTelegramDisplayName(name)).toBe(expected);
});

test("puts one invisible separator after each run of at signs, including in the fallback", () => {
  expect(sanitizeTelegramDisplayNameWithoutMention("  @@Ada @Bob@@  ")).toBe(
    "@@\u2060Ada @\u2060Bob@@\u2060",
  );
  expect(sanitizeTelegramDisplayNameWithoutMention(null, "@Former")).toBe("@\u2060Former");
  expect(sanitizeTelegramDisplayNameWithoutMention("Ada")).toBe("Ada");
  expect(sanitizeTelegramDisplayName("@Ada", "Player", { preventMention: false })).toBe("@Ada");
});

test.each([
  ["null user", null, "User"],
  ["missing user", undefined, "User"],
  ["empty user", {}, "User"],
  ["handle with leading at signs", { username: "  @@Ada  ", first_name: "Grace" }, "@Ada"],
  ["handle with an internal at sign", { username: "Ad@home" }, "@Ad@home"],
  [
    "only at signs",
    { username: "@@", first_name: " Ada ", last_name: " Lovelace \t" },
    "Ada Lovelace",
  ],
  ["last name only", { first_name: "  ", last_name: " Lovelace " }, "Lovelace"],
  ["first name only", { first_name: " Ada ", last_name: " \t" }, "Ada"],
] as const)("uses the normalized handle or name parts for %s", (_label, user, expected) => {
  expect(getTelegramUserDisplayName(user)).toBe(expected);
});

test("uses the caller's fallback when no handle or name parts are available", () => {
  expect(getTelegramUserDisplayName({ username: " @@ ", first_name: "  " }, "Unknown")).toBe(
    "Unknown",
  );
});
