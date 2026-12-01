import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import { createGameCommandsModule } from "../src/handlers/game-commands";
import type { GameSetupCopy } from "../src/handlers/game-setup";
import type { GameManager } from "../src/utils/game";
import type { WalletManager } from "../src/utils/wallet";
import type { ParseAmountResult } from "../src/types";
import type { UsernameDirectory } from "../src/utils/user-mention";
import { inferMaxPlayers } from "../src/utils/arg-parsing";
import { fake } from "./helpers/fakes";

const TOKEN = "TokenMint1111111111111111111111111111111111";

type Deps = Parameters<typeof createGameCommandsModule>[0];

const parsedOk = (
  overrides: Partial<Extract<ParseAmountResult, { success: true }>["data"]> = {},
): ParseAmountResult => ({
  success: true,
  data: {
    amount: 5_000_000,
    formattedAmount: "5",
    decimals: 6,
    tokenMint: TOKEN,
    tokenTicker: "TKN",
    isSol: false,
    tokenWasSpecified: true,
    ...overrides,
  },
});

const createHarness = (
  overrides: {
    deps?: Partial<Deps>;
    gameManager?: Partial<GameManager>;
    wallet?: Partial<WalletManager>;
  } = {},
) => {
  const gameManager = fake<GameManager>({
    createGame: mock(async () => ({
      success: true,
      gameAddress: "GAME_ADDR",
      autoJoinResult: { success: true },
    })),
    createGameMessage: mock(async () => 77),
    recoverPendingGameCreationByAddress: mock(async () => {}),
    clearPendingGameCreation: mock(() => {}),
    ...overrides.gameManager,
  });

  const wallet = fake<WalletManager>({
    getTokenBalance: mock(async () => 10_000_000),
    getTokenMetadata: mock(async () => ({
      decimals: 6,
      mint: TOKEN,
      symbol: "TKN",
      name: "Token",
      isNativeSol: false,
    })),
    formatTokenBalance: (amount: number, decimals: number) => String(amount / 10 ** decimals),
    getBalance: mock(async () => 0),
    formatSolBalance: (lamports: number) => String(lamports / 1e9),
    ...overrides.wallet,
  });

  const deps: Deps = {
    parseAmount: mock(async () => parsedOk()),
    inferMaxPlayers,
    wallet,
    getTokenPolicyMinimumAmount: mock(async () => ({ formatted: 1, raw: 1_000_000, decimals: 6 })),
    getOracleMaxPlayers: () => 100,
    isGroupChat: () => true,
    startInteractiveGameSetup: mock(async () => {}),
    resolveCommandTokenOverride: mock(async () => null),
    getRequiredTelegramIdForContext: mock(async () => 1n as bigint | null),
    gameSetupCopy: {
      coinflip: fake<GameSetupCopy>({ gameType: "coinflip" }),
      giveaway: fake<GameSetupCopy>({ gameType: "giveaway" }),
    },
    usernames: fake<UsernameDirectory>({}),
    gameManager,
    ...overrides.deps,
  };

  return { module: createGameCommandsModule(deps), deps, gameManager, wallet };
};

const makeCtx = (
  overrides: Partial<Context> & {
    text?: string;
    chatType?: "group" | "supergroup" | "private";
  } = {},
) => {
  const replies: Array<{ text: string; options: Record<string, unknown> | undefined }> = [];
  const deleted: Array<[number, number]> = [];
  const { text = "/cf 5 TKN", chatType = "group", ...rest } = overrides;

  const ctx = fake<Context>({
    chat: { id: -100, type: chatType },
    from: { id: 1, username: "alice", first_name: "Alice" },
    message: { message_id: 10, date: 1_700_000_000, text },
    reply: mock(async (msg: string, options?: Record<string, unknown>) => {
      replies.push({ text: msg, options });
      return { chat: { id: -100 }, message_id: 500 + replies.length };
    }),
    api: {
      deleteMessage: mock(async (chatId: number, messageId: number) => {
        deleted.push([chatId, messageId]);
        return true;
      }),
    },
    ...rest,
  });

  return { ctx, replies, deleted };
};

