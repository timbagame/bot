import { describe, expect, test } from "bun:test";
import {
  buildEmptyGlobalLeaderboardMessage,
  buildEmptyLeaderboardMessage,
  buildGlobalLeaderboardMessage,
  buildLeaderboardMessage,
  type LeaderboardPlayerDisplay,
} from "../src/utils/leaderboard-ui";

const player = (fields: Partial<LeaderboardPlayerDisplay> = {}): LeaderboardPlayerDisplay => ({
  telegramId: "1",
  displayName: "Ana",
  totalGames: 2,
  wins: 1,
  losses: 1,
  winRate: 50,
  netWonUsd: 2.5,
  ...fields,
});

describe("leaderboard messages without players", () => {
  test("the empty chat leaderboard has its heading and one hint", () => {
    expect(buildEmptyLeaderboardMessage()).toBe(
      "🏆 <b>Leaderboard</b> [30D]\n\nNo statistics available yet - play a coinflip to appear here.",
    );
  });

  test("the empty global leaderboard has its heading and one hint", () => {
    expect(buildEmptyGlobalLeaderboardMessage()).toBe(
      "🌐 <b>Global Leaderboard</b> [30D]\n\nNo statistics available yet - play a coinflip to appear here.",
    );
  });

  test("a chat leaderboard without rows is only its heading", () => {
    expect(buildLeaderboardMessage({ chatTitle: null, players: [] })).toBe(
      "🏆 <b>Leaderboard</b> [30D]",
    );
  });

  test("a global leaderboard without rows is only its heading", () => {
    expect(buildGlobalLeaderboardMessage({ players: [] })).toBe(
      "🌐 <b>Global Leaderboard</b> [30D]",
    );
  });
});

describe("leaderboard rows", () => {
  test("shows the chat title without outer spaces, then the rank, medal, name and stats", () => {
    expect(buildLeaderboardMessage({ chatTitle: "  My <Chat>  ", players: [player()] })).toBe(
      "🏆 <b>My &lt;Chat&gt;</b> [30D]\n\n1. 🥇 <b>Ana</b>\n+$2.50 • 1 win • 1 loss • 50% WR",
    );
  });

  const four = [
    player(),
    player({
      telegramId: "2",
      displayName: "Bob",
      totalGames: 3,
      wins: 3,
      losses: 0,
      winRate: 100,
      netWonUsd: -1,
    }),
    player({
      telegramId: "3",
      displayName: "Cy",
      totalGames: 2,
      wins: 0,
      losses: 2,
      winRate: 0,
      netWonUsd: 0,
    }),
    player({
      telegramId: "4",
      displayName: "Di",
      totalGames: 4,
      wins: 2,
      losses: 2,
      netWonUsd: 1500,
    }),
  ];

  const fourRows =
    "1. 🥇 <b>Ana</b>\n+$2.50 • 1 win • 1 loss • 50% WR\n\n" +
    "2. 🥈 <b>Bob</b>\n-$1.00 • 3 wins • 0 losses • 100% WR\n\n" +
    "3. 🥉 <b>Cy</b>\n$0 • 0 wins • 2 losses • 0% WR\n\n" +
    "4. <b>Di</b>\n+$1.5k • 2 wins • 2 losses • 50% WR\n\n" +
    "<b>Highlights</b>\n• Best win rate: <b>Bob</b> (100%)\n• Most games played: <b>Di</b> (4)";

  test("puts an empty line between chat rows and gives a medal to the first three", () => {
    expect(buildLeaderboardMessage({ chatTitle: null, players: four })).toBe(
      `🏆 <b>Leaderboard</b> [30D]\n\n${fourRows}`,
    );
  });

  test("puts an empty line between global rows and gives a medal to the first three", () => {
    expect(buildGlobalLeaderboardMessage({ players: four })).toBe(
      `🌐 <b>Global Leaderboard</b> [30D]\n\n${fourRows}`,
    );
  });

  test("shows one global row without highlights", () => {
    expect(buildGlobalLeaderboardMessage({ players: [player({ winRate: 33.333 })] })).toBe(
      "🌐 <b>Global Leaderboard</b> [30D]\n\n1. 🥇 <b>Ana</b>\n+$2.50 • 1 win • 1 loss • 33.3% WR",
    );
  });

  test.each([
    [-5, "0"],
    [Number.NaN, "0"],
    [Number.POSITIVE_INFINITY, "0"],
    [0, "0"],
    [59.96, "60"],
    [12.34, "12.3"],
  ])("shows a win rate of %p as %s percent", (winRate, shown) => {
    const message = buildLeaderboardMessage({ chatTitle: null, players: [player({ winRate })] });

    expect(message).toEndWith(` • ${shown}% WR`);
  });

  test.each([
    [-1, "-$1.00"],
    [0.5, "+$0.5000"],
    [1500, "+$1.5k"],
    [0, "$0"],
  ])("shows a net result of %p as %s", (netWonUsd, shown) => {
    const message = buildLeaderboardMessage({ chatTitle: null, players: [player({ netWonUsd })] });

    expect(message).toEndWith(`</b>\n${shown} • 1 win • 1 loss • 50% WR`);
  });

  test("counts several wins and one loss in words", () => {
    const message = buildLeaderboardMessage({
      chatTitle: null,
      players: [player({ wins: 3, losses: 1 })],
    });

    expect(message).toEndWith("+$2.50 • 3 wins • 1 loss • 50% WR");
  });
});
