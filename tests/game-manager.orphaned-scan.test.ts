import { describe, test, expect, spyOn } from "bun:test";
import { GameManager } from "../src/utils/game";
import { PublicKey } from "#solana";

describe("GameManager orphaned scan helpers", () => {
  test("findOrphanedGames returns unknown games from chain", async () => {
    GameManager.resetForTest();
    const first = new PublicKey("BPFLoader1111111111111111111111111111111111").toBase58();
    const second = new PublicKey("BPFLoader2111111111111111111111111111111111").toBase58();
    const program = {
      account: {
        game: {
          all: async () => [
            { publicKey: new PublicKey(first), account: { ticketsCount: 0, maxTickets: 2 } },
            { publicKey: new PublicKey(second), account: { ticketsCount: 1, maxTickets: 2 } },
          ],
        },
      },
    } as any;
    const db = { gameExists: (addr: string) => addr === first } as any;
    const gm = GameManager.getInstance(program, {} as any, db);
    const res = await (gm as any).findOrphanedGames();
    expect(res.length).toBe(1);
    expect(res[0]!.address).toBe(second);
  });
});

describe("orphaned giveaway cleanup boundaries", () => {
  test.each([
    ["at the expiry second", 0, 1, 2, false],
    ["below the participant minimum after expiry", 1, 1, 2, true],
    ["empty with no minimum after expiry", 1, 0, 0, true],
    ["filled at the end of the oracle window", 86_400, 2, 2, false],
    ["filled one second after the oracle window", 86_401, 2, 2, true],
  ] as const)("processes a giveaway %s", async (_label, afterExpiry, tickets, minimum, cancel) => {
    const game = new PublicKey("BPFLoader1111111111111111111111111111111111");
    const knownGame = new PublicKey("BPFLoader2111111111111111111111111111111111");
    const createdAt = 1_700_000_000;
    const timeout = 60;
    const account = {
      gameType: { giveaway: {} },
      createdAt,
      timeout,
      ticketsCount: tickets,
      minTickets: minimum,
      maxTickets: 10,
    };
    const reads: string[] = [];
    const program = {
      account: {
        game: {
          all: async () => [
            { publicKey: knownGame, account },
            { publicKey: game, account },
          ],
          fetch: async (address: PublicKey) => {
            reads.push(address.toBase58());
            return account;
          },
        },
      },
    };
    const db = { gameExists: (address: string) => address === knownGame.toBase58() };
    const manager = Reflect.construct(GameManager, [program, {}, db]) as GameManager;
    const clock = spyOn(Date, "now").mockReturnValue((createdAt + timeout + afterExpiry) * 1_000);
    const close = spyOn(manager, "cancelGameWithPlayerKeys").mockResolvedValue({
      success: true,
      tx: "FAKE_CLOSE",
    });
    try {
      await manager.scanBlockchainForOrphanedGames();

      expect(reads).toEqual([game.toBase58()]);
      expect(close.mock.calls).toEqual(cancel ? [[game, "giveaway"]] : []);
    } finally {
      close.mockRestore();
      clock.mockRestore();
    }
  });
});
