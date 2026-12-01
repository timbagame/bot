import { expect, test, describe, spyOn } from "bun:test";
import { TransactionOutcomeUnknownError } from "../src/utils/errors/transaction-outcome";
import {
  buildFriendlyShortfallMessage,
  parseTransactionError,
  truncateMessage,
} from "../src/utils/errors";

test("truncateMessage returns original message when under limit", () => {
  const message = "short error";
  expect(truncateMessage(message, { maxLength: 20 })).toBe(message);
});

test("truncateMessage truncates long message and appends ellipsis", () => {
  const longMessage = "a".repeat(50);
  expect(truncateMessage(longMessage, { maxLength: 10 })).toBe("a".repeat(7) + "...");
});

test.each(["❌", "⚠️", "Error:", "Failed:", "Invalid:"])(
  "keeps the complete first sentence for the %s prefix",
  (prefix) => {
    const sentence = `${prefix} Stop.`;
    expect(
      truncateMessage(`${sentence} Use another token in this wallet.`, {
        maxLength: 21,
        preserveSentences: true,
      }),
    ).toBe(sentence);
  },
);

test("only prefers sentence and word breaks when enabled and before their cutoffs", () => {
  expect(truncateMessage("12345678901234567890", { maxLength: 20 })).toBe("12345678901234567890");
  expect(truncateMessage("Error: Stop. More troublesome detail", { maxLength: 20 })).toBe(
    "Error: Stop. More...",
  );
  expect(
    truncateMessage("Error: 1234567890. More detail", { maxLength: 20, preserveSentences: true }),
  ).toBe("Error: 1234567890...");
  expect(
    truncateMessage("Start. Text has no recognized prefix", {
      maxLength: 20,
      preserveSentences: true,
    }),
  ).toBe("Start. Text has n...");
  expect(
    truncateMessage("12345678901234 xyz additional details", { maxLength: 20, wordBoundary: true }),
  ).toBe("12345678901234 xy...");
  expect(
    truncateMessage("123456789012345 xyz additional details", {
      maxLength: 20,
      wordBoundary: true,
    }),
  ).toBe("123456789012345...");
  expect(truncateMessage("123456789012345 xyz additional details", { maxLength: 20 })).toBe(
    "123456789012345 x...",
  );
});

test.each([
  [
    "insufficient lamports 42, need 3043",
    "💰 Not enough SOL\nThis needs about 0.000004 SOL more. Top up with /deposit and try again.",
  ],
  [
    "insufficient funds for rent",
    "💰 Not enough SOL\nOpening a token account needs a small deposit. Keep at least 0.000405 SOL in your wallet and try again.",
  ],
  [
    "insufficient for fees",
    "💰 Not enough SOL for fees\nKeep at least 0.00004 SOL in your wallet, or top up with /deposit.",
  ],
  [
    "account does not exist",
    "🏗️ Account setup needed\nKeep at least 0.00004 SOL in your wallet to cover the setup fee.",
  ],
  [
    "failed to wrap sol automatically",
    "🪙 Couldn't convert SOL\nTry again in a moment, or add more SOL if it keeps happening.",
  ],
  [
    "custom program error",
    "❌ Transaction failed\nThe network rejected it. Try again shortly, or ask an admin if it keeps happening.",
  ],
  [
    "simulation failed",
    "❌ Transaction failed\nThe network rejected it. Try again shortly, or ask an admin if it keeps happening.",
  ],
  [
    "no route found",
    "🛣️ No swap route\nThere's no way to trade this pair right now. Try a smaller amount, another pair, or later.\nKeep some SOL in your wallet for fees.",
  ],
  [
    "slippage",
    "📊 Price moved\nThe price changed too much while swapping. Try a smaller amount or a slightly higher tolerance.",
  ],
  [
    "price impact",
    "💹 Price impact too high\nThis swap would move the price too much. Try a smaller amount or split it into several trades.",
  ],
  [
    "quote failed",
    "📋 No price available\nWe couldn't price this swap. Try again shortly or pick another pair.",
  ],
  [
    "circular_arbitrage_is_disabled",
    "🔄 Same token\nYou can't swap a token for itself. Pick a different token to receive.",
  ],
  ...["address table account", "lookup table", "addresstablelookup"].map((input) => [
    input,
    "🔗 No swap route\nThis trade needs a route we can't use here. Try a smaller amount or another pair.",
  ]),
  [
    "transaction confirmation timeout",
    "⏳ Still confirming\nThe network is slow, so this may still go through.\nCheck it on Solscan before you retry.",
  ],
  [
    "transaction expired before confirmation",
    "⛔ Transaction dropped\nThe network dropped it before it was confirmed.\nTry again to send a fresh transaction.",
  ],
])("gives actionable wording for %s", async (input, expected) => {
  expect(await parseTransactionError(input)).toBe(expected);
});

