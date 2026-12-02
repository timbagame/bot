import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import {
  GAME_SETUP_COPY,
  createGameSetupModule,
  type GameSetupCopy,
} from "../src/handlers/game-setup";
import type { TokenManager } from "../src/utils/token-manager";
import type { GameSetupSessionState } from "../src/utils/user-state";
import type { WalletManager } from "../src/utils/wallet";
import { createAmountSelectionKeyboard, getSuggestedStakeAmounts } from "../src/utils/keyboards";
import { fake } from "./helpers/fakes";

const TOKEN = "TokenMint1111111111111111111111111111111111";

type Deps = Parameters<typeof createGameSetupModule>[0];
type SuggestedStakeList = ReturnType<typeof getSuggestedStakeAmounts>;

const createSetupHarness = (overrides: Partial<Deps> = {}) => {
  const sessions = new Map<string, GameSetupSessionState>();
  const fetchTokenPriceUSD = mock(
    async (_input: { tokenMint: string }): Promise<number | null> => null,
  );
  const getSuggestedStakeAmountsMock = mock(
    (contractMin: number, userBalance?: number, tokenPriceUSD?: number): SuggestedStakeList =>
      getSuggestedStakeAmounts(contractMin, userBalance, tokenPriceUSD),
  );
  const createAmountSelectionKeyboardMock = mock(
    (
      gameType: Parameters<typeof createAmountSelectionKeyboard>[0],
      userBalance: Parameters<typeof createAmountSelectionKeyboard>[1],
      creatorId: Parameters<typeof createAmountSelectionKeyboard>[2],
      contractMin: Parameters<typeof createAmountSelectionKeyboard>[3],
      options: Parameters<typeof createAmountSelectionKeyboard>[4],
    ) => createAmountSelectionKeyboard(gameType, userBalance, creatorId, contractMin, options),
  );

  const deps: Deps = {
    wallet: fake<WalletManager>({
      getTokenBalance: mock(async () => 2_000_000),
    }),
    getTokenManager: () => undefined,
    getDefaultTokenMetadata: async () => ({
      decimals: 6,
      mint: TOKEN,
      symbol: "TKN",
      name: "Token",
      isNativeSol: false,
    }),
    getTokenPolicyMinimumAmount: async () => ({ formatted: 1.5, raw: 1_500_000, decimals: 2 }),
    fetchTokenPriceUSD,
    createAmountSelectionKeyboard: createAmountSelectionKeyboardMock,
    getSuggestedStakeAmounts: getSuggestedStakeAmountsMock,
    getGameSetupSession: (key: string) => sessions.get(key),
    upsertGameSetupSession: (key: string, value: Partial<GameSetupSessionState>) => {
      const next = { ...sessions.get(key), ...value } as GameSetupSessionState;
      sessions.set(key, next);
      return next;
    },
    clearGameSetupSession: (key: string) => {
      sessions.delete(key);
    },
    safeAnswerCallbackQuery: mock(async () => {}),
    getTelegramId: (ctx) => (typeof ctx?.from?.id === "number" ? BigInt(ctx.from.id) : 0n),
    getTelegramIdString: (ctx) => (ctx.from?.id ? String(ctx.from.id) : undefined),
    ...overrides,
  };

  return {
    module: createGameSetupModule(deps),
    deps,
    sessions,
    fetchTokenPriceUSD,
    getSuggestedStakeAmountsMock,
    createAmountSelectionKeyboardMock,
  };
};

const makeCtx = (overrides: Partial<Context> = {}) => {
  const replies: Array<{ text: string; options: Record<string, unknown> | undefined }> = [];
  const ctx = fake<Context>({
    chat: { id: -10, type: "group" },
    from: { id: 7 },
    message: { message_id: 3 },
    reply: mock(async (text: string, options?: Record<string, unknown>) => {
      replies.push({ text, options });
      return { message_id: 90, chat: { id: -10 } };
    }),
    ...overrides,
  });
  return { ctx, replies };
};

let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
let logSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
  errorSpy.mockRestore();
  logSpy.mockRestore();
});

