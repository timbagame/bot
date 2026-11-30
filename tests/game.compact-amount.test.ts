import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GameManager, type GameHistoryEntry } from "../src/utils/game";
import { makeTestGameManager } from "./helpers/fakes";

const entry = (amount: number, tokenDecimals: number): GameHistoryEntry => ({
  gameAddress: "addr",
  amount,
  tokenTicker: "TIMBA",
  tokenMint: "mint",
  tokenDecimals,
  ticketCount: 1,
  maxTickets: 2,
  creatorDisplay: "",
  opponentDisplay: "",
  completedAt: Date.UTC(2025, 11, 19, 0, 2),
  explorerUrl: null,
  category: "won",
});

describe("compact amounts in a games history line", () => {
  beforeEach(() => {
    GameManager.resetForTest();
  });
  afterEach(() => {
    GameManager.resetForTest();
  });

  const amountOf = (amount: number, tokenDecimals = 0): string => {
    const line = makeTestGameManager().formatCompactGameLine(entry(amount, tokenDecimals));
    const match = /^✅ (\S+) TIMBA /.exec(line);
    if (!match?.[1]) throw new Error(`Unexpected line: ${line}`);
    return match[1];
  };

  test("each suffix starts exactly at its threshold", () => {
    expect(amountOf(999)).toBe("999");
    expect(amountOf(1_000)).toBe("1.0k");
    expect(amountOf(999_999)).toBe("1000k");
    expect(amountOf(1_000_000)).toBe("1.0M");
  });

  test("a value of exactly 10 units drops the decimal place", () => {
    expect(amountOf(9.96)).toBe("10.0");
    expect(amountOf(10)).toBe("10");
    expect(amountOf(9_900)).toBe("9.9k");
    expect(amountOf(10_000)).toBe("10k");
    expect(amountOf(9_900_000)).toBe("9.9M");
    expect(amountOf(10_000_000)).toBe("10M");
  });

  test("only positive token decimals scale the raw amount", () => {
    expect(amountOf(1_500, 0)).toBe("1.5k");
    expect(amountOf(1_500, 3)).toBe("1.5");
    expect(amountOf(15, -2)).toBe("15");
  });
});
