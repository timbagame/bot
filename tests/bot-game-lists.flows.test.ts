import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import type { Update } from "grammy/types";
import type { ActiveGameListRow, GameHistoryResult, GameManager } from "../src/utils/game";
import type { TokenManager } from "../src/utils/token-manager";
import {
  answers,
  bot,
  botModule,
  buttons,
  callsTo,
  failApiMethod,
  lastCall,
  lastMessage,
  lastText,
  overrideApiMethod,
  press,
  resetCalls,
  sendText,
  texts,
  useBotHarness,
} from "./helpers/bot-harness";
import { fake, itemAt } from "./helpers/fakes";

useBotHarness();

let USER = 98_000;
const GROUP = -9_800;
let manager: ReturnType<typeof makeManager>;
let savedManager: GameManager;
let errorSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let updateId = 94_000_000;

const listing = (n: number): ActiveGameListRow => ({
  messageText: `Game ${n}`,
  keyboard: [[{ text: `Join ${n}`, callback_data: `join_${n}` }]],
  gameAddress: `Game${n}`,
});
const listings = (count: number) => Array.from({ length: count }, (_, i) => listing(i + 1));
const history = (won = 0, lost = 0, cancelled = 0) =>
  fake<GameHistoryResult>({
    won: { games: listings(won) },
    lost: { games: listings(lost) },
    cancelled: { games: listings(cancelled) },
  });

/** The list methods that the commands call, with the real signatures. */
const makeManager = () => ({
  getChatActiveGames: mock<GameManager["getChatActiveGames"]>(async () => []),
  getUserActiveGames: mock<GameManager["getUserActiveGames"]>(async () => []),
  getActivePublicGamesPage: mock<GameManager["getActivePublicGamesPage"]>(async () => ({
    games: [],
    totalGames: 0,
    page: 0,
  })),
  getUserGamesHistory: mock<GameManager["getUserGamesHistory"]>(async () => history()),
  formatGamesMessage: mock<GameManager["formatGamesMessage"]>(
    (name, _result, tab, page) => `${name}:${tab}:${page}`,
  ),
  buildGamesKeyboard: mock<GameManager["buildGamesKeyboard"]>((owner, _result, tab, page) => [
    [{ text: "Won", callback_data: `games_tab:won:${page}:${owner}` }],
    [{ text: `tab ${tab}`, callback_data: `games_refresh:${owner}` }],
  ]),
});

beforeEach(() => {
  USER += 1;
  resetCalls();
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  savedManager = botModule.__test_getGameManager();
  manager = makeManager();
  botModule.__test_setGameManager(fake<GameManager>(manager));
});

afterEach(() => {
  botModule.__test_setGameManager(savedManager);
  errorSpy.mockRestore();
  warnSpy.mockRestore();
});

/** A command sent on behalf of a channel/anonymous admin (no `from`). */
const sendAnonymous = (text: string) =>
  bot.handleUpdate(
    fake<Update>({
      update_id: ++updateId,
      message: {
        message_id: updateId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: GROUP, type: "supergroup", title: "Group" },
        sender_chat: { id: GROUP, type: "supergroup", title: "Group" },
        text,
        entities: [{ type: "bot_command", offset: 0, length: itemAt(text.split(" "), 0).length }],
      },
    }),
  );