// Review of PR #465: a send whose result was unknown said "That didn't go through", but it may
// still land, and the rebroadcast error has no signature in its text.
test.each([
  "Transaction submission outcome is unknown for SIG-SLOW",
  "Game rebroadcast outcome is unknown",
])("an unknown outcome (%s) may still go through", async (message) => {
  expect(await parseTransactionError(new TransactionOutcomeUnknownError("SIG-SLOW", message))).toBe(
    "⏳ Still confirming\nThe network is slow, so this may still go through.\n" +
      "Signature: SIG-SLOW\nCheck it on Solscan before you retry.",
  );
});

test("parseTransactionError formats insufficient lamports message", async () => {
  const error = new Error("insufficient lamports 100, need 200");
  const message = await parseTransactionError(error);
  expect(message).toContain("This needs about 0.000001 SOL more");
  expect(message).toContain("Top up with /deposit and try again");
  expect(message).not.toContain("SOL more SOL");
});

test("parseTransactionError handles transaction timeout with signature", async () => {
  const signature = "A".repeat(88);
  const error = new Error(`Transaction confirmation timeout. signature ${signature}`);
  const message = await parseTransactionError(error);
  expect(message).toContain(`Signature: ${signature}`);
  expect(message).toContain("Solscan");
});

test("parseTransactionError handles transaction timeout without signature", async () => {
  const error = new Error("transaction was not confirmed");
  const message = await parseTransactionError(error);
  expect(message).not.toContain("/checktx");
});

test("parseTransactionError reads an Error's message, not its name", async () => {
  const error = new Error("quote request rejected");
  error.name = "SlippageGuardError";
  const message = await parseTransactionError(error);
  expect(message).toContain("Something went wrong");
  expect(message).not.toContain("slippage");
});

test("parseTransactionError handles Jupiter no route errors", async () => {
  const error = new Error("Jupiter error: no route found");
  const message = await parseTransactionError(error);
  expect(message).toContain("No swap route");
});

test("parseTransactionError handles Jupiter failed quote errors", async () => {
  const error = new Error(
    'Jupiter order failed: 400 Bad Request - {"requestId":"req","error":"Failed to get quotes"}',
  );
  const message = await parseTransactionError(error);
  expect(message).toContain("No swap route");
  expect(message).toContain("Keep some SOL");
});

test("parseTransactionError handles address lookup table errors", async () => {
  const error = new Error("Jupiter: address table account not found in AddressTableLookup");
  const message = await parseTransactionError(error);
  expect(message).toContain("No swap route");
});

test("parseTransactionError handles slippage errors", async () => {
  const error = new Error("Jupiter: slippage exceeded");
  const message = await parseTransactionError(error);
  expect(message).toContain("Price moved");
});

test("parseTransactionError handles price impact errors", async () => {
  const error = new Error("Jupiter: price impact too high");
  const message = await parseTransactionError(error);
  expect(message).toContain("Price impact too high");
});

test("parseTransactionError handles Jupiter connectivity errors", async () => {
  const error = new Error(
    "Failed to get swap quote: Unable to connect. Is the computer able to access the url?",
  );
  const message = await parseTransactionError(error);
  expect(message).toContain("Swaps temporarily unavailable");
  expect(message).toContain("Wait a moment");
});

test("parseTransactionError returns default message for unknown errors", async () => {
  const error = new Error("some random error");
  const message = await parseTransactionError(error);
  expect(message).toContain("Something went wrong");
  expect(message).toContain("Try again in a moment");
});

