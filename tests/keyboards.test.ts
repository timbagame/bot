import { expect, test, describe, spyOn } from "bun:test";
import {
  createWalletKeyboard,
  createWalletSettingsKeyboard,
  createBackToSettingsKeyboard,
  createPositionsKeyboard,
  createConfirmWrapKeyboard,
  createConfirmUnwrapKeyboard,
  createTradeConfirmKeyboard,
  createAmountMenuKeyboard,
  createAmountSelectionKeyboard,
  createPlayerSelectionKeyboard,
  createGameConfirmKeyboard,
  getFeeWarningMessage,
  getSuggestedStakeAmounts,
} from "../src/utils/keyboards";
import {
  decodeGameConfirmPayload,
  decodeAmountSelectionPayload,
  decodeMinPlayersChangePayload,
  decodePlayersSelectionPayload,
  decodeTimeoutChangePayload,
  decodeVisibilityPayload,
} from "../src/utils/callback-data";

// Helper to extract callback_data strings from InlineKeyboard
function extractCallbacks(kb: any): string[] {
  const grid = (kb && (kb.inline_keyboard || kb.keyboard)) as any[] | undefined;
  if (Array.isArray(grid)) {
    return grid
      .flat()
      .map((b: any) => b?.callback_data)
      .filter(Boolean);
  }
  // Fallback for grammy's internal representation
  const rows = (kb as any).rows as any[] | undefined;
  if (Array.isArray(rows)) {
    return rows
      .flat()
      .map((b: any) => b?.callback_data)
      .filter(Boolean);
  }
  try {
    const j = JSON.parse(JSON.stringify(kb));
    const arr = (j && (j.inline_keyboard || j.keyboard)) as any[] | undefined;
    if (Array.isArray(arr)) {
      return arr
        .flat()
        .map((b: any) => b?.callback_data)
        .filter(Boolean);
    }
  } catch {}
  return [];
}

function extractTexts(kb: any): string[] {
  const grid = (kb && (kb.inline_keyboard || kb.keyboard)) as any[] | undefined;
  if (Array.isArray(grid)) {
    return grid
      .flat()
      .map((b: any) => b?.text)
      .filter(Boolean);
  }
  const rows = (kb as any).rows as any[] | undefined;
  if (Array.isArray(rows)) {
    return rows
      .flat()
      .map((b: any) => b?.text)
      .filter(Boolean);
  }
  try {
    const j = JSON.parse(JSON.stringify(kb));
    const arr = (j && (j.inline_keyboard || j.keyboard)) as any[] | undefined;
    if (Array.isArray(arr)) {
      return arr
        .flat()
        .map((b: any) => b?.text)
        .filter(Boolean);
    }
  } catch {}
  return [];
}

describe("keyboards: main and wallet", () => {
  test("wallet keyboard contains swap/withdraw/refresh and settings", () => {
    const kb = createWalletKeyboard();
    const callbacks = extractCallbacks(kb);
    const texts = extractTexts(kb);
    expect(callbacks).toContain("cmd_swap");
    expect(callbacks).toContain("cmd_withdraw");
    expect(callbacks).toContain("wallet_positions");
    expect(callbacks).toContain("wallet_refresh");
    expect(callbacks).toContain("wallet_settings");
    expect(kb.inline_keyboard).toHaveLength(3);
    expect(kb.inline_keyboard[2]).toHaveLength(2);
    expect(texts).toContain("📊 Positions");
    expect(texts).toContain("⚙️ Settings");
  });

  test("wallet settings keyboard includes wrap, unwrap, private key, and back", () => {
    const kb = createWalletSettingsKeyboard();
    const callbacks = extractCallbacks(kb);
    const texts = extractTexts(kb);

    expect(callbacks).toContain("cmd_wrap");
    expect(callbacks).toContain("cmd_unwrap");
    expect(callbacks).toContain("cmd_privatekey");
    expect(callbacks).toContain("main_wallet");

    expect(texts).toContain("🔧 Wrap SOL");
    expect(texts).toContain("🧼 Unwrap WSOL");
    expect(texts).toContain("🔐 Private Key");
    expect(texts).toContain("← Back to Wallet");
  });
});

