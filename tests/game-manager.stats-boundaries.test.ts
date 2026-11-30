import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { PublicKey } from "#solana";
import { GameManager } from "../src/utils/game";
import type { GameDatabase } from "../src/utils/game-database";
import type { TimbaProgram } from "../src/utils/timba-program";
import { makeTestGameManager, type FakeMembers } from "./helpers/fakes";

// No public call returns these stats: formatGameMessage only shows them as message text.
// Typed bracket access calls the private builders, so a changed signature breaks the build.

const GAME = new PublicKey("BPFLoader1111111111111111111111111111111111");
const KEY_A = new PublicKey("BPFLoader2111111111111111111111111111111111").toBase58();
const KEY_B = new PublicKey("Vote111111111111111111111111111111111111111").toBase58();
const KEY_C = new PublicKey("Stake11111111111111111111111111111111111111").toBase58();

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  GameManager.resetForTest();
  warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});

const unavailable = (amount: bigint) => ({
  currentTickets: 0,
  maxTickets: 0,
  minTickets: 0,
  totalPot: amount,
  expirationInfo: "",
  tokenMint: undefined,
  participantAddresses: [],
  stateUnavailable: true,
});

function completedManager(
  game: Record<string, unknown> | null,
  players: string[],
  addresses?: string[],
) {
  const db: FakeMembers<GameDatabase> = {
    getGame: () => game,
    getGameParticipants: () => players,
  };
  if (addresses) db.getGameParticipantAddresses = () => addresses;
  return makeTestGameManager({ db });
}

describe("completed game stats", () => {
  const cases: Array<{
    name: string;
    game: Record<string, unknown> | null;
    players?: string[];
    addresses?: string[];
    pot?: number | bigint;
    expected: Record<string, unknown>;
  }> = [
    {
      name: "stored limits and a coinflip pot from three players",
      game: { max_players: "5", min_players: "2", game_type: "coinflip", token_mint: "MINT" },
      players: ["1", "2", "3"],
      expected: {
        currentTickets: 3,
        maxTickets: 5,
        minTickets: 2,
        totalPot: 30n,
        tokenMint: "MINT",
      },
    },
    {
      name: "invalid limits fall back to the player count",
      game: { max_players: "abc", min_players: 0, game_type: "coinflip" },
      players: ["1", "2", "3"],
      expected: { currentTickets: 3, maxTickets: 3, minTickets: 3, totalPot: 30n },
    },
    {
      name: "zero limits fall back to the player count",
      game: { max_players: 0, min_players: 0, game_type: "coinflip" },
      players: ["1", "2"],
      expected: { currentTickets: 2, maxTickets: 2, minTickets: 2, totalPot: 20n },
    },
    {
      name: "negative limits fall back to the player count",
      game: { max_players: -4, min_players: -1 },
      players: ["1", "2"],
      expected: { currentTickets: 2, maxTickets: 2, minTickets: 2, totalPot: 20n },
    },
    {
      name: "a missing minimum uses the smaller of players and maximum",
      game: { max_players: 6 },
      players: ["1", "2"],
      expected: { currentTickets: 2, maxTickets: 6, minTickets: 2, totalPot: 20n },
    },
    {
      name: "a missing minimum cannot exceed a stored maximum",
      game: { max_players: 2 },
      players: ["1", "2", "3", "4"],
      expected: { currentTickets: 4, maxTickets: 2, minTickets: 2, totalPot: 40n },
    },
    {
      name: "participant addresses count when players are not mapped",
      game: { game_type: "coinflip" },
      players: ["1"],
      addresses: [KEY_A, KEY_B, KEY_C],
      expected: {
        currentTickets: 3,
        maxTickets: 3,
        minTickets: 3,
        totalPot: 30n,
        participantAddresses: [KEY_A, KEY_B, KEY_C],
      },
    },
    {
      name: "a database without participant addresses has none",
      game: { game_type: "coinflip" },
      players: [],
      expected: {
        currentTickets: 0,
        maxTickets: 0,
        minTickets: 0,
        totalPot: 0n,
        participantAddresses: [],
      },
    },
    {
      name: "a missing game row is a coinflip without a token",
      game: null,
      players: ["1", "2"],
      expected: {
        currentTickets: 2,
        maxTickets: 2,
        minTickets: 2,
        totalPot: 20n,
        tokenMint: undefined,
      },
    },
    {
      name: "an empty game type and token use the defaults",
      game: { game_type: "", token_mint: "" },
      players: ["1"],
      expected: { totalPot: 10n, tokenMint: undefined },
    },
    {
      name: "a giveaway pot is the prize amount",
      game: { game_type: "giveaway" },
      players: ["1", "2", "3"],
      expected: { totalPot: 10n },
    },
    {
      name: "a stored pot wins over the player count",
      game: { totalPot: "75", total_amount: "99", game_type: "coinflip" },
      players: ["1", "2"],
      expected: { totalPot: 75n },
    },
    {
      name: "a legacy stored pot is used when the current one is missing",
      game: { total_amount: 99, game_type: "giveaway" },
      players: ["1"],
      expected: { totalPot: 99n },
    },
    {
      name: "a stored zero pot falls back to the player count",
      game: { totalPot: 0, game_type: "coinflip" },
      players: ["1", "2"],
      expected: { totalPot: 20n },
    },
    {
      name: "a provided pot wins over the stored pot and the player count",
      game: { totalPot: 75, game_type: "coinflip" },
      players: ["1", "2"],
      pot: 5,
      expected: { totalPot: 5n },
    },
    {
      name: "a provided zero pot is kept",
      game: { game_type: "coinflip" },
      players: ["1", "2"],
      pot: 0n,
      expected: { totalPot: 0n },
    },
  ];

  for (const { name, game, players = [], addresses, pot, expected } of cases) {
    test(name, async () => {
      const gm = completedManager(game, players, addresses);
      const stats = await gm["getCompletedGameStats"](GAME, 10n, pot);
      expect(stats).toEqual({
        currentTickets: stats.currentTickets,
        maxTickets: stats.maxTickets,
        minTickets: stats.minTickets,
        totalPot: stats.totalPot,
        expirationInfo: "",
        tokenMint: stats.tokenMint,
        participantAddresses: stats.participantAddresses,
      });
      expect(stats).toMatchObject(expected);
      if (!("participantAddresses" in expected)) {
        expect(stats.participantAddresses).toEqual(addresses ?? []);
      }
    });
  }
});

