import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { Context } from "grammy";
import { PublicKey } from "#solana";
import { GameManager } from "../src/utils/game";
import { buildGameStateUnavailableMessage, buildGameStatus } from "../src/utils/game-ui";
import type { CachedPriceLookup } from "../src/utils/price-service";
import { fake, makeTestGameManager, type GameManagerFakes } from "./helpers/fakes";

const CTX = fake<Context>({});
const GAME = new PublicKey("BPFLoader1111111111111111111111111111111111");
const GAME_ADDRESS = GAME.toBase58();

type ActiveStats = GameManager["getActiveGameStats"];
type CompletedStats = GameManager["getCompletedGameStats"];
type UsdLookup = GameManager["getUsdApproximation"];
type Stats = Awaited<ReturnType<ActiveStats>>;

beforeEach(() => {
  GameManager.resetForTest();
});
afterEach(() => {
  GameManager.resetForTest();
});

type StatsInput = {
  currentTickets?: number;
  maxTickets?: number;
  minTickets?: number;
  totalPot?: bigint;
  participantAddresses?: string[];
  stateUnavailable?: true;
};

const build = (
  stats: StatsInput = {},
  options: {
    db?: GameManagerFakes["db"];
    usd?: Array<{ text: string; price: number } | null>;
  } = {},
) => {
  const gm = makeTestGameManager({
    db: { getGameParticipantsPreview: () => [], ...options.db },
  });
  const { stateUnavailable, ...counts } = stats;
  const fullStats: Stats = stateUnavailable
    ? {
        currentTickets: 0,
        maxTickets: 0,
        minTickets: 0,
        totalPot: 5n,
        expirationInfo: "",
        tokenMint: undefined,
        participantAddresses: [],
        stateUnavailable,
      }
    : {
        currentTickets: 0,
        maxTickets: 3,
        minTickets: 2,
        totalPot: 5n,
        expirationInfo: "",
        tokenMint: GAME_ADDRESS,
        participantAddresses: [],
        ...counts,
      };
  const active = mock<ActiveStats>(async () => fullStats);
  const completed = mock<CompletedStats>(async () => fullStats);
  const usdResults = [...(options.usd ?? [])];
  const usd = mock<UsdLookup>(async () => usdResults.shift() ?? null);
  gm["getActiveGameStats"] = active;
  gm["getCompletedGameStats"] = completed;
  gm["getUsdApproximation"] = usd;
  gm["getWinnerInfo"] = async () => "";
  gm["resolveTokenFormattingInfo"] = async () => ({
    formatBalance: (value: number | bigint | string) => `t${value}`,
    decimals: 0,
    tokenMint: "MINT",
    isSol: false,
  });
  return { gm, active, completed, usd };
};

const format = (
  gm: GameManager,
  overrides: {
    amount?: number | bigint;
    status?: string;
    providedTotalPot?: number | bigint;
    priceHint?: CachedPriceLookup | null;
  } = {},
) =>
  gm.formatGameMessage(
    CTX,
    GAME,
    "lottery",
    overrides.amount ?? 5n,
    "Creator",
    overrides.status ?? "active",
    "TIMBA",
    undefined,
    overrides.providedTotalPot,
    undefined,
    { suppressMentions: true, priceHint: overrides.priceHint },
  );

const lookup = (price: number): CachedPriceLookup => ({
  price,
  identifier: "MINT",
  resolvedAt: 1,
});

describe("formatGameMessage price source", () => {
  test("a price hint wins over the cached price", async () => {
    const { gm, usd } = build();
    gm["gamePriceCache"].setWithTTL(GAME_ADDRESS, lookup(2));
    const hint = lookup(1);

    await format(gm, { priceHint: hint });
    gm["gamePriceCache"].clear();

    expect(usd.mock.calls[0]?.[4]).toBe(hint);
  });

  test("without a hint the cached price is used", async () => {
    const { gm, usd } = build();
    const cached = lookup(2);
    gm["gamePriceCache"].setWithTTL(GAME_ADDRESS, cached);

    await format(gm);
    gm["gamePriceCache"].clear();

    expect(usd.mock.calls[0]?.[4]).toBe(cached);
  });

  test("without a hint or a cached price the lookup gets null", async () => {
    const { gm, usd } = build();

    await format(gm);

    expect(usd.mock.calls[0]?.[4]).toBeNull();
  });
});

