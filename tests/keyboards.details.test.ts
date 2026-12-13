import { describe, expect, test } from "bun:test";
import type { InlineKeyboard } from "grammy";
import {
  createAmountSelectionKeyboard,
  createConfirmWrapKeyboard,
  createGameConfirmKeyboard,
  createPlayerSelectionKeyboard,
  createPositionsKeyboard,
  createWalletKeyboard,
  getSuggestedStakeAmounts,
} from "../src/utils/keyboards";
import {
  encodeAmountSelectionPayload,
  encodeCustomPlayersPayload,
  encodeGameConfirmPayload,
  encodeMinPlayersChangePayload,
  encodePlayersSelectionPayload,
  encodeTimeoutChangePayload,
  encodeVisibilityPayload,
} from "../src/utils/callback-data";
import { itemAt } from "./helpers/fakes";

/** Each row as [label, callback] pairs. */
const rowsOf = (keyboard: InlineKeyboard) =>
  keyboard.inline_keyboard.map((row) =>
    row.map((button) => [button.text, "callback_data" in button ? button.callback_data : null]),
  );
const labelsOf = (keyboard: InlineKeyboard) =>
  keyboard.inline_keyboard.map((row) => row.map((button) => button.text));
const callbacksOf = (keyboard: InlineKeyboard) =>
  rowsOf(keyboard)
    .flat()
    .map(([, callback]) => callback);

describe("wallet keyboards", () => {
  test("shows the Solana wallet actions with their labels", () => {
    expect(rowsOf(createWalletKeyboard())).toEqual([
      [
        ["💰 Deposit", "wallet_deposit"],
        ["💸 Withdraw", "cmd_withdraw"],
      ],
      [
        ["🔄 Swap", "cmd_swap"],
        ["📊 Positions", "wallet_positions"],
      ],
      [
        ["🔁 Refresh", "wallet_refresh"],
        ["⚙️ Settings", "wallet_settings"],
      ],
    ]);
  });

  test("leaves out the positions button when the Solana wallet has no positions action", () => {
    const keyboard = createWalletKeyboard(undefined, {
      swap: "cmd_swap",
      withdraw: "cmd_withdraw",
      positions: "",
      refresh: "wallet_refresh",
      settings: "wallet_settings",
    });

    expect(itemAt(rowsOf(keyboard), 1)).toEqual([["🔄 Swap", "cmd_swap"]]);
  });

  test("shows the swap and positions actions of another wallet, with page arrows", () => {
    const keyboard = createWalletKeyboard(
      { page: 1, pageCount: 3 },
      {
        swap: "other_swap",
        withdraw: "other_withdraw",
        positions: "other_positions",
        refresh: "other_refresh",
        settings: "other_settings",
      },
    );

    expect(rowsOf(keyboard)).toEqual([
      [
        ["🔄 Swap", "other_swap"],
        ["💸 Withdraw", "other_withdraw"],
      ],
      [
        ["📊 Positions", "other_positions"],
        ["🔁 Refresh", "other_refresh"],
      ],
      [["⚙️ Settings", "other_settings"]],
      [
        ["←", "wallet_page_0"],
        ["→", "wallet_page_2"],
      ],
    ]);
  });

  test("shows the positions actions with their labels", () => {
    expect(rowsOf(createPositionsKeyboard({ page: 1, pageCount: 3 }))).toEqual([
      [
        ["←", "wallet_pos_0"],
        ["→", "wallet_pos_2"],
      ],
      [
        ["🔄 Swap", "cmd_swap"],
        ["🔁 Refresh", "wallet_pos_r_1"],
      ],
      [["← Back to Wallet", "main_wallet"]],
      [],
    ]);
  });
});

describe("wrap keyboards", () => {
  test("asks to confirm a wrap or to cancel it", () => {
    expect(rowsOf(createConfirmWrapKeyboard("wrap_now"))).toEqual([
      [["✅ Confirm Wrap", "wrap_now"]],
      [["❌ Cancel", "cmd_wrap"]],
      [],
    ]);
  });
});

describe("stake suggestions", () => {
  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, undefined])(
    "uses multiples of the minimum when the token price is %p",
    (tokenPriceUSD) => {
      expect(getSuggestedStakeAmounts(20, undefined, tokenPriceUSD)).toEqual(
        [20, 50, 100, 200, 400, 600, 1000, 1500, 2000, 3000, 4000, 5000].map((amount) => ({
          amount,
        })),
      );
    },
  );
});

