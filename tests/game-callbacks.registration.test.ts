import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { clearAllGameSetupSessions } from "../src/utils/user-state";
import { makeGameCallbacksHarness } from "./helpers/game-callbacks-harness";

let spies: Array<{ mockRestore(): void }>;
beforeEach(() => {
  clearAllGameSetupSessions();
  spies = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  clearAllGameSetupSessions();
});

describe("game callback registration", () => {
  test("registers every setup button with its pattern and error answer", () => {
    const h = makeGameCallbacksHarness();
    expect(h.onHandlers.map(({ event }) => event)).toEqual(["callback_query"]);
    expect(h.registered.map(({ pattern, wrap }) => [String(pattern), wrap])).toEqual([
      [
        String(/^confirm_(?:game|timeout|visibility|min_players)_/),
        { action: "retired game confirmation" },
      ],
      [
        String(/^amount_(coinflip|giveaway)_([0-9]+(?:\.[0-9]+)?)_(\d+)$/),
        { action: "amount", errorAck: "❌ Error selecting amount" },
      ],
      [String(/^ga\|/), { action: "amount_compact", errorAck: "❌ Error selecting amount" }],
      [String(/^gp\|/), { action: "players_compact", errorAck: "❌ Error selecting players" }],
      [
        String(/^players_(coinflip|giveaway)_([0-9]+(?:\.[0-9]+)?)_(\d+)_(\d+)$/),
        { action: "players", errorAck: "❌ Error selecting players" },
      ],
      [String(/^cv\|/), { action: "confirm_visibility", errorAck: "❌ Error updating visibility" }],
      [String(/^ct\|/), { action: "confirm_timeout", errorAck: "❌ Error updating timeout" }],
      [
        String(/^cm\|/),
        { action: "confirm_min_players", errorAck: "❌ Error updating minimum players" },
      ],
      [String(/^cg\|/), undefined],
      [String(/^(?:custom|type)_amount_(coinflip|giveaway)_(\d+)$/), undefined],
      [String(/^custom_players_(coinflip|giveaway)_(.+)_(\d+)$/), undefined],
      [String(/^gcp\|/), undefined],
      ["noop", undefined],
      [String(/^cancel_game_setup_(\d+)$/), undefined],
      [String(/^back_to_amounts_(coinflip|giveaway)_(\d+)$/), undefined],
    ]);
  });

  test("retired confirmation buttons only explain how to restart", async () => {
    const h = makeGameCallbacksHarness();
    for (const data of [
      "confirm_game_x",
      "confirm_timeout_x",
      "confirm_visibility_x",
      "confirm_min_players_x",
    ]) {
      const { answerCallbackQuery } = await h.invoke(data);
      expect(answerCallbackQuery.mock.calls).toEqual([
        ["This setup uses retired buttons. Start a new game with /coinflip or /giveaway."],
      ]);
    }
  });

  test("noop buttons are answered without text", async () => {
    const h = makeGameCallbacksHarness();
    const { answerCallbackQuery } = await h.invoke("noop");
    expect(answerCallbackQuery.mock.calls).toEqual([[]]);
  });
});
