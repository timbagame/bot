import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  botModule,
  callsTo,
  lastCall,
  lastText,
  overrideApiMethod,
  resetCalls,
  restoreStubs,
  sendText,
  stub,
  texts,
  useBotHarness,
  wallet,
} from "./helpers/bot-harness";
import { itemAt } from "./helpers/fakes";
import * as priceService from "../src/utils/price-service";
import {
  buildEmptyGlobalLeaderboardMessage,
  buildEmptyLeaderboardMessage,
} from "../src/utils/leaderboard-ui";
import { WSOL_MINT } from "../src/utils/constants";
import { GameManager } from "../src/utils/game";
import {
  makeDbStub,
  makeProgramStub,
  makeWalletStub,
  resetGameManager,
} from "./helpers/game-manager";

useBotHarness();

const CHAT = -1_009_900;
const TOKEN = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

const row = (telegramId: string, overrides: Record<string, unknown> = {}) => ({
  telegramId,
  totalGames: 4,
  gamesWon: 3,
  gamesCreated: 2,
  gamesJoined: 2,
  totalVolume: 10,
  winRate: 75,
  netAmountByToken: { SOL: 1_000_000_000 },
  ...overrides,
});

let savedGameDb: any;
let savedGameManager: any;
let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
let priceSpy: ReturnType<typeof spyOn>;
let fakeDb: any;

beforeEach(() => {
  resetCalls();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  savedGameDb = botModule.__test_getGameDatabase();
  savedGameManager = botModule.gameManager;
  fakeDb = {
    getLeaderboardStats: mock((): any[] => []),
    getGlobalLeaderboardStats: mock((): any[] => []),
    getCachedMemberships: mock(() => new Map<string, boolean>()),
    saveMembershipCacheBatch: mock(() => {}),
  };
  botModule.__test_setGameDatabase(fakeDb);
  botModule.__test_setGameManager({
    getLeaderboardDisplayName: async (_ctx: unknown, id: string) => {
      if (id === "999") throw new Error("lookup failed");
      return `@user${id}`;
    },
  } as any);
  priceSpy = spyOn(priceService, "getUsdPrice").mockImplementation((async ({
    tokenMint,
  }: {
    tokenMint: string;
  }) => (tokenMint === WSOL_MINT ? { price: 100 } : { price: 0.5 })) as any);
  stub(wallet, "getTokenMetadata", async () => ({ decimals: 2 }));
});

