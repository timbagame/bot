import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { PublicKey } from "#solana";
import { buildFriendlyShortfallMessage } from "../src/utils/errors/formatter";
import { GameManager } from "../src/utils/game";
import type { CachedPriceLookup } from "../src/utils/price-service";
import type { WalletManager } from "../src/utils/wallet";
import { fake, makeTestGameManager, type GameManagerFakes } from "./helpers/fakes";

const GAME = new PublicKey("BPFLoader1111111111111111111111111111111111");
const GAME_ADDRESS = GAME.toBase58();
const MINT = new PublicKey("SysvarRent111111111111111111111111111111111");

let warnSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  GameManager.resetForTest();
  warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warnSpy.mockRestore();
  GameManager.resetForTest();
});

const wallet = (metadata: unknown = { decimals: 2 }) => ({
  formatTokenBalance: mock((value: number, decimals: number) => `tok:${value}:${decimals}`),
  formatSolBalance: mock((value: number) => `sol:${value}`),
  getTokenMetadata: mock(async (_mint: string) => metadata),
});

const manager = (
  options: {
    wallet?: ReturnType<typeof wallet>;
    account?: unknown;
    db?: GameManagerFakes["db"];
  } = {},
) =>
  makeTestGameManager({
    wallet: options.wallet ?? wallet(),
    program: { account: { game: { fetch: async () => options.account ?? {} } } },
    db: options.db ?? {},
  });