test("positions keyboard pages tokens without a DexScreener button", () => {
  const onePage = createPositionsKeyboard({ page: 0, pageCount: 1 });
  expect(onePage.inline_keyboard[0]).toEqual([
    expect.objectContaining({ callback_data: "cmd_swap" }),
    expect.objectContaining({ callback_data: "wallet_pos_r_0" }),
  ]);
  expect(extractCallbacks(onePage)).not.toContain("wallet_pos_1");
  expect(extractCallbacks(onePage)).toContain("wallet_pos_r_0");
  expect(extractTexts(onePage)).toContain("🔁 Refresh");

  const kb = createPositionsKeyboard({
    page: 0,
    pageCount: 2,
  });
  const callbacks = extractCallbacks(kb);
  const texts = extractTexts(kb);

  expect(callbacks).toContain("wallet_pos_1");
  expect(callbacks).not.toContain("wallet_pos_0");
  expect(callbacks).toContain("wallet_pos_r_0");
  expect(callbacks).toContain("cmd_swap");
  expect(callbacks).toContain("main_wallet");
  expect(texts).not.toContain("DexScreener");
});

test("wallet keyboard adds page arrows only when more than one page exists", () => {
  const rowsOf = (kb: any) =>
    kb.inline_keyboard.map((row: any[]) => row.map((b) => b.callback_data));

  expect(rowsOf(createWalletKeyboard({ page: 0, pageCount: 1 }))).toEqual(
    rowsOf(createWalletKeyboard()),
  );

  const first = rowsOf(createWalletKeyboard({ page: 0, pageCount: 3 }));
  expect(first.at(-1)).toEqual(["wallet_page_1"]);

  const middle = rowsOf(createWalletKeyboard({ page: 1, pageCount: 3 }));
  expect(middle.at(-1)).toEqual(["wallet_page_0", "wallet_page_2"]);

  const last = rowsOf(createWalletKeyboard({ page: 2, pageCount: 3 }));
  expect(last.at(-1)).toEqual(["wallet_page_1"]);
});

test.each([
  [0, [{ text: "→", callback_data: "wallet_pos_1" }]],
  [
    1,
    [
      { text: "←", callback_data: "wallet_pos_0" },
      { text: "→", callback_data: "wallet_pos_2" },
    ],
  ],
  [2, [{ text: "←", callback_data: "wallet_pos_1" }]],
])("positions page %i keeps navigation and actions on separate rows", (page, navigation) => {
  const keyboard = createPositionsKeyboard({ page, pageCount: 3 });
  expect(keyboard.inline_keyboard[0]).toEqual(navigation);
  expect(keyboard.inline_keyboard[1]).toEqual([
    expect.objectContaining({ callback_data: "cmd_swap" }),
    expect.objectContaining({ callback_data: `wallet_pos_r_${page}` }),
  ]);
  expect(keyboard.inline_keyboard[2]).toEqual([
    expect.objectContaining({ callback_data: "main_wallet" }),
  ]);
});

test("wallet actions do not offer Solana callbacks on the EVM wallet", () => {
  const keyboard = createWalletKeyboard(undefined, {
    swap: "",
    positions: "",
    withdraw: "evm_wallet_withdraw",
    refresh: "evm_wallet_refresh",
    settings: "game_network",
  });
  expect(keyboard.inline_keyboard).toEqual([
    [expect.objectContaining({ callback_data: "evm_wallet_withdraw" })],
    [expect.objectContaining({ callback_data: "evm_wallet_refresh" })],
    [expect.objectContaining({ callback_data: "game_network" })],
  ]);
});

