import { describe, expect, test } from "bun:test";
import { PromptInputError, refuseAmountReply } from "../src/utils/errors/prompt-input";

describe("refuseAmountReply", () => {
  test("gives the reason of an error and the accepted format", () => {
    const refusal = refuseAmountReply(new Error("Amount <b>too</b> big"), "Reply with 0.5.");

    expect(refusal).toBeInstanceOf(PromptInputError);
    expect(refusal.name).toBe("PromptInputError");
    expect(refusal.message).toBe("❌ Amount &lt;b&gt;too&lt;/b&gt; big\n\nReply with 0.5.");
  });

  test("gives the text of a thrown value that is not an error", () => {
    expect(refuseAmountReply("Bad <amount>", "Reply with max.").message).toBe(
      "❌ Bad &lt;amount&gt;\n\nReply with max.",
    );
  });
});
