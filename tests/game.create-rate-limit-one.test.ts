import { afterAll, expect, test } from "bun:test";

// The limit is read when the constants load, so it is set before the dynamic imports below.
// This file needs `bun test --isolate`, which `bun run test` and Stryker use.
const previousLimit = process.env["MAX_GAMES_PER_CREATOR_WINDOW"];
process.env["MAX_GAMES_PER_CREATOR_WINDOW"] = "1";
const { GAME_CREATION_RATE_LIMIT_WINDOW_MS, MAX_GAMES_PER_CREATOR_WINDOW } =
  await import("../src/utils/constants");
const { GameManager, __test_formatRateLimitWindow } = await import("../src/utils/game");
const { makeTestGameManager } = await import("./helpers/fakes");

afterAll(() => {
  if (previousLimit === undefined) delete process.env["MAX_GAMES_PER_CREATOR_WINDOW"];
  else process.env["MAX_GAMES_PER_CREATOR_WINDOW"] = previousLimit;
  GameManager.resetForTest();
});

test("a limit of one creation names a single creation", async () => {
  GameManager.resetForTest();
  const gm = makeTestGameManager({
    db: { countActiveGamesByCreator: () => 0, countRecentGamesByCreator: () => 1 },
  });

  const result = await gm.createGame(
    "coinflip",
    { amount: 1, tokenMint: "MINT", tokenTicker: "TIMBA", isSol: false },
    2,
    2,
    60,
    1n,
    {},
    8300,
  );

  expect(MAX_GAMES_PER_CREATOR_WINDOW).toBe(1);
  expect(result).toEqual({
    success: false,
    error: `Game creation rate limit reached. You have 1 game creation in the last ${__test_formatRateLimitWindow(
      GAME_CREATION_RATE_LIMIT_WINDOW_MS,
    )} (maximum 1). Please wait before creating a new game.`,
  });
});