afterEach(() => {
  botModule.__test_setGameDatabase(savedGameDb);
  botModule.__test_setGameManager(savedGameManager);
  priceSpy.mockRestore();
  restoreStubs();
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

/** Names carry a word joiner after "@" so they never ping anyone. */
const plain = () => itemAt(texts(), -1).replaceAll("\u2060", "");

const lb = () => sendText("/lb", { userId: 5, chatId: CHAT });
const gb = () => sendText("/gb", { userId: 5, chatId: CHAT });

/** The board is HTML and answers the command message. */
const expectBoardReply = (command: number, text: string) =>
  expect(lastCall("sendMessage")?.payload).toEqual({
    chat_id: CHAT,
    text,
    parse_mode: "HTML",
    reply_to_message_id: command,
  });

describe("/leaderboard", () => {
  test("is only available in groups", async () => {
    await sendText("/leaderboard", { userId: 5 });
    expect(lastText()).toBe("❌ Leaderboard is only available in group chats.");
  });

  test("shows an empty board without statistics or active players", async () => {
    expectBoardReply(await lb(), buildEmptyLeaderboardMessage());

    fakeDb.getLeaderboardStats.mockImplementation(() => [row("1", { totalGames: 0 })]);
    expectBoardReply(await lb(), buildEmptyLeaderboardMessage());
    // Without players, Telegram gets no membership check and nothing is cached.
    expect(callsTo("getChatMember")).toEqual([]);
    expect(fakeDb.saveMembershipCacheBatch).not.toHaveBeenCalled();
  });

  test("shows only the top 5 members", async () => {
    const ids = ["1", "2", "3", "4", "5", "6"];
    fakeDb.getLeaderboardStats.mockImplementation(() =>
      ids.map((id, index) => row(id, { netAmountByToken: { SOL: (10 - index) * 1_000_000_000 } })),
    );
    fakeDb.getCachedMemberships.mockImplementation(() => new Map(ids.map((id) => [id, true])));

    await lb();

    expect(plain()).toContain("5. <b>@user5</b>");
    expect(plain()).not.toContain("<b>@user6</b>");
  });

  test("ranks group members by net USD and caches only definitive membership answers", async () => {
    fakeDb.getLeaderboardStats.mockImplementation(() => [
      row("1", { netAmountByToken: { SOL: 1_000_000_000 } }),
      row("2", { netAmountByToken: { [TOKEN]: 10_000 } }),
      row("3"),
      row("4"),
      row("5"),
      row("999", { netAmountByToken: { SOL: -500_000_000 } }),
    ]);
    fakeDb.getCachedMemberships.mockImplementation(() => new Map([["1", true]]));
    overrideApiMethod("getChatMember", (payload) => {
      switch (payload.user_id) {
        case 2:
          return { status: "restricted", is_member: true, user: { id: 2 } };
        case 3:
          return { status: "kicked", user: { id: 3 } };
        case 4:
          return { ok: false, error_code: 400, description: "Bad Request: user not found" };
        case 5:
          return { ok: false, error_code: 429, description: "Too Many Requests" };
        default:
          return { status: "member", user: { id: payload.user_id } };
      }
    });

    const command = await lb();

    expect(fakeDb.getCachedMemberships.mock.calls).toEqual([
      // Ranked by net USD before the membership check.
      [CHAT, ["1", "3", "4", "5", "2", "999"], 30 * 60 * 1000],
    ]);
    expectBoardReply(command, itemAt(texts(), -1));
    const text = plain();
    expect(text).toContain("🏆 <b>Test Group</b> [30D]");
    expect(text).toContain("1. 🥇 <b>@user1</b>\n+$100.00");
    expect(text).toContain("2. 🥈 <b>@user2</b>\n+$50.00");
    expect(text).toContain("3. 🥉 <b>Player 999</b>\n-$50.00");
    expect(text).not.toContain("@user3");
    const cached = (fakeDb.saveMembershipCacheBatch.mock.calls[0] as any[])[1];
    expect(cached.map((entry: any) => [entry.telegramId, entry.isMember]).sort()).toEqual([
      ["2", true],
      ["3", false],
      ["4", false],
      ["999", true],
    ]);
  });

  test("admins and creators are members, and a failed check is logged and leaves the player off", async () => {
    fakeDb.getLeaderboardStats.mockImplementation(() => [
      row("1", { netAmountByToken: { SOL: 3_000_000_000 } }),
      row("2", { netAmountByToken: { SOL: 2_000_000_000 } }),
      row("3", { netAmountByToken: { SOL: 1_000_000_000 } }),
      row("4"),
    ]);
    overrideApiMethod("getChatMember", (payload) => {
      if (payload.user_id === 3) throw null;
      if (payload.user_id === 4) return { status: "restricted", is_member: false, user: { id: 4 } };
      return {
        status: payload.user_id === 1 ? "administrator" : "creator",
        user: { id: payload.user_id },
      };
    });

    await lb();

    const text = plain();
    expect(text).toContain("1. 🥇 <b>@user1</b>");
    expect(text).toContain("2. 🥈 <b>@user2</b>");
    expect(text).not.toContain("@user3");
    expect(text).not.toContain("@user4");
    expect(
      warnSpy.mock.calls.some((call: unknown[]) => call[0] === "Could not check membership for 3:"),
    ).toBe(true);
    // Only answers are cached: the restricted non-member is, the thrown null is not.
    const cached = (fakeDb.saveMembershipCacheBatch.mock.calls[0] as any[])[1];
    expect(cached.map((entry: any) => entry.telegramId).sort()).toEqual(["1", "2", "4"]);
  });

  test("an empty board when nobody is still a member", async () => {
    fakeDb.getLeaderboardStats.mockImplementation(() => [row("1")]);
    overrideApiMethod("getChatMember", () => ({ status: "left", user: { id: 1 } }));

    expectBoardReply(await lb(), buildEmptyLeaderboardMessage());
  });

  test("administrators and owners count as members, and a restricted non-member does not", async () => {
    fakeDb.getLeaderboardStats.mockImplementation(() => [row("6"), row("7"), row("8")]);
    const statuses: Record<number, object> = {
      6: { status: "administrator" },
      7: { status: "creator" },
      8: { status: "restricted", is_member: false },
    };
    overrideApiMethod("getChatMember", (payload) => ({
      ...statuses[payload.user_id],
      user: { id: payload.user_id },
    }));

    await lb();

    expect(fakeDb.saveMembershipCacheBatch.mock.calls).toEqual([
      [
        CHAT,
        [
          { telegramId: "6", isMember: true },
          { telegramId: "7", isMember: true },
          { telegramId: "8", isMember: false },
        ],
      ],
    ]);
    expect(plain()).toContain("@user6");
    expect(plain()).not.toContain("@user8");
  });

  test("tokens without metadata or price are left out of the USD total", async () => {
    fakeDb.getLeaderboardStats.mockImplementation(() => [
      row("1", { netAmountByToken: { [TOKEN]: 100 } }),
    ]);
    stub(wallet, "getTokenMetadata", async () => {
      throw new Error("no metadata");
    });

    await lb();

    expect(plain()).toContain("<b>@user1</b>\n$0 •");
    expect(
      warnSpy.mock.calls.some((call: unknown[]) =>
        String(call[0]).includes(`Could not get price for token ${TOKEN}`),
      ),
    ).toBe(true);
  });

  test("reports failures", async () => {
    fakeDb.getLeaderboardStats.mockImplementation(() => {
      throw new Error("db locked");
    });

    await lb();

    expect(errorSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      "Error generating leaderboard:",
      "Error in leaderboard command:",
    ]);
    expect(logSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      `🏆 Generating leaderboard for chat ${CHAT}`,
    ]);
  });
});

