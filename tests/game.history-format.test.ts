import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { Context } from "grammy";
import {
  __test_formatCompactDate as formatCompactDate,
  GameManager,
  type GameHistoryEntry,
  type GameHistoryResult,
} from "../src/utils/game";
import { fake, makeTestGameManager } from "./helpers/fakes";

const CTX = fake<Context>({});
const ME = "PlayerKey";
// A whole minute, so games a few seconds apart share a minute.
const MINUTE_START = 28_333_334 * 60_000;

beforeEach(() => GameManager.resetForTest());
afterEach(() => GameManager.resetForTest());

const entry = (overrides: Partial<GameHistoryEntry> = {}): GameHistoryEntry => ({
  gameAddress: "Addr",
  amount: 5_000_000,
  tokenTicker: "TIMBA",
  tokenMint: "MINT",
  tokenDecimals: 6,
  ticketCount: 2,
  maxTickets: 2,
  creatorDisplay: "@creator",
  opponentDisplay: "@winner",
  completedAt: MINUTE_START,
  explorerUrl: "https://solscan.io/account/Addr",
  category: "won",
  ...overrides,
});

const history = (
  won: GameHistoryEntry[],
  lost: GameHistoryEntry[] = [],
  cancelled: GameHistoryEntry[] = [],
): GameHistoryResult => ({
  won: { games: won, totalAmount: 0, totalUsd: 0 },
  lost: { games: lost, totalAmount: 0, totalUsd: 0 },
  cancelled: { games: cancelled, count: cancelled.length },
  primaryTicker: "TIMBA",
  primaryDecimals: 6,
});

describe("formatCompactGameLine", () => {
  const date = formatCompactDate(MINUTE_START);
  const link = '<a href="https://solscan.io/account/Addr">🔎</a>';

  test.each([
    ["a won game names its creator", entry(), `✅ 5.0 TIMBA ${link}• 2/2 • by @creator • ${date}`],
    [
      "a lost game names the winner",
      entry({ category: "lost" }),
      `❌ 5.0 TIMBA ${link}• 2/2 • vs @winner • ${date}`,
    ],
    [
      "a cancelled game names its creator",
      entry({ category: "cancelled" }),
      `🚫 5.0 TIMBA ${link}• 2/2 • by @creator • ${date}`,
    ],
    [
      "a lost game without a known winner names nobody",
      entry({ category: "lost", opponentDisplay: "" }),
      `❌ 5.0 TIMBA ${link}• 2/2 • ${date}`,
    ],
    [
      "a won game without a creator or an explorer link",
      entry({ creatorDisplay: "", explorerUrl: null }),
      `✅ 5.0 TIMBA • 2/2 • ${date}`,
    ],
    [
      "text from users is escaped",
      entry({ tokenTicker: "T<i>", creatorDisplay: "@a&b", explorerUrl: "https://x/?a=1&b=2" }),
      `✅ 5.0 T&lt;i&gt; <a href="https://x/?a=1&amp;b=2">🔎</a>• 2/2 • by @a&amp;b • ${date}`,
    ],
  ])("%s", (_name, game, line) => {
    expect(makeTestGameManager().formatCompactGameLine(game)).toBe(line);
  });
});