describe("/help", () => {
  test("says a coinflip can challenge one or more people", async () => {
    await sendText("/help", { userId: USER });

    expect(itemAt(callsTo("sendMessage"), -1).payload.text.split("\n")).toContain(
      "/coinflip &lt;amount&gt; [token] [players]: Start a coinflip (or /cf); add one or more @users, or reply to someone, to challenge them",
    );
  });

  test("shows the whole guide", async () => {
    await sendText("/help", { userId: USER });

    expect(itemAt(callsTo("sendMessage"), -1).payload.text).toBe(
      [
        "<b>🎲 How to use the bot</b>",
        "",
        "<b>🎮 Games</b>",
        "/coinflip &lt;amount&gt; [token] [players]: Start a coinflip (or /cf); add one or more @users, or reply to someone, to challenge them",
        "/giveaway &lt;amount&gt; [token] [players]: Start a giveaway (or /ga)",
        "/faucet &lt;amount&gt; [token] [users]: First come, first served drop (or /rain)",
        "/active: Games in progress",
        "/public [coinflip|giveaway] [TICKER]: Browse open public games",
        "/games: Your recent games",
        "/leaderboard: Top players in this group (or /lb)",
        "/globalboard: Top players everywhere (or /gb)",
        "",
        "<b>💰 Wallet</b>",
        "/balance: Open your wallet (or /wallet)",
        "/deposit: Add funds (private chat)",
        "/withdraw &lt;address&gt; &lt;amount&gt; [token]: Send to another wallet (or /wh)",
        "/tip @user &lt;amount&gt; [token]: Tip someone, or reply to their message",
        "",
        "<b>⚙️ Chat</b>",
        "/settings: Default token, players, privacy, media, timeout and buy alerts for group admins (or /config)",
        "/oracle: Fees and game limits",
        "",
        "<b>💡 Amounts</b>",
        "• Add a token after the amount: <code>/cf 100 TIMBA 2</code>",
        "• Bet in USD: <code>/cf 12 USD</code> or <code>/cf $10 WBTC</code>",
        "• Works for tips and withdrawals too: <code>/tip @user $5 SOL</code>",
        "",
        "<i>Need another SPL token? Ask the bot admin.</i>",
      ].join("\n"),
    );
  });

  test("lists games, wallet and chat commands", async () => {
    const id = await sendText("/help", { userId: USER });

    const reply = itemAt(callsTo("sendMessage"), -1);
    expect(reply.payload.parse_mode).toBe("HTML");
    expect(reply.payload.reply_to_message_id).toBe(id);
    for (const command of ["/coinflip", "/active", "/public", "/withdraw", "/tip", "/settings"]) {
      expect(reply.payload.text).toContain(command);
    }
  });
});

