import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  buildEmptyLeaderboardMessage,
  buildLeaderboardMessage,
  buildEmptyGlobalLeaderboardMessage,
  buildGlobalLeaderboardMessage,
  formatNetUsd,
  sanitizeLeaderboardDisplayName,
  selectNamedLeaderboardPlayers,
  type LeaderboardPlayerDisplay,
} from "../src/utils/leaderboard-ui";
import { escapeHtml } from "../src/utils/format-amount";

type LeaderboardPlayerSeed = {
  displayName: string;
  winRate: number;
  wins: number;
  losses: number;
  totalGames: number;
};

const contender = (
  id: string,
  name: string,
  wins: number,
  losses: number,
): LeaderboardPlayerDisplay => ({
  telegramId: id,
  displayName: name,
  totalGames: wins + losses,
  wins,
  losses,
  winRate: (wins / (wins + losses)) * 100,
  netWonUsd: 0,
});

describe("leaderboard UI rendering", () => {
  test("empty leaderboard message mirrors leaderboard layout", () => {
    const message = buildEmptyLeaderboardMessage();
    expect(message).toContain("Leaderboard");
    expect(message).toContain("[30D]");
    expect(message).toContain("play a coinflip");
  });

  test("buildLeaderboardMessage escapes chat title and highlights leaders", () => {
    const players: LeaderboardPlayerDisplay[] = [
      {
        telegramId: "1",
        displayName: "<champion>",
        totalGames: 50,
        wins: 30,
        losses: 20,
        winRate: 60,
        netWonUsd: 150.5,
      },
      {
        telegramId: "2",
        displayName: "Runner & Up",
        totalGames: 80,
        wins: 50,
        losses: 30,
        winRate: 62.5,
        netWonUsd: 75.25,
      },
      {
        telegramId: "3",
        displayName: "Volume Master",
        totalGames: 90,
        wins: 45,
        losses: 45,
        winRate: 50,
        netWonUsd: -25.0,
      },
    ];

    const output = buildLeaderboardMessage({
      chatTitle: "Elite <Guild>",
      players,
    });

    expect(output).toContain(escapeHtml("Elite <Guild>"));
    expect(output).toContain("🥇");
    expect(output).toMatch(/Highlights/);
    expect(output).toContain("Runner &amp; Up");
    expect(output).toContain("Most games played");
  });

  test.each([
    ["chat", buildLeaderboardMessage],
    ["global", buildGlobalLeaderboardMessage],
  ] as const)(
    "%s highlights keep the displayed champion when another player ties",
    (_label, build) => {
      const champion = contender("1", "Champion", 3, 1);
      const tied = contender("2", "Tied player", 3, 1);

      const output = build({ players: [champion], allPlayers: [tied, champion] });

      expect(output).toContain("🥇 <b>Champion</b>");
      expect(output).not.toContain("Highlights");
      expect(output).not.toContain("Tied player");
    },
  );

  test.each([
    ["chat", buildLeaderboardMessage],
    ["global", buildGlobalLeaderboardMessage],
  ] as const)(
    "%s highlights consider hidden players independently for both measures",
    (_label, build) => {
      const champion = contender("1", "Champion", 3, 1);
      const mostWins = contender("2", "Rate & Leader", 3, 0);
      const mostGames = contender("3", "Count <Leader>", 4, 5);

      const output = build({ players: [champion], allPlayers: [mostGames, champion, mostWins] });

      expect(output.split("\n").slice(-3)).toEqual([
        "<b>Highlights</b>",
        "• Best win rate: <b>Rate &amp; Leader</b> (100%)",
        "• Most games played: <b>Count &lt;Leader&gt;</b> (9)",
      ]);
    },
  );

  test("win rate formatting clamps invalid inputs", () => {
    const players: LeaderboardPlayerDisplay[] = [
      {
        telegramId: "1",
        displayName: "No Games",
        totalGames: 0,
        wins: -5,
        losses: -10,
        winRate: -100,
        netWonUsd: 0,
      },
      {
        telegramId: "2",
        displayName: "Only Losses",
        totalGames: 10,
        wins: 0,
        losses: 10,
        winRate: 0,
        netWonUsd: -50,
      },
    ];

    const output = buildLeaderboardMessage({ chatTitle: null, players });
    expect(output).toContain("0 wins");
    expect(output).toContain("0 losses");
    expect(output).not.toContain("-5 wins");
  });

  test("sanitizeLeaderboardDisplayName obfuscates mentions", () => {
    const sanitized = sanitizeLeaderboardDisplayName("@someone");
    expect(sanitized).toContain("@\u2060");
  });

  test("sanitizeLeaderboardDisplayName falls back for blank names", () => {
    const sanitized = sanitizeLeaderboardDisplayName("   ".repeat(1));
    expect(sanitized).toBe("Player");
    const rendered = buildLeaderboardMessage({
      chatTitle: null,
      players: [
        {
          telegramId: "42",
          displayName: "   ",
          totalGames: 1,
          wins: 1,
          losses: 0,
          winRate: 100,
          netWonUsd: 10,
        },
      ],
    });
    expect(rendered).toContain("<b>Player</b>");
  });

  test("player names are always HTML escaped (property)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record<LeaderboardPlayerSeed>({
            displayName: fc.string({ minLength: 1, maxLength: 20 }),
            winRate: fc.float({ min: 0, max: 100 }),
            wins: fc.integer({ min: 0, max: 100 }),
            losses: fc.integer({ min: 0, max: 100 }),
            totalGames: fc.integer({ min: 0, max: 200 }),
          }),
          { minLength: 1, maxLength: 5 },
        ),
        async (entries: LeaderboardPlayerSeed[]) => {
          const players: LeaderboardPlayerDisplay[] = entries.map(
            (entry: LeaderboardPlayerSeed, index: number) => ({
              telegramId: `${index}`,
              displayName: entry.displayName,
              totalGames: entry.totalGames,
              wins: entry.wins,
              losses: entry.losses,
              winRate: entry.winRate,
              netWonUsd: 0,
            }),
          );

          const rendered = buildLeaderboardMessage({ chatTitle: "Guild", players });
          for (const player of players) {
            const escaped = escapeHtml(sanitizeLeaderboardDisplayName(player.displayName));
            expect(rendered).toContain(`<b>${escaped}</b>`);
          }
        },
      ),
      { seed: 4242, numRuns: 30 },
    );
  });
});

