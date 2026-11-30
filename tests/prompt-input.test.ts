import { describe, expect, spyOn, test } from "bun:test";
import { TokenAmountError } from "@timbagame/protocol/amounts";
import {
  AmountInputError,
  evaluateTradeAmount,
  parseDecimalAmount,
  parseTradeAmountInput,
} from "../src/utils/amount";
import { ZERO_PERCENTAGE_TEXT } from "../src/utils/errors/formatter";
import { PromptInputError, refuseAmountReply } from "../src/utils/errors/prompt-input";

describe("refuseAmountReply", () => {
  test("gives the reason of the refused amount and the accepted format", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const refusal = refuseAmountReply(
        new AmountInputError("Amount <b>too</b> big"),
        "Reply with 0.5.",
      );

      expect(refusal).toBeInstanceOf(PromptInputError);
      expect(refusal.name).toBe("PromptInputError");
      expect(refusal.message).toBe("❌ Amount &lt;b&gt;too&lt;/b&gt; big\n\nReply with 0.5.");
      // A refusal is logged, so a bug that looks like a refusal still shows in the logs.
      expect(warn).toHaveBeenCalledWith("Refused an amount reply: Amount <b>too</b> big");
    } finally {
      warn.mockRestore();
    }
  });

  test("gives the friendly text for a percentage that leaves nothing", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const refusal = refuseAmountReply(
        new AmountInputError("Percentage results in zero amount", "zero-percentage"),
        "Reply with max.",
      );

      expect(refusal.message).toBe(`${ZERO_PERCENTAGE_TEXT}\n\nReply with max.`);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("AmountInputError", () => {
  test("is the error for a bad format, too many decimals, zero and a bad percentage", () => {
    const refused = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return error;
      }
      throw new Error("expected a refusal");
    };

    const format = refused(() => parseDecimalAmount("abc", 9));
    expect(format).toBeInstanceOf(AmountInputError);
    expect((format as AmountInputError).message).toBe("Invalid amount format");
    expect((format as AmountInputError).reason).toBe("amount");
    expect((format as AmountInputError).cause).toBeInstanceOf(TokenAmountError);

    expect(refused(() => parseDecimalAmount("0.0000000001", 9))).toBeInstanceOf(AmountInputError);
    expect(refused(() => parseDecimalAmount("0", 9))).toBeInstanceOf(AmountInputError);
    expect(refused(() => parseDecimalAmount("1e2", 9))).toBeInstanceOf(AmountInputError);
    const percentage = refused(() => parseTradeAmountInput("150%"));
    expect(percentage).toBeInstanceOf(AmountInputError);
    expect((percentage as AmountInputError).name).toBe("AmountInputError");
    expect((percentage as AmountInputError).reason).toBe("amount");
    expect(refused(() => parseTradeAmountInput(" "))).toBeInstanceOf(AmountInputError);
  });

  test("is not the error for bad token decimals, which is a bug in token data", () => {
    let thrown: unknown;
    try {
      parseDecimalAmount("1", 256);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(TokenAmountError);
    expect(thrown).not.toBeInstanceOf(AmountInputError);
  });

  test("marks a percentage that leaves nothing with its own reason", () => {
    let thrown: unknown;
    try {
      evaluateTradeAmount({
        amount: "1%",
        assetTicker: "SOL",
        decimals: 9,
        solBalance: 50,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AmountInputError);
    expect((thrown as AmountInputError).reason).toBe("zero-percentage");
  });
});