describe("/globalboard", () => {
  test("shows an empty board without statistics or active players", async () => {
    expectBoardReply(await gb(), buildEmptyGlobalLeaderboardMessage());

    fakeDb.getGlobalLeaderboardStats.mockImplementation(() => [row("1", { totalGames: 0 })]);
    expectBoardReply(await gb(), buildEmptyGlobalLeaderboardMessage());
  });

  test("values each token at its price and decimals, and shows wins, losses and win rate", async () => {
    const NO_DECIMALS = "NoDecimals111111111111111111111111111111111";
    const NO_METADATA = "NoMetadata111111111111111111111111111111111";
    const ENDLESS = "EndlessPrice1111111111111111111111111111111";
    const NEGATIVE = "NegativePrice111111111111111111111111111111";
    const NO_PRICE = "NoPrice111111111111111111111111111111111111";
    const prices: Record<string, number> = { [ENDLESS]: Infinity, [NEGATIVE]: -1 };
    priceSpy.mockImplementation(async ({ tokenMint }: { tokenMint: string }) =>
      tokenMint === NO_PRICE
        ? null
        : { price: prices[tokenMint] ?? (tokenMint === WSOL_MINT ? 100 : 0.5) },
    );
    stub(wallet, "getTokenMetadata", async (mint: string) =>
      mint === NO_METADATA ? undefined : { decimals: mint === NO_DECIMALS ? null : 2 },
    );
    fakeDb.getGlobalLeaderboardStats.mockImplementation(() => [
      row("1", { netAmountByToken: { [WSOL_MINT]: 2_000_000_000 } }),
      row("2", { netAmountByToken: { [NO_DECIMALS]: 5_000_000_000 } }),
      row("3", { netAmountByToken: { [NO_METADATA]: 3_000_000_000 } }),
      row("4", { netAmountByToken: { [ENDLESS]: 100, SOL: 10_000_000 } }),
      row("5", { netAmountByToken: { [NEGATIVE]: 100, [NO_PRICE]: 100, SOL: 5_000_000 } }),
    ]);

    await gb();

    // A token with no price, an endless price or a negative price adds 0 USD.
    const text = plain();
    expect(text).toContain("1. 🥇 <b>@user1</b>\n+$200.00 • 3 wins • 1 loss • 75% WR");
    expect(text).toContain("2. 🥈 <b>@user2</b>\n+$2.50 • 3 wins • 1 loss • 75% WR");
    expect(text).toContain("3. 🥉 <b>@user3</b>\n+$1.50 • 3 wins • 1 loss • 75% WR");
    expect(text).toContain("4. <b>@user4</b>\n+$1.00 • 3 wins • 1 loss • 75% WR");
    expect(text).toContain("5. <b>@user5</b>\n+$0.5000 • 3 wins • 1 loss • 75% WR");
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("the result is logged with the player counts", async () => {
    fakeDb.getGlobalLeaderboardStats.mockImplementation(() => [row("1"), row("2")]);

    await gb();

    expect(logSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      "🌐 Generating global leaderboard",
      "✅ Global leaderboard generated with 2 players (2 named, 2 total)",
    ]);
  });

  test("a player whose name cannot be read is shown by id, and the failure is logged", async () => {
    fakeDb.getGlobalLeaderboardStats.mockImplementation(() => [row("999")]);

    await gb();

    expect(plain()).toContain("1. 🥇 <b>Player 999</b>");
    expect(warnSpy.mock.calls).toEqual([
      ["Could not get username for 999:", new Error("lookup failed")],
    ]);
  });

  test("shows only the top 5 players", async () => {
    fakeDb.getGlobalLeaderboardStats.mockImplementation(() =>
      ["1", "2", "3", "4", "5", "6"].map((id, index) =>
        row(id, { netAmountByToken: { SOL: (10 - index) * 1_000_000_000 } }),
      ),
    );

    const command = await gb();

    expectBoardReply(command, itemAt(texts(), -1));
    expect(plain()).toContain("5. <b>@user5</b>");
    expect(plain()).not.toContain("<b>@user6</b>");
  });

  test("ranks every player without membership checks", async () => {
    fakeDb.getGlobalLeaderboardStats.mockImplementation(() => [
      row("7", { netAmountByToken: { SOL: -100 } }),
      row("8", { netAmountByToken: { SOL: 2_000_000_000 } }),
    ]);

    await gb();

    const text = plain();
    expect(text).toContain("Global Leaderboard");
    expect(text.indexOf("@user8")).toBeLessThan(text.indexOf("@user7"));
    expect(fakeDb.getCachedMemberships).not.toHaveBeenCalled();
  });

  test("reports failures", async () => {
    fakeDb.getGlobalLeaderboardStats.mockImplementation(() => {
      throw new Error("db locked");
    });

    await gb();

    expect(errorSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      "Error generating global leaderboard:",
      "Error in globalboard command:",
    ]);
    expect(logSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      "🌐 Generating global leaderboard",
    ]);
  });
});

