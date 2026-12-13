import { parseGameCommandInput } from "./game-command-input";
import type { Context } from "grammy";
import { formatParseAmountError } from "../utils/token-manager";
import {
  DEFAULT_COINFLIP_MAX_PLAYERS,
  DEFAULT_GAME_TIMEOUT,
  DEFAULT_GIVEAWAY_MAX_PLAYERS,
  GAME_CREATION_RATE_LIMIT_WINDOW_MS,
  WSOL_MINT,
} from "../utils/constants";
import { resolveChatDefaultPlayers, resolveChatTimeout } from "../utils/chat-settings";
import { resolveGamePrivacy } from "../utils/game-settings";
import type { GameManager } from "../utils/game";
import type { ChatGameSettings, ParseAmountResult } from "../types";
import type { CoinflipDeps, GameTokenOverride } from "./game";
import type { GameSetupCopy } from "./game-setup";
import { containsBalanceInfo, replyEphemeralToSender } from "../utils/context-helpers";
import { resolveChallengeTarget } from "../utils/game-challenge";
import type { ChallengedPlayer } from "../utils/game-database";
import type { UsernameDirectory } from "../utils/user-mention";

export type CreateGameViaCommandOptions = {
  gameType: "coinflip" | "giveaway";
  usageMessage: string;
  defaultMaxPlayers: number;
  minPlayers: number;
  getMaxPlayers: () => number;
  timeoutSeconds: number;
  gameLabel: string;
  inferErrorLabel: string;
  logPrefix: string;
  errorMessage: string;
  /** Who a coinflip challenges when the command named them. */
  challenge?: ChallengedPlayer[];
};

const maxPlayersFor = (
  options: Pick<CreateGameViaCommandOptions, "minPlayers" | "getMaxPlayers">,
) => Math.max(options.minPlayers, options.getMaxPlayers());

type CreateGameViaCommandDeps = {
  parseAmount: (
    args: string[],
    amountArgIndex: number,
    chatId?: number,
  ) => Promise<ParseAmountResult>;
  inferMaxPlayers: typeof import("../utils/arg-parsing").inferMaxPlayers;
  wallet: {
    getTokenBalance: (
      telegramId: bigint,
      mint: string,
      options?: { createIfMissing?: boolean },
    ) => Promise<number>;
    getTokenMetadata: (mint: string) => Promise<{ decimals: number }>;
    formatTokenBalance: (amount: number, decimals: number) => string;
    getBalance: (telegramId: bigint) => Promise<number>;
    formatSolBalance: (lamports: number) => string;
  };
  getTokenPolicyMinimumAmount: (
    tokenMint?: string,
    decimalsHint?: number,
  ) => Promise<{ formatted: number; raw: number; decimals: number }>;
  gameManager: {
    createGame: (
      ...args: Parameters<GameManager["createGame"]>
    ) => ReturnType<GameManager["createGame"]>;
    createGameMessage: (
      ...args: Parameters<GameManager["createGameMessage"]>
    ) => ReturnType<GameManager["createGameMessage"]>;
    recoverPendingGameCreationByAddress?: (
      ...args: Parameters<GameManager["recoverPendingGameCreationByAddress"]>
    ) => ReturnType<GameManager["recoverPendingGameCreationByAddress"]>;
    clearPendingGameCreation?: (gameAddress: string) => void;
    hasGameCreationRequest?: (telegramId: bigint, chatId?: number, messageId?: number) => boolean;
    ownsPendingCreationMessage?: (
      gameAddress: string,
      chatId: number,
      messageId: number,
    ) => boolean;
  };
};