describe("game-setup survivors", () => {
  test("GAME_SETUP_COPY exposes coinflip and giveaway copy and logs prefixes", async () => {
    expect(GAME_SETUP_COPY.coinflip).toEqual({
      gameType: "coinflip",
      heading: "🪙 <b>Create Coinflip</b>",
      amountPrompt: "Select stake per player:",
      lowBalanceCopy: { object: "stake per player" },
      logPrefix: "🪙",
    });
    expect(GAME_SETUP_COPY.giveaway).toEqual({
      gameType: "giveaway",
      heading: "🎁 <b>Create Giveaway</b>",
      amountPrompt: "Select prize amount:",
      lowBalanceCopy: { object: "prize amount" },
      logPrefix: "🎁",
    });

    const { module, sessions } = createSetupHarness({
      wallet: fake<WalletManager>({ getTokenBalance: mock(async () => 0) }),
    });
    const cf = makeCtx();
    await module.startInteractiveGameSetup(cf.ctx, 7n, GAME_SETUP_COPY.coinflip, {
      tokenMint: TOKEN,
      tokenTicker: "TKN",
      tokenDecimals: 2,
    });
    expect(logSpy).toHaveBeenCalledWith("🪙 UI-based coinflip creation");
    expect(cf.replies[0]?.text).toBe(
      "🪙 <b>Create Coinflip</b>\n\nToken: <b>TKN</b>\n\n⚠️ Minimum stake per player: 1.50 TKN.\n\nSelect stake per player:",
    );
    expect(cf.replies[0]?.options?.["parse_mode"]).toBe("HTML");
    expect(sessions.get("-10_90")?.gameType).toBe("coinflip");

    logSpy.mockClear();
    const ga = makeCtx();
    await module.startInteractiveGameSetup(ga.ctx, 7n, GAME_SETUP_COPY.giveaway, {
      tokenMint: TOKEN,
      tokenTicker: "TKN",
      tokenDecimals: 2,
    });
    expect(logSpy).toHaveBeenCalledWith("🎁 UI-based giveaway creation");
    expect(ga.replies[0]?.text).toBe(
      "🎁 <b>Create Giveaway</b>\n\nToken: <b>TKN</b>\n\n⚠️ Minimum prize amount: 1.50 TKN.\n\nSelect prize amount:",
    );
    expect(sessions.get("-10_90")?.gameType).toBe("giveaway");
  });

  test("falls back silently without warning when no token manager is registered", async () => {
    const { module } = createSetupHarness({ getTokenManager: () => undefined });
    const { ctx } = makeCtx();

    await module.startInteractiveGameSetup(ctx, 7n, GAME_SETUP_COPY.coinflip);
    expect(warnSpy).not.toHaveBeenCalled();

    const override = await module.resolveCommandTokenOverride("TKN", -10);
    expect(override).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("logs the exact warning message when chat token resolution fails with or without a name", async () => {
    const namedManager = fake<TokenManager>({
      resolveGameTokenContext: mock(async () => ({
        success: false as const,
        unknownToken: "GONE",
      })),
    });
    const named = createSetupHarness({ getTokenManager: () => namedManager });
    await named.module.startInteractiveGameSetup(makeCtx().ctx, 7n, GAME_SETUP_COPY.coinflip);
    expect(warnSpy).toHaveBeenCalledWith(
      "[GameSetup] Failed to resolve chat token GONE, using default token",
    );

    warnSpy.mockClear();
    const unnamedManager = fake<TokenManager>({
      resolveGameTokenContext: mock(async () => ({
        success: false as const,
      })),
    });
    const unnamed = createSetupHarness({ getTokenManager: () => unnamedManager });
    await unnamed.module.startInteractiveGameSetup(makeCtx().ctx, 7n, GAME_SETUP_COPY.coinflip);
    expect(warnSpy).toHaveBeenCalledWith(
      "[GameSetup] Failed to resolve chat token unknown, using default token",
    );
  });

  test("handles missing chat and message when checking duplicate creation requests", async () => {
    const hasGameCreationRequest = mock(() => false);
    const { module } = createSetupHarness({ hasGameCreationRequest });
    const { ctx, replies } = makeCtx({ chat: undefined, message: undefined });

    await module.startInteractiveGameSetup(ctx, 7n, GAME_SETUP_COPY.coinflip);
    expect(hasGameCreationRequest).toHaveBeenCalledWith(7n, undefined, undefined);
    expect(replies).toHaveLength(1);
  });

  test("passes tokenMint, decimals, and price values cleanly and checks low-balance boundaries", async () => {
    const tokenPriceUSD = 2.5;
    const fetchPrice = mock(async () => tokenPriceUSD);
    const { module, getSuggestedStakeAmountsMock, createAmountSelectionKeyboardMock } =
      createSetupHarness({
        wallet: fake<WalletManager>({ getTokenBalance: mock(async () => 150) }),
        fetchTokenPriceUSD: fetchPrice,
      });

    // userBalance === contractMin (1.5 === 1.5) must NOT trigger low-balance copy.
    const exact = makeCtx();
    await module.startInteractiveGameSetup(exact.ctx, 7n, GAME_SETUP_COPY.coinflip, {
      tokenMint: TOKEN,
      tokenTicker: "TKN",
      tokenDecimals: 2,
    });
    expect(fetchPrice).toHaveBeenCalledWith({ tokenMint: TOKEN });
    expect(getSuggestedStakeAmountsMock).toHaveBeenCalledWith(1.5, 1.5, 2.5);
    expect(createAmountSelectionKeyboardMock).toHaveBeenCalledWith("coinflip", 1.5, "7", 1.5, {
      decimals: 2,
      tokenPriceUSD: 2.5,
    });
    expect(exact.replies[0]?.text).toBe(
      "🪙 <b>Create Coinflip</b>\n\nToken: <b>TKN</b>\n\nSelect stake per player:",
    );

    // Low balance with lowBalanceCopy omitted must NOT emit the warning.
    const noLowCopyHarness = createSetupHarness({
      wallet: fake<WalletManager>({ getTokenBalance: mock(async () => 0) }),
    });
    const noLowCopy: GameSetupCopy = {
      gameType: "coinflip",
      heading: "🪙 <b>Create Coinflip</b>",
      amountPrompt: "Select stake per player:",
      logPrefix: "🪙",
    };
    const noLowCtx = makeCtx();
    await noLowCopyHarness.module.startInteractiveGameSetup(noLowCtx.ctx, 7n, noLowCopy, {
      tokenMint: TOKEN,
      tokenTicker: "TKN",
      tokenDecimals: 2,
    });
    expect(noLowCopyHarness.getSuggestedStakeAmountsMock).toHaveBeenCalledWith(1.5, 0, undefined);
    expect(noLowCopyHarness.createAmountSelectionKeyboardMock).toHaveBeenCalledWith(
      "coinflip",
      0,
      "7",
      1.5,
      { decimals: 2, tokenPriceUSD: undefined },
    );
    expect(noLowCtx.replies[0]?.text).not.toContain("⚠️ Minimum");
  });

  test("formats suggestion lists only when both label and suggestions exist", async () => {
    const withSuggestions: GameSetupCopy = {
      ...GAME_SETUP_COPY.coinflip,
      suggestionLabel: "Suggested stakes",
    };

    // Empty suggestions with a label must not print the header.
    const emptyHarness = createSetupHarness({
      getSuggestedStakeAmounts: mock(() => []),
    });
    const emptyCtx = makeCtx();
    await emptyHarness.module.startInteractiveGameSetup(emptyCtx.ctx, 7n, withSuggestions, {
      tokenMint: TOKEN,
      tokenTicker: "TKN",
      tokenDecimals: 2,
    });
    expect(emptyCtx.replies[0]?.text).not.toContain("Suggested stakes");

    // Suggestions with usdTarget and computed USD values render exact decimals and labels.
    const populatedHarness = createSetupHarness({
      fetchTokenPriceUSD: mock(async () => 2),
      getSuggestedStakeAmounts: mock((): SuggestedStakeList => [
        { amount: 1.5, usdTarget: 5 },
        { amount: 2.5 },
      ]),
    });
    const popCtx = makeCtx();
    await populatedHarness.module.startInteractiveGameSetup(popCtx.ctx, 7n, withSuggestions, {
      tokenMint: TOKEN,
      tokenTicker: "TKN",
      tokenDecimals: 2,
    });
    expect(popCtx.replies[0]?.text).toBe(
      [
        "🪙 <b>Create Coinflip</b>",
        "",
        "Token: <b>TKN</b>",
        "",
        "Select stake per player:",
        "",
        "Suggested stakes:",
        "• 1.50 TKN ($5)",
        "• 2.50 TKN ($5)",
        "",
      ].join("\n"),
    );
  });

  test("rejects multi-decimal numbers as token overrides while resolving alphanumeric symbols", async () => {
    const resolveGameTokenContext = mock(async (_chatId?: number, candidate?: string) => ({
      success: true as const,
      tokenMint: TOKEN,
      tokenTicker: (candidate ?? "TKN").toUpperCase(),
      decimals: 6,
    }));
    const tokenManager = fake<TokenManager>({ resolveGameTokenContext });
    const { module } = createSetupHarness({ getTokenManager: () => tokenManager });

    // Multi-digit decimal must be rejected as a numeric candidate, not queried.
    expect(await module.resolveCommandTokenOverride("1.25", -10)).toBeNull();
    expect(resolveGameTokenContext).not.toHaveBeenCalled();

    // Leading and trailing digits with letters must NOT be treated as numeric candidates.
    expect(await module.resolveCommandTokenOverride("SOL1", -10)).toEqual({
      tokenMint: TOKEN,
      tokenTicker: "SOL1",
      tokenDecimals: 6,
    });
    expect(await module.resolveCommandTokenOverride("1SOL", -10)).toEqual({
      tokenMint: TOKEN,
      tokenTicker: "1SOL",
      tokenDecimals: 6,
    });
    expect(resolveGameTokenContext).toHaveBeenCalledTimes(2);
  });
});