test("back to settings keyboard returns wallet_settings callback", () => {
  const kb = createBackToSettingsKeyboard();
  const callbacks = extractCallbacks(kb);
  const texts = extractTexts(kb);

  expect(callbacks).toContain("wallet_settings");
  expect(texts).toContain("← Back to Settings");
});

describe("keyboards: misc menus", () => {
  test("confirm wrap keyboard uses the approval callback and cancel", () => {
    const kb = createConfirmWrapKeyboard("confirm_wrap_fixture");
    const callbacks = extractCallbacks(kb);
    expect(callbacks).toContain("confirm_wrap_fixture");
    expect(callbacks).toContain("cmd_wrap");
  });

  test("confirm unwrap keyboard shows actionable button when balance exists", () => {
    const kb = createConfirmUnwrapKeyboard("confirm_unwrap_fixture");
    const callbacks = extractCallbacks(kb);
    const texts = extractTexts(kb);

    expect(callbacks).toContain("confirm_unwrap_fixture");
    expect(callbacks).not.toContain("noop");
    expect(texts).toContain("✅ Unwrap All WSOL");
  });

  test("confirm unwrap keyboard disables action when no balance", () => {
    const kb = createConfirmUnwrapKeyboard();
    const callbacks = extractCallbacks(kb);
    const texts = extractTexts(kb);

    expect(callbacks).not.toContain("confirm_unwrap_fixture");
    expect(callbacks).toContain("noop");
    expect(texts).toContain("❌ No WSOL to unwrap");
  });

  test("trade confirm keyboard renders custom confirm/cancel buttons", () => {
    const kb = createTradeConfirmKeyboard({
      confirmLabel: "✅ Confirm",
      confirmCallback: "confirm_test",
      cancelLabel: "❌ Back",
      cancelCallback: "cmd_back",
    });
    const callbacks = extractCallbacks(kb);
    const texts = extractTexts(kb);
    expect(callbacks).toContain("confirm_test");
    expect(callbacks).toContain("cmd_back");
    expect(texts).toContain("✅ Confirm");
    expect(texts).toContain("❌ Back");
  });
});