describe("formatGamesMessage", () => {
  const message = (result: GameHistoryResult, tab: "won" | "all", page: number) => {
    const gm = makeTestGameManager();
    return {
      text: gm.formatGamesMessage("@bob", result, tab, page),
      header: gm.formatGamesHeader("@bob", result),
      line: (game: GameHistoryEntry) => gm.formatCompactGameLine(game),
    };
  };

  test("the all tab lists every category, newest first, without page info on one page", () => {
    const won = entry({ amount: 1_000_000, completedAt: MINUTE_START + 60_000 });
    const lost = entry({
      category: "lost",
      amount: 3_000_000,
      completedAt: MINUTE_START + 180_000,
    });
    const cancelled = entry({
      category: "cancelled",
      amount: 2_000_000,
      completedAt: MINUTE_START + 120_000,
    });
    const { text, header, line } = message(history([won], [lost], [cancelled]), "all", 0);

    expect(text).toBe(`${header}\nAll (3)\n• ${line(lost)}\n• ${line(cancelled)}\n• ${line(won)}`);
  });

  test("the second page shows only the games after the first five", () => {
    const games = Array.from({ length: 7 }, (_, i) => entry({ amount: (i + 1) * 1_000_000 }));
    const { text, header, line } = message(history(games), "won", 1);

    expect(text).toBe(
      `${header}\n✅ Won (7) • Page 2/2\n• ${line(games[5] ?? entry())}\n• ${line(games[6] ?? entry())}`,
    );
  });

  test("only equal games in the same minute collapse into one counted line", () => {
    const first = entry();
    const sameMinute = entry({ completedAt: MINUTE_START + 59_999 });
    const other = entry({ amount: 9_000_000 });
    const nextMinute = entry({ completedAt: MINUTE_START + 60_000 });
    const { text, header, line } = message(
      history([first, sameMinute, other, nextMinute]),
      "won",
      0,
    );

    expect(text).toBe(
      `${header}\n✅ Won (4)\n• ${line(first)} ×2\n• ${line(other)}\n• ${line(nextMinute)}`,
    );
  });
});

describe("buildGamesKeyboard", () => {
  const tabs = (active: string, won: number, lost: number) =>
    [
      ["Won", "won", won],
      ["Lost", "lost", lost],
      ["Canc", "cancelled", 0],
      ["All", "all", won + lost],
    ].map(([label, tab, count]) => ({
      text: tab === active ? `[${label} (${count})]` : `${label} (${count})`,
      callback_data: `games_tab:${tab}:0:42`,
    }));
  const refresh = { text: "🔁 Refresh", callback_data: "games_refresh:42" };

  test("one page of games has the tab row and a refresh button", () => {
    const gm = makeTestGameManager();

    expect(gm.buildGamesKeyboard("42", history([entry(), entry()]), "won", 0)).toEqual([
      tabs("won", 2, 0),
      [refresh],
    ]);
  });

  test("a page number past the only page offers no page buttons", () => {
    const gm = makeTestGameManager();
    const result = history([], [entry({ category: "lost" })]);

    expect(gm.buildGamesKeyboard("42", result, "lost", 3)).toEqual([tabs("lost", 0, 1), [refresh]]);
  });
});

describe("getUserGames", () => {
  const build = (active: string[], recent: Array<{ category: string; gameInfo: string }>) => {
    const gm = makeTestGameManager({
      wallet: { getKeyPair: async () => ({ publicKey: { toString: () => ME } }) },
      db: { getActiveGames: async () => [], getRecentGames: async () => [] },
    });
    gm["processActiveGames"] = async () => active;
    gm["processRecentGames"] = async () => recent;
    return gm;
  };

  test("lists the active games and one section per category in a fixed order", async () => {
    const gm = build(
      ["A1", "A2"],
      [
        { category: "won", gameInfo: "W1" },
        { category: "lost", gameInfo: "L1" },
        { category: "created", gameInfo: "C1" },
        { category: "cancelled", gameInfo: "X1" },
        { category: "won", gameInfo: "W2" },
      ],
    );

    expect(await gm.getUserGames(CTX, 7n)).toEqual({
      activeGames: "🎮 <b>Active Games</b>\n\nA1\n\nA2",
      recentGames:
        "🏆 <b>Won Games</b>\n\nW1\n\nW2\n\n" +
        "💀 <b>Lost Games</b>\n\nL1\n\n" +
        "📝 <b>Created Games</b>\n\nC1\n\n" +
        "🚫 <b>Cancelled Games</b>\n\nX1\n",
    });
  });

  test("leaves out empty sections", async () => {
    const gm = build([], [{ category: "lost", gameInfo: "L1" }]);

    expect(await gm.getUserGames(CTX, 7n)).toEqual({
      activeGames: "",
      recentGames: "💀 <b>Lost Games</b>\n\nL1\n",
    });
  });
});

