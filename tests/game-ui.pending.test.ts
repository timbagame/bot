import { expect, test } from "bun:test";
import { buildGameStateUnavailableMessage } from "../src/utils/game-ui";

test("pending-state message labels known game types and falls back to a generic game", () => {
  expect(buildGameStateUnavailableMessage("Addr1", " CoinFlip ")).toContain(
    "<b>Coinflip pending</b>",
  );
  expect(buildGameStateUnavailableMessage("Addr1", "giveaway")).toContain(
    "<b>Giveaway pending</b>",
  );
  const generic = buildGameStateUnavailableMessage("Addr<1>", "lottery");
  expect(generic).toContain("<b>Game pending</b>");
  expect(generic).toContain("<code>Addr&lt;1&gt;</code>");
});

test("pending-state message says what happened and what the user can do", () => {
  expect(buildGameStateUnavailableMessage("Addr<1>", "coinflip")).toBe(
    "⏳ <b>Coinflip pending</b>\n" +
      "Game: <code>Addr&lt;1&gt;</code>\n" +
      "The game was created, but its live on-chain state is temporarily unavailable. " +
      "The bot will refresh this message automatically. Use Refresh to check again.",
  );
});