describe("keyboards: amount selection", () => {
  const expectedDefaultCallbacks = [
    "amount_coinflip_20",
    "amount_coinflip_50",
    "amount_coinflip_100",
    "amount_coinflip_200",
    "amount_coinflip_400",
    "amount_coinflip_600",
    "amount_coinflip_1000",
    "amount_coinflip_1500",
    "amount_coinflip_2000",
    "amount_coinflip_3000",
    "amount_coinflip_4000",
    "amount_coinflip_5000",
  ];

  const usdTargets = [0.25, 0.5, 1, 2, 3, 5, 7.5, 10, 15, 20, 25] as const;

  test("defaults to fixed contract minimum multiples when no balance", () => {
    const kb = createAmountSelectionKeyboard("coinflip");
    const callbacks = extractCallbacks(kb).filter((s) => s.startsWith("amount_coinflip_"));
    expect(callbacks).toEqual(expectedDefaultCallbacks);
  });

  test("small balance still surfaces fixed contract minimum multiples", () => {
    const kb = createAmountSelectionKeyboard("coinflip", 3);
    const callbacks = extractCallbacks(kb).filter((s) => s.startsWith("amount_coinflip_"));
    expect(callbacks).toEqual(expectedDefaultCallbacks);
  });

  test("sub-unit balances still show contract minimum first and keep ordering", () => {
    const kb = createAmountSelectionKeyboard("coinflip", 1.2);
    const callbacks = extractCallbacks(kb).filter((s) => s.startsWith("amount_coinflip_"));
    expect(callbacks).toEqual(expectedDefaultCallbacks);
  });

  test("balance under 50 still starts from contract minimum", () => {
    const kb = createAmountSelectionKeyboard("coinflip", 40);
    const callbacks = extractCallbacks(kb).filter((s) => s.startsWith("amount_coinflip_"));
    expect(callbacks[0]).toBe("amount_coinflip_20");
    expect(callbacks).toEqual(expectedDefaultCallbacks);
  });

  test("amount buttons render two per row", () => {
    const kb = createAmountSelectionKeyboard("coinflip", 200);
    const rows = (kb && (kb as any).inline_keyboard) || (kb && (kb as any).rows) || [];
    const amountRows = rows.filter((row: any[]) =>
      row.some((btn: any) => btn?.callback_data?.startsWith("amount_coinflip_")),
    );
    const flattened = amountRows
      .flat()
      .filter((btn: any) => btn?.callback_data?.startsWith("amount_coinflip_"));
    expect(flattened.map((btn: any) => btn.callback_data)).toEqual(expectedDefaultCallbacks);
    expect(amountRows.every((row: any[]) => row.length === 2)).toBe(true);
  });

  test("creatorId is appended to callbacks when provided", () => {
    const kb = createAmountSelectionKeyboard("giveaway", 60, "999");
    const callbacks = extractCallbacks(kb).filter((s) => s.startsWith("ga|"));
    expect(callbacks.length).toBeGreaterThan(0);
    const decoded = callbacks.map((cb) => decodeAmountSelectionPayload(cb)).filter(Boolean);
    expect(decoded.every((d) => d?.creatorId === "999")).toBe(true);
    expect(callbacks.every((cb) => Buffer.byteLength(cb, "utf-8") <= 64)).toBe(true);
  });

  test("amount buttons omit token ticker and show USD when price is known", () => {
    const kb = createAmountSelectionKeyboard("coinflip", undefined, undefined, 20, {
      decimals: 2,
      tokenPriceUSD: 0.01,
    });
    const texts = extractTexts(kb).filter((text) => /^\d/.test(text));
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.every((text) => !text.includes("TIMBA"))).toBe(true);
    expect(texts.every((text) => !text.includes("~"))).toBe(true);
    expect(texts.every((text) => /\(\$[0-9,]+(?:\.\d+)?\)/.test(text))).toBe(true);
  });

  test("amount callbacks stay within Telegram limits for large inputs", () => {
    const kb = createAmountSelectionKeyboard(
      "coinflip",
      10_000_000_000_000,
      "123456789012345678901234567890",
      20,
    );
    const callbacks = extractCallbacks(kb);
    expect(callbacks.length).toBeGreaterThan(0);
    expect(callbacks.every((cb) => Buffer.byteLength(cb, "utf-8") <= 64)).toBe(true);
  });

  test("amount callbacks follow USD tiers when token price is known", () => {
    const tokenPriceUSD = 0.01;
    const kb = createAmountSelectionKeyboard("coinflip", 5000, undefined, 20, {
      decimals: 2,
      tokenPriceUSD,
    });

    const callbacks = extractCallbacks(kb).filter((s) => s.startsWith("amount_coinflip_"));

    const expected = [
      "amount_coinflip_20",
      ...usdTargets.map((usd) => `amount_coinflip_${Number((usd / tokenPriceUSD).toFixed(6))}`),
    ];

    expect(callbacks).toEqual(expected);
  });

  test.each([undefined, 0, -0, -0.01, NaN, Infinity])(
    "uses the exact token minimum and multipliers when the USD price is %p",
    (tokenPriceUSD) => {
      const keyboard = createAmountSelectionKeyboard("coinflip", undefined, undefined, 20, {
        tokenPriceUSD,
      });
      expect(
        extractCallbacks(keyboard).filter((value) => value.startsWith("amount_coinflip_")),
      ).toEqual(expectedDefaultCallbacks);
      expect(extractTexts(keyboard).filter((value) => value.includes("$"))).toEqual([]);
    },
  );

  test("offers only the minimum when rounding USD tiers overflows", () => {
    const tokenPriceUSD = 1e-308;
    expect(getSuggestedStakeAmounts(20, undefined, tokenPriceUSD)).toEqual([{ amount: 20 }]);
    const keyboard = createAmountSelectionKeyboard("coinflip", undefined, undefined, 20, {
      tokenPriceUSD,
    });
    expect(extractCallbacks(keyboard)).toEqual([
      "amount_coinflip_20",
      "custom_amount_coinflip",
      "cancel_game_setup",
    ]);
  });

  test("keeps two stake tiers exactly one millionth apart", () => {
    expect(getSuggestedStakeAmounts(0, undefined, 250_000)).toEqual([
      { amount: 0.000001, usdTarget: 0.25 },
      { amount: 0.000002, usdTarget: 0.5 },
      { amount: 0.000004, usdTarget: 1 },
      { amount: 0.000008, usdTarget: 2 },
      { amount: 0.000012, usdTarget: 3 },
      { amount: 0.00002, usdTarget: 5 },
      { amount: 0.00003, usdTarget: 7.5 },
      { amount: 0.00004, usdTarget: 10 },
      { amount: 0.00006, usdTarget: 15 },
      { amount: 0.00008, usdTarget: 20 },
      { amount: 0.0001, usdTarget: 25 },
    ]);
  });

  test("drops zero tiers and keeps the first USD label when two tiers round to one amount", () => {
    const suggestions = getSuggestedStakeAmounts(20, undefined, 1_000_000);
    expect(suggestions.slice(0, 3)).toEqual([
      { amount: 0.000001, usdTarget: 0.5 },
      { amount: 0.000002, usdTarget: 2 },
      { amount: 0.000003, usdTarget: 3 },
    ]);
    expect(suggestions.find((s) => s.usdTarget === 0.25 || s.usdTarget === 1)).toBeUndefined();
  });

  test.each([
    ["zero", 0, 0],
    ["negative", -5, 0],
    ["below half a unit", 0.0000000001, 0.0000000001],
    ["invalid", Number.NaN, Number.NaN],
    ["infinite", Infinity, Infinity],
  ] as const)(
    "keeps the existing suggestion fallback when the minimum is %s",
    (_case, min, amount) => {
      expect(getSuggestedStakeAmounts(min)).toEqual([{ amount }]);
    },
  );

  test.each([2, 3, 4])("lays out %i exact stakes without an extra row before custom", (count) => {
    const amounts = Array.from({ length: count }, (_, index) => ({
      text: `Stake ${index + 1}`,
      callback: `stake-${index + 1}`,
    }));
    const controls = createAmountMenuKeyboard(amounts, "custom", "cancel").inline_keyboard;
    const expected = [
      [
        { text: "Stake 1", callback_data: "stake-1" },
        { text: "Stake 2", callback_data: "stake-2" },
      ],
    ];
    if (count === 3) expected.push([{ text: "Stake 3", callback_data: "stake-3" }]);
    if (count === 4)
      expected.push([
        { text: "Stake 3", callback_data: "stake-3" },
        { text: "Stake 4", callback_data: "stake-4" },
      ]);
    expect(controls).toEqual([
      ...expected,
      [{ text: "✏️ Custom Amount", callback_data: "custom" }],
      [{ text: "❌ Cancel", callback_data: "cancel" }],
      [],
    ]);
  });

  test("minimum bet button renders USD equivalent when price is provided", () => {
    const kb = createAmountSelectionKeyboard("coinflip", undefined, undefined, 20, {
      decimals: 2,
      tokenPriceUSD: 0.05,
    });

    const texts = extractTexts(kb);
    const minButton = texts.find((text) => text.startsWith("20"));

    expect(minButton).toBeDefined();
    expect(minButton).toContain("$1");
    expect(minButton).not.toContain("$1.0");
  });

  test("fee warning message shows for low balance", () => {
    const msg = getFeeWarningMessage("coinflip", 5, 20);
    expect(msg).toContain("Low Balance Warning");
    expect(msg).toContain("Contract minimum: 20 TIMBA");
  });

  test("fee warning message can omit personal balance details", () => {
    const msg = getFeeWarningMessage("coinflip", 5, 20, undefined, {
      includeBalanceInfo: false,
    });
    expect(msg).toContain("Low Balance Warning");
    expect(msg).toContain("Contract minimum: 20 TIMBA");
    expect(msg).not.toContain("Your balance");
  });
});