describe("amount selection keyboard", () => {
  test("labels each stake with a short amount and no USD value when the price is unknown", () => {
    expect(labelsOf(createAmountSelectionKeyboard("coinflip"))).toEqual([
      ["20", "50"],
      ["100", "200"],
      ["400", "600"],
      ["1k", "1.5k"],
      ["2k", "3k"],
      ["4k", "5k"],
      ["✏️ Custom Amount"],
      ["❌ Cancel"],
      [],
    ]);
  });

  test("adds the USD value with at most two decimals to each stake", () => {
    const keyboard = createAmountSelectionKeyboard("coinflip", undefined, undefined, 20, {
      decimals: 2,
      tokenPriceUSD: 0.075,
    });

    expect(rowsOf(keyboard).slice(0, 2)).toEqual([
      [
        ["20 ($1.5)", "amount_coinflip_20"],
        ["3.33 ($0.25)", "amount_coinflip_3.333333"],
      ],
      [
        ["6.67 ($0.5)", "amount_coinflip_6.666667"],
        ["13.33 ($1)", "amount_coinflip_13.333333"],
      ],
    ]);
  });

  test.each([
    ["two decimals", 2, ["0.12", "0.31"]],
    ["no decimal count", undefined, ["0.123456", "0.30864"]],
  ])("shows the stakes of a token with %s", (_name, decimals, firstRow) => {
    const keyboard = createAmountSelectionKeyboard("coinflip", undefined, undefined, 0.123456, {
      decimals,
    });

    expect(itemAt(labelsOf(keyboard), 0)).toEqual(firstRow);
  });

  test("packs the stake and the creator into each amount callback", () => {
    const keyboard = createAmountSelectionKeyboard("giveaway", undefined, "999", 20);
    const packed = (amount: string) =>
      encodeAmountSelectionPayload({ gameType: "giveaway", amount, creatorId: "999" });

    expect(packed("20")).toBeString();
    expect(callbacksOf(keyboard)).toEqual([
      ...[
        "20",
        "50",
        "100",
        "200",
        "400",
        "600",
        "1000",
        "1500",
        "2000",
        "3000",
        "4000",
        "5000",
      ].map(packed),
      "custom_amount_giveaway_999",
      "cancel_game_setup_999",
    ]);
  });

  test("uses the plain callback with the creator for a stake that cannot be packed", () => {
    const keyboard = createAmountSelectionKeyboard("coinflip", undefined, "999", 1e-7);

    expect(itemAt(callbacksOf(keyboard), 0)).toBe("amount_coinflip_1e-7_999");
    expect(itemAt(callbacksOf(keyboard), 1)).toBe(
      encodeAmountSelectionPayload({ gameType: "coinflip", amount: "0.000002", creatorId: "999" }),
    );
  });

  test("keeps a suggestion that is one millionth above the minimum", () => {
    const keyboard = createAmountSelectionKeyboard("coinflip", undefined, undefined, 0, {
      tokenPriceUSD: 250_000,
    });

    expect(callbacksOf(keyboard).slice(0, 3)).toEqual([
      "amount_coinflip_0",
      "amount_coinflip_0.000001",
      "amount_coinflip_0.000002",
    ]);
  });
});

describe("player selection keyboard", () => {
  test("packs the stake, the player count and the creator into each callback", () => {
    const keyboard = createPlayerSelectionKeyboard("coinflip", "25", "42");
    const packed = (players: number) =>
      encodePlayersSelectionPayload({
        gameType: "coinflip",
        amount: "25",
        players,
        creatorId: "42",
      });

    expect(packed(2)).toBeString();
    expect(rowsOf(keyboard)).toEqual([
      [2, 3, 4].map((count) => [`👥 ${count}`, packed(count)]),
      [5, 10, 15].map((count) => [`👥 ${count}`, packed(count)]),
      [20, 25, 50].map((count) => [`👥 ${count}`, packed(count)]),
      [
        [
          "📊 Custom Players",
          encodeCustomPlayersPayload({ gameType: "coinflip", amount: "25", creatorId: "42" }),
        ],
      ],
      [["← Back to Amount", "back_to_amounts_coinflip_42"]],
      [],
    ]);
  });

  test("uses the plain callbacks with the creator for a stake that cannot be packed", () => {
    const keyboard = createPlayerSelectionKeyboard("coinflip", "abc", "42");

    expect(callbacksOf(keyboard)).toEqual([
      ...[2, 3, 4, 5, 10, 15, 20, 25, 50].map((count) => `players_coinflip_abc_${count}_42`),
      "custom_players_coinflip_abc_42",
      "back_to_amounts_coinflip_42",
    ]);
  });
});

