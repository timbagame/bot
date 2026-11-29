import { describe, test, expect, mock, spyOn } from "bun:test";
import { GameManager } from "../src/utils/game";
import { PublicKey } from "#solana";
import { GAME_EXPIRATION_BUFFER_TIME } from "../src/utils/constants";

function resetGM() {
  GameManager.resetForTest();
}

describe("GameManager.cancelOrphanedGame and scan", () => {
  test.each([
    ["minimum at the last buffer second", "coinflip", 2, 2, 0, false],
    ["above minimum before the buffer ends", "giveaway", 3, 2, -1, false],
    ["minimum after the buffer ends", "coinflip", 2, 2, 1, true],
    ["below minimum before the buffer ends", "coinflip", 1, 2, 0, true],
    ["zero minimum before the buffer ends", "giveaway", 0, 0, 0, true],
    ["missing minimum before the buffer ends", "coinflip", 0, undefined, 0, true],
  ] as const)(
    "scans an unknown game with %s",
    async (_label, type, ticketsCount, minTickets, offsetFromBuffer, cleansUp) => {
      type GameDependencies = Parameters<typeof GameManager.getInstance>;
      const address = new PublicKey("BPFLoader1111111111111111111111111111111111");
      const createdAt = 1_700_000_000;
      const timeout = 60;
      const account = {
        createdAt,
        timeout,
        ticketsCount,
        minTickets,
        maxTickets: 4,
        gameType: { [type]: {} },
      };
      const fetch = mock(async (_address: PublicKey) => account);
      const program = {
        account: { game: { all: async () => [{ publicKey: address, account }], fetch } },
      };
      const db = { gameExists: () => false };
      const manager = GameManager.getInstance(
        program as unknown as GameDependencies[0],
        {} as GameDependencies[1],
        db as unknown as GameDependencies[2],
      );
      type Cleanup = (game: PublicKey, data: unknown, address: string) => Promise<boolean>;
      const handlers = manager as unknown as {
        handleExpiredCoinflip: Cleanup;
        handleExpiredGiveaway: Cleanup;
      };
      const cleanCoinflip = spyOn(handlers, "handleExpiredCoinflip").mockResolvedValue(true);
      const cleanGiveaway = spyOn(handlers, "handleExpiredGiveaway").mockResolvedValue(true);
      const now = spyOn(Date, "now").mockReturnValue(
        (createdAt + timeout + GAME_EXPIRATION_BUFFER_TIME + offsetFromBuffer) * 1_000,
      );
      try {
        await manager.scanBlockchainForOrphanedGames();
        expect(fetch.mock.calls).toEqual([[address]]);
        const expected: Parameters<Cleanup>[] = [[address, account, address.toBase58()]];
        expect(cleanCoinflip.mock.calls).toEqual(cleansUp && type === "coinflip" ? expected : []);
        expect(cleanGiveaway.mock.calls).toEqual(cleansUp && type === "giveaway" ? expected : []);
      } finally {
        now.mockRestore();
        cleanCoinflip.mockRestore();
        cleanGiveaway.mockRestore();
      }
    },
  );

  test("cancelOrphanedGame returns false when not expired", async () => {
    resetGM();
    const addr = new PublicKey("BPFLoader1111111111111111111111111111111111").toBase58();
    const program = {
      account: {
        game: {
          fetch: async () => ({ gameType: { coinflip: {} }, ticketsCount: 0, maxTickets: 2 }),
        },
      },
    } as any;
    const gm = GameManager.getInstance(
      program,
      {} as any,
      { getGameParticipants: () => [] } as any,
    );
    (gm as any).isGameExpiredWithBuffer = (_: any) => false;
    const ok = await (gm as any).cancelOrphanedGame(addr);
    expect(ok).toBe(false);
  });

  test("cancelOrphanedGame routes giveaway to handleExpiredGiveaway", async () => {
    resetGM();
    const addr = new PublicKey("BPFLoader2111111111111111111111111111111111").toBase58();
    const program = {
      account: {
        game: {
          fetch: async () => ({ gameType: { giveaway: {} }, ticketsCount: 0, maxTickets: 2 }),
        },
      },
    } as any;
    const gm = GameManager.getInstance(
      program,
      {} as any,
      { getGameParticipants: () => [] } as any,
    );
    (gm as any).isGameExpiredWithBuffer = (_: any) => true;
    (gm as any).handleExpiredGiveaway = async () => true;
    const ok = await (gm as any).cancelOrphanedGame(addr);
    expect(ok).toBe(true);
  });

  test("cancelOrphanedGame routes coinflip to handleExpiredCoinflip", async () => {
    resetGM();
    const addr = new PublicKey("BPFLoader3111111111111111111111111111111111").toBase58();
    const program = {
      account: {
        game: {
          fetch: async () => ({ gameType: { coinflip: {} }, ticketsCount: 1, maxTickets: 2 }),
        },
      },
    } as any;
    const gm = GameManager.getInstance(
      program,
      {} as any,
      { getGameParticipants: () => [] } as any,
    );
    (gm as any).isGameExpiredWithBuffer = (_: any) => true;
    (gm as any).handleExpiredCoinflip = async () => true;
    const ok = await (gm as any).cancelOrphanedGame(addr);
    expect(ok).toBe(true);
  });

  test("cancelOrphanedGame treats missing account as already closed", async () => {
    resetGM();
    const addr = new PublicKey("BPFLoader4111111111111111111111111111111111").toBase58();
    const program = {
      account: {
        game: {
          fetch: async () => {
            throw new Error("Account does not exist");
          },
        },
      },
    } as any;
    const gm = GameManager.getInstance(
      program,
      {} as any,
      { getGameParticipants: () => [] } as any,
    );
    const ok = await (gm as any).cancelOrphanedGame(addr);
    expect(ok).toBe(true);
  });

  test("scanBlockchainForOrphanedGames invokes cancel on unknown games", async () => {
    resetGM();
    const a1 = new PublicKey("BPFLoader5111111111111111111111111111111111");
    const a2 = new PublicKey("BPFLoader6111111111111111111111111111111111");
    const program = {
      account: {
        game: {
          all: async () => [
            { publicKey: a1, account: { ticketsCount: 0, maxTickets: 2 } },
            { publicKey: a2, account: { ticketsCount: 1, maxTickets: 2 } },
          ],
        },
      },
    } as any;
    const db = { gameExists: (addr: string) => addr === a1.toBase58() } as any;
    const gm = GameManager.getInstance(program, {} as any, db);
    const calls: string[] = [];
    (gm as any).cancelOrphanedGame = async (addr: string) => {
      calls.push(addr);
      return true;
    };
    await gm.scanBlockchainForOrphanedGames();
    expect(calls).toContain(a2.toBase58());
  });
});