describe("keyboards: player selection and confirm", () => {
  test("player selection includes correct callbacks for coinflip", () => {
    const kb = createPlayerSelectionKeyboard("coinflip", "25");
    const callbacks = extractCallbacks(kb).filter((s) => s?.startsWith("players_coinflip_25_"));
    expect(callbacks).toContain("players_coinflip_25_2");
    expect(callbacks).toContain("players_coinflip_25_3");
    expect(callbacks).toContain("players_coinflip_25_4");
    expect(callbacks).toContain("players_coinflip_25_5");
    expect(callbacks).toContain("players_coinflip_25_10");
    expect(callbacks).toContain("players_coinflip_25_20");
    expect(callbacks.every((cb) => Buffer.byteLength(cb, "utf-8") <= 64)).toBe(true);
    // Also includes custom and back-to-amount
    const all = extractCallbacks(kb);
    expect(all).toContain("custom_players_coinflip_25");
    expect(all).toContain("back_to_amounts_coinflip");
  });

  test("player selection for giveaway uses specific player options", () => {
    const kb = createPlayerSelectionKeyboard("giveaway", "10", "42");
    const callbacks = extractCallbacks(kb).filter((s) => s?.startsWith("gp|"));
    const decoded = callbacks.map((cb) => decodePlayersSelectionPayload(cb)).filter(Boolean);
    const playerCounts = decoded.map((d) => d?.players);
    expect(playerCounts).toEqual(expect.arrayContaining([1, 2, 3, 5, 10, 20]));
    expect(callbacks.every((cb) => Buffer.byteLength(cb, "utf-8") <= 64)).toBe(true);
  });

  test("confirm keyboard includes confirm and back with creatorId", () => {
    const kb = createGameConfirmKeyboard("coinflip", "30", "4", "abc");
    const callbacks = extractCallbacks(kb);
    const texts = extractTexts(kb);
    const confirm = callbacks.find((s) => s.startsWith("cg|"))!;
    const decodedConfirm = decodeGameConfirmPayload(confirm);
    expect(decodedConfirm).toMatchObject({
      gameType: "coinflip",
      amount: "30",
      players: 4,
      minPlayers: 2,
      isPrivate: true,
      creatorId: "abc",
    });
    expect(Buffer.byteLength(confirm, "utf-8")).toBeLessThanOrEqual(64);
    const backToAmount =
      callbacks.find((s) => s.startsWith("ga|")) ??
      callbacks.find((s) => s.startsWith("amount_coinflip_"));
    const decodedAmountPayload = backToAmount ? decodeAmountSelectionPayload(backToAmount) : null;
    expect(decodedAmountPayload?.gameType).toBe("coinflip");
    expect(decodedAmountPayload?.amount).toBe("30");
    expect(decodedAmountPayload?.creatorId).toBe("abc");
    const timeoutDeltas = callbacks
      .filter((s) => s.startsWith("ct|"))
      .map((s) => decodeTimeoutChangePayload(s)?.deltaMinutes);
    expect(timeoutDeltas).toEqual(expect.arrayContaining([-30, -15, 30, 60]));
    const visibility = callbacks.find((s) => s.startsWith("cv|"))!;
    const decodedVisibility = decodeVisibilityPayload(visibility);
    expect(decodedVisibility?.isPrivate).toBe(false);
    const minPlayersDeltas = callbacks
      .filter((s) => s.startsWith("cm|"))
      .map((s) => decodeMinPlayersChangePayload(s)?.deltaPlayers);
    expect(minPlayersDeltas).toEqual(expect.arrayContaining([1, 2]));
    expect(texts).toContain("Min 2");
    expect(texts).toContain("MAX");
  });

  test.each([
    [5, [null, null, null, 5, 5], [55, 355, 715, 1435]],
    [10, [-5, null, null, 5, 10], [50, 350, 710, 1430]],
    [15, [-5, -5, null, 5, 15], [45, 345, 705, 1425]],
    [60, [-30, -15, null, 30, 60], [null, 300, 660, 1380]],
    [1080, [-600, -360, null, 360, 360], [-1020, -720, -360, 360]],
    [1440, [-720, -360, null, null, null], [-1380, -1080, -720, null]],
  ] as const)("encodes the timeout controls at %i minutes", (minutes, multipliers, presets) => {
    const keyboard = createGameConfirmKeyboard("coinflip", "30", "6", "318", {
      timeoutSeconds: minutes * 60,
    });
    const [confirm, multiplierRow, presetRow] = keyboard.inline_keyboard;
    expect(confirm).toHaveLength(1);
    expect(multiplierRow).toHaveLength(multipliers.length);
    expect(presetRow).toHaveLength(presets.length);

    const create = confirm?.[0];
    if (!create || !("callback_data" in create)) throw new Error("Missing game confirmation");
    expect(decodeGameConfirmPayload(create.callback_data)).toMatchObject({
      timeoutSeconds: minutes * 60,
      creatorId: "318",
    });

    for (const [row, deltas] of [
      [multiplierRow, multipliers],
      [presetRow, presets],
    ] as const) {
      for (const [index, deltaMinutes] of deltas.entries()) {
        const button = row?.[index];
        if (!button || !("callback_data" in button)) throw new Error("Missing timeout control");
        if (deltaMinutes === null) expect(button.callback_data).toBe("noop");
        else {
          expect(decodeTimeoutChangePayload(button.callback_data)).toEqual({
            gameType: "coinflip",
            amount: "30",
            players: 6,
            deltaMinutes,
            creatorId: "318",
          });
        }
      }
    }
  });
});

