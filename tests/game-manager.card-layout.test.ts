import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Api, Context } from "grammy";
import { PublicKey } from "#solana";
import { GameManager } from "../src/utils/game";
import { formatAmount } from "../src/utils/format-amount";
import {
  makeDbStub,
  makeProgramStub,
  makeWalletStub,
  resetGameManager,
} from "./helpers/game-manager";
import { fake } from "./helpers/fakes";

const GAME = new PublicKey("BPFLoader1111111111111111111111111111111111");
const ADDRESS = GAME.toBase58();
const LIMIT = 4096;
const KEYBOARD = [
  [
    { text: "🎮 Join", callback_data: `join_${ADDRESS}` },
    { text: "🔁 Refresh", callback_data: `refresh_${ADDRESS}` },
  ],
];

type Render = {
  tickets: number;
  status?: "Active" | "Completed";
  players?: string[];
  names?: Record<string, string>;
  creator?: string;
  account?: Record<string, unknown>;
  db?: Record<string, unknown>;
  lookupFails?: boolean;
};

let warn: ReturnType<typeof spyOn>;
let error: ReturnType<typeof spyOn>;
beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => {});
  error = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
  error.mockRestore();
});

async function render(options: Render) {
  resetGameManager();
  const status = options.status ?? "Active";
  const players = options.players ?? Array.from({ length: options.tickets }, (_, i) => `${i + 1}`);
  const lookups: unknown[] = [];
  const gm = GameManager.getInstance(
    makeProgramStub({
      ticketsCount: options.tickets,
      maxTickets: 300,
      minTickets: 2,
      totalAmount: 0,
      createdAt: 1_000_000,
      timeout: 60,
      gameType: { coinflip: {} },
      ...options.account,
    }),
    makeWalletStub({
      blockTime: 1_000_030,
      tokenFormatter: (amount, decimals) =>
        formatAmount(amount, decimals, { maxFractionDigits: 6, trim: true }),
    }),
    makeDbStub({
      participants: players,
      gameOverride: { max_players: 300, min_players: 2 },
      extra: options.db,
    }),
  );
  const ctx = fake<Context>({
    chat: { id: 1, type: "supergroup" },
    api: fake<Api>({
      getChatMember: async (_chat: number, id: unknown) => {
        lookups.push(id);
        if (options.lookupFails) throw new Error("synthetic member lookup failure");
        const name = options.names?.[String(id)];
        return { user: name ? { first_name: name } : { username: `user${id}` } };
      },
    }),
  });
  const result = await gm.formatGameMessage(
    ctx,
    GAME,
    "coinflip",
    1_000_000_000,
    options.creator ?? "@creator",
    status,
    "TOK",
    status === "Completed" ? "WinnerPub" : undefined,
  );
  return { ...result, lookups };
}

const header = (tickets: number, prize: number) =>
  `<b>🪙 Coinflip 🔎 • 1 TOK</b>\nCreator: @creator • ${tickets}/300 players\nPrize pool: ${prize} TOK\n`;

