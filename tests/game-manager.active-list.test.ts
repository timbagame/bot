import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { PublicKey } from "#solana";
import type { Context } from "grammy";
import { GameManager } from "../src/utils/game";
import { fake, makeTestGameManager } from "./helpers/fakes";
import { DEFAULT_TOKEN_TICKER } from "../src/utils/constants";

const A = new PublicKey("BPFLoader1111111111111111111111111111111111").toBase58();
const B = new PublicKey("Vote111111111111111111111111111111111111111").toBase58();

let warn: ReturnType<typeof spyOn>;
let error: ReturnType<typeof spyOn>;
beforeEach(() => {
  GameManager.resetForTest();
  warn = spyOn(console, "warn").mockImplementation(() => undefined);
  error = spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  error.mockRestore();
  GameManager.resetForTest();
});

// The list builder and the batch read are private. Typed bracket access calls them, so a
// changed signature breaks the build.
const manager = (game: unknown) => makeTestGameManager({ program: { account: { game } } });

describe("batch game account read", () => {
  test("reads each valid address once and keeps only the answers it got", async () => {
    const reads: string[][] = [];
    const gm = manager({
      fetchMultiple: async (keys: PublicKey[]) => {
        reads.push(keys.map((key) => key.toBase58()));
        return [{ id: "a" }, null];
      },
    });
    const map = await gm["fetchGameAccountsBatch"]([A, "not a key", B, A, "x"]);
    expect(reads).toEqual([[A, B]]);
    expect([...map.entries()]).toEqual([
      [A, { id: "a" }],
      [B, null],
    ]);
  });

  test("an answer without an entry is left out for a single lookup", async () => {
    const gm = manager({ fetchMultiple: async () => [undefined, { id: "b" }] });
    const map = await gm["fetchGameAccountsBatch"]([A, B]);
    expect([...map.entries()]).toEqual([[B, { id: "b" }]]);
  });

  test.each([
    ["no addresses", { fetchMultiple: async () => [{}] }, []],
    ["only invalid addresses", { fetchMultiple: async () => [{}] }, ["bad"]],
    ["no batch reader", {}, [A]],
    ["no account reader", undefined, [A]],
  ])("%s reads nothing", async (_name, game, addresses) => {
    const gm = manager(game);
    expect((await gm["fetchGameAccountsBatch"](addresses)).size).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  test("a failed batch read is logged and leaves every game to a single lookup", async () => {
    const failure = new Error("synthetic batch failure");
    const gm = manager({
      fetchMultiple: async () => {
        throw failure;
      },
    });
    expect((await gm["fetchGameAccountsBatch"]([A])).size).toBe(0);
    expect(warn).toHaveBeenCalledWith(
      "Batch game account lookup failed; falling back to single lookups:",
      failure,
    );
  });
});

describe("active game list", () => {
  type Row = Record<string, unknown> | null;
  const list = async (rows: Row[], game: Record<string, unknown> = {}) => {
    const gm = manager({ fetchNullable: async () => ({ ticketsCount: 1 }), ...game });
    const formatCalls: unknown[][] = [];
    gm.getGameCreatorUsername = async () => "@creator";
    gm.formatGameMessage = async (...args: unknown[]) => {
      formatCalls.push(args.slice(2));
      return { messageText: "card", keyboard: [["k"]] };
    };
    const result = await gm["formatActiveGamesList"](fake<Context>({}), rows);
    return { result, formatCalls };
  };

  test("rows without an address are skipped before any account read", async () => {
    const batch: string[][] = [];
    const { result, formatCalls } = await list([null, {}, { game_address: "" }], {
      fetchMultiple: async (keys: PublicKey[]) => batch.push(keys.map(String)),
    });
    expect(result).toEqual([]);
    expect(formatCalls).toEqual([]);
    expect(batch).toEqual([]);
  });

  test("missing row fields use the game, zero amount, active status, and token defaults", async () => {
    const account = { ticketsCount: 2, maxTickets: 4, minTickets: 2 };
    const { result, formatCalls } = await list([{ game_address: A, game_account: account }]);
    expect(formatCalls).toEqual([
      [
        "game",
        0,
        "@creator",
        "active",
        DEFAULT_TOKEN_TICKER,
        undefined,
        undefined,
        undefined,
        { suppressMentions: true, gameAccount: account },
      ],
    ]);
    expect(result).toEqual([
      {
        messageText: "card",
        keyboard: [["k"]],
        gameAddress: A,
        currentTickets: 2,
        maxTickets: 4,
        minTickets: 2,
      },
    ]);
  });

  test("row fields are passed to the card, and the token mint stands in for a ticker", async () => {
    const account = { ticketsCount: 1 };
    const row = {
      game_address: A,
      game_account: account,
      game_type: "giveaway",
      amount: "5",
      status: "completed",
      token_mint: "MINT",
      winner_address: "W",
    };
    const { formatCalls } = await list([row, { ...row, token_ticker: "TOK" }]);
    expect(formatCalls.map((call) => call.slice(0, 6))).toEqual([
      ["giveaway", 5, "@creator", "completed", "MINT", "W"],
      ["giveaway", 5, "@creator", "completed", "TOK", "W"],
    ]);
  });

  test("a broken amount is zero", async () => {
    const { formatCalls } = await list([{ game_address: A, game_account: {}, amount: "x" }]);
    expect(formatCalls[0]?.[1]).toBe(0);
  });

  test("a card that fails is logged with its address and left out", async () => {
    const gm = manager({});
    const failure = new Error("synthetic card failure");
    gm.getGameCreatorUsername = async () => {
      throw failure;
    };
    const rows = await gm["formatActiveGamesList"](fake<Context>({}), [
      { game_address: A, game_account: {} },
    ]);
    expect(rows).toEqual([]);
    expect(warn).toHaveBeenCalledWith(`Failed to format active game ${A}:`, failure);
  });
});