describe("keyboards: callback overflow protection", () => {
  const overflowCreator = "creator-".repeat(10);
  const expectOverflowKeyboard = (kb: any) => {
    expect(kb.inline_keyboard.filter((row: unknown[]) => row.length > 0)).toEqual([
      [{ text: "⚠️ Unable to render options", callback_data: "noop" }],
    ]);
  };

  test("amount selection refuses to render callbacks beyond Telegram's limit", () => {
    expectOverflowKeyboard(createAmountSelectionKeyboard("coinflip", 100, overflowCreator, 20));
  });

  test("player selection refuses to render callbacks beyond Telegram's limit", () => {
    expectOverflowKeyboard(createPlayerSelectionKeyboard("giveaway", "30", overflowCreator));
  });

  test("confirm keyboard logs and refuses oversized callbacks", () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expectOverflowKeyboard(createGameConfirmKeyboard("coinflip", "30", "4", overflowCreator));
      expect(warnSpy).toHaveBeenCalledWith(
        "Refusing to render confirm keyboard due to callback overflow",
        `amount_coinflip_30_${overflowCreator}`,
        null,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});

test("Lightning wallet actions fit in three rows", () => {
  const previous = process.env["FIXEDFLOAT_ENABLED"];
  process.env["FIXEDFLOAT_ENABLED"] = "true";
  try {
    expect(
      createWalletKeyboard().inline_keyboard.map((row) => row.map((button) => button.text)),
    ).toEqual([
      ["💰 Deposit", "💸 Withdraw"],
      ["🔄 Swap", "📊 Positions"],
      ["🔁 Refresh", "⚙️ Settings"],
    ]);
  } finally {
    if (previous === undefined) delete process.env["FIXEDFLOAT_ENABLED"];
    else process.env["FIXEDFLOAT_ENABLED"] = previous;
  }
});