describe("/settings", () => {
  test("opens the chat settings summary in groups", async () => {
    overrideApiMethod("getChatMember", (payload) => ({
      status: "administrator",
      user: { id: payload.user_id },
    }));

    const savedTokens = botModule.__test_getTokenManager();
    botModule.__test_setTokenManager(
      fake<TokenManager>({
        getChatDefaultToken: () => null,
        getDefaultToken: () => ({ tokenMint: "TimbaMint", tokenTicker: "TIMBA", decimals: 6 }),
      }),
    );
    try {
      await sendText("/settings", { userId: USER, chatId: GROUP });
    } finally {
      botModule.__test_setTokenManager(savedTokens);
    }
    expect(lastText()).toContain("<b>⚙️ Chat settings</b>");
    expect(lastText()).toContain("🪙 Token: TIMBA");
  });

  test("anonymous admins are ignored", async () => {
    const savedTokens = botModule.__test_getTokenManager();
    botModule.__test_setTokenManager(
      fake<TokenManager>({
        getChatDefaultToken: () => null,
        getDefaultToken: () => ({ tokenMint: "TimbaMint", tokenTicker: "TIMBA", decimals: 6 }),
      }),
    );
    try {
      await sendAnonymous("/settings");
    } finally {
      botModule.__test_setTokenManager(savedTokens);
    }
    expect(texts()).toHaveLength(0);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe("/active", () => {
  test("in a group lists that chat's games with pagination", async () => {
    manager.getChatActiveGames.mockImplementation(async () => listings(6));

    await sendText("/active", { userId: USER, chatId: GROUP });

    expect(manager.getChatActiveGames.mock.calls[0]?.[1]).toBe(GROUP);
    expect(lastText()).toBe("🎮 Active games (6) • Page 1/2");
    // The first page has five games. The sixth one is on the next page.
    expect(
      buttons(lastMessage())
        .map((button) => button.data)
        .filter((data) => !data.startsWith("active_list")),
    ).toEqual(["join_1", "join_2", "join_3", "join_4", "join_5", "active_page:1"]);
  });

  test("in a group without games says so", async () => {
    await sendText("/active", { userId: USER, chatId: GROUP });
    expect(lastText()).toBe("No active games in this chat.");
  });

  test("in private lists the user's own games", async () => {
    manager.getUserActiveGames.mockImplementation(async () => [listing(1)]);

    await sendText("/active", { userId: USER });

    expect(manager.getUserActiveGames.mock.calls[0]?.[1]).toBe(BigInt(USER));
    expect(lastText()).toBe("🎮 Active games (1)");
  });

  test("in private without games says so", async () => {
    await sendText("/active", { userId: USER });
    expect(lastText()).toBe("You don't have any active games.");
  });

  test("lookup failures go through the command error handler", async () => {
    manager.getUserActiveGames.mockImplementation(async () => {
      throw new Error("db offline");
    });

    await sendText("/active", { userId: USER });

    expect(errorSpy).toHaveBeenCalledWith("Error in active command:", expect.any(Error));
  });

  test("anonymous senders are ignored", async () => {
    await sendAnonymous("/active");
    expect(manager.getChatActiveGames).not.toHaveBeenCalled();
  });
});

describe("/public", () => {
  test("rejects invalid filters with usage", async () => {
    await sendText("/public coinflip giveaway", { userId: USER });
    expect(lastText()).toContain("Usage: <code>/public [coinflip|giveaway] [TICKER]</code>");
    expect(manager.getActivePublicGamesPage).not.toHaveBeenCalled();
  });

  test("reports when nothing is open, mentioning the filter", async () => {
    await sendText("/public", { userId: USER });
    expect(lastText()).toBe("No active public games found.");

    await sendText("/public ga $timba", { userId: USER });
    expect(lastText()).toBe("No active public games match Giveaway • TIMBA.");
    expect(manager.getActivePublicGamesPage.mock.calls.at(-1)?.[1]).toMatchObject({
      page: 0,
      pageSize: 5,
      filter: { gameType: "giveaway", ticker: "TIMBA" },
    });
  });

  test("a non-empty total with an empty page is still treated as empty", async () => {
    manager.getActivePublicGamesPage.mockImplementation(async () => ({
      games: [],
      totalGames: 3,
      page: 0,
    }));

    await sendText("/public", { userId: USER });

    expect(lastText()).toBe("No active public games found.");
  });

  test("lists games with filter-aware page buttons", async () => {
    manager.getActivePublicGamesPage.mockImplementation(async () => ({
      games: listings(5),
      totalGames: 7,
      page: 0,
    }));

    await sendText("/public cf", { userId: USER });

    expect(lastText()).toBe("🌐 Active Public Games (7) • Coinflip • Page 1/2");
    expect(itemAt(callsTo("sendMessage"), -1).payload.parse_mode).toBe("HTML");
    expect(buttons(lastMessage()).map((button) => button.data)).toContain(
      "public_page:1:coinflip:*",
    );
  });

  test.each([
    ["coinflip", "coinflip"],
    ["flip", "coinflip"],
    ["cf", "coinflip"],
    ["giveaway", "giveaway"],
    ["give", "giveaway"],
    ["ga", "giveaway"],
  ] as const)("the word %s filters by %s games", async (word, gameType) => {
    await sendText(`/public ${word}`, { userId: USER });

    expect(manager.getActivePublicGamesPage.mock.calls.map((call) => call[1].filter)).toEqual([
      { gameType },
    ]);
  });

  test("a third filter word is refused with the usage", async () => {
    await sendText("/public cf TIMBA BONK", { userId: USER });

    expect(lastText()).toContain("Usage: <code>/public [coinflip|giveaway] [TICKER]</code>");
    expect(manager.getActivePublicGamesPage).not.toHaveBeenCalled();
  });

  test("extra spaces around the filter are ignored", async () => {
    await sendText("/public cf ", { userId: USER });
    await sendText("/public  cf", { userId: USER });

    expect(manager.getActivePublicGamesPage.mock.calls.map((call) => call[1].filter)).toEqual([
      { gameType: "coinflip" },
      { gameType: "coinflip" },
    ]);
  });

  test("an empty total with games is still treated as empty", async () => {
    manager.getActivePublicGamesPage.mockImplementation(async () => ({
      games: listings(1),
      totalGames: 0,
      page: 0,
    }));

    await sendText("/public", { userId: USER });

    expect(lastText()).toBe("No active public games found.");
  });

  test("lookup failures go through the command error handler", async () => {
    manager.getActivePublicGamesPage.mockImplementation(async () => {
      throw new Error("db offline");
    });

    await sendText("/public", { userId: USER });

    expect(errorSpy).toHaveBeenCalledWith("Error in public command:", expect.any(Error));
  });

  test("anonymous senders are ignored", async () => {
    await sendAnonymous("/public");
    expect(manager.getActivePublicGamesPage).not.toHaveBeenCalled();
  });
});

describe("/games", () => {
  test("shows the full history on the 'all' tab using the username", async () => {
    manager.getUserGamesHistory.mockImplementation(async () => history(1, 1, 0));

    await sendText("/games", { userId: USER, username: "neo" });

    expect(lastText()).toBe("@neo:all:0");
    expect(manager.buildGamesKeyboard.mock.calls[0]?.[0]).toBe(String(USER));
    expect(itemAt(callsTo("sendMessage"), -1).payload).toMatchObject({
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: "Won", callback_data: `games_tab:won:0:${USER}` }],
          [{ text: "tab all", callback_data: `games_refresh:${USER}` }],
        ],
      },
      link_preview_options: { is_disabled: true },
    });
  });

  test("falls back to the first name when there is no username", async () => {
    manager.getUserGamesHistory.mockImplementation(async () => history(0, 1, 1));

    await sendText("/games", { userId: USER });

    expect(lastText()).toBe("Tester:all:0");
  });

  test("an empty history says so", async () => {
    await sendText("/games", { userId: USER });
    expect(lastText()).toBe("You don't have any recent games.");
  });

  test("history failures go through the command error handler", async () => {
    manager.getUserGamesHistory.mockImplementation(async () => {
      throw new Error("db offline");
    });

    await sendText("/games", { userId: USER });

    expect(errorSpy).toHaveBeenCalledWith("Error in games command:", expect.any(Error));
  });

  test("anonymous senders are ignored", async () => {
    await sendAnonymous("/games");
    expect(manager.getUserGamesHistory).not.toHaveBeenCalled();
  });
});

