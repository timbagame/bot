import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import { PublicKey } from "#solana";
import { DEFAULT_NULL_ADDRESS, DEFAULT_TOKEN_TICKER } from "../src/utils/constants";
import { GameManager } from "../src/utils/game";
import { NetworkDetector } from "../src/utils/network-detector";
import { fake, makeTestGameManager, type GameManagerFakes } from "./helpers/fakes";

const CTX = fake<Context>({});
const GAME = new PublicKey("BPFLoader1111111111111111111111111111111111");
const GAME_ADDRESS = GAME.toBase58();
const TELEGRAM_LIMIT = 4096;

let errorSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  GameManager.resetForTest();
  errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  errorSpy.mockRestore();
  GameManager.resetForTest();
});

describe("getCompletedGameInfo", () => {
  const build = (db: GameManagerFakes["db"] = {}) => {
    const gm = makeTestGameManager({
      wallet: {
        // "w" keeps the text from being read as a number, so the output shows the exact value.
        formatTokenBalance: (value: number) => `w${value}`,
        getTokenMetadata: async () => ({ decimals: 0 }),
      },
      db,
    });
    gm["getUsernameFromTelegramId"] = async () => "Creator";
    gm.getPlayerUsername = async () => "Winner";
    return gm;
  };
  const game = (overrides: Record<string, unknown> = {}) => ({
    game_address: GAME_ADDRESS,
    game_type: "lottery",
    amount: "5",
    token_ticker: "TIMBA",
    token_mint: "MINT",
    max_players: 3,
    creator_telegram_id: "777",
    winner_address: "WinnerKey",
    ...overrides,
  });

  test("shows the amount, the creator, the tickets, the explorer link and the winner", async () => {
    const urlSpy = spyOn(NetworkDetector, "buildSolscanAccountUrl").mockReturnValue(
      "https://solscan.io/account/x?a=1&b=2",
    );
    try {
      const getGameParticipantsCount = mock((_address: string) => 2.7);
      const text = await build({ getGameParticipantsCount }).getCompletedGameInfo(CTX, game());

      expect(text).toBe(
        'Lottery <a href="https://solscan.io/account/x?a=1&amp;b=2">🔎</a> • w5 TIMBA' +
          "\nCreator: Creator • 2/3 players\n\nWinner: Winner",
      );
      expect(urlSpy).toHaveBeenCalledWith(GAME_ADDRESS);
      expect(getGameParticipantsCount).toHaveBeenCalledWith(GAME_ADDRESS);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      urlSpy.mockRestore();
    }
  });

  test("a game without an address, a ticker or a winner shows only what it has", async () => {
    const getGameParticipantsCount = mock((_address: string) => 4);
    const text = await build({ getGameParticipantsCount }).getCompletedGameInfo(
      CTX,
      game({
        game_address: undefined,
        token_ticker: undefined,
        max_players: undefined,
        winner_address: DEFAULT_NULL_ADDRESS,
      }),
    );

    expect(text.endsWith(" 🔎 • w5 WSOL\nCreator: Creator • 0 players")).toBe(true);
    expect(getGameParticipantsCount).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("a cancelled game has no winner section", async () => {
    const text = await build({ getGameParticipantsCount: () => 1 }).getCompletedGameInfo(
      CTX,
      game({ winner_address: "cancelled" }),
    );

    expect(text.endsWith("\nCreator: Creator • 1/3 players")).toBe(true);
  });

  test.each([
    ["a negative amount", -5],
    ["an amount that is not finite", Number.POSITIVE_INFINITY],
    ["an amount that is not a number", "abc"],
  ])("%s shows zero", async (_name, amount) => {
    const text = await build({ getGameParticipantsCount: () => 0 }).getCompletedGameInfo(
      CTX,
      game({ amount }),
    );

    expect(text).toContain(" • w0 TIMBA\n");
  });

  test.each([
    ["a zero capacity", 0, "3/3"],
    ["a negative capacity", -1, "3/3"],
    ["an infinite capacity", Number.POSITIVE_INFINITY, "3/3"],
    ["a stored capacity", 5, "3/5"],
  ])("%s gives the ticket line %s", async (_name, maxPlayers, tickets) => {
    const text = await build({ getGameParticipantsCount: () => 3 }).getCompletedGameInfo(
      CTX,
      game({ max_players: maxPlayers }),
    );

    expect(text.split("\n")[1]).toBe(`Creator: Creator • ${tickets} players`);
  });

  test.each([
    ["no participant list", null, "0 players"],
    ["a participant list", ["a", "b"], "2/2 players"],
  ])("without a count lookup, %s gives %s", async (_name, participants, tickets) => {
    const text = await build({ getGameParticipants: () => participants }).getCompletedGameInfo(
      CTX,
      game({ max_players: undefined }),
    );

    expect(text.split("\n")[1]).toBe(`Creator: Creator • ${tickets}`);
  });

  test("text up to the Telegram limit stays whole, and longer text is cut with an ellipsis", async () => {
    const gm = build({ getGameParticipantsCount: () => 1 });
    const info = (ticker: string) =>
      gm.getCompletedGameInfo(CTX, game({ token_ticker: ticker, winner_address: "cancelled" }));
    const baseLength = (await info("X")).length;

    const atLimit = await info("X".repeat(TELEGRAM_LIMIT - baseLength + 1));
    const overLimit = await info("X".repeat(TELEGRAM_LIMIT - baseLength + 2));

    expect(atLimit.length).toBe(TELEGRAM_LIMIT);
    expect(atLimit.endsWith(" players")).toBe(true);
    expect(overLimit.length).toBe(TELEGRAM_LIMIT);
    expect(overLimit.endsWith("…")).toBe(true);
  });
});

describe("getGameInfo", () => {
  const account = { creator: { toString: () => "CreatorKey" }, totalAmount: 0 };

  const build = (stored: unknown, creator = "Unknown", gameAccount: unknown = account) => {
    const gm = makeTestGameManager({
      program: { account: { game: { fetch: async () => gameAccount } } },
      db: { getGame: () => stored },
    });
    gm["getGameType"] = () => "lottery";
    gm["getDisplayAmountFromAccount"] = () => 5;
    spyOn(gm, "getGameCreatorUsername").mockResolvedValue(creator);
    const format = spyOn(gm, "formatGameMessage").mockResolvedValue({
      messageText: "Card",
      keyboard: [],
    });
    return { gm, format };
  };

  test.each([
    ["no stored game", null],
    ["a stored game without a ticker", { token_mint: "MINT" }],
    ["a stored game without a mint", { token_ticker: "TIMBA" }],
  ])("%s has no token information", async (_name, stored) => {
    const { gm, format } = build(stored);

    expect(await gm.getGameInfo(CTX, GAME)).toBe("Error: Game token information not found");
    expect(format).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("an unknown creator shows the creator key and an active status", async () => {
    const { gm, format } = build({ token_mint: "MINT", token_ticker: "TIMBA" });

    expect(await gm.getGameInfo(CTX, GAME)).toBe("Card");
    expect(format).toHaveBeenCalledWith(
      CTX,
      GAME,
      "lottery",
      5,
      "<code>CreatorKey</code>",
      "active",
      "TIMBA",
      undefined,
      undefined,
      undefined,
      { suppressMentions: true, gameAccount: account },
    );
  });

  test("a known creator, the stored status and winner, and the pot go to the formatter", async () => {
    const withPot = { ...account, totalAmount: "7" };
    const { gm, format } = build(
      { token_mint: "MINT", token_ticker: "TIMBA", status: "completed", winner_address: "W" },
      "@bob",
      withPot,
    );

    await gm.getGameInfo(CTX, GAME);

    expect(format.mock.calls[0]?.slice(4, 9)).toEqual(["@bob", "completed", "TIMBA", "W", 7]);
  });

  test("a failed account read logs the error and asks to try again", async () => {
    const error = new Error("rpc down");
    const gm = makeTestGameManager({
      program: {
        account: {
          game: {
            fetch: async () => {
              throw error;
            },
          },
        },
      },
    });

    expect(await gm.getGameInfo(CTX, GAME)).toBe(
      "⚠️ Unable to load this game right now. Please try again in a moment.",
    );
    expect(errorSpy).toHaveBeenCalledWith(`Error fetching game info for ${GAME_ADDRESS}:`, error);
  });
});

describe("fetchActivePublicGameEntries", () => {
  const base = Math.floor(Date.now() / 1000) + 10_000;
  const mint = (address: string) => ({ toBase58: () => address });
  const listed = (name: string, account: Record<string, unknown>) => ({
    publicKey: mint(name),
    account: { tokenMint: mint("M1"), ...account },
  });

  const build = (games: unknown[]) => {
    const getTokenMetadata = mock(async (address: string) =>
      address === "M1" ? { symbol: "ONE" } : {},
    );
    const gm = makeTestGameManager({
      program: { account: { game: { all: async () => games } } },
      wallet: { getTokenMetadata },
    });
    gm["getGameType"] = () => "lottery";
    gm["getDisplayAmountFromAccount"] = () => 5;
    return { gm, getTokenMetadata };
  };

  test("lists public games by expiry, then by creation time, with games without a timeout last", async () => {
    const { gm, getTokenMetadata } = build([
      listed("NaN", { createdAt: "abc", timeout: 10 }),
      listed("NoTimeout", { createdAt: base - 500, timeout: 0 }),
      listed("Private", { createdAt: base, timeout: 1, isPrivate: true }),
      listed("A", { createdAt: base + 100, timeout: 10 }),
      listed("T1", { createdAt: base + 50, timeout: 100 }),
      listed("B", { createdAt: base, timeout: 60 }),
      listed("T3", { createdAt: base + 70, timeout: 80 }),
      listed("T2", { createdAt: base + 30, timeout: 120 }),
    ]);

    const entries = await gm["fetchActivePublicGameEntries"]();

    expect(entries.map((entry) => entry.gameData.game_address)).toEqual([
      "B",
      "A",
      "T2",
      "T1",
      "T3",
      "NaN",
      "NoTimeout",
    ]);
    expect(getTokenMetadata).toHaveBeenCalledTimes(1);
  });

  test("each entry carries the account and the game data of an active game", async () => {
    const account = { createdAt: base, timeout: 60, tokenMint: mint("M2") };
    const { gm } = build([{ publicKey: mint("G"), account }]);

    expect(await gm["fetchActivePublicGameEntries"]()).toEqual([
      {
        account,
        gameData: {
          game_address: "G",
          game_type: "lottery",
          amount: 5,
          token_mint: "M2",
          token_ticker: DEFAULT_TOKEN_TICKER,
          status: "active",
          winner_address: undefined,
        },
      },
    ]);
  });
});