export type GameCommandsModuleDeps = {
  parseAmount: CreateGameViaCommandDeps["parseAmount"];
  inferMaxPlayers: CreateGameViaCommandDeps["inferMaxPlayers"];
  wallet: CreateGameViaCommandDeps["wallet"];
  getTokenPolicyMinimumAmount: CreateGameViaCommandDeps["getTokenPolicyMinimumAmount"];
  gameManager: CreateGameViaCommandDeps["gameManager"];
  getOracleMaxPlayers: () => number;
  isGroupChat: (ctx: Context) => boolean;
  startInteractiveGameSetup: (
    ctx: Context & { message?: any },
    telegramId: bigint,
    copy: GameSetupCopy,
    tokenOverride?: GameTokenOverride,
  ) => Promise<void>;
  resolveCommandTokenOverride: (
    tokenInput: string,
    chatId?: number,
  ) => Promise<GameTokenOverride | null>;
  getRequiredTelegramIdForContext: (ctx: Context) => Promise<bigint | null>;
  gameSetupCopy: Record<"coinflip" | "giveaway", GameSetupCopy>;
  getChatGameSettings?: (chatId: number) => ChatGameSettings | null;
  usernames: UsernameDirectory;
};

export const createGameCommandsModule = (deps: GameCommandsModuleDeps) => {
  const createOptions = (
    options: Omit<CreateGameViaCommandOptions, "getMaxPlayers">,
  ): CreateGameViaCommandOptions => ({
    ...options,
    getMaxPlayers: () => deps.getOracleMaxPlayers(),
  });

  const gameCreationRateLimitNotices = new Map<string, number>();
  const activeCreationCommands = new Set<string>();

  const shouldSendGameCreationRateLimitNotice = (
    telegramId: bigint,
    nowMs: number = Date.now(),
  ): boolean => {
    const key = telegramId.toString();
    const lastNotice = gameCreationRateLimitNotices.get(key) ?? Number.NEGATIVE_INFINITY;

    if (nowMs - lastNotice < GAME_CREATION_RATE_LIMIT_WINDOW_MS) {
      return false;
    }

    gameCreationRateLimitNotices.set(key, nowMs);
    return true;
  };

  const COINFLIP_COMMAND_OPTIONS = createOptions({
    gameType: "coinflip",
    usageMessage:
      "❌ Please provide a valid amount greater than 0.\n\nUsage: <code>/cf &lt;amount&gt; [TOKEN]</code>, <code>/cf &lt;amount&gt; USD</code>, or <code>/cf $&lt;usd&gt; [TOKEN]</code>",
    defaultMaxPlayers: DEFAULT_COINFLIP_MAX_PLAYERS,
    minPlayers: 2,
    timeoutSeconds: DEFAULT_GAME_TIMEOUT,
    gameLabel: "Coinflip",
    inferErrorLabel: "Coinflip",
    logPrefix: "🪙",
    errorMessage: "❌ Error creating coinflip game. Please try again.",
  });

  const GIVEAWAY_COMMAND_OPTIONS = createOptions({
    gameType: "giveaway",
    usageMessage:
      "❌ Please provide a valid amount greater than 0.\n\nUsage: <code>/ga &lt;amount&gt; [TOKEN]</code>, <code>/ga &lt;amount&gt; USD</code>, or <code>/ga $&lt;usd&gt; [TOKEN]</code>",
    defaultMaxPlayers: DEFAULT_GIVEAWAY_MAX_PLAYERS,
    minPlayers: 1,
    timeoutSeconds: DEFAULT_GAME_TIMEOUT,
    gameLabel: "Giveaway",
    inferErrorLabel: "Giveaway",
    logPrefix: "🎁",
    errorMessage: "❌ Error creating giveaway game. Please try again.",
  });

  const createGameViaCommand = async (
    ctx: Context & { message?: any },
    args: string[],
    telegramId: bigint,
    options: CreateGameViaCommandOptions,
    createDeps: CreateGameViaCommandDeps = {
      parseAmount: deps.parseAmount,
      inferMaxPlayers: deps.inferMaxPlayers,
      wallet: deps.wallet,
      getTokenPolicyMinimumAmount: deps.getTokenPolicyMinimumAmount,
      gameManager: deps.gameManager,
    },
  ): Promise<void> => {
    console.log(`${options.logPrefix} Command-based ${options.gameType} creation:`, args);

    const creatorKey = telegramId.toString();
    if (activeCreationCommands.has(creatorKey)) return;
    activeCreationCommands.add(creatorKey);
    let creationMessageInfo: { chatId: number; messageId: number } | null = null;

    const deleteCreationMessage = async (): Promise<void> => {
      if (!creationMessageInfo || !ctx.api?.deleteMessage) {
        return;
      }

      try {
        await ctx.api.deleteMessage(creationMessageInfo.chatId, creationMessageInfo.messageId);
      } catch (deleteError) {
        console.warn("Failed to delete game creation acknowledgement:", deleteError);
      }
    };

    try {
      // Deduplicate this Telegram request; a new message is a new game request.
      if (
        createDeps.gameManager.hasGameCreationRequest?.(
          telegramId,
          ctx.chat?.id,
          ctx.message?.message_id,
        )
      )
        return;
      const parsed = await createDeps.parseAmount(args, 1, ctx.chat?.id);
      if (!parsed.success) {
        await replyEphemeralToSender(ctx, formatParseAmountError(parsed, options.usageMessage), {
          parse_mode: "HTML",
        });
        return;
      }

      const parsedAmount = parsed.data;
      const chatSettings = ctx.chat?.id ? (deps.getChatGameSettings?.(ctx.chat.id) ?? null) : null;
      const maxPlayersLimit = maxPlayersFor(options);
      const defaultMaxPlayers = chatSettings
        ? resolveChatDefaultPlayers(
            chatSettings,
            options.gameType,
            options.defaultMaxPlayers,
            maxPlayersLimit,
          )
        : Math.min(options.defaultMaxPlayers, maxPlayersLimit);
      const inferred = createDeps.inferMaxPlayers(
        args,
        1,
        parsedAmount.tokenWasSpecified,
        defaultMaxPlayers,
        options.minPlayers,
        maxPlayersLimit,
      );

      if (!inferred.ok) {
        await replyEphemeralToSender(ctx, `❌ ${options.inferErrorLabel} ${inferred.error}`);
        return;
      }

      const challenge =
        options.gameType === "coinflip"
          ? (options.challenge ??
            [resolveChallengeTarget(ctx.message, telegramId)].filter((player) => player !== null))
          : [];
      // A challenge is for its creator and everyone it names, whatever player
      // count the command asked for, and is drawn only once all of them joined.
      const isChallenge = challenge.length > 0;
      const maxPlayers = isChallenge ? challenge.length + 1 : inferred.value;
      const minPlayers = isChallenge ? maxPlayers : options.minPlayers;
      const tokenMetadata = await createDeps.wallet.getTokenMetadata(parsedAmount.tokenMint);
      const { raw: minAmountRaw } = await createDeps.getTokenPolicyMinimumAmount(
        parsedAmount.tokenMint,
        tokenMetadata.decimals,
      );

      if (parsedAmount.amount < minAmountRaw) {
        const formattedMinimum = createDeps.wallet.formatTokenBalance(
          minAmountRaw,
          tokenMetadata.decimals,
        );
        await replyEphemeralToSender(
          ctx,
          `❌ Amount below current minimum of ${formattedMinimum} ${parsedAmount.tokenTicker}.`,
        );
        return;
      }

      const needsNativeSolCheck =
        parsedAmount.requestedNativeSol === true || parsedAmount.tokenMint === WSOL_MINT;
      let nativeSolBalance = 0;
      let userBalance: number;

      if (needsNativeSolCheck) {
        const [tokenBalance, solBalance] = await Promise.all([
          createDeps.wallet.getTokenBalance(telegramId, parsedAmount.tokenMint),
          createDeps.wallet.getBalance(telegramId),
        ]);
        userBalance = tokenBalance;
        nativeSolBalance = solBalance;
      } else {
        userBalance = await createDeps.wallet.getTokenBalance(telegramId, parsedAmount.tokenMint);
      }

      if (needsNativeSolCheck) {
        const totalLamports = userBalance + nativeSolBalance;
        if (totalLamports < parsedAmount.amount) {
          const wrappedLabel =
            parsedAmount.tokenMint === WSOL_MINT ? "wrapped SOL" : parsedAmount.tokenTicker;
          const shortageMessage = `❌ Not enough SOL or ${wrappedLabel}. Add more SOL or ${wrappedLabel} and try again.`;
          await replyEphemeralToSender(ctx, shortageMessage, { parse_mode: "HTML" });
          return;
        }
      } else if (userBalance < parsedAmount.amount) {
        const shortageMessage = `❌ Not enough ${parsedAmount.tokenTicker}. Add more ${parsedAmount.tokenTicker} or try a smaller amount.`;
        await replyEphemeralToSender(ctx, shortageMessage, { parse_mode: "HTML" });
        return;
      }

      const tokenTickerForGame =
        parsedAmount.tokenMint === WSOL_MINT ? "WSOL" : parsedAmount.tokenTicker;

      const messageTimestampMs = ctx.message?.date != null ? ctx.message.date * 1_000 : undefined;

      const gameTimeoutSeconds = resolveChatTimeout(
        chatSettings as ChatGameSettings | null,
        options.timeoutSeconds,
      );

      // Force public visibility for DM-created games
      const isFromDM = ctx.chat?.type === "private";
      const isPrivate = isChallenge
        ? true
        : isFromDM
          ? false
          : resolveGamePrivacy(options.gameType, chatSettings);

      const creationMessage = await ctx.reply("⏳ Creating game…");
      if (creationMessage?.chat?.id != null && creationMessage.message_id != null) {
        creationMessageInfo = {
          chatId: creationMessage.chat.id,
          messageId: creationMessage.message_id,
        };
      }

      const gameResult = await createDeps.gameManager.createGame(
        options.gameType,
        {
          amount: parsedAmount.amount,
          tokenMint: parsedAmount.tokenMint,
          tokenTicker: tokenTickerForGame,
          isSol: parsedAmount.isSol,
          requestedNativeSol: parsedAmount.requestedNativeSol,
          priceLookup: parsedAmount.priceLookup,
        },
        maxPlayers,
        minPlayers,
        gameTimeoutSeconds,
        telegramId,
        {
          isPrivate,
          replyToMessageId: ctx.message?.message_id,
          creationMessageId: creationMessageInfo?.messageId,
          ...(isChallenge ? { challenge } : {}),
        },
        ctx.chat?.id || 0,
        messageTimestampMs,
      );

      if (!gameResult.success) {
        if (gameResult.confirmedSignature && gameResult.gameAddress) {
          if (
            creationMessageInfo &&
            createDeps.gameManager.ownsPendingCreationMessage?.(
              gameResult.gameAddress,
              creationMessageInfo.chatId,
              creationMessageInfo.messageId,
            )
          ) {
            creationMessageInfo = null; // Only hand off a durably attached placeholder.
          }
          if (deps.gameManager.recoverPendingGameCreationByAddress && ctx.chat?.id != null) {
            try {
              await deps.gameManager.recoverPendingGameCreationByAddress(
                ctx,
                gameResult.gameAddress,
              );
            } catch (recoveryError) {
              console.warn(
                `Confirmed game setup will be retried in the background:`,
                recoveryError,
              );
            }
          }
          return;
        }
        // A result without an error text gives "undefined", which matches no check below.
        const finalError = String(gameResult.error);
        const isCreationRateLimit = /game creation rate limit/i.test(finalError);

        if (isCreationRateLimit && !shouldSendGameCreationRateLimitNotice(telegramId)) {
          return;
        }

        const hasBalanceInfo = containsBalanceInfo(finalError);
        const displayText = hasBalanceInfo
          ? "❌ Failed to create game: insufficient funds. Please add more funds and try again."
          : isCreationRateLimit
            ? "❌ Too many games are being created. Please try again shortly."
            : "❌ Failed to create game. Please try again.";
        await replyEphemeralToSender(ctx, displayText, { parse_mode: "HTML" });
        return;
      }

      if (gameResult.autoJoinResult && !gameResult.autoJoinResult.success) {
        await ctx.reply("Failed to auto-join game. Please use the Join button to try again.", {
          parse_mode: "HTML",
        });
      }

      const creatorUsername = ctx.from?.username
        ? `@${ctx.from.username}`
        : ctx.from?.first_name || "Unknown";

      let messageId: number;
      try {
        messageId = await createDeps.gameManager.createGameMessage(
          ctx,
          gameResult.gameAddress!,
          options.gameLabel,
          parsedAmount.amount,
          creatorUsername,
          tokenTickerForGame,
          "Active",
          undefined,
          { priceHint: parsedAmount.priceLookup, reserveDelivery: true },
        );
      } catch (deliveryError) {
        console.error(`Failed to deliver ${options.gameType} game message:`, deliveryError);
        try {
          await createDeps.gameManager.recoverPendingGameCreationByAddress?.(
            ctx,
            gameResult.gameAddress!,
          );
        } catch (recoveryError) {
          console.warn("Confirmed game delivery will be retried in the background:", recoveryError);
        }
        return;
      }
      if (messageId !== 0) {
        createDeps.gameManager.clearPendingGameCreation?.(gameResult.gameAddress!);
      }
    } catch (error) {
      console.error(`Error in command-based ${options.gameType}:`, error);
      await replyEphemeralToSender(ctx, options.errorMessage);
    } finally {
      activeCreationCommands.delete(creatorKey);
      await deleteCreationMessage();
    }
  };

  const createCoinflipDeps = (): CoinflipDeps => ({
    isGroupChat: deps.isGroupChat,
    showInteractiveSetup: (ctxWithMessage, telegramId, tokenOverride) =>
      deps.startInteractiveGameSetup(
        ctxWithMessage,
        telegramId,
        deps.gameSetupCopy.coinflip,
        tokenOverride,
      ),
    createGameViaCommand: (ctxWithMessage, args, telegramId, challenge) =>
      createGameViaCommand(ctxWithMessage, args, telegramId, {
        ...COINFLIP_COMMAND_OPTIONS,
        challenge,
      }),
    resolveTokenOverride: (tokenInput, chatId) =>
      deps.resolveCommandTokenOverride(tokenInput, chatId),
    usernames: deps.usernames,
    getMaxPlayers: () => maxPlayersFor(COINFLIP_COMMAND_OPTIONS),
  });

  const handleGiveawayCommand = async (ctx: Context & { message?: any }) => {
    try {
      // DM games are allowed but will be forced to public visibility

      const telegramId = await deps.getRequiredTelegramIdForContext(ctx);
      if (telegramId == null) {
        return;
      }

      const rawText = ctx.message?.text?.trim();
      if (!rawText) {
        await deps.startInteractiveGameSetup(
          ctx,
          telegramId,
          deps.gameSetupCopy.giveaway,
          undefined,
        );
        return;
      }
      const args = rawText.split(/\s+/);
      const input = parseGameCommandInput(args.slice(1));
      if (input.mode === "menu") {
        const override = input.token
          ? await deps.resolveCommandTokenOverride(input.token, ctx.chat?.id)
          : undefined;
        if (input.token && !override) {
          await replyEphemeralToSender(ctx, "Token unavailable. Check its symbol or address.");
          return;
        }
        await deps.startInteractiveGameSetup(
          ctx,
          telegramId,
          deps.gameSetupCopy.giveaway,
          override ?? undefined,
        );
        return;
      }

      await createGameViaCommand(ctx, args, telegramId, GIVEAWAY_COMMAND_OPTIONS);
    } catch (error) {
      console.error("Error in giveaway command:", error);
      await replyEphemeralToSender(ctx, "❌ Error setting up giveaway game. Please try again.");
    }
  };

  return {
    COINFLIP_COMMAND_OPTIONS,
    GIVEAWAY_COMMAND_OPTIONS,
    createGameViaCommand,
    createCoinflipDeps,
    handleGiveawayCommand,
    __test_createGameViaCommand: createGameViaCommand,
  };
};