describe("resolveTokenFormattingInfo", () => {
  test.each([
    ["a ticker in any case", "Sol", undefined],
    ["a SOL mint", "TIMBA", "SOL"],
    ["a SOL ticker with another mint", "SOL", "MINT"],
  ])("%s is SOL", async (_name, ticker, mint) => {
    const info = await manager()["resolveTokenFormattingInfo"](GAME, ticker, mint);

    expect(info.isSol).toBe(true);
    expect(info.decimals).toBe(9);
  });

  test("a ticker that is not text is not SOL", async () => {
    const info = await manager()["resolveTokenFormattingInfo"](GAME, fake<string>(), "MINT");

    expect(info.isSol).toBe(false);
    expect(info.decimals).toBe(2);
  });

  test("a game account without a mint falls back to six decimals without a metadata lookup", async () => {
    const w = wallet();
    const info = await manager({ wallet: w })["resolveTokenFormattingInfo"](GAME, "TIMBA");

    expect(info).toMatchObject({ decimals: 6, tokenMint: undefined, isSol: false });
    expect(info.formatBalance(5)).toBe("tok:5:6");
    expect(w.getTokenMetadata).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("the mint of the game account sets the decimals", async () => {
    const info = await manager({ account: { tokenMint: MINT } })["resolveTokenFormattingInfo"](
      GAME,
      "TIMBA",
    );

    expect(info).toMatchObject({ decimals: 2, tokenMint: MINT.toBase58() });
  });

  test.each([
    ["no decimals", {}],
    ["decimals that are not a number", { decimals: "9" }],
    ["no metadata", null],
  ])("metadata with %s uses six decimals, quietly", async (_name, metadata) => {
    const info = await manager({ wallet: wallet(metadata) })["resolveTokenFormattingInfo"](
      GAME,
      "TIMBA",
      "MINT",
    );

    expect(info.decimals).toBe(6);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("the formatter uses the wallet up to the largest safe integer and plain text above it", async () => {
    const w = wallet();
    const { formatBalance } = await manager({ wallet: w })["resolveTokenFormattingInfo"](
      GAME,
      "TIMBA",
      "MINT",
    );

    expect(formatBalance(BigInt(Number.MAX_SAFE_INTEGER))).toBe(`tok:${Number.MAX_SAFE_INTEGER}:2`);
    expect(formatBalance(10n ** 22n)).toBe("100000000000000000000");
    expect(formatBalance("2.5")).toBe("tok:2.5:2");
    expect(formatBalance("abc")).toBe("0");
    // Chain data can hand the formatter an object. Only text is parsed as a number, so an
    // object that is not an integer shows zero.
    const formatRuntimeValue = formatBalance as (value: unknown) => string;
    expect(formatRuntimeValue({ toString: () => "2.5" })).toBe("0");
    expect(w.formatTokenBalance).toHaveBeenCalledTimes(2);
  });
});

describe("formatUsdValue", () => {
  const usd = (amount: number | bigint | string, decimals: number, price: number) =>
    manager()["formatUsdValue"](amount, decimals, price);

  test("formats the value with up to two fraction digits", () => {
    expect(usd("5", 0, 2)).toBe("$10");
    expect(usd(1, 0, 1)).toBe("$1");
    expect(usd(1_234, 3, 1)).toBe("$1.23");
    expect(usd(15, 1, 1)).toBe("$1.5");
  });

  test.each([
    ["a zero amount", 0, 1],
    ["a negative amount and a negative price", -5, -1],
    ["a zero price", 5, 0],
    ["a price that is not a number", 5, Number.NaN],
    ["an amount above the safe integer range", BigInt(Number.MAX_SAFE_INTEGER) + 1n, 1],
  ])("%s has no USD value", (_name, amount, price) => {
    expect(usd(amount, 0, price)).toBeNull();
  });
});

describe("getUsdApproximation", () => {
  test("a zero amount does not look up a price", async () => {
    const gm = manager();
    const lookup = mock(async () => null);
    gm["usdPriceLookup"] = lookup;

    expect(await gm["getUsdApproximation"](0, 6, "MINT")).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe("getPrizeDisplay", () => {
  const price: CachedPriceLookup = {
    price: 2,
    identifier: "jupiter",
    tokenMint: "MINT",
    resolvedAt: Date.now(),
  };

  test.each([
    ["no stored game and no hints", undefined, undefined, undefined, ""],
    ["a stored SOL mint", { token_mint: "SOL" }, undefined, undefined, "SOL"],
    ["a stored game without a ticker", { token_mint: "MINT" }, undefined, undefined, ""],
    ["a ticker hint without a stored game", undefined, "TIMBA", undefined, "TIMBA"],
    ["a SOL mint hint", undefined, undefined, "SOL", "SOL"],
  ])("%s", async (_name, stored, tickerHint, mintHint, ticker) => {
    const gm = manager({ db: { getGame: () => stored } });
    gm["usdPriceLookup"] = mock(async () => null);

    const display = await gm.getPrizeDisplay(GAME_ADDRESS, 1_000, tickerHint, mintHint);

    expect(display?.tokenTicker).toBe(ticker);
  });

  test("a cached price for the game is passed on as the hint", async () => {
    const gm = manager({ db: { getGame: () => undefined } });
    const lookup = mock(async (_request: { tokenMint?: string; hint?: unknown }) => price);
    gm["usdPriceLookup"] = lookup;
    gm["gamePriceCache"].setWithTTL(GAME_ADDRESS, price);

    const display = await gm.getPrizeDisplay(GAME_ADDRESS, 1_000, "TIMBA", "MINT");

    expect(lookup.mock.calls[0]?.[0]).toEqual({ tokenMint: "MINT", hint: price });
    expect(display?.usdApproximation).toBe("$20");
  });
});

describe("shortfall messages", () => {
  test("the SOL shortfall names only the missing amount", () => {
    const w = wallet();
    const gm = manager({ wallet: w });

    expect(
      gm["buildSolShortfallMessage"]({ currentLamports: 1_000, requiredLamports: 3_000 }),
    ).toBe(
      buildFriendlyShortfallMessage({
        missingLamports: 2_000,
        walletManager: fake<WalletManager>(w),
        reason: undefined,
        action: undefined,
      }),
    );
  });

  test("a game creation shortfall explains why no tokens can be swapped", () => {
    const gm = manager();
    const plan = gm["buildGameFundingPlan"]({
      currentSolLamports: 1_000,
      gameDepositLamports: 4_000,
      feeSafetyReserveLamports: 0,
      retainedWalletReserveLamports: 0,
      stakeRaw: 5,
      tokenBalanceRaw: 5,
    });

    expect(gm["buildGameCreationShortfallMessage"](plan, "5", "TIMBA")).toBe(
      "💰 You need about sol:3000 SOL more to create this game.\n\n" +
        "Your 5 TIMBA balance only covers the stake, so the bot cannot swap extra TIMBA for SOL." +
        "\n\nAdd SOL or create a smaller game.",
    );
  });

  test("a SOL shortfall without an explanation has no extra paragraph", () => {
    const gm = manager();

    expect(
      gm["buildGameSolShortfallMessage"]({
        currentLamports: 0,
        requiredLamports: 2_000,
        action: "join this game",
      }),
    ).toBe("💰 You need about sol:2000 SOL more to join this game.\n\nAdd SOL and try again.");
  });
});