describe("leaderboard lookups", () => {
  /**
   * 40 players in SQLite order 101..140. Net USD falls with the id, but 140 has the most.
   * 125 has the best win rate and 130 has played the most games. The message names
   * 140, 101, 102, 103 and 104 in the rows, and 125 and 130 in the highlights.
   */
  const manyPlayers = () =>
    Array.from({ length: 40 }, (_, index) => {
      const id = 101 + index;
      if (id === 140) {
        return row("140", {
          netAmountByToken: { SOL: 100_000_000_000 },
          totalGames: 4,
          gamesWon: 2,
          winRate: 50,
        });
      }
      const netAmountByToken = { SOL: (40 - index) * 10_000_000 };
      if (id === 125)
        return row("125", { netAmountByToken, totalGames: 10, gamesWon: 9, winRate: 90 });
      if (id === 130)
        return row("130", { netAmountByToken, totalGames: 50, gamesWon: 25, winRate: 50 });
      return row(String(id), { netAmountByToken, totalGames: 4, gamesWon: 2, winRate: 50 });
    });
  const NAMED = ["101", "102", "103", "104", "125", "130", "140"];

  // The real name lookup, which asks Telegram with getChatMember.
  const useRealNameLookup = () => {
    resetGameManager();
    botModule.__test_setGameManager(
      GameManager.getInstance(makeProgramStub(), makeWalletStub(), makeDbStub()),
    );
  };

  const askedIds = () =>
    callsTo("getChatMember")
      .map((call) => String(call.payload.user_id))
      .sort();

  const expectBoard = (text: string, ids: string[]) => {
    const rows = ids.map(
      (id, index) => `${index + 1}. ${["🥇 ", "🥈 ", "🥉 "][index] ?? ""}<b>@u${id}</b>`,
    );
    let position = -1;
    for (const rowStart of rows) {
      const next = text.indexOf(rowStart);
      expect(next).toBeGreaterThan(position);
      position = next;
    }
    expect(text).toContain(`${rows[0]}\n+$10.0k • 2 wins • 2 losses • 50% WR`);
    expect(text).toContain("• Best win rate: <b>@u125</b> (90%)");
    expect(text).toContain("• Most games played: <b>@u130</b> (50)");
  };

  beforeEach(() => {
    useRealNameLookup();
    overrideApiMethod("getChatMember", (payload) => ({
      status: payload.user_id <= 110 && payload.user_id >= 105 ? "left" : "member",
      user: { id: payload.user_id, username: `u${payload.user_id}` },
    }));
  });

  afterEach(() => {
    resetGameManager();
  });

  test("/globalboard looks up names only for the players that the message shows", async () => {
    fakeDb.getGlobalLeaderboardStats.mockImplementation(manyPlayers);

    await gb();

    expectBoard(plain(), ["140", "101", "102", "103", "104"]);
    expect(askedIds()).toEqual(NAMED);
  });

  test("/leaderboard looks up names only for the players that the message shows", async () => {
    fakeDb.getLeaderboardStats.mockImplementation(manyPlayers);
    fakeDb.getCachedMemberships.mockImplementation(
      (_chatId: number, ids: string[]) => new Map(ids.map((id) => [id, true])),
    );

    await lb();

    expectBoard(plain(), ["140", "101", "102", "103", "104"]);
    expect(askedIds()).toEqual(NAMED);
    expect(fakeDb.saveMembershipCacheBatch).not.toHaveBeenCalled();
  });

  test("/leaderboard checks membership only until the shown members and highlights are found", async () => {
    fakeDb.getLeaderboardStats.mockImplementation(manyPlayers);
    // 101..104 are members, 105..110 left the chat, so the rows go on to 111..114.
    const shown = ["140", "101", "102", "103", "104"];

    await lb();

    expectBoard(plain(), shown);
    const membershipChecks = [
      // The first batch of 8 in rank order: 140, then 101..107.
      "140",
      "101",
      "102",
      "103",
      "104",
      "105",
      "106",
      "107",
      // One for each highlight: the only players above the champion's win rate and games.
      "125",
      "130",
    ];
    expect(askedIds()).toEqual([...membershipChecks, ...NAMED].sort());
    const cached = fakeDb.saveMembershipCacheBatch.mock.calls.flatMap((call: any[]) => call[1]);
    expect(cached).toHaveLength(membershipChecks.length);
    expect(logSpy.mock.calls.map((call: unknown[]) => String(call[0])).at(-1)).toBe(
      `✅ Leaderboard generated for chat ${CHAT} with 5 players (7 named, 0 cached memberships, 10 API checks, 40 candidates)`,
    );
  });

  test("/leaderboard skips players who left and still finds the top player at the end", async () => {
    // In SQLite order the top player is last, and 101..110 left the chat.
    fakeDb.getLeaderboardStats.mockImplementation(manyPlayers);
    overrideApiMethod("getChatMember", (payload) => ({
      status: payload.user_id <= 110 ? "left" : "member",
      user: { id: payload.user_id, username: `u${payload.user_id}` },
    }));

    await lb();

    expectBoard(plain(), ["140", "111", "112", "113", "114"]);
  });
});