test("parseTransactionError does not echo opaque diagnostics from recognized errors", async () => {
  const opaque = "database credential xyz exploded";
  const message = await parseTransactionError(new Error(`swaps under the minimum: ${opaque}`));

  expect(message).toContain("Increase the swap amount");
  expect(message).not.toContain(opaque);
});

test("parseTransactionError owns the complete wrap failure message", async () => {
  const message = await parseTransactionError(
    new Error("Failed to wrap SOL automatically: RPC unavailable"),
  );
  expect(message).toStartWith("🪙 Couldn't convert SOL");
  expect(message).not.toContain("❌ ❌");
});

test("parseTransactionError handles 'no record of prior credit' Solana error", async () => {
  const error = new Error(
    "Transaction simulation failed: Attempt to debit an account but found no record of a prior credit.",
  );
  const message = await parseTransactionError(error);
  expect(message).toContain("Not enough tokens");
  expect(message).toContain("/balance");
});

test("parseTransactionError handles 'attempt to debit' variant", async () => {
  const error = new Error("Simulation failed. Message: Attempt to debit an account.");
  const message = await parseTransactionError(error);
  expect(message).toContain("Not enough tokens");
});

const walletStub = {
  formatSolBalance: (lamports: number) => (lamports / 1_000_000_000).toFixed(6),
} as any;

describe("parseTransactionError guidance", () => {
  test("lamports error gives a concise shortfall and action", async () => {
    const msg = await parseTransactionError(
      new Error("insufficient lamports 100, need 200"),
      walletStub,
    );
    expect(msg).toContain("This needs about 0.000001 SOL more");
    expect(msg).toContain("Top up with /deposit and try again.");
    expect(msg).not.toContain("rent and fees");
  });

  test("generic insufficient maps to helpful guidance", async () => {
    const msg = await parseTransactionError(new Error("insufficient funds for fee"));
    expect(msg).toContain("Not enough SOL for fees");
  });

  test("account missing maps to setup guidance", async () => {
    const msg = await parseTransactionError(new Error("Account does not exist"));
    expect(msg).toContain("Account setup needed");
  });

  test("simulation failure maps to fee guidance", async () => {
    const msg = await parseTransactionError(
      new Error("simulation failed: custom program error: 0x1"),
    );
    expect(msg).toContain("Transaction failed");
    expect(msg).toContain("network rejected it");
  });

  test("quote unavailable maps to friendly retry guidance", async () => {
    const msg = await parseTransactionError(new Error("Jupiter quote failed: quote failed"));
    expect(msg).toContain("No price available");
  });

  test("token not tradable surfaces actionable message", async () => {
    const msg = await parseTransactionError(new Error("token_not_tradable on Jupiter"));
    expect(msg).toContain("Token can't be swapped");
    expect(msg).toContain("Try a more liquid pair");
  });

  test("same token swap error explains restriction", async () => {
    const msg = await parseTransactionError(
      new Error("Jupiter: input and output mints are not allowed to be equal"),
    );
    expect(msg).toContain("Same token");
  });

  test("percentage rounding guidance highlights fee buffer", async () => {
    const msg = await parseTransactionError(new Error("Percentage results in zero amount"));
    expect(msg).toContain("Amount too small");
    expect(msg).toContain("Pick a larger one or type a custom amount.");
  });

  test("rent shortfall error explains SOL top up instead of dumping logs", async () => {
    const rentError = new Error(
      "Transaction simulation failed: Transaction results in an account (0) with insufficient funds for rent.",
    ) as Error & { transactionLogs?: string[] };
    rentError.transactionLogs = [
      "Program log: Instruction: InitializeImmutableOwner",
      "Program log: Please upgrade to SPL Token 2022 for immutable owner support",
      "Program log: Instruction: InitializeAccount3",
      "Program log: Transaction results in an account (0) with insufficient funds for rent",
    ];

    const msg = await parseTransactionError(rentError, walletStub);
    expect(msg).toContain("Opening a token account needs a small deposit");
    expect(msg).toContain("Keep at least");
    expect(msg).not.toContain("InitializeImmutableOwner");
    expect(msg).not.toContain("SPL Token 2022");
  });
});