describe("game card layout", () => {
  test("an active card lists its players before the status", async () => {
    const card = await render({ tickets: 3 });
    expect(card.messageText).toBe(
      header(3, 3) +
        "\n1. @user1\n2. @user2\n3. @user3\n" +
        "\nStatus: ▰▱▱▱▱▱▱▱▱▱ Ready, 297 spots left\n⏰ Expires in: 30s",
    );
    expect(card.keyboard).toEqual(KEYBOARD);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  test("a completed card drops the status and keeps one blank line before the winner", async () => {
    const card = await render({ tickets: 3, status: "Completed" });
    expect(card.messageText).toBe(
      header(3, 3) +
        "\n1. @user1\n2. @user2\n3. @user3" +
        '\n\nWinner: <a href="https://timba.cc/players/WinnerPub">Winn…rPub</a>',
    );
    expect(card.keyboard).toEqual([]);
  });

  test("an active card without tickets lists nobody, even with stored players", async () => {
    const card = await render({ tickets: 0, players: ["5"] });
    expect(card.messageText).toBe(
      header(0, 0) + "\nStatus: ▱▱▱▱▱▱▱▱▱▱ Needs 2 more players to start\n⏰ Expires in: 30s",
    );
    expect(card.lookups).toEqual([]);
  });

  test("a player whose name cannot be read is shown by the start of the Telegram ID", async () => {
    const card = await render({ tickets: 1, players: ["1234567890"], lookupFails: true });
    expect(card.messageText).toContain("\n1. Player 123456...\n");
  });

  test("a stored player row without an ID is shown as unknown", async () => {
    const card = await render({
      tickets: 1,
      db: { getGameParticipantsPreview: () => [null] },
    });
    expect(card.messageText).toContain("\n1. Player unknown...\n");
  });

  test("an unmapped wallet is shown by its address without a name lookup", async () => {
    const wallet = new PublicKey("Vote111111111111111111111111111111111111111").toBase58();
    const card = await render({ tickets: 1, account: { participants: [wallet] } });
    expect(card.messageText).toContain(`\n1. <a href="https://timba.cc/players/${wallet}">`);
    expect(card.lookups).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  test("a failed player list read is logged and the card only counts the players", async () => {
    const failure = new Error("synthetic preview failure");
    const card = await render({
      tickets: 2,
      db: {
        getGameParticipantsPreview: () => {
          throw failure;
        },
      },
    });
    expect(card.messageText).toBe(
      header(2, 2) + "\n… and 2 more\nStatus: ▰▱▱▱▱▱▱▱▱▱ Ready, 298 spots left\n⏰ Expires in: 30s",
    );
    expect(error).toHaveBeenCalledWith("Error getting player list:", failure);
  });

  test("Telegram names are read for 100 players but not for 101", async () => {
    const hundred = await render({ tickets: 100 });
    expect(hundred.lookups).toHaveLength(100);
    const more = await render({
      tickets: 101,
      db: { getPlayerDisplayName: (id: string) => `Stored ${id}` },
    });
    expect(more.lookups).toEqual([]);
    expect(more.messageText).toContain("\n1. Stored 1\n");
  });

  test("the preview reads at most 250 wallets and counts the rest", async () => {
    const wallets = Array.from({ length: 251 }, (_, i) => {
      const bytes = new Uint8Array(32);
      bytes[0] = 1 + (i % 250);
      bytes[1] = 1 + Math.floor(i / 250);
      return new PublicKey(bytes).toBase58();
    });
    const read: string[] = [];
    const card = await render({
      tickets: 251,
      account: { participants: wallets },
      db: {
        getPlayerTelegramId: (wallet: string) => {
          read.push(wallet);
          return null;
        },
      },
    });
    // Only the preview is mapped to players; the card length limit then counts the rest.
    expect(read).toEqual(wallets.slice(0, 250));
    expect(card.messageText).toContain("\n37. ");
    expect(card.messageText).toContain("\n… and 214 more\nStatus:");
  });

  test("a missing challenge reader is not an error, and a failed one is logged", async () => {
    await render({ tickets: 1 });
    expect(warn).not.toHaveBeenCalled();
    const failure = new Error("synthetic challenge failure");
    await render({
      tickets: 1,
      db: {
        getGameChallenge: () => {
          throw failure;
        },
      },
    });
    expect(warn).toHaveBeenCalledWith(`Failed to read challenge for ${ADDRESS}:`, failure);
  });
});

describe("game card length limit", () => {
  // Five players named by Telegram ID. Only the last name changes length.
  const ids = ["1", "2", "3", "4", "5"];
  const named = (lastLength: number, short = 10) =>
    Object.fromEntries(
      ids.map((id, index) => [
        id,
        (index === ids.length - 1 ? "z" : "a").repeat(
          index === ids.length - 1 ? lastLength : short,
        ),
      ]),
    );
  const lengthWith = async (lastLength: number) =>
    (await render({ tickets: 5, names: named(lastLength) })).messageText.length;

  test("a card of exactly the limit keeps every player", async () => {
    const base = await lengthWith(1);
    const exact = await render({ tickets: 5, names: named(1 + LIMIT - base) });
    expect(exact.messageText).toHaveLength(LIMIT);
    expect(exact.messageText).toContain("\n5. zzz");
    expect(exact.messageText.endsWith("Expires in: 30s")).toBe(true);
  });

  test("one character over the limit drops the last player and counts it", async () => {
    const base = await lengthWith(1);
    const over = await render({ tickets: 5, names: named(2 + LIMIT - base) });
    expect(over.messageText).not.toContain("\n5. ");
    expect(over.messageText).toContain("\n4. aaaaaaaaaa\n\n… and 1 more\nStatus:");
    expect(over.messageText.endsWith("Expires in: 30s")).toBe(true);
  });

  test("a shortened card of exactly the limit keeps the remaining players", async () => {
    // The last name alone is over the limit, so the card drops it and counts it.
    const reference = await render({ tickets: 5, names: named(5000) });
    expect(reference.messageText).toContain("\n4. aaaaaaaaaa\n\n… and 1 more\n");
    // Pad the first name until the shortened card is exactly the limit.
    const names = named(5000);
    names["1"] = "a".repeat(10 + LIMIT - reference.messageText.length);
    const exact = await render({ tickets: 5, names });
    expect(exact.messageText).toHaveLength(LIMIT);
    expect(exact.messageText).toContain("\n4. aaaaaaaaaa\n\n… and 1 more\n");
    expect(exact.messageText.endsWith("Expires in: 30s")).toBe(true);
  });

  test("a header longer than the limit counts every player and is cut with an ellipsis", async () => {
    const short = await render({ tickets: 3, creator: "@c" });
    const listLength = "\n1. @user1\n2. @user2\n3. @user3\n".length;
    // The card without its list is 30 characters over the limit.
    const creator =
      "@c" +
      "x".repeat(LIMIT + 30 - (short.messageText.length - listLength) - "\n… and 3 more".length);
    const card = await render({ tickets: 3, creator });
    expect(card.messageText).toHaveLength(LIMIT);
    expect(card.messageText.endsWith("…")).toBe(true);
    expect(card.messageText).toContain("\n… and 3 more\nStatus:");
    expect(card.messageText).not.toContain("1. @user1");
  });
});