describe("formatGameSection", () => {
  const section = (count: number, withDates = true) => {
    const games = Array.from({ length: count }, (_, i) => ({
      gameInfo: `G${i + 1}`,
      completedAt: withDates ? MINUTE_START : undefined,
    }));
    return makeTestGameManager()["formatGameSection"](games, "Title");
  };
  const DATE_LINE = /^📅 \d{2}\/\d{2}\/\d{2}, \d{2}:\d{2}$/;

  test("each game gets its info, a 24-hour date line and a blank line between games", () => {
    const games = [{ gameInfo: "G1", completedAt: MINUTE_START }, { gameInfo: "G2" }];
    const text = makeTestGameManager()["formatGameSection"](games, "Title");

    expect(text.split("\n")).toEqual([
      "Title",
      "",
      "G1",
      expect.stringMatching(DATE_LINE),
      "",
      "G2",
      "",
    ]);
  });

  test("an empty list has no section", () => {
    expect(section(0)).toBe("");
  });

  test("eight games fit without a note", () => {
    const text = section(8, false);

    expect(text).toBe(
      `Title\n\n${["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8"].join("\n\n")}\n`,
    );
  });

  test.each([
    [9, "+1 more game not shown"],
    [10, "+2 more games not shown"],
  ])("%p games show eight and a note for the rest", (count, note) => {
    expect(section(count, false).endsWith(`G7\n\nG8\n\n<i>${note}</i>\n`)).toBe(true);
  });
});

describe("getUserGamesHistory", () => {
  const game = (overrides: Record<string, unknown>) => ({
    game_address: "Addr",
    winner_address: "Other",
    creator_telegram_id: "1",
    completed_at: MINUTE_START,
    amount: 5,
    token_ticker: "TIMBA",
    token_mint: "MINT",
    max_players: 2,
    ...overrides,
  });

  const build = (games: unknown[]) => {
    const gm = makeTestGameManager({
      wallet: {
        getKeyPair: async () => ({ publicKey: { toString: () => ME } }),
        getTokenMetadata: mock(async (mint: string) => (mint === "MINT_B" ? { decimals: 3 } : {})),
      },
      db: {
        getRecentGames: async () => games,
        getGameParticipants: () => [],
        getPlayerGlobalStats: () => null,
      },
    });
    gm["getUsernameFromTelegramId"] = async () => "@creator";
    gm.getPlayerUsername = async () => "Winner";
    return gm;
  };

  test("groups the games and picks the most common ticker, not counting created games", async () => {
    const gm = build([
      game({ game_address: "A", winner_address: ME, token_ticker: "A", token_mint: "MINT_A" }),
      game({ game_address: "B1", token_ticker: "B", token_mint: "MINT_B" }),
      game({
        game_address: "B2",
        winner_address: "cancelled",
        token_ticker: "B",
        token_mint: "MINT_B",
      }),
      ...["C1", "C2", "C3"].map((address) =>
        game({
          game_address: address,
          winner_address: null,
          creator_telegram_id: "7",
          token_ticker: "C",
        }),
      ),
    ]);

    const result = await gm.getUserGamesHistory(CTX, 7n);

    expect(
      result.won.games.map((g) => [g.gameAddress, g.opponentDisplay, g.tokenDecimals]),
    ).toEqual([["A", "", 6]]);
    expect(
      result.lost.games.map((g) => [g.gameAddress, g.opponentDisplay, g.tokenDecimals]),
    ).toEqual([["B1", "Winner", 3]]);
    expect(result.cancelled.games.map((g) => g.gameAddress)).toEqual(["B2"]);
    expect(result.primaryTicker).toBe("B");
    expect(result.primaryDecimals).toBe(3);
  });

  test("an amount that is negative or not a finite number counts as zero", async () => {
    const gm = build(
      [-5, "abc", Number.POSITIVE_INFINITY, "7"].map((amount, i) =>
        game({ game_address: `G${i}`, amount }),
      ),
    );

    const result = await gm.getUserGamesHistory(CTX, 7n);

    expect(result.lost.games.map((g) => g.amount)).toEqual([0, 0, 0, 7]);
    expect(result.lost.totalAmount).toBe(7);
  });

  test("an empty history has the default ticker and decimals", async () => {
    const result = await build([]).getUserGamesHistory(CTX, 7n);

    expect(result).toMatchObject({
      won: { games: [], totalAmount: 0 },
      lost: { games: [], totalAmount: 0 },
      cancelled: { games: [], count: 0 },
      primaryTicker: "TOKENS",
      primaryDecimals: 6,
    });
  });
});