describe("formatNetUsd", () => {
  test("formats positive values with + prefix", () => {
    expect(formatNetUsd(100.5)).toBe("+$100.50");
    expect(formatNetUsd(1234.56)).toBe("+$1.2k");
    expect(formatNetUsd(0.0025)).toBe("+$0.0025");
  });

  test("formats negative values with - prefix", () => {
    expect(formatNetUsd(-50.0)).toBe("-$50.00");
    expect(formatNetUsd(-2500)).toBe("-$2.5k");
    expect(formatNetUsd(-0.005)).toBe("-$0.0050");
  });

  test("formats zero as $0", () => {
    expect(formatNetUsd(0)).toBe("$0");
  });

  test.each([
    [-0, "$0"],
    [0.9999, "+$0.9999"],
    [1, "+$1.00"],
    [-1, "-$1.00"],
    [999.99, "+$999.99"],
    [1000, "+$1.0k"],
    [-1000, "-$1.0k"],
  ] as const)("keeps exact net USD precision at %p", (value, expected) => {
    expect(formatNetUsd(value)).toBe(expected);
  });

  test("handles non-finite values as $0", () => {
    expect(formatNetUsd(NaN)).toBe("$0");
    expect(formatNetUsd(Infinity)).toBe("$0");
    expect(formatNetUsd(-Infinity)).toBe("$0");
  });
});

describe("global leaderboard UI rendering", () => {
  test("empty global leaderboard message shows correct heading", () => {
    const message = buildEmptyGlobalLeaderboardMessage();
    expect(message).toContain("Global Leaderboard");
    expect(message).toContain("[30D]");
    expect(message).toContain("play a coinflip");
  });

  test("buildGlobalLeaderboardMessage shows global header and legend", () => {
    const players: LeaderboardPlayerDisplay[] = [
      {
        telegramId: "1",
        displayName: "GlobalChamp",
        totalGames: 100,
        wins: 60,
        losses: 40,
        winRate: 60,
        netWonUsd: 500.0,
      },
    ];

    const output = buildGlobalLeaderboardMessage({ players });

    expect(output).toContain("Global Leaderboard");
    expect(output).toContain("[30D]");
    expect(output).toContain("🥇");
    expect(output).toContain("GlobalChamp");
  });

  test("buildGlobalLeaderboardMessage uses allPlayers for highlights", () => {
    const displayedPlayers: LeaderboardPlayerDisplay[] = [
      {
        telegramId: "1",
        displayName: "TopEarner",
        totalGames: 10,
        wins: 8,
        losses: 2,
        winRate: 80,
        netWonUsd: 1000.0,
      },
    ];

    const allPlayers: LeaderboardPlayerDisplay[] = [
      ...displayedPlayers,
      {
        telegramId: "2",
        displayName: "MostGamesPlayer",
        totalGames: 200,
        wins: 100,
        losses: 100,
        winRate: 50,
        netWonUsd: 0,
      },
    ];

    const output = buildGlobalLeaderboardMessage({
      players: displayedPlayers,
      allPlayers,
    });

    expect(output).toContain("Global Leaderboard");
    expect(output).toContain("Highlights");
    expect(output).toContain("Most games played");
    expect(output).toContain("MostGamesPlayer");
  });
});

