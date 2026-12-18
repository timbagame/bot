import { expect, spyOn, test } from "bun:test";
import { liveLookup, oracleClient } from "./live.mjs";
import { stories } from "./public/story.mjs";

const now = 1797606000;
const customMint = "CustomMint111111111111111111111111111111111";
const game = {
  gameKey: "one",
  status: "completed",
  timestamp: now - 1,
  isPlayer: true,
  isJoined: true,
  isCreator: false,
  gameType: "coinflip",
  ticketAmount: 100,
  ticketsCount: 2,
  winnerAmount: 190,
  feeAmount: 10,
  tokenMint: customMint,
  priceUsd: 1,
  winner: "a",
};

test("live lookup checks backfill, skips unjoined rows, handles dynamic tokens, coalesces and handles remapping", async () => {
  const users = new Map([
    ["1", { wallet: "a", tips: { sent: 1, received: 0 }, tokens: { [customMint]: ["BONK", 6] } }],
    ["2", { wallet: "b", tips: { sent: 0, received: 1 }, tokens: { [customMint]: ["BONK", 6] } }],
  ]);
  let pageCalls = 0;
  let profileCalls = 0;
  const read = liveLookup(
    async (id) => users.get(id) ?? null,
    {
      async profile() {
        profileCalls++;
        return { historyComplete: true, summary: { completedGames: 102 } };
      },
      async page(_wallet, offset) {
        pageCalls++;
        const games = offset
          ? [
              game,
              {
                ...game,
                gameKey: "unjoined-game",
                isPlayer: true,
                isJoined: false,
                winner: "other",
              },
            ]
          : Array.from({ length: 100 }, (_, i) => ({ ...game, gameKey: "g" + i }));
        return { games, limit: 100, offset, count: games.length };
      },
    },
    () => now,
    { pageDelayMs: 0 },
  );

  expect(await read("3", "init")).toBeNull();
  const [a, b] = await Promise.all([read("1", "init"), read("1", "init")]);
  expect(a.won).toBe(101);
  expect(b.tips.sent).toBe(1);
  expect(a.tips.received).toBe(0);
  expect(a.tokens).toEqual({ [customMint]: ["BONK", 6] });
  expect(
    stories(a).some((slide) => slide[6] === "detail" && slide[7][0][0] === "Coinflips · BONK"),
  ).toBe(true);
  expect(profileCalls).toBe(1);
  expect(pageCalls).toBe(2);

  expect((await read("2", "init")).lost).toBe(101);

  users.delete("1");
  expect(await read("1", "init")).toBeNull();
});

test("fails closed when Oracle backfill is incomplete and short-circuits zero completed games", async () => {
  const resolve = async () => ({ wallet: "a", tips: { sent: 0, received: 0 }, tokens: {} });
  let pageCalls = 0;

  const incomplete = liveLookup(
    resolve,
    {
      async profile() {
        return { historyComplete: false, summary: { completedGames: 5 } };
      },
      async page() {
        pageCalls++;
        return { games: [], limit: 100, offset: 0, count: 0 };
      },
    },
    () => now,
    { pageDelayMs: 0 },
  );
  await expect(incomplete("1", "init")).rejects.toThrow("Incomplete Oracle backfill");
  expect(pageCalls).toBe(0);

  const empty = liveLookup(
    resolve,
    {
      async profile() {
        return { historyComplete: true, summary: { completedGames: 0 } };
      },
      async page() {
        pageCalls++;
        return { games: [], limit: 100, offset: 0, count: 0 };
      },
    },
    () => now,
    { pageDelayMs: 0 },
  );
  const result = await empty("1", "init");
  expect(result.played).toBe(0);
  expect(pageCalls).toBe(0);
});

test("retries pagination once on identical boundary duplicate drift and fails closed on remapping", async () => {
  let active = true;
  let scanAttempt = 0;
  const read = liveLookup(
    async () => (active ? { wallet: "a", tips: { sent: 0, received: 0 }, tokens: {} } : null),
    {
      async profile() {
        return { historyComplete: true, summary: { completedGames: 101 } };
      },
      async page(_wallet, offset) {
        if (offset === 0) scanAttempt++;
        if (scanAttempt === 1 && offset === 100) {
          return {
            games: [{ ...game, gameKey: "g99" }, game],
            limit: 100,
            offset,
            count: 2,
          };
        }
        const games = offset
          ? [game]
          : Array.from({ length: 100 }, (_, i) => ({ ...game, gameKey: "g" + i }));
        return { games, limit: 100, offset, count: games.length };
      },
    },
    () => now,
    { pageDelayMs: 0 },
  );

  const data = await read("1", "init");
  expect(scanAttempt).toBe(2);
  expect(data.won).toBe(101);

  const remapped = liveLookup(
    async () => (active ? { wallet: "a", tips: { sent: 0, received: 0 }, tokens: {} } : null),
    {
      async profile() {
        active = false;
        return { historyComplete: true, summary: { completedGames: 0 } };
      },
      async page() {
        return { games: [], limit: 100, offset: 0, count: 0 };
      },
    },
    () => now,
    { pageDelayMs: 0 },
  );
  await expect(remapped("1", "init")).rejects.toThrow("Mapping changed");
});

test("oracleClient uses Bearer token with no redirects and retries 429 responses", async () => {
  let attempts = 0;
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (url, opts) => {
    attempts++;
    expect(opts?.headers).toEqual({ Authorization: "Bearer fixture" });
    expect(opts?.redirect).toBe("error");
    if (attempts === 1) {
      expect(String(url)).toBe("http://oracle:3001/indexer/api/player-profile?player=a");
      return new Response(null, { status: 429, headers: { "retry-after": "1" } });
    }
    if (attempts === 2) {
      return Response.json({ historyComplete: true, summary: { completedGames: 1 } });
    }
    expect(String(url)).toBe(
      "http://oracle:3001/indexer/api/player-games?player=a&limit=100&offset=0",
    );
    return Response.json({ games: [], limit: 100, offset: 0, count: 0 });
  });
  try {
    const client = oracleClient("http://oracle:3001", "fixture", {
      sleepFn: async () => {},
    });
    const profile = await client.profile("a");
    expect(profile.historyComplete).toBe(true);
    const page = await client.page("a", 0);
    expect(page.games).toEqual([]);
    expect(attempts).toBe(3);
  } finally {
    fetchSpy.mockRestore();
  }
});