describe("games list callbacks", () => {
  const listEdit = (tab: string, page: number) => ({
    text: `Tester:${tab}:${page}`,
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        [{ text: "Won", callback_data: `games_tab:won:${page}:${USER}` }],
        [{ text: `tab ${tab}`, callback_data: `games_refresh:${USER}` }],
      ],
    },
    link_preview_options: { is_disabled: true },
  });

  test("switching tabs re-renders the owner's list", async () => {
    await press(`games_tab:won:12:${USER}`, { userId: USER });

    expect(itemAt(callsTo("editMessageText"), -1).payload).toMatchObject(listEdit("won", 12));
    expect(answers()).toEqual([undefined]);
  });

  test("other users cannot page someone else's list", async () => {
    await press(`games_tab:won:0:${USER}`, { userId: USER + 1 });

    expect(answers()).toEqual(["This isn't your games list."]);
    expect(callsTo("editMessageText")).toHaveLength(0);
  });

  test("list buttons with extra text are not handled", async () => {
    for (const data of [
      `xgames_tab:won:0:${USER}`,
      `games_tab:won:0:${USER}x`,
      `xgames_refresh:${USER}`,
      `games_refresh:${USER}x`,
      // The generic game handler takes other data, but it skips the list prefixes.
      `games_tab:games_refresh:${USER}`,
    ]) {
      await press(data, { userId: USER });
    }

    expect(manager.getUserGamesHistory).not.toHaveBeenCalled();
    expect(callsTo("editMessageText")).toHaveLength(0);
    expect(answers()).not.toContain("This isn't your games list.");
  });

  test("re-selecting the current tab is not an error", async () => {
    failApiMethod("editMessageText", "Bad Request: message is not modified");

    await press(`games_tab:all:0:${USER}`, { userId: USER });

    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("other edit failures are handled as callback errors", async () => {
    failApiMethod("editMessageText", "Bad Request: message to edit not found");

    await press(`games_tab:all:0:${USER}`, { userId: USER });

    expect(
      errorSpy.mock.calls.some((call: unknown[]) => String(call[0]).includes("games tab")),
    ).toBe(true);
  });

  test("the tab handler rejects malformed data", async () => {
    const answer = mock(async () => true);
    // Another callback handler takes data with a prefix first, so only a direct call reaches the check.
    for (const data of ["games_tab:bogus", `xgames_tab:won:0:${USER}`]) {
      await botModule.__test_handleGamesTabCallback(
        fake<Context>({
          from: { id: USER, is_bot: false, first_name: "U" },
          callbackQuery: { id: "cb", data },
          api: { answerCallbackQuery: answer },
        }),
      );
    }
    expect(answer.mock.calls.map((call) => JSON.stringify(call))).toEqual([
      expect.stringContaining("Invalid request."),
      expect.stringContaining("Invalid request."),
    ]);
    expect(manager.getUserGamesHistory).not.toHaveBeenCalled();
  });

  test("refreshing reloads the first page of the 'all' tab", async () => {
    await press(`games_refresh:${USER}`, { userId: USER });

    expect(itemAt(callsTo("editMessageText"), -1).payload).toMatchObject(listEdit("all", 0));
    expect(answers()).toEqual(["Refreshed!"]);
  });

  test("refreshing someone else's list is refused", async () => {
    await press(`games_refresh:${USER}`, { userId: USER + 1 });
    expect(answers()).toEqual(["This isn't your games list."]);
    expect(manager.getUserGamesHistory).not.toHaveBeenCalled();
  });

  test("refreshing an unchanged list still confirms", async () => {
    failApiMethod("editMessageText", "Bad Request: message is not modified");

    await press(`games_refresh:${USER}`, { userId: USER });

    expect(answers().at(-1)).toBe("Refreshed!");
  });

  test("refresh edit failures are handled as callback errors", async () => {
    failApiMethod("editMessageText", "Bad Request: message to edit not found");

    await press(`games_refresh:${USER}`, { userId: USER });

    expect(
      errorSpy.mock.calls.some((call: unknown[]) => String(call[0]).includes("games refresh")),
    ).toBe(true);
  });
});