describe("formatGameMessage amounts", () => {
  test("a number amount reaches the active stats as whole lamports", async () => {
    const { gm, active } = build();

    await format(gm, { amount: 5.9 });

    expect(active).toHaveBeenCalledWith(GAME, 5n, undefined, undefined);
  });

  test("a completed game passes the given total to the completed stats", async () => {
    const { gm, active, completed } = build();

    await format(gm, { status: "Completed", providedTotalPot: 7 });

    expect(completed).toHaveBeenCalledWith(GAME, 5n, 7n);
    expect(active).not.toHaveBeenCalled();
  });

  test("a completed game without a total passes no total", async () => {
    const { gm, completed } = build();

    await format(gm, { status: "completed" });

    expect(completed).toHaveBeenCalledWith(GAME, 5n, undefined);
  });
});

describe("formatGameMessage unavailable state", () => {
  test("an active game without chain state shows the pending card and a refresh button", async () => {
    const { gm, usd } = build({ stateUnavailable: true });

    expect(await format(gm)).toEqual({
      messageText: buildGameStateUnavailableMessage(GAME_ADDRESS, "lottery"),
      keyboard: [[{ text: "🔁 Refresh", callback_data: `refresh_${GAME_ADDRESS}` }]],
      skipUpdate: true,
      stateUnavailable: true,
    });
    expect(usd).not.toHaveBeenCalled();
  });
});

describe("formatGameMessage creator", () => {
  test("a creator lookup that finds nothing keeps the shown name", async () => {
    const { gm } = build({}, { db: { getCreatorInfo: () => null } });

    const { messageText } = await format(gm);

    expect(messageText).toContain("Creator");
  });
});

describe("formatGameMessage prize pool", () => {
  test.each([
    ["no tickets and the base pot", 0, 5n, 1, false],
    ["one ticket and the base pot", 1, 5n, 2, true],
    ["no tickets and a larger pot", 0, 9n, 2, true],
  ])("%s", async (_name, tickets, pot, lookups, shown) => {
    const { gm, usd } = build({ currentTickets: tickets, totalPot: pot });

    const { messageText } = await format(gm);

    expect(usd).toHaveBeenCalledTimes(lookups);
    if (lookups === 2) {
      expect(usd.mock.calls[1]?.[0]).toBe(pot);
    }
    expect(messageText.includes("\nPrize pool: ")).toBe(shown);
  });

  test("the prize pool shows the USD value of the pot", async () => {
    const { gm } = build(
      { currentTickets: 0, totalPot: 9n },
      { usd: [null, { text: "$9", price: 1 }] },
    );

    const { messageText } = await format(gm);

    expect(messageText).toContain(`\nPrize pool: t9 TIMBA ($9)\n`);
  });

  test("a completed card without a prize or players keeps its last character", async () => {
    const { gm } = build({ currentTickets: 0, totalPot: 5n });

    const { messageText } = await format(gm, { status: "completed" });

    expect(messageText.endsWith(" players")).toBe(true);
  });
});

describe("formatGameMessage challenge status", () => {
  test("without participant addresses a challenge that cannot name who is missing shows the count", async () => {
    const challenge = [
      { telegramId: "c1", displayName: "One" },
      { telegramId: "c2", displayName: "Two" },
    ];
    const { gm } = build(
      { currentTickets: 2, minTickets: 2, maxTickets: 3, participantAddresses: undefined },
      { db: { getGameChallenge: () => challenge, getPlayerTelegramId: () => "c1" } },
    );

    const { messageText } = await format(gm);

    expect(messageText).toContain(`\nStatus: ${buildGameStatus(2, 2, 3)}`);
  });
});
