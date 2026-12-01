import { describe, expect, test } from "bun:test";
import { formatDefaultTokenSetMessage } from "../src/handlers/chat-defaults";

describe("/default command formatting", () => {
  test("success message escapes ticker and mint", () => {
    expect(formatDefaultTokenSetMessage("<b>OWNED</b>", "mint<script>")).toBe(
      "✅ Default token set to &lt;b&gt;OWNED&lt;/b&gt;\n" +
        "🏷️ Token mint: <code>mint&lt;script&gt;</code>\n\n" +
        "All games and transactions will now use &lt;b&gt;OWNED&lt;/b&gt; by default unless specified otherwise.",
    );
  });
});