describe("selectNamedLeaderboardPlayers", () => {
  const player = (id: number, winRate: number, totalGames: number): LeaderboardPlayerDisplay => ({
    telegramId: String(id),
    displayName: `Name ${id}`,
    totalGames,
    wins: 0,
    losses: totalGames,
    winRate,
    netWonUsd: -id,
  });

  /** Records every filter call and keeps the players whose id is in `members`. */
  const recorder = (members: ReadonlySet<string>) => {
    const asked: string[][] = [];
    const filter = async (players: LeaderboardPlayerDisplay[]) => {
      asked.push(players.map((entry) => entry.telegramId));
      return players.filter((entry) => members.has(entry.telegramId));
    };
    return { asked, filter };
  };

  const ids = (players: LeaderboardPlayerDisplay[]) => players.map((entry) => entry.telegramId);

  test("returns no players when nobody is included or nobody is ranked", async () => {
    const ranked = [player(1, 50, 4), player(2, 90, 9)];
    const { asked, filter } = recorder(new Set());

    expect(await selectNamedLeaderboardPlayers(ranked, 5, 8, filter)).toEqual([]);
    expect(asked).toEqual([["1", "2"]]);
    expect(await selectNamedLeaderboardPlayers([], 5, 8, filter)).toEqual([]);
    expect(asked).toEqual([["1", "2"]]);
  });

  test("asks one batch when the champion leads every highlight", async () => {
    const ranked = Array.from({ length: 40 }, (_, index) => player(index + 1, index ? 10 : 90, 4));
    const { asked, filter } = recorder(new Set(ids(ranked)));

    const named = await selectNamedLeaderboardPlayers(ranked, 5, 8, filter);

    expect(ids(named)).toEqual(["1", "2", "3", "4", "5"]);
    expect(asked).toEqual([["1", "2", "3", "4", "5", "6", "7", "8"]]);
  });

  test("walks past excluded players and names the first included highlight winners", async () => {
    // Rank order 1..12. 1, 4, 9, 10 and 12 are included.
    const ranked = [
      player(1, 50, 4),
      player(2, 99, 99), // best everything, but excluded
      player(3, 10, 4),
      player(4, 10, 4),
      player(5, 10, 4),
      player(6, 10, 4),
      player(7, 10, 4),
      player(8, 10, 4),
      player(9, 70, 5), // ties 12 on win rate, ranked first
      player(10, 10, 30), // most games among the included players
      player(11, 80, 40), // excluded
      player(12, 70, 30), // ties 10 on games, ranked after it
    ];
    const { asked, filter } = recorder(new Set(["1", "4", "9", "10", "12"]));

    const named = await selectNamedLeaderboardPlayers(ranked, 2, 3, filter);

    expect(ids(named)).toEqual(["1", "4", "9", "10"]);
    expect(asked).toEqual([
      ["1", "2", "3"],
      ["4", "5", "6"],
      // Win rate above 50, highest first: 2, 11, 9 | 12. 2 is known, 9 is included.
      ["11", "9"],
      // Games above 4, highest first: 2, 11, 10 | 12, 9. Only 10 is new, and it is included.
      ["10"],
    ]);
  });

  test("the message from the named players is the message from every included player", async () => {
    // Few values, so ties are common. NaN never wins a comparison, 0.1 + 0.2 is just above
    // 0.3, and 100 / 3 repeats as an equal float.
    const board = fc.array(
      fc.record({
        winRate: fc.constantFrom(Number.NaN, 0, 0.3, 0.1 + 0.2, 25, 100 / 3, 50, 100),
        totalGames: fc.constantFrom(Number.NaN, 1, 2, 2.5, 4),
      }),
      { maxLength: 30 },
    );
    await fc.assert(
      fc.asyncProperty(
        board,
        fc.array(fc.boolean(), { minLength: 30, maxLength: 30 }),
        fc.integer({ min: 1, max: 7 }),
        fc.integer({ min: 1, max: 9 }),
        async (stats, include, limit, batchSize) => {
          const ranked = stats.map((entry, index) =>
            player(index + 1, entry.winRate, entry.totalGames),
          );
          const members = ranked.filter((_, index) => include[index]);
          const { asked, filter } = recorder(new Set(ids(members)));

          const named = await selectNamedLeaderboardPlayers(ranked, limit, batchSize, filter);

          const shown = members.slice(0, limit);
          const fromAll = { chatTitle: "Chat", players: shown, allPlayers: members };
          const fromNamed = {
            chatTitle: "Chat",
            players: named.slice(0, limit),
            allPlayers: named,
          };
          expect(buildLeaderboardMessage(fromNamed)).toBe(buildLeaderboardMessage(fromAll));
          expect(buildGlobalLeaderboardMessage(fromNamed)).toBe(
            buildGlobalLeaderboardMessage(fromAll),
          );
          // Only shown players and at most one player for each highlight get a name.
          expect(named.length).toBeLessThanOrEqual(shown.length + 2);
          expect(named.every((entry) => members.includes(entry))).toBe(true);
          // Each player is asked about at most once, in batches of at most batchSize.
          const flat = asked.flat();
          expect(new Set(flat).size).toBe(flat.length);
          expect(asked.every((batch) => batch.length <= batchSize)).toBe(true);
        },
      ),
      { numRuns: 500 },
    );
  });
});