let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

describe("game-commands survivors", () => {
  test("logs command prefix, delivers reserveDelivery and @username, and handles coinflip errors", async () => {
    const { module, gameManager } = createHarness();
    const { ctx } = makeCtx({ text: "/cf 5 TKN" });

    await module.createGameViaCommand(
      ctx,
      ["/cf", "5", "TKN"],
      1n,
      module.COINFLIP_COMMAND_OPTIONS,
    );
    expect(logSpy).toHaveBeenCalledWith("🪙 Command-based coinflip creation:", ["/cf", "5", "TKN"]);
    expect(gameManager.createGameMessage).toHaveBeenCalledWith(
      ctx,
      "GAME_ADDR",
      "Coinflip",
      5_000_000,
      "@alice",
      "TKN",
      "Active",
      undefined,
      { priceHint: undefined, reserveDelivery: true },
    );

    // Coinflip errorMessage when createGame throws.
    const failing = createHarness({
      gameManager: {
        createGame: mock(async () => {
          throw new Error("boom");
        }),
      },
    });
    const failCtx = makeCtx({ text: "/cf 5 TKN" });
    await failing.module.createGameViaCommand(
      failCtx.ctx,
      ["/cf", "5", "TKN"],
      1n,
      failing.module.COINFLIP_COMMAND_OPTIONS,
    );
    expect(failCtx.replies.at(-1)?.text).toBe("❌ Error creating coinflip game. Please try again.");
  });

  test("giveaway command uses giveaway copy, labels, usage, and handles missing chat/text/errors", async () => {
    const { module, deps, gameManager } = createHarness();
    const { ctx } = makeCtx({ text: "/ga 5 TKN" });

    await module.handleGiveawayCommand(ctx);
    expect(deps.getRequiredTelegramIdForContext).toHaveBeenCalledWith(ctx, "giveaway command");
    expect(logSpy).toHaveBeenCalledWith("🎁 Command-based giveaway creation:", ["/ga", "5", "TKN"]);
    expect(gameManager.createGameMessage).toHaveBeenCalledWith(
      ctx,
      "GAME_ADDR",
      "Giveaway",
      5_000_000,
      "@alice",
      "TKN",
      "Active",
      undefined,
      { priceHint: undefined, reserveDelivery: true },
    );

    // Invalid amount prints giveaway usage message.
    const badParse = createHarness({
      deps: {
        parseAmount: mock(async () => ({
          success: false as const,
          error: "invalid_amount" as const,
        })),
      },
    });
    const badParseCtx = makeCtx({ text: "/ga 0 TKN" });
    await badParse.module.handleGiveawayCommand(badParseCtx.ctx);
    expect(badParseCtx.replies[0]?.text).toBe(
      "❌ Please provide a valid amount greater than 0.\n\nUsage: <code>/ga &lt;amount&gt; [TOKEN]</code>, <code>/ga &lt;amount&gt; USD</code>, or <code>/ga $&lt;usd&gt; [TOKEN]</code>",
    );

    // Invalid player count uses giveaway inferErrorLabel.
    const badPlayers = createHarness({
      deps: { inferMaxPlayers: mock(() => ({ ok: false as const, error: "needs players" })) },
    });
    const badPlayersCtx = makeCtx({ text: "/ga 5 TKN 999" });
    await badPlayers.module.handleGiveawayCommand(badPlayersCtx.ctx);
    expect(badPlayersCtx.replies[0]?.text).toBe("❌ Giveaway needs players");

    // Missing message opens interactive giveaway setup directly.
    const missingMsg = createHarness();
    const missingMsgCtx = makeCtx({ message: undefined });
    await missingMsg.module.handleGiveawayCommand(missingMsgCtx.ctx);
    expect(missingMsg.deps.startInteractiveGameSetup).toHaveBeenCalledWith(
      missingMsgCtx.ctx,
      1n,
      missingMsg.deps.gameSetupCopy.giveaway,
      undefined,
    );

    // Token menu override works when ctx.chat is missing.
    const missingChat = createHarness({
      deps: {
        resolveCommandTokenOverride: mock(async () => ({
          tokenMint: TOKEN,
          tokenTicker: "BONK",
          tokenDecimals: 5,
        })),
      },
    });
    const missingChatCtx = makeCtx({ text: "/ga BONK", chat: undefined });
    await missingChat.module.handleGiveawayCommand(missingChatCtx.ctx);
    expect(missingChat.deps.resolveCommandTokenOverride).toHaveBeenCalledWith("BONK", undefined);

    // Caught top-level error logs to console.error.
    const throwing = createHarness({
      deps: {
        getRequiredTelegramIdForContext: mock(async () => {
          throw new Error("auth down");
        }),
      },
    });
    await throwing.module.handleGiveawayCommand(makeCtx().ctx);
    expect(errorSpy).toHaveBeenCalledWith("Error in giveaway command:", expect.any(Error));
  });

  test("skips placeholder deletion cleanly without warning when message info or api.deleteMessage is absent", async () => {
    // 1. Early return before placeholder creation (creationMessageInfo === null).
    const early = createHarness({
      deps: {
        parseAmount: mock(async () => ({
          success: false as const,
          error: "invalid_amount" as const,
        })),
      },
    });
    await early.module.createGameViaCommand(
      makeCtx().ctx,
      ["/cf", "bad"],
      1n,
      early.module.COINFLIP_COMMAND_OPTIONS,
    );
    expect(warnSpy).not.toHaveBeenCalled();

    // 2. Placeholder created, but ctx.api is undefined.
    const noApi = createHarness();
    const noApiCtx = makeCtx({ api: undefined });
    await noApi.module.createGameViaCommand(
      noApiCtx.ctx,
      ["/cf", "5", "TKN"],
      1n,
      noApi.module.COINFLIP_COMMAND_OPTIONS,
    );
    expect(warnSpy).not.toHaveBeenCalled();

    // 3. Placeholder created, ctx.api exists without deleteMessage.
    const noDelete = createHarness();
    const noDeleteCtx = makeCtx({ api: fake<Context["api"]>({}) });
    await noDelete.module.createGameViaCommand(
      noDeleteCtx.ctx,
      ["/cf", "5", "TKN"],
      1n,
      noDelete.module.COINFLIP_COMMAND_OPTIONS,
    );
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("handles missing chat, message, and from fields safely during creation", async () => {
    const hasGameCreationRequest = mock(() => false);
    const { module, gameManager } = createHarness({
      gameManager: { hasGameCreationRequest },
    });
    const { ctx } = makeCtx({ chat: undefined, message: undefined, from: undefined });

    await module.createGameViaCommand(
      ctx,
      ["/cf", "5", "TKN"],
      1n,
      module.COINFLIP_COMMAND_OPTIONS,
    );

    expect(hasGameCreationRequest).toHaveBeenCalledWith(1n, undefined, undefined);
    expect(gameManager.createGame).toHaveBeenCalledWith(
      "coinflip",
      expect.objectContaining({ amount: 5_000_000, tokenMint: TOKEN }),
      expect.any(Number),
      2,
      expect.any(Number),
      1n,
      expect.objectContaining({ replyToMessageId: undefined }),
      0,
      undefined,
    );
    expect(gameManager.createGameMessage).toHaveBeenCalledWith(
      ctx,
      "GAME_ADDR",
      "Coinflip",
      5_000_000,
      "Unknown",
      "TKN",
      "Active",
      undefined,
      { priceHint: undefined, reserveDelivery: true },
    );
  });

  test("checks exact non-SOL balance equality and requestedNativeSol shortage with custom ticker", async () => {
    // Exact balance === amount succeeds for non-SOL token.
    const exact = createHarness({
      wallet: { getTokenBalance: mock(async () => 5_000_000) },
    });
    await exact.module.createGameViaCommand(
      makeCtx().ctx,
      ["/cf", "5", "TKN"],
      1n,
      exact.module.COINFLIP_COMMAND_OPTIONS,
    );
    expect(exact.gameManager.createGame).toHaveBeenCalledTimes(1);

    // requestedNativeSol === true with non-WSOL mint checks native SOL + uses tokenTicker in shortage copy.
    const nativeShort = createHarness({
      deps: {
        parseAmount: mock(async () =>
          parsedOk({ requestedNativeSol: true, tokenMint: TOKEN, tokenTicker: "SOLX" }),
        ),
      },
      wallet: {
        getTokenBalance: mock(async () => 1_000_000),
        getBalance: mock(async () => 2_000_000),
      },
    });
    const shortCtx = makeCtx({ text: "/cf 5 SOLX" });
    await nativeShort.module.createGameViaCommand(
      shortCtx.ctx,
      ["/cf", "5", "SOLX"],
      1n,
      nativeShort.module.COINFLIP_COMMAND_OPTIONS,
    );
    expect(nativeShort.wallet.getBalance).toHaveBeenCalledWith(1n);
    expect(shortCtx.replies[0]?.text).toBe(
      "❌ Not enough SOL or SOLX. Add more SOL or SOLX and try again.",
    );
    expect(nativeShort.gameManager.createGame).not.toHaveBeenCalled();
  });

  test("forces public visibility in DMs even when chat defaults to private", async () => {
    const { module, gameManager } = createHarness({
      deps: {
        getChatGameSettings: () => ({
          chat_id: 1,
          coinflip_default_privacy: "private",
          updated_at: 0,
        }),
      },
    });
    const { ctx } = makeCtx({
      chatType: "private",
      chat: { id: 1, type: "private", first_name: "Alice" },
    });

    await module.createGameViaCommand(
      ctx,
      ["/cf", "5", "TKN"],
      1n,
      module.COINFLIP_COMMAND_OPTIONS,
    );
    expect(gameManager.createGame).toHaveBeenCalledWith(
      "coinflip",
      expect.any(Object),
      expect.any(Number),
      2,
      expect.any(Number),
      1n,
      expect.objectContaining({ isPrivate: false }),
      1,
      expect.any(Number),
    );
  });

  test("treats confirmedSignature without gameAddress as a normal failure and sends HTML on auto-join failure", async () => {
    const noAddr = createHarness({
      gameManager: {
        createGame: mock(async () => ({
          success: false,
          confirmedSignature: "sig-only",
          error: "timeout",
        })),
      },
    });
    const noAddrCtx = makeCtx();
    await noAddr.module.createGameViaCommand(
      noAddrCtx.ctx,
      ["/cf", "5", "TKN"],
      1n,
      noAddr.module.COINFLIP_COMMAND_OPTIONS,
    );
    expect(noAddr.gameManager.recoverPendingGameCreationByAddress).not.toHaveBeenCalled();
    expect(noAddrCtx.replies.at(-1)?.text).toBe("❌ Failed to create game. Please try again.");

    // Auto-join failure passes parse_mode: "HTML".
    const autoJoinFail = createHarness({
      gameManager: {
        createGame: mock(async () => ({
          success: true,
          gameAddress: "GAME_ADDR",
          autoJoinResult: { success: false, error: "rpc" },
        })),
      },
    });
    const autoJoinCtx = makeCtx();
    await autoJoinFail.module.createGameViaCommand(
      autoJoinCtx.ctx,
      ["/cf", "5", "TKN"],
      1n,
      autoJoinFail.module.COINFLIP_COMMAND_OPTIONS,
    );
    expect(autoJoinCtx.replies[1]).toEqual({
      text: "Failed to auto-join game. Please use the Join button to try again.",
      options: { parse_mode: "HTML" },
    });
  });

  test("logs delivery error and skips optional recovery when recoverPendingGameCreationByAddress is omitted", async () => {
    const { module } = createHarness({
      gameManager: {
        createGameMessage: mock(async () => {
          throw new Error("telegram 502");
        }),
        recoverPendingGameCreationByAddress: undefined,
      },
    });
    const { ctx } = makeCtx();

    await module.createGameViaCommand(
      ctx,
      ["/cf", "5", "TKN"],
      1n,
      module.COINFLIP_COMMAND_OPTIONS,
    );
    expect(errorSpy).toHaveBeenCalledWith(
      "Failed to deliver coinflip game message:",
      expect.any(Error),
    );
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