describe("game confirm keyboard", () => {
  const base = { gameType: "coinflip" as const, amount: "30", players: 20, creatorId: "42" };
  const timeout = (deltaMinutes: number) => encodeTimeoutChangePayload({ ...base, deltaMinutes });
  const minPlayers = (deltaPlayers: number) =>
    encodeMinPlayersChangePayload({ ...base, deltaPlayers });

  test("shows every control with its label and its change", () => {
    const keyboard = createGameConfirmKeyboard("coinflip", "30", "20", "42", {
      minPlayers: 8,
      timeoutSeconds: 25 * 60,
      isPrivate: false,
    });

    expect(timeout(-10)).toBeString();
    expect(minPlayers(-4)).toBeString();
    expect(rowsOf(keyboard)).toEqual([
      [
        [
          "✅ Create Game",
          encodeGameConfirmPayload({
            ...base,
            timeoutSeconds: 25 * 60,
            minPlayers: 8,
            isPrivate: false,
          }),
        ],
      ],
      [
        // Half of 25 minutes is as far from 10 minutes as from 15 minutes: the longer step wins.
        ["-50%", timeout(-10)],
        ["-25%", timeout(-5)],
        ["⏱️ 25m", "noop"],
        ["+50%", timeout(20)],
        ["+100%", timeout(20)],
      ],
      [
        ["1h", timeout(35)],
        ["6h", timeout(335)],
        ["12h", timeout(695)],
        ["24h", timeout(1415)],
      ],
      [["🌐 Public", encodeVisibilityPayload({ ...base, isPrivate: true })]],
      [
        ["-50%", minPlayers(-4)],
        ["-25%", minPlayers(-2)],
        ["Min 8", "noop"],
        ["+50%", minPlayers(4)],
        ["MAX", minPlayers(12)],
      ],
      [["← Back to Players", encodeAmountSelectionPayload(base)]],
      [],
    ]);
  });

  test("makes a control inert when it would change nothing", () => {
    const atFloor = rowsOf(createGameConfirmKeyboard("giveaway", "30", "0", "42"));
    const atMaximum = rowsOf(
      createGameConfirmKeyboard("coinflip", "30", "6", "42", { minPlayers: 6 }),
    );
    const callbacks = (rows: typeof atFloor, row: number) =>
      itemAt(rows, row).map(([, callback]) => callback);

    expect(itemAt(itemAt(atFloor, 2), 0)).toEqual(["1h", "noop"]);
    expect(callbacks(atFloor, 4)).toEqual(["noop", "noop", "noop", "noop", "noop"]);
    expect(itemAt(atFloor, 4).map(([label]) => label)).toEqual([
      "-50%",
      "-25%",
      "Min 1",
      "+50%",
      "MAX",
    ]);
    expect(callbacks(atMaximum, 4)).toEqual([
      encodeMinPlayersChangePayload({ ...base, players: 6, deltaPlayers: -3 }),
      encodeMinPlayersChangePayload({ ...base, players: 6, deltaPlayers: -2 }),
      "noop",
      "noop",
      "noop",
    ]);
  });

  test("shows inert controls and a plain back callback for a stake that cannot be packed", () => {
    const keyboard = createGameConfirmKeyboard("coinflip", "abc", "4", "42");

    expect(rowsOf(keyboard)).toEqual([
      [["✅ Create Game", "noop"]],
      [
        ["-50%", "noop"],
        ["-25%", "noop"],
        ["⏱️ 1h", "noop"],
        ["+50%", "noop"],
        ["+100%", "noop"],
      ],
      [
        ["1h", "noop"],
        ["6h", "noop"],
        ["12h", "noop"],
        ["24h", "noop"],
      ],
      [["🔒 Private", "noop"]],
      [
        ["-50%", "noop"],
        ["-25%", "noop"],
        ["Min 2", "noop"],
        ["+50%", "noop"],
        ["MAX", "noop"],
      ],
      [["← Back to Players", "amount_coinflip_abc_42"]],
      [],
    ]);
  });
});
