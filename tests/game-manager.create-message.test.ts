import { describe, test, expect, mock, spyOn } from "bun:test";
import { GameManager } from "../src/utils/game";
import { PublicKey } from "#solana";
import { stubInstantTimers, withinTestDeadline } from "./helpers/timers";

function resetGM() {
  GameManager.resetForTest();
}

function ctxStub(options: { videoError?: any } = {}) {
  const calls: any[] = [];
  const ctx: any = {
    message: { message_id: 9 },
    replyWithVideo: async (_vid: string, opts: any) => {
      calls.push(["video", opts]);
      if (options.videoError) {
        throw options.videoError;
      }
      return { message_id: 333, chat: { id: 3 } };
    },
    reply: async (text: string, opts: any) => {
      calls.push(["text", text, opts]);
      return { message_id: 444, chat: { id: 4 } };
    },
    __calls: calls,
  };
  return ctx;
}

describe("GameManager.createGameMessage", () => {
  test("sends video for coinflip and stores active message", async () => {
    resetGM();
    const program = {
      account: {
        game: {
          fetch: async () => ({
            ticketsCount: 0,
            maxTickets: 2,
            minTickets: 2,
            createdAt: 1_000_000,
            timeout: 60,
            gameType: { coinflip: {} },
          }),
        },
      },
    } as any;
    const gm = GameManager.getInstance(
      program,
      {
        formatTokenBalance: (n: number) => String(n),
        getBlockchainTime: async () => Math.floor(Date.now() / 1000),
      } as any,
      {
        saveGameMessage: (_addr: string, _msg: number, _chat: number) => {},
      } as any,
    );
    const ctx = ctxStub();
    const addr = new PublicKey("BPFLoader1111111111111111111111111111111111").toBase58();
    const id = await gm.createGameMessage(
      ctx as any,
      addr,
      "coinflip",
      1_000_000_000,
      "@creator",
      "TOK",
      "Active",
    );
    expect(id).toBe(333);
    expect((ctx as any).__calls[0][0]).toBe("video");
    const active = gm.getActiveGameMessages(addr)?.get(3);
    expect(active?.messageId).toBe(333);
    expect(active?.usesVideo).toBe(true);
  });

  test("sends video for giveaway and stores active message", async () => {
    resetGM();
    const program = {
      account: {
        game: {
          fetch: async () => ({
            ticketsCount: 0,
            maxTickets: 2,
            minTickets: 2,
            createdAt: 1_000_000,
            timeout: 60,
            gameType: { giveaway: {} },
          }),
        },
      },
    } as any;
    const gm = GameManager.getInstance(
      program,
      {
        formatTokenBalance: (n: number) => String(n),
        getBlockchainTime: async () => Math.floor(Date.now() / 1000),
      } as any,
      {
        saveGameMessage: (_addr: string, _msg: number, _chat: number) => {},
      } as any,
    );
    const ctx = ctxStub();
    const addr = new PublicKey("BPFLoader2111111111111111111111111111111111").toBase58();
    const id = await gm.createGameMessage(
      ctx as any,
      addr,
      "giveaway",
      1_000_000_000,
      "@creator",
      "TOK",
      "Active",
    );
    expect(id).toBe(333);
    expect((ctx as any).__calls[0][0]).toBe("video");
    const active = gm.getActiveGameMessages(addr)?.get(3);
    expect(active?.messageId).toBe(333);
    expect(active?.usesVideo).toBe(true);
  });

  test("falls back to text when coinflip video cannot be sent", async () => {
    resetGM();
    const program = {
      account: {
        game: {
          fetch: async () => ({
            ticketsCount: 0,
            maxTickets: 2,
            minTickets: 2,
            createdAt: 1_000_000,
            timeout: 60,
            gameType: { coinflip: {} },
          }),
        },
      },
    } as any;
    const gm = GameManager.getInstance(
      program,
      {
        formatTokenBalance: (n: number) => String(n),
        getBlockchainTime: async () => Math.floor(Date.now() / 1000),
      } as any,
      {
        saveGameMessage: (_addr: string, _msg: number, _chat: number) => {},
      } as any,
    );
    const ctx = ctxStub({
      videoError: { description: "Bad Request: wrong file identifier/HTTP URL specified" },
    });
    const addr = new PublicKey("BPFLoader3111111111111111111111111111111111").toBase58();
    const id = await gm.createGameMessage(
      ctx as any,
      addr,
      "coinflip",
      1_000_000_000,
      "@creator",
      "TOK",
      "Active",
    );
    expect(id).toBe(444);
    const calls = (ctx as any).__calls;
    expect(calls[0][0]).toBe("video");
    expect(calls[1][0]).toBe("text");
    const active = gm.getActiveGameMessages(addr)?.get(4);
    expect(active?.usesVideo).toBe(false);
  });

  test("never sends a blank message when initial on-chain state is unavailable", async () => {
    resetGM();
    const program = {
      account: {
        game: {
          fetch: async () => {
            throw new Error("RPC unavailable");
          },
        },
      },
    } as any;
    const gm = GameManager.getInstance(
      program,
      { formatTokenBalance: (n: number) => String(n) } as any,
      {
        saveGameMessage: (_addr: string, _msg: number, _chat: number) => {},
      } as any,
    );
    const ctx = ctxStub();
    const addr = new PublicKey("BPFLoader4111111111111111111111111111111111").toBase58();

    await gm.createGameMessage(
      ctx as any,
      addr,
      "coinflip",
      1_000_000_000,
      "@creator",
      "TOK",
      "Active",
    );

    const firstCall = (ctx as any).__calls[0];
    const sentText = firstCall[0] === "text" ? firstCall[1] : firstCall[1].caption;
    expect(sentText.trim().length).toBeGreaterThan(0);
    expect(sentText).toContain("temporarily unavailable");
    expect(sentText).not.toContain("Submit");
  });

  test("stores the fallback card and recovers it once the missing account returns", async () => {
    resetGM();
    type GameDeps = Parameters<typeof GameManager.getInstance>;
    const address = "BPFLoader4111111111111111111111111111111111";
    let accountAvailable = false;
    let status = "active";
    const fetchNullable = mock(async (_address: PublicKey) => (accountAvailable ? {} : null));
    const saveGameMessage = mock((_address: string, _messageId: number, _chatId: number) => {});
    const program = { account: { game: { fetchNullable } } };
    const wallet = { formatTokenBalance: (amount: number) => String(amount) };
    const db = { getGame: () => ({ status }), saveGameMessage };
    const manager = GameManager.getInstance(
      program as unknown as GameDeps[0],
      wallet as unknown as GameDeps[1],
      db as unknown as GameDeps[2],
    );
    const fallback = ctxStub();
    const ctx = { ...fallback, chat: { id: 3 } };
    const recovered = Promise.withResolvers<void>();
    const refresh = spyOn(manager, "updateGameMessageFromData").mockImplementation(async () => {
      status = "completed";
      recovered.resolve();
    });
    const timers = stubInstantTimers();
    try {
      const id = await manager.createGameMessage(ctx, address, "coinflip", 1_000, "Creator", "TOK");
      expect(id).toBe(333);
      const firstCall = fallback.__calls[0];
      expect(firstCall[1].caption).toContain("temporarily unavailable");
      expect(firstCall[1].reply_markup.inline_keyboard).toEqual([
        [{ text: "🔁 Refresh", callback_data: `refresh_${address}` }],
      ]);
      expect(saveGameMessage.mock.calls).toEqual([[address, 333, 3]]);

      accountAvailable = true;
      await withinTestDeadline(recovered.promise, "game state recovery");
      await Bun.sleep(0);
      expect(refresh.mock.calls).toEqual([[ctx, address, "Active"]]);
      expect(fetchNullable).toHaveBeenCalledTimes(2);
      expect(timers.delays).toEqual([1_000]);
    } finally {
      timers.restore();
      refresh.mockRestore();
      resetGM();
    }
  });
});
