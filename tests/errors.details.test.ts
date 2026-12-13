import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Connection } from "#solana";
import { formatUserFriendlyError, truncateMessage } from "../src/utils/errors";
import { FeeBudgetManager } from "../src/utils/fee-budget";
import { usernameVerificationFailedMessage } from "../src/utils/user-mention";
import type { WalletManager } from "../src/utils/wallet";
import { fake } from "./helpers/fakes";

afterEach(() => {
  mock.restore();
});

describe("formatUserFriendlyError amounts", () => {
  test("shows the SOL that is missing between the balance and the need", async () => {
    const message = await formatUserFriendlyError(
      new Error("insufficient lamports 1000000000, need 3500000000"),
    );

    expect(message).toBe(
      "💰 Not enough SOL\nThis needs about 2.5 SOL more. Top up with /deposit and try again.",
    );
  });
});

describe("formatUserFriendlyError fee budget", () => {
  const rentError = new Error("insufficient funds for rent");
  const rentMessage = (minimum: string) =>
    "💰 Not enough SOL\n" +
    `Opening a token account needs a small deposit. Keep at least ${minimum} SOL in your wallet and try again.`;

  /** A connection whose fee budget has a game buffer of a little more than 2 SOL. */
  const connectionWithBudget = async (endpoint: string) => {
    const connection = fake<Connection>({ rpcEndpoint: endpoint });
    const budget = FeeBudgetManager.getInstance(connection, {
      gameBufferExtraLamports: 2_000_000_000,
    });
    const lamports = await budget.getGameSafetyBufferLamports();
    const minimum = String(Math.ceil(lamports / 1_000) / 1_000_000);
    return { connection, minimum };
  };

  test("uses the budget of the given connection", async () => {
    const { connection, minimum } = await connectionWithBudget("https://formatter-given.test");

    expect(minimum).toStartWith("2.");
    expect(await formatUserFriendlyError(rentError, undefined, connection)).toBe(
      rentMessage(minimum),
    );
  });

  test("uses the budget of the wallet connection when no connection is given", async () => {
    const { connection, minimum } = await connectionWithBudget("https://formatter-wallet.test");
    const wallet = fake<WalletManager>({ getConnection: () => connection });

    expect(await formatUserFriendlyError(rentError, wallet)).toBe(rentMessage(minimum));
  });

  test("uses the default budget, without a warning, when there is no connection", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const defaultMinimum = String(
      Math.ceil(FeeBudgetManager.getDefaultGameSafetyBufferLamports() / 1_000) / 1_000_000,
    );

    expect(await formatUserFriendlyError(rentError)).toBe(rentMessage(defaultMinimum));
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("formatUserFriendlyError cards", () => {
  const sol = (lamports: number) => String(Math.ceil(lamports / 1_000) / 1_000_000);
  const feeMinimum = sol(FeeBudgetManager.getDefaultSingleTransactionLamports());
  const gameMinimum = sol(FeeBudgetManager.getDefaultGameSafetyBufferLamports());

  const SOMETHING_WRONG =
    "❌ Something went wrong\nThat didn't go through. Try again in a moment, or ask an admin if it keeps happening.";
  const WSOL_CHANGED = "⚠️ WSOL balance changed\nOpen Unwrap again to review the new balance.";
  const DECIMALS_CHANGED = "⚠️ Token decimals changed\nOpen Withdraw again to review the token.";
  const RENT =
    "💰 Not enough SOL\n" +
    `Opening a token account needs a small deposit. Keep at least ${gameMinimum} SOL in your wallet and try again.`;
  const NO_TOKENS =
    "💰 Not enough tokens\nCheck your balance with /balance and top up before trying again.";
  const NO_FEES =
    "💰 Not enough SOL for fees\n" +
    `Keep at least ${feeMinimum} SOL in your wallet, or top up with /deposit.`;
  const SETUP =
    "🏗️ Account setup needed\n" +
    `Keep at least ${feeMinimum} SOL in your wallet to cover the setup fee.`;
  const REJECTED =
    "❌ Transaction failed\nThe network rejected it. Try again shortly, or ask an admin if it keeps happening.";
  const NO_ROUTE =
    "🛣️ No swap route\nThere's no way to trade this pair right now. Try a smaller amount, another pair, or later.\nKeep some SOL in your wallet for fees.";
  const UNREACHABLE =
    "🌐 Swaps temporarily unavailable\nWe can't reach the price service right now. Wait a moment and try again.";
  const NO_PRICE =
    "📋 No price available\nWe couldn't price this swap. Try again shortly or pick another pair.";
  const NOT_TRADABLE =
    "🚫 Token can't be swapped\nThis token isn't tradable yet. Try a more liquid pair like SOL or USDC.";
  const SAME_TOKEN =
    "🔄 Same token\nYou can't swap a token for itself. Pick a different token to receive.";
  const UNUSABLE_ROUTE =
    "🔗 No swap route\nThis trade needs a route we can't use here. Try a smaller amount or another pair.";

  test("the fee amounts in the cards are real amounts", () => {
    expect(Number(feeMinimum)).toBeGreaterThan(0);
    expect(Number(gameMinimum)).toBeGreaterThan(Number(feeMinimum));
  });

  test.each([
    ["WSOL balance changed since confirmation.", WSOL_CHANGED],
    ["WSOL balance changed since confirmation. More", SOMETHING_WRONG],
    ["Token decimals changed. Select the asset again.", DECIMALS_CHANGED],
    ["x Token decimals changed. Select the asset again.", SOMETHING_WRONG],
    [
      "Swaps under 1 USD are refused",
      "⚠️ Amount too small\nIncrease the swap amount and try again.",
    ],
    ["Insufficient funds for rent in the account", RENT],
    ["The account is not rent-exempt", RENT],
    ["Insufficient token balance", NO_TOKENS],
    ["Insufficient funds", NO_FEES],
    ["Not enough SOL to cover the transaction fee. Keep more.", NO_FEES],
    ["x Not enough SOL to cover the transaction fee.", SOMETHING_WRONG],
    ["No SOL available to withdraw.", NO_FEES],
    ["x No SOL available to withdraw.", SOMETHING_WRONG],
    [
      "Percentage results in zero amount",
      "⚠️ Amount too small\nThat percentage leaves nothing after fees. Pick a larger one or type a custom amount.",
    ],
    ["Account does not exist", SETUP],
    ["Could not find account", SETUP],
    [
      "Instruction does not support non-native tokens",
      "🪙 Couldn't convert SOL\nUnwrap any leftover WSOL from wallet ⚙️ Settings, then try again. Ask an admin if it keeps happening.",
    ],
    [
      "Failed to wrap SOL automatically",
      "🪙 Couldn't convert SOL\nTry again in a moment, or add more SOL if it keeps happening.",
    ],
    ["Simulation failed: no record of a prior credit", NO_TOKENS],
    ["Simulation failed: attempt to debit an account", NO_TOKENS],
    ["Simulation failed", REJECTED],
    ["Custom program error: 0x1", REJECTED],
    ["No route found", NO_ROUTE],
    ["There are no routes", NO_ROUTE],
    ["Failed to get quotes", NO_ROUTE],
    [
      "Slippage tolerance exceeded",
      "📊 Price moved\nThe price changed too much while swapping. Try a smaller amount or a slightly higher tolerance.",
    ],
    [
      "Price impact too high",
      "💹 Price impact too high\nThis swap would move the price too much. Try a smaller amount or split it into several trades.",
    ],
    ["Unable to connect", UNREACHABLE],
    ["ConnectionRefused", UNREACHABLE],
    ["Network request failed", UNREACHABLE],
    ["fetch failed", UNREACHABLE],
    ["Quote failed", NO_PRICE],
    ["Failed to get swap quote", NO_PRICE],
    ["TOKEN_NOT_TRADABLE", NOT_TRADABLE],
    ["The token is not tradable", NOT_TRADABLE],
    ["CIRCULAR_ARBITRAGE_IS_DISABLED", SAME_TOKEN],
    ["Input and output mints are not allowed to be equal", SAME_TOKEN],
    ["Missing address table account", UNUSABLE_ROUTE],
    ["Bad lookup table", UNUSABLE_ROUTE],
    ["AddressTableLookup failed", UNUSABLE_ROUTE],
    ["Something else", SOMETHING_WRONG],
  ])("shows the card for %p", async (text, card) => {
    expect(await formatUserFriendlyError(new Error(text))).toBe(card);
  });

  test("reads a thrown text", async () => {
    expect(await formatUserFriendlyError("Simulation failed")).toBe(REJECTED);
  });

  test("does not read the message of a value that is not an error", async () => {
    expect(await formatUserFriendlyError({ message: "Simulation failed" })).toBe(SOMETHING_WRONG);
  });

  test("reads the printed form of an error whose message is not text", async () => {
    const error = Object.assign(new Error("ignored"), { message: 42, name: "Simulation failed" });

    expect(await formatUserFriendlyError(error)).toBe(REJECTED);
  });
});

describe("truncateMessage with a prefix and no sentence end", () => {
  test("cuts the message at the limit", () => {
    const message = "Error: abcdefghijklmnopqrstuvwxyz";

    expect(truncateMessage(message, { maxLength: 20, preserveSentences: true })).toBe(
      "Error: abcdefghij...",
    );
  });
});

describe("usernameVerificationFailedMessage", () => {
  test("names the username as safe HTML and tells the user what to do", () => {
    expect(usernameVerificationFailedMessage("@a<b")).toBe(
      "I couldn't verify <code>@a&lt;b</code>. Reply to their message or pick them from Telegram's mention list.",
    );
  });
});