describe("leaderboard text", () => {
  const smallBoard = () => [
    row("1", { netAmountByToken: { SOL: 1_000_000_000 } }),
    row("2", { netAmountByToken: { [TOKEN]: 10_000 }, totalGames: 2, gamesWon: 2, winRate: 100 }),
    row("3", {
      netAmountByToken: { SOL: -500_000_000 },
      totalGames: 9,
      gamesWon: 3,
      winRate: 100 / 3,
    }),
    row("999", { netAmountByToken: { SOL: 0 }, totalGames: 1, gamesWon: 0, winRate: 0 }),
  ];
  // 5 ties 2 on win rate, and 7 ties 6 on games. Both highlights name the player ranked first.
  const tiedBoard = () => [
    ...smallBoard(),
    row("4", { netAmountByToken: { SOL: -600_000_000 } }),
    row("5", { netAmountByToken: { SOL: -700_000_000 }, totalGames: 3, gamesWon: 3, winRate: 100 }),
    row("6", {
      netAmountByToken: { SOL: -800_000_000 },
      totalGames: 12,
      gamesWon: 1,
      winRate: 100 / 12,
    }),
    row("7", {
      netAmountByToken: { SOL: -900_000_000 },
      totalGames: 12,
      gamesWon: 2,
      winRate: 100 / 6,
    }),
  ];
  // The text that origin/main sends for the same boards.
  const rows =
    "1. 🥇 <b>@user1</b>\n+$100.00 • 3 wins • 1 loss • 75% WR\n\n" +
    "2. 🥈 <b>@user2</b>\n+$50.00 • 2 wins • 0 losses • 100% WR\n\n" +
    "3. 🥉 <b>Player 999</b>\n$0 • 0 wins • 1 loss • 0% WR\n\n" +
    "4. <b>@user3</b>\n-$50.00 • 3 wins • 6 losses • 33.3% WR";
  const smallText =
    `${rows}\n\n<b>Highlights</b>\n` +
    "• Best win rate: <b>@user2</b> (100%)\n• Most games played: <b>@user3</b> (9)";
  const tiedText =
    `${rows}\n\n5. <b>@user4</b>\n-$60.00 • 3 wins • 1 loss • 75% WR\n\n<b>Highlights</b>\n` +
    "• Best win rate: <b>@user2</b> (100%)\n• Most games played: <b>@user6</b> (12)";

  test.each([
    ["a small board", smallBoard, smallText],
    ["a board with highlight ties below the shown rows", tiedBoard, tiedText],
  ])("is the same as before for %s", async (_name, board, text) => {
    fakeDb.getLeaderboardStats.mockImplementation(board);
    fakeDb.getGlobalLeaderboardStats.mockImplementation(board);

    await lb();
    expect(plain()).toBe(`🏆 <b>Test Group</b> [30D]\n\n${text}`);

    await gb();
    expect(plain()).toBe(`🌐 <b>Global Leaderboard</b> [30D]\n\n${text}`);
  });
});
