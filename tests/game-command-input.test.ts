import { expect, test } from "bun:test";
import { parseGameCommandInput } from "../src/handlers/game-command-input";

test.each([
  [[], "menu", undefined, undefined],
  [["", "", "USDC"], "menu", "USDC", undefined],
  [["2."], "direct", undefined, "2."],
  [["123"], "direct", undefined, "123"],
  [["$42$"], "direct", undefined, "$42$"],
  [["$2.125"], "direct", undefined, "$2.125"],
  [[".125"], "direct", undefined, ".125"],
  [[".abc"], "menu", ".abc", undefined],
  [["1.abc"], "menu", "1.abc", undefined],
  [["RUNE123"], "menu", "RUNE123", undefined],
  [["1.abc", "BONK"], "direct", "BONK", "1.abc"],
  [["2.2", "bOnK"], "direct", "bOnK", "2.2"],
  [["2.2", "", "BONK"], "direct", "BONK", "2.2"],
  [["1", ".123"], "direct", undefined, "1"],
  [["1", "uSd"], "direct", undefined, "1"],
  [["1", "pRiVaTe"], "direct", undefined, "1"],
  [["1", "pUbLiC"], "direct", undefined, "1"],
] as const)("parses %p as %s", (args, mode, token, amount) => {
  const input = parseGameCommandInput(args);
  expect([input.mode, input.token, input.amount]).toEqual([mode, token, amount]);
});