test("timeout errors do not turn a fragment of a long identifier into a transaction link", async () => {
  const message = await parseTransactionError(
    new Error(`Transaction confirmation timeout: ${"A".repeat(100)}`),
  );
  expect(message).not.toContain("Signature:");
  expect(message).not.toContain("solscan.io/tx/");
});

test("parseTransactionError explains dropped transactions and keeps the signature", async () => {
  const signature = "B".repeat(88);
  const withSignature = await parseTransactionError(
    new Error(`Transaction expired before confirmation: signature ${signature}`),
  );
  expect(withSignature).toContain("Transaction dropped");
  expect(withSignature).toContain(`Signature: ${signature}`);
  expect(withSignature).toContain("Try again to send a fresh transaction.");

  const withoutSignature = await parseTransactionError(
    new Error("Signature has expired: block height exceeded last valid block height"),
  );
  expect(withoutSignature).toContain("Transaction dropped");
  expect(withoutSignature).not.toContain("Signature:");
});

test("parseTransactionError explains leftover WSOL blocking native conversions", async () => {
  const msg = await parseTransactionError(
    new Error("Program log: Error: Instruction does not support non-native tokens"),
  );
  expect(msg).toContain("Couldn't convert SOL");
  expect(msg).toContain("Unwrap any leftover WSOL");
});

test("parseTransactionError still formats errors when the fee budget cannot be resolved", async () => {
  const budgetError = new Error("connection unavailable");
  let connectionLookups = 0;
  const wallet = {
    formatSolBalance: walletStub.formatSolBalance,
    getConnection: () => {
      connectionLookups += 1;
      // The first lookup serves lamport extraction; fail when the fee budget asks next.
      if (connectionLookups > 1) throw budgetError;
      return undefined;
    },
  } as any;
  const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const msg = await parseTransactionError(new Error("Account does not exist"), wallet);
    expect(msg).toContain("Account setup needed");
    expect(warnSpy).toHaveBeenCalledWith(
      "Failed to resolve fee budget manager for error formatting:",
      budgetError,
    );
  } finally {
    warnSpy.mockRestore();
  }
});

describe("buildFriendlyShortfallMessage", () => {
  test("does not trim trailing digits from scientific notation", () => {
    expect(buildFriendlyShortfallMessage({ missingLamports: 1.23e39 })).toBe(
      "💰 Not enough SOL\nYou need about 1.23e+30 SOL more.\nAdd SOL or reduce the amount and try again.",
    );
  });

  test("uses the wallet formatter for a zero shortfall and the default action", () => {
    const msg = buildFriendlyShortfallMessage({
      missingLamports: -5,
      walletManager: { formatSolBalance: () => "0.000000" } as any,
    });
    expect(msg).toBe(
      "💰 Not enough SOL\nYou need about 0.000000 SOL more.\nAdd SOL or reduce the amount and try again.",
    );
  });

  test("omits blank reasons and strips trailing punctuation from real ones", () => {
    const blank = buildFriendlyShortfallMessage({ missingLamports: 1_500, reason: "   " });
    expect(blank).toStartWith("💰 Not enough SOL\nYou need about 0.000002 SOL more.");

    const reasoned = buildFriendlyShortfallMessage({
      missingLamports: 1_000_000,
      reason: " Game entry needs a fee buffer!! ",
      action: "Deposit SOL first.",
    });
    expect(reasoned).toBe(
      "💰 Not enough SOL\nGame entry needs a fee buffer. You need about 0.001 SOL more.\nDeposit SOL first.",
    );
  });

  test("keeps sentence punctuation inside a reason", () => {
    expect(
      buildFriendlyShortfallMessage({
        missingLamports: 1_000,
        reason: "Wallet not found. Retry after setup?!",
      }),
    ).toBe(
      "💰 Not enough SOL\nWallet not found. Retry after setup. You need about 0.000001 SOL more.\nAdd SOL or reduce the amount and try again.",
    );
  });
});