describe("active and public page callbacks", () => {
  test("the list header explains how to join", async () => {
    await press(botModule.__test_ACTIVE_LIST_HEADER_CALLBACK_DATA, { userId: USER });
    expect(answers().at(-1)).toBe("Select a join button below to enter a game.");
  });

  test("active pages show the requested slice for groups and private chats", async () => {
    manager.getChatActiveGames.mockImplementation(async () => listings(7));
    await press("active_page:1", { userId: USER, chatId: GROUP });
    expect(lastText()).toBe("🎮 <b>Active games (7)</b> • Page 2/2");
    expect(itemAt(callsTo("editMessageText"), -1).payload.parse_mode).toBe("HTML");
    expect(
      buttons(lastCall("editMessageText"))
        .map((button) => button.data)
        .filter((data) => data.startsWith("join_")),
    ).toEqual(["join_6", "join_7"]);
    expect(answers().at(-1)).toBe("Page 2");

    manager.getUserActiveGames.mockImplementation(async () => [listing(1)]);
    await press("active_page:0", { userId: USER });
    expect(lastText()).toBe("🎮 <b>Active games (1)</b>");
  });

  test("active pages outside the range are refused", async () => {
    manager.getUserActiveGames.mockImplementation(async () => listings(2));

    await press("active_page:3", { userId: USER });
    await press("active_page:1", { userId: USER });

    expect(answers()).toEqual(["Invalid page.", "Invalid page."]);
  });

  test("an active page past the ninth opens", async () => {
    manager.getUserActiveGames.mockImplementation(async () => listings(61));

    await press("active_page:12", { userId: USER });

    expect(lastText()).toBe("🎮 <b>Active games (61)</b> • Page 13/13");
  });

  test("active page buttons with extra text are not handled", async () => {
    await press("xactive_page:0", { userId: USER });
    await press("active_page:0x", { userId: USER });

    expect(manager.getUserActiveGames).not.toHaveBeenCalled();
    expect(callsTo("editMessageText")).toHaveLength(0);
  });

  test("active page failures are handled as callback errors", async () => {
    manager.getUserActiveGames.mockImplementation(async () => {
      throw new Error("db offline");
    });

    await press("active_page:0", { userId: USER });

    expect(
      errorSpy.mock.calls.some((call: unknown[]) =>
        String(call[0]).includes("active page navigation"),
      ),
    ).toBe(true);
  });

  test("the active page handler validates its input", async () => {
    const answer = mock(async () => true);
    await botModule.__test_handleActivePageCallback(
      fake<Context>({
        callbackQuery: { id: "cb1", data: "active_page:x" },
        api: { answerCallbackQuery: answer },
      }),
    );
    await botModule.__test_handleActivePageCallback(
      fake<Context>({
        callbackQuery: { id: "cb2", data: "active_page:0" },
        api: { answerCallbackQuery: answer },
      }),
    );

    await botModule.__test_handleActivePageCallback(
      fake<Context>({
        callbackQuery: { id: "cb3", data: "active_page:0" },
        chat: { id: GROUP, type: "supergroup" },
        api: { answerCallbackQuery: answer },
      }),
    );
    // Another callback handler takes data with a prefix first, so only a direct call reaches the check.
    await botModule.__test_handleActivePageCallback(
      fake<Context>({
        callbackQuery: { id: "cb4", data: "xactive_page:0" },
        chat: { id: GROUP, type: "supergroup" },
        api: { answerCallbackQuery: answer },
      }),
    );

    expect(JSON.stringify(answer.mock.calls[0])).toContain("Invalid page request.");
    expect(JSON.stringify(answer.mock.calls[1])).toContain(
      "Unable to determine the active-game scope.",
    );
    expect(JSON.stringify(answer.mock.calls[2])).toContain(
      "Unable to determine the active-game scope.",
    );
    expect(JSON.stringify(answer.mock.calls[3])).toContain("Invalid page request.");
  });

  test("public pages keep their filter and show the page", async () => {
    manager.getActivePublicGamesPage.mockImplementation(async () => ({
      games: listings(2),
      totalGames: 7,
      page: 1,
    }));

    await press("public_page:1:*:TIMBA", { userId: USER });

    expect(manager.getActivePublicGamesPage.mock.calls[0]?.[1]).toMatchObject({
      page: 1,
      filter: { ticker: "TIMBA" },
    });
    expect(answers().at(-1)).toBe("Page 2");
    expect(lastText()).toBe("🌐 <b>Active Public Games (7)</b> • TIMBA • Page 2/2");
    expect(itemAt(callsTo("editMessageText"), -1).payload.parse_mode).toBe("HTML");
  });

  test("page data with text before or after it is not a public page", async () => {
    await press("public_page:0:coinflip:*zz", { userId: USER });
    await press("xpublic_page:0", { userId: USER });

    expect(manager.getActivePublicGamesPage).not.toHaveBeenCalled();
    expect(texts()).toEqual([]);
  });

  test("an emptied public list says so, with or without a filter", async () => {
    await press("public_page:0", { userId: USER });
    expect(lastText()).toBe("No active public games found.");

    await press("public_page:0:coinflip:*", { userId: USER });
    expect(lastText()).toBe("No active public games match Coinflip.");
  });

  test("a public page with games but no total, or a total but no games, is empty", async () => {
    manager.getActivePublicGamesPage.mockImplementationOnce(async () => ({
      games: listings(1),
      totalGames: 0,
      page: 0,
    }));
    await press("public_page:0", { userId: USER });
    expect(lastText()).toBe("No active public games found.");

    manager.getActivePublicGamesPage.mockImplementationOnce(async () => ({
      games: [],
      totalGames: 3,
      page: 0,
    }));
    await press("public_page:1", { userId: USER });
    expect(texts()).toEqual(["No active public games found.", "No active public games found."]);
  });

  test("an unchanged public page is not an error", async () => {
    manager.getActivePublicGamesPage.mockImplementation(async () => ({
      games: listings(1),
      totalGames: 1,
      page: 0,
    }));
    failApiMethod("editMessageText", "Bad Request: message is not modified");

    await press("public_page:0", { userId: USER });

    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("public page failures are handled as callback errors", async () => {
    manager.getActivePublicGamesPage.mockImplementation(async () => {
      throw new Error("db offline");
    });

    await press("public_page:0", { userId: USER });

    expect(
      errorSpy.mock.calls.some((call: unknown[]) =>
        String(call[0]).includes("public page navigation"),
      ),
    ).toBe(true);
  });

  test.each(["public_page:x", "xpublic_page:0", "public_page:0:coinflip"])(
    "the public page handler rejects the malformed data %s",
    async (data) => {
      const answer = mock(async () => true);
      await botModule.__test_handlePublicPageCallback(
        fake<Context>({
          callbackQuery: { id: "cb", data },
          api: { answerCallbackQuery: answer },
        }),
      );
      expect(JSON.stringify(answer.mock.calls[0])).toContain("Invalid page request.");
      expect(manager.getActivePublicGamesPage).not.toHaveBeenCalled();
    },
  );
});