describe("active game stats", () => {
  const account = (extra: Record<string, unknown> = {}) => ({
    ticketsCount: 2,
    maxTickets: 4,
    minTickets: 2,
    createdAt: 1_000,
    timeout: 60,
    gameType: { coinflip: {} },
    ...extra,
  });

  function activeManager(program: FakeMembers<TimbaProgram> = {}, saved: unknown[][] = []) {
    return makeTestGameManager({
      program,
      wallet: { getBlockchainTime: async () => 1_000 },
      db: { saveGameParticipantAddresses: (...args: unknown[]) => saved.push(args) },
    });
  }

  const pots: Array<[string, Record<string, unknown>, number | bigint | undefined, bigint]> = [
    ["the chain total wins", { totalAmount: 50 }, undefined, 50n],
    ["a zero chain total uses the coinflip player count", { totalAmount: 0 }, undefined, 20n],
    ["a missing chain total uses the coinflip player count", {}, undefined, 20n],
    ["a negative ticket count gives an empty coinflip pot", { ticketsCount: -3 }, undefined, 0n],
    ["a giveaway pot is the prize amount", { gameType: { giveaway: {} } }, undefined, 10n],
    ["a provided pot wins over the chain total", { totalAmount: 50 }, 7, 7n],
    ["a provided zero pot is kept", { totalAmount: 50 }, 0n, 0n],
  ];
  for (const [name, extra, pot, expected] of pots) {
    test(`pot: ${name}`, async () => {
      const gm = activeManager();
      const stats = await gm["getActiveGameStats"](GAME, 10n, pot, account(extra));
      expect(stats.totalPot).toBe(expected);
      expect(warn).not.toHaveBeenCalled();
    });
  }

  test("only the participants inside the ticket count are saved", async () => {
    const saved: unknown[][] = [];
    const gm = activeManager({}, saved);
    const stats = await gm["getActiveGameStats"](
      GAME,
      10n,
      undefined,
      account({ ticketsCount: 2, participants: [KEY_A, KEY_B, KEY_C] }),
    );
    expect(stats.participantAddresses).toEqual([KEY_A, KEY_B, KEY_C]);
    expect(saved).toEqual([[GAME.toBase58(), [KEY_A, KEY_B]]]);
  });

  test("an account without a participant list has no participants", async () => {
    const saved: unknown[][] = [];
    const gm = activeManager({}, saved);
    const stats = await gm["getActiveGameStats"](GAME, 10n, undefined, account());
    expect(stats.participantAddresses).toEqual([]);
    expect(saved).toEqual([[GAME.toBase58(), []]]);
  });

  test("a closed account is unavailable without a lookup warning", async () => {
    const gm = activeManager({ account: { game: { fetchNullable: async () => null } } });
    const stats = await gm["getActiveGameStats"](GAME, 10n);
    expect(stats).toEqual(unavailable(10n));
    expect(warn).not.toHaveBeenCalled();
  });

  test("a failed lookup is unavailable and names the game in its warning", async () => {
    const failure = new Error("rpc unavailable");
    const gm = activeManager({
      account: {
        game: {
          fetch: async () => {
            throw failure;
          },
        },
      },
    });
    const stats = await gm["getActiveGameStats"](GAME, 10n);
    expect(stats).toEqual(unavailable(10n));
    expect(warn).toHaveBeenCalledWith(
      `Warning: Could not fetch game account for ${GAME.toBase58()}:`,
      failure,
    );
  });
});
