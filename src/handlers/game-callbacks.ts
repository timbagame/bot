import { InlineKeyboard, type Bot, type Context, type MiddlewareFn } from "grammy";
import type { NextFunction } from "grammy";
import { PublicKey } from "#solana";
import { isMissingAccountError } from "../utils/account-errors";
import { parseDecimalInteger } from "../utils/arg-parsing";

import {
  DEFAULT_GAME_TIMEOUT,
  DEFAULT_TOKEN_MINT,
  DEFAULT_TOKEN_TICKER,
  JOIN_CALLBACK_ANSWER_SUPPRESS_MS,
} from "../utils/constants";
import {
  clampMinPlayers,
  clampTimeoutSeconds,
  getMinPlayersFloor,
  resolveAdvancedOptions,
} from "../utils/game-settings";
import {
  decodeGameConfirmPayload,
  decodeMinPlayersChangePayload,
  decodeAmountSelectionPayload,
  decodeCustomPlayersPayload,
  decodePlayersSelectionPayload,
  decodeTimeoutChangePayload,
  decodeVisibilityPayload,
} from "../utils/callback-data";
import {
  createAmountSelectionKeyboard,
  createPlayerSelectionKeyboard,
  getFeeWarningMessage,
  getSuggestedStakeAmounts,
} from "../utils/keyboards";
import {
  buildPlayerSelectionMessage,
  buildGameConfirmationMessage,
  buildGameConfirmMenuConfig,
  presentConfirmMenu,
  presentCustomAmountPrompt,
  determineFractionDigits,
  toTitleCase,
} from "./game-callbacks/ui-builders";
import {
  buildRestoredConfirmMessage,
  restoreConfirmMessage,
  snapshotConfirmMessage,
} from "./game-callbacks/confirm-restore";
import { respondWithMenu, type MenuResponseResult } from "../utils/menu-response";
import {
  getRequiredTelegramIdForContext,
  requireTelegramId,
  getTelegramId,
  handleCallbackErrorSafe,
  safeAnswerCallbackQuery,
  containsBalanceInfo,
  answerCallbackWithGrace,
  replyToCallbackMessage,
} from "../utils/context-helpers";
import { formatTokenDisplay, formatUsdValue } from "../utils/format-amount";
import {
  clearGameSetupSession,
  getGameSetupSession,
  upsertGameSetupSession,
  type GameSetupSessionState,
} from "../utils/user-state";
import type { ChatGameSettings } from "../types";
import { isMessageMissing } from "../utils/telegram-errors";
import type { WalletManager } from "../utils/wallet";
import type { GameManager } from "../utils/game";
import type { GameDatabase } from "../utils/game-database";
import { challengeForSomeoneElseMessage, challengeKeepsOut } from "../utils/game-challenge";
import type { WrapCallbackHandler } from "../utils/callback-registry";
import type { CreatorCallbackContext, GameSetupCopy, GameSetupModule } from "./game-setup";
import type { TimbaProgram } from "../utils/timba-program";
import { createNextGuard, getGameOperationQueue } from "../utils/telegram-rate-limiter";

export type GameCallbacksModuleDeps = {
  bot: Bot;
  wallet: WalletManager;
  getGameManager: () => GameManager;
  gameDb: GameDatabase;
  wrapCallbackHandler: WrapCallbackHandler;
  withCreatorContext: GameSetupModule["withCreatorContext"];
  withCreatorSessionContext: GameSetupModule["withCreatorSessionContext"];
  pendingGameCreations: Set<string>;
  getOracleMaxPlayers: () => number;
  getDefaultTokenMetadata: () => Promise<{ decimals: number }>;
  getTokenPolicyMinimumAmount: (
    tokenMint?: string,
    decimalsHint?: number,
  ) => Promise<{ formatted: number; raw: number; decimals: number }>;
  fetchTokenPriceUSD: (input: { tokenMint: string }) => Promise<number | null>;
  getProgram: () => TimbaProgram;
  validateGameTokenData: (gameData: any) => {
    isValid: boolean;
    error?: string;
  };
  gameSetupCopy: Record<"coinflip" | "giveaway", GameSetupCopy>;
  getChatGameSettings?: (chatId: number) => ChatGameSettings | null;
};

type HandleJoinGameFn = (
  ctx: Context,
  gamePda: PublicKey,
  telegramId: bigint,
  game: any,
) => Promise<void>;

export type GameCallbacksModule = {
  registerHandlers: () => void;
  createTextInputMiddleware: () => MiddlewareFn<Context>;
  __test_handleGameSetupTextInput: (ctx: Context, next: NextFunction) => Promise<void>;
  __test_shouldSkipGenericGameCallback: (callbackData: string) => boolean;
  __test_handleJoinGame: HandleJoinGameFn;
  __test_handleGenericGameCallback: (ctx: Context, next: NextFunction) => Promise<void>;
};

export const JOIN_PENDING_TOAST = "⏳ Joining…";
const ALREADY_JOINED_TOAST = "You already joined this game.";

const storeSetupPromptSession = (
  ctx: Context,
  creatorContext: CreatorCallbackContext,
  response: MenuResponseResult,
  updates: Partial<GameSetupSessionState>,
): void => {
  const originalChatId = ctx.chat?.id ?? 0;
  const originalMessageId = ctx.callbackQuery?.message?.message_id ?? 0;
  const chatId = response.chatId ?? originalChatId;
  const messageId = response.messageId ?? originalMessageId;
  if (chatId === originalChatId && messageId === originalMessageId) {
    creatorContext.updateSession({ ...updates, chatId, messageId });
    return;
  }
  // The reply middleware identifies a setup by the message the user replies to.
  creatorContext.updateSession(
    { ...creatorContext.session, ...updates, chatId, messageId },
    `${chatId}_${messageId}`,
  );
  creatorContext.clearSession();
};

/**
 * After the "Joining…" toast, a join result can no longer be shown as a toast.
 * Success is visible on the refreshed game card; anything else goes to the
 * player alone as an ephemeral reply, so they learn why they are not on the
 * card without the error landing in the group, unless Telegram refuses it.
 */
const replyWithLateJoinFailure =
  (ctx: Context) =>
  async (text: string): Promise<void> => {
    // Successes and duplicate taps already show on the game card, so they stay out of the chat.
    if (text.startsWith("✅") || text === ALREADY_JOINED_TOAST) return;
    await replyToCallbackMessage(ctx, text);
  };

// Raw join errors can carry internal diagnostics, so users only see a fixed
// message for each recognised reason.
const describeJoinFailure = (error: string, tokenTicker: string): string => {
  if (/already full/i.test(error)) return "This game is already full!";
  if (/no longer active|not found or has expired/i.test(error)) {
    return "This game is no longer active!";
  }
  if (/still pending/i.test(error)) {
    return "Your join is still confirming on Solana. Tap Refresh in a moment.";
  }
  if (/more to join this game|sol fee|add (?:a small amount of )?sol/i.test(error)) {
    return "❌ Not enough SOL for network fees to join. Add SOL and try again.";
  }
  if (containsBalanceInfo(error) || /not enough|don't have any|below the required/i.test(error)) {
    return `❌ Not enough ${tokenTicker} to join this game. Check /balance and try again.`;
  }
  return "Failed to join game. Please try again.";
};

const NON_GAME_CALLBACK_NAMES = [
  "main_wallet",
  "wallet_refresh",
  "wallet_settings",
  "wallet_positions",
  "cmd_balance",
  "cmd_withdraw",
  "cmd_swap",
  "cmd_wrap",
  "cmd_unwrap",
  "cmd_privatekey",
  "unwrap_confirm",
] as const;

const NON_GAME_CALLBACK_PREFIXES = [
  "send_",
  "swap_",
  "wrap_",
  "wallet_pos_",
  "confirm_",
  "cg|",
  "ct|",
  "cv|",
  "cm|",
  "ga|",
  "gp|",
  "gcp|",
  "amount_",
  "players_",
  "cancel_game_",
  "custom_amount_",
  "custom_players_",
  "slider_",
  "back_to_amounts_",
  "type_amount_",
  "admin_",
  "info_",
  "active_list",
  "active_page:",
  "public_page:",
  "chat_defaults_",
  "games_tab:",
  "games_refresh:",
  "buy_alert_",
  // EVM network, token, chain choice, wallet, withdrawal and game buttons (src/evm/bot.ts).
  // The EVM handlers are registered after this handler, so it must pass these on. EVM game
  // ids are base64url, which can contain "_".
  "game_network",
  "game_token:",
  "game_choice:",
  "evm_wallet_",
  "evm:",
] as const;

const shouldSkipGenericGameCallback = (callbackData: string): boolean => {
  if (!callbackData) return false;
  if (callbackData === "noop") return true;

  if (NON_GAME_CALLBACK_NAMES.includes(callbackData as (typeof NON_GAME_CALLBACK_NAMES)[number])) {
    return true;
  }

  return NON_GAME_CALLBACK_PREFIXES.some((prefix) => callbackData.startsWith(prefix));
};

export const createGameCallbacksModule = (deps: GameCallbacksModuleDeps): GameCallbacksModule => {
  const getGameManager = () => deps.getGameManager();
  const isFromDM = (ctx: Context): boolean => ctx.chat?.type === "private";

  /**
   * Returns the stored positive balance, or reads the wallet balance in token units.
   * A failed read is logged and gives 0, so the setup can continue.
   */
  const resolveSetupBalance = async (
    creatorContext: Pick<CreatorCallbackContext, "session" | "tokenContext">,
    telegramId: bigint,
  ): Promise<number> => {
    const { session, tokenContext } = creatorContext;
    const storedBalance = session?.userBalance ?? 0;
    if (storedBalance > 0) return storedBalance;
    try {
      const tokenBalance = await deps.wallet.getTokenBalance(telegramId, tokenContext.tokenMint);
      return tokenBalance / Math.pow(10, tokenContext.tokenDecimals);
    } catch (error) {
      console.error("Error getting balance:", error);
      return 0;
    }
  };

  /** Returns the stored contract minimum, or the token policy minimum when none is stored. */
  const resolveSetupMinimum = async (
    tokenContext: CreatorCallbackContext["tokenContext"],
  ): Promise<number> =>
    tokenContext.contractMinimum !== undefined
      ? tokenContext.contractMinimum
      : (await deps.getTokenPolicyMinimumAmount(tokenContext.tokenMint, tokenContext.tokenDecimals))
          .formatted;

  const resolveTokenPriceUSDForSetup = async (input: {
    tokenMint: string;
    sessionPrice?: number;
  }): Promise<number | null> => {
    const { tokenMint, sessionPrice } = input;
    if (sessionPrice != null && Number.isFinite(sessionPrice) && sessionPrice > 0) {
      return sessionPrice;
    }
    try {
      return await deps.fetchTokenPriceUSD({ tokenMint });
    } catch {
      return null;
    }
  };

  const formatUsdApproximation = (
    amountNumber: number,
    tokenPriceUSD: number | null,
  ): string | null => {
    if (!Number.isFinite(amountNumber) || amountNumber <= 0) return null;
    if (tokenPriceUSD == null || !Number.isFinite(tokenPriceUSD) || tokenPriceUSD <= 0) {
      return null;
    }
    const usdValue = amountNumber * tokenPriceUSD;
    if (!Number.isFinite(usdValue) || usdValue <= 0) return null;
    const formatted = formatUsdValue(usdValue, {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
      fallback: "0",
    });
    if (!formatted) return null;
    return `$${formatted}`;
  };

  const resolveChatSettingsForContext = (
    ctx: Context,
    session?: GameSetupSessionState,
  ): ChatGameSettings | null => {
    const chatId = session?.chatId ?? ctx.chat?.id;
    if (typeof chatId !== "number") return null;
    return deps.getChatGameSettings?.(chatId) ?? null;
  };

  const resolveAdvancedOptionsForContext = (
    ctx: Context,
    gameType: "coinflip" | "giveaway",
    players: number,
    session: Parameters<typeof resolveAdvancedOptions>[2],
    maxPlayersLimit: number,
    chatSettings: ChatGameSettings | null,
  ): ReturnType<typeof resolveAdvancedOptions> => {
    const advanced = resolveAdvancedOptions(
      gameType,
      players,
      session,
      maxPlayersLimit,
      chatSettings,
    );

    return isFromDM(ctx) ? { ...advanced, isPrivate: false } : advanced;
  };

  /** The player counts a setup accepts: the game's floor up to the setup's ceiling. */
  const playersRangeFor = (
    gameType: "coinflip" | "giveaway",
    session?: Pick<GameSetupSessionState, "maxPlayersLimit">,
  ) => {
    const min = getMinPlayersFloor(gameType);
    return { min, max: Math.max(min, session?.maxPlayersLimit ?? deps.getOracleMaxPlayers()) };
  };

  /**
   * Answers the callback and returns true when its player count is out of range.
   * Callback data comes from the client, so a forged button must not choose a
   * player count that the typed reply refuses.
   */
  const refusePlayersOutOfRange = async (
    ctx: Context,
    gameType: "coinflip" | "giveaway",
    players: number,
    session?: GameSetupSessionState,
  ): Promise<boolean> => {
    const { min, max } = playersRangeFor(gameType, session);
    if (players >= min && players <= max) return false;
    await safeAnswerCallbackQuery(
      ctx,
      `❌ Invalid number of players. Choose between ${min} and ${max}.`,
    );
    return true;
  };

  const handleCallbackError = async (
    ctx: Context,
    error: unknown,
    action: string,
  ): Promise<void> => {
    await handleCallbackErrorSafe(ctx, error, action, { maxLength: 180 });
  };

  const handleCompletedGameCallback = async (ctx: Context, game: any) => {
    try {
      const gameManager = getGameManager();
      const gameData = deps.gameDb.getGame(game.game_address);

      if (gameData) {
        await gameManager.updateGameMessageFromData(
          ctx,
          game.game_address,
          "Completed",
          gameData.winner_address || undefined,
        );

        const statusMessage = gameData.winner_address === "cancelled" ? "cancelled" : "completed";
        await safeAnswerCallbackQuery(ctx, `Game ${statusMessage} - message updated!`);
      } else {
        console.warn(`Game data not found for ${game.game_address}`);
        await safeAnswerCallbackQuery(ctx, "Game data not found - game may have been completed");
      }
    } catch (error) {
      console.error("Error updating completed game message:", error);
      await safeAnswerCallbackQuery(ctx, "Failed to update game message");
    }
  };

  const recentJoinCallbackAnswers = new Map<string, number>();
  const shouldSuppressJoinCallbackAnswer = (
    gameAddress: string,
    telegramIdStr: string,
  ): boolean => {
    const now = Date.now();
    const key = `${gameAddress}:${telegramIdStr}`;
    const lastAnsweredAt = recentJoinCallbackAnswers.get(key);
    if (lastAnsweredAt && now - lastAnsweredAt < JOIN_CALLBACK_ANSWER_SUPPRESS_MS) {
      return true;
    }
    recentJoinCallbackAnswers.set(key, now);
    for (const [entryKey, timestamp] of recentJoinCallbackAnswers) {
      if (now - timestamp >= JOIN_CALLBACK_ANSWER_SUPPRESS_MS) {
        recentJoinCallbackAnswers.delete(entryKey);
      }
    }
    return false;
  };

  const answerJoinCallbackOnce = async (
    ctx: Context,
    gameAddress: string,
    telegramIdStr: string,
    message: string,
  ): Promise<void> => {
    if (shouldSuppressJoinCallbackAnswer(gameAddress, telegramIdStr)) {
      return;
    }
    await safeAnswerCallbackQuery(ctx, message);
  };

  const handleJoinGame = async (
    ctx: Context,
    gamePda: PublicKey,
    telegramId: bigint,
    game: any,
  ) => {
    const telegramIdStr = telegramId.toString();
    const gameState = deps.gameDb.getGame(game.game_address);
    if (gameState?.status === "completed") {
      await answerJoinCallbackOnce(
        ctx,
        game.game_address,
        telegramIdStr,
        "This game has already been completed!",
      );
      return;
    }

    const gameManager = getGameManager();
    if (game.status !== "active") {
      await answerJoinCallbackOnce(
        ctx,
        game.game_address,
        telegramIdStr,
        "This game is no longer active!",
      );
      return;
    }

    // Ensure game message exists in current chat (for cross-group joins)
    const currentChatId = ctx.chat?.id;
    if (currentChatId) {
      const activeMessages = gameManager.getActiveGameMessages(game.game_address);
      if (!activeMessages || !activeMessages.has(currentChatId)) {
        try {
          const creatorUsername = await gameManager.getGameCreatorUsername(ctx, game.game_address);
          const gameTypeLabel = game.game_type
            ? game.game_type.charAt(0).toUpperCase() + game.game_type.slice(1)
            : "Game";

          // Use the callback message ID so the recreated message replies to the /active or /public list
          const replyToMessageId = ctx.callbackQuery?.message?.message_id;

          await gameManager.createGameMessage(
            ctx,
            game.game_address,
            gameTypeLabel,
            game.amount,
            creatorUsername,
            game.token_ticker || "TOKENS",
            "Active",
            replyToMessageId,
          );
        } catch (err) {
          console.warn("Failed to recreate game message:", err);
        }
      }
    }

    const displayNameFromContext = (() => {
      const from = ctx.from;
      if (!from) return null;

      if (typeof from.username === "string" && from.username.trim().length > 0) {
        const normalizedHandle = from.username.trim().replace(/^@+/, "");
        return normalizedHandle.length > 0 ? `@${normalizedHandle}` : null;
      }

      const nameParts = [
        typeof from.first_name === "string" ? from.first_name.trim() : "",
        typeof from.last_name === "string" ? from.last_name.trim() : "",
      ].filter((part) => part.length > 0);

      if (nameParts.length === 0) {
        return null;
      }

      return nameParts.join(" ");
    })();

    if (displayNameFromContext) {
      gameManager.primeUsernameCache(
        ctx,
        telegramIdStr,
        displayNameFromContext,
        Boolean(ctx.from?.username?.trim()),
      );
    }

    try {
      const playerPubkey = (await deps.wallet.getKeyPair(telegramId)).publicKey.toBase58();
      deps.gameDb.savePlayerMapping(playerPubkey, telegramIdStr, displayNameFromContext ?? null);
    } catch (error) {
      console.warn("Failed to persist player mapping when joining game:", error);
    }

    try {
      const result = await getGameOperationQueue().withLock(
        game.game_address,
        "player join",
        async () =>
          gameManager.joinGame(game.game_address, telegramId, ctx.chat?.id, displayNameFromContext),
      );

      if (!result.success) {
        const errorMessage = result.error ?? "";

        if (errorMessage.includes("already completed")) {
          await answerJoinCallbackOnce(
            ctx,
            game.game_address,
            telegramIdStr,
            "This game has already been completed!",
          );
          return;
        } else if (errorMessage.toLowerCase().includes("already joined")) {
          try {
            await gameManager.updateGameMessageFromData(ctx, game.game_address, "Active");
          } catch (updateError) {
            console.warn(
              `Error recreating missing game message for ${game.game_address} after duplicate join:`,
              updateError,
            );
          }
          await answerJoinCallbackOnce(ctx, game.game_address, telegramIdStr, ALREADY_JOINED_TOAST);
          return;
        }

        console.warn(
          `Join failed for game ${game.game_address} (user ${telegramIdStr}): ${errorMessage || "no reason given"}`,
        );
        await answerJoinCallbackOnce(
          ctx,
          game.game_address,
          telegramIdStr,
          describeJoinFailure(errorMessage, game.token_ticker || "tokens"),
        );
        return;
      }

      // joinGame hands back the post-join account; fetch only if it could not.
      // Taking the last seat can let the Oracle settle and close the game before
      // this read; the completion update then redraws the card.
      const updatedGameAccount =
        result.gameAccount ??
        (await deps
          .getProgram()
          .account.game.fetch(gamePda)
          .catch((error: unknown) => {
            if (isMissingAccountError(error)) return null;
            throw error;
          }));
      if (!updatedGameAccount) {
        await answerJoinCallbackOnce(ctx, game.game_address, telegramIdStr, "✅ Joined!");
        return;
      }
      const ticketCount = result.ticketsCount ?? Number(updatedGameAccount.ticketsCount ?? 0);
      const maxTickets = result.maxTickets ?? Number(updatedGameAccount.maxTickets ?? 0);
      // Answer the tap first: the toast should not wait for every chat's message edit.
      await answerJoinCallbackOnce(
        ctx,
        game.game_address,
        telegramIdStr,
        `✅ Joined! (${ticketCount}/${maxTickets})`,
      );

      await gameManager.updateGameMessageFromData(
        ctx,
        game.game_address,
        "Active",
        undefined,
        undefined,
        undefined,
        { gameAccount: updatedGameAccount },
      );
    } catch (error) {
      if (isMissingAccountError(error)) {
        await answerJoinCallbackOnce(
          ctx,
          game.game_address,
          telegramIdStr,
          "This game is no longer active!",
        );
      } else {
        throw error;
      }
    }
  };

  const handleRefreshGameCallback = async (
    ctx: Context,
    gamePda: PublicKey,
    gameAddress: string,
  ): Promise<void> => {
    const gameData = deps.gameDb.getGame(gameAddress);
    const validation = deps.validateGameTokenData(gameData);

    if (!validation.isValid) {
      await safeAnswerCallbackQuery(ctx, validation.error ?? "Invalid game data");
      return;
    }

    if (gameData?.status === "completed") {
      await safeAnswerCallbackQuery(ctx, "This game has already been completed!");
      return;
    }

    try {
      const program = deps.getProgram();
      // One fetch: it detects a closed game and feeds the redraw.
      const gameAccount = await program.account.game.fetch(gamePda);

      const gameManager = getGameManager();
      await gameManager.updateGameMessageFromData(
        ctx,
        gameAddress,
        "Active",
        undefined,
        undefined,
        undefined,
        { gameAccount },
      );

      await safeAnswerCallbackQuery(ctx, "Game status refreshed!");
    } catch (error) {
      if (isMissingAccountError(error)) {
        await safeAnswerCallbackQuery(ctx, "This game is no longer active!");
      } else {
        console.error(`Error refreshing game ${gameAddress}:`, error);
        await safeAnswerCallbackQuery(ctx, "Error refreshing game status!");
      }
    }
  };

  const handleGameSetupTextInput = async (ctx: Context, next: NextFunction): Promise<void> => {
    try {
      const telegramId = getTelegramId(ctx);
      if (telegramId === 0n) {
        await next();
        return;
      }

      if (ctx.message?.text == null) {
        await next();
        return;
      }

      const replyToMessageId = ctx.message.reply_to_message?.message_id;
      if (!replyToMessageId) {
        await next();
        return;
      }

      const sessionKey = `${ctx.chat?.id || 0}_${replyToMessageId}`;
      const userSession = getGameSetupSession(sessionKey);

      if (
        !userSession ||
        (userSession.waitingFor !== "amount_input" && userSession.waitingFor !== "players_input")
      ) {
        await next();
        return;
      }

      if (userSession.creatorId && userSession.creatorId !== telegramId.toString()) {
        const errorMessage = "Only the game creator can update this setup";
        try {
          if (typeof userSession.chatId === "number" && typeof userSession.messageId === "number") {
            await ctx.api.editMessageText(userSession.chatId, userSession.messageId, errorMessage);
          } else {
            await ctx.reply(errorMessage);
          }
        } catch {
          await ctx.reply(errorMessage);
        }
        return;
      }

      const sessionSnapshot = { ...userSession };
      clearGameSetupSession(sessionKey);

      const editOrReply = async (
        text: string,
        options: { parse_mode: "HTML"; reply_markup?: InlineKeyboard },
      ) => {
        const chatId = userSession.chatId ?? ctx.chat?.id ?? 0;
        const messageId = userSession.messageId ?? replyToMessageId;
        try {
          await ctx.api.editMessageText(chatId, messageId, text, options);
          return { chatId, messageId };
        } catch {
          const sent = await ctx.reply(text, options);
          return { chatId: sent?.chat?.id ?? chatId, messageId: sent?.message_id ?? messageId };
        }
      };
      const saveAtPrompt = (
        target: { chatId: number; messageId: number },
        state: Partial<GameSetupSessionState>,
      ) => {
        upsertGameSetupSession(`${target.chatId}_${target.messageId}`, { ...state, ...target });
      };
      const retryAtPrompt = async (text: string) => {
        const target = await editOrReply(text, { parse_mode: "HTML" });
        saveAtPrompt(target, sessionSnapshot);
      };

      const defaultMetadata = await deps.getDefaultTokenMetadata();
      const tokenTicker = userSession.tokenTicker ?? DEFAULT_TOKEN_TICKER;
      const tokenDecimals = userSession.tokenDecimals ?? defaultMetadata.decimals;
      const minAllowed =
        userSession.contractMinimum ??
        (
          await deps.getTokenPolicyMinimumAmount(
            userSession.tokenMint ?? DEFAULT_TOKEN_MINT,
            tokenDecimals,
          )
        ).formatted;

      const inputText = ctx.message.text.trim();

      if (userSession.waitingFor === "players_input") {
        const players = parseDecimalInteger(inputText);
        const { min: minPlayers, max: maxPlayers } = playersRangeFor(
          userSession.gameType as "coinflip" | "giveaway",
          userSession,
        );

        console.log(
          `🔍 Custom players input: "${inputText}" -> ${players} (gameType: ${userSession.gameType}, min: ${minPlayers}, max: ${maxPlayers})`,
        );

        if (players === null || players < minPlayers || players > maxPlayers) {
          await retryAtPrompt(
            `❌ Invalid number of players. Please enter a number between ${minPlayers} and ${maxPlayers}.`,
          );
          return;
        }

        const amountValue = userSession.amount ?? "0";
        const chatSettings = resolveChatSettingsForContext(ctx, userSession);
        const advanced = resolveAdvancedOptionsForContext(
          ctx,
          userSession.gameType as "coinflip" | "giveaway",
          players,
          userSession,
          userSession.maxPlayersLimit ?? deps.getOracleMaxPlayers(),
          chatSettings,
        );

        const priceForConfirm = await resolveTokenPriceUSDForSetup({
          tokenMint: userSession.tokenMint ?? DEFAULT_TOKEN_MINT,
          sessionPrice: userSession.tokenPriceUSD,
        });
        const usdApproximation = formatUsdApproximation(Number(amountValue), priceForConfirm);
        const confirmMessage = buildGameConfirmationMessage({
          gameType: userSession.gameType as "coinflip" | "giveaway",
          amount: amountValue,
          players,
          tokenTicker,
          tokenDecimals,
          advanced,
          usdApproximation,
        });

        const confirmMenu = buildGameConfirmMenuConfig({
          gameType: userSession.gameType as "coinflip" | "giveaway",
          amount: amountValue,
          players,
          creatorId: userSession.creatorId,
          advanced,
          // In private (DM) chats, hide/lock the visibility controls to public-only.
          ui: ctx.chat?.type === "private" ? { lockVisibilityToPublic: true } : undefined,
        });

        const target = await editOrReply(confirmMessage, confirmMenu.replyMarkup);
        saveAtPrompt(target, {
          waitingFor: "setup",
          gameType: userSession.gameType,
          userBalance: userSession.userBalance,
          amount: userSession.amount,
          players,
          creatorId: userSession.creatorId,
          tokenMint: userSession.tokenMint,
          tokenTicker,
          tokenDecimals,
          contractMinimum: minAllowed,
          tokenPriceUSD: priceForConfirm ?? undefined,
          timeoutSeconds: advanced.timeoutSeconds,
          minPlayers: advanced.minPlayers,
          isPrivate: advanced.isPrivate,
        });
        return;
      }

      const amount = Number.parseFloat(inputText);
      const usdMatch =
        inputText.match(/^\$\s*([0-9]+(?:\.[0-9]+)?)$/) ??
        inputText.match(/^([0-9]+(?:\.[0-9]+)?)\s*USD$/i);
      const usdAmount = usdMatch ? Number.parseFloat(usdMatch[1]!) : null;
      const isUsdInput = usdAmount != null && Number.isFinite(usdAmount);
      const digits = isUsdInput ? usdMatch![1]!.replace(/\D/g, "").length : 0;

      let resolvedAmount = amount;
      let amountPrecisionSource = inputText;
      let tokenPriceUSD: number | null = null;

      if (isUsdInput) {
        if (digits > 18 || usdAmount! <= 0) {
          await retryAtPrompt("❌ Invalid USD amount. Try something like <code>$10</code>.");
          return;
        }

        tokenPriceUSD = await deps.fetchTokenPriceUSD({
          tokenMint: userSession.tokenMint ?? DEFAULT_TOKEN_MINT,
        });

        if (tokenPriceUSD == null || !Number.isFinite(tokenPriceUSD) || tokenPriceUSD <= 0) {
          await retryAtPrompt(
            `❌ USD pricing unavailable for ${tokenTicker}. Please enter the amount in ${tokenTicker}.`,
          );
          return;
        }

        const converted = usdAmount! / tokenPriceUSD;
        const precision = Math.min(tokenDecimals, 6);
        const formatted = converted.toFixed(precision);
        resolvedAmount = Number.parseFloat(formatted);
        amountPrecisionSource = formatted;
      }

      if (!tokenPriceUSD) {
        tokenPriceUSD = await resolveTokenPriceUSDForSetup({
          tokenMint: userSession.tokenMint ?? DEFAULT_TOKEN_MINT,
          sessionPrice: sessionSnapshot?.tokenPriceUSD,
        });
      }

      if (Number.isNaN(resolvedAmount) || resolvedAmount <= 0) {
        await retryAtPrompt("❌ Invalid amount. Please use /coinflip or /giveaway to try again.");
        return;
      }

      if (resolvedAmount > userSession.userBalance) {
        await retryAtPrompt("❌ Amount too high. Please try a lower amount.");
        return;
      }

      if (resolvedAmount < minAllowed) {
        await retryAtPrompt(`❌ Amount below current minimum of ${minAllowed} ${tokenTicker}.`);
        return;
      }

      const amountFormatted = resolvedAmount.toLocaleString("en-US", {
        minimumFractionDigits: 0,
        maximumFractionDigits: determineFractionDigits(amountPrecisionSource, tokenDecimals),
      });

      const usdApproximation = formatUsdApproximation(resolvedAmount, tokenPriceUSD);
      const playerMessage = buildPlayerSelectionMessage(
        userSession.gameType as "coinflip" | "giveaway",
        amountFormatted,
        tokenTicker,
        usdApproximation,
      );

      const target = await editOrReply(playerMessage, {
        parse_mode: "HTML",
        reply_markup: createPlayerSelectionKeyboard(
          userSession.gameType,
          resolvedAmount.toString(),
          userSession.creatorId,
        ),
      });
      saveAtPrompt(target, {
        waitingFor: "setup",
        gameType: userSession.gameType,
        userBalance: userSession.userBalance,
        amount: resolvedAmount.toString(),
        creatorId: userSession.creatorId,
        tokenMint: userSession.tokenMint,
        tokenTicker,
        tokenDecimals,
        contractMinimum: minAllowed,
        tokenPriceUSD: tokenPriceUSD ?? undefined,
      });
    } catch (error) {
      console.error("Error in text input handler:", error);
      await next();
    }
  };

  const handleGenericGameCallbackQuery = async (ctx: Context, next: NextFunction) => {
    const callbackData = ctx.callbackQuery?.data ?? "";
    console.log("📢 Generic callback handler received:", callbackData);

    if (!callbackData || !ctx.from) {
      await next();
      return;
    }

    if (shouldSkipGenericGameCallback(callbackData)) {
      console.log("🔄 Calling next() for non-game callback:", callbackData);
      await next();
      return;
    }

    const splitData = callbackData.split("_");
    if (splitData.length < 2) {
      await next();
      return;
    }

    const [action, gameAddress] = splitData;
    if (!action || !gameAddress) {
      await next();
      return;
    }

    const gameManager = getGameManager();
    let game = deps.gameDb.getGame(gameAddress);
    if (!game && (action === "join" || action === "refresh")) {
      try {
        game = await gameManager.ensureGameDataFromChain(gameAddress);
      } catch (hydrateError) {
        console.warn(`Failed to hydrate game ${gameAddress} for callback ${action}:`, hydrateError);
      }
    }
    if (!game) {
      await safeAnswerCallbackQuery(ctx, "Game not found or has expired.");
      return;
    }

    if (game.status === "completed") {
      await handleCompletedGameCallback(ctx, game);
      return;
    }

    try {
      const telegramId = await getRequiredTelegramIdForContext(ctx, "game callback");
      if (telegramId == null) {
        await safeAnswerCallbackQuery(ctx, "Unable to identify user. Please try again.");
        return;
      }

      const gamePda = new PublicKey(gameAddress);

      switch (action) {
        case "join": {
          // Answer here, before any work; authorizePlayer enforces the same rule on chain.
          const challenge = deps.gameDb.getGameChallenge(gameAddress);
          if (challengeKeepsOut(challenge, telegramId)) {
            await safeAnswerCallbackQuery(ctx, challengeForSomeoneElseMessage(challenge));
            break;
          }
          // Joining signs and confirms a transaction. Show progress if it is
          // not done quickly; the updated game card then shows the result.
          await answerCallbackWithGrace(ctx, () => handleJoinGame(ctx, gamePda, telegramId, game), {
            pendingText: JOIN_PENDING_TOAST,
            onLateAnswer: replyWithLateJoinFailure(ctx),
          });
          break;
        }
        case "refresh":
          await answerCallbackWithGrace(ctx, () =>
            handleRefreshGameCallback(ctx, gamePda, gameAddress),
          );
          break;
        default:
          await next();
          break;
      }
    } catch (error) {
      await handleCallbackError(ctx, error, action);
    }
  };

  const handleAmountSelection = async (
    ctx: Context,
    creatorContext: CreatorCallbackContext,
    params: { gameType: "coinflip" | "giveaway"; amount: string },
  ) => {
    const { gameType, amount } = params;
    const { session, tokenContext, updateSession, creatorId } = creatorContext;

    const amountNumber = Number(amount);
    const formattedAmount = amountNumber.toLocaleString("en-US", {
      minimumFractionDigits: 0,
      maximumFractionDigits: determineFractionDigits(amount, tokenContext.tokenDecimals),
    });

    const tokenPriceUSD = await resolveTokenPriceUSDForSetup({
      tokenMint: tokenContext.tokenMint,
      sessionPrice: session?.tokenPriceUSD,
    });
    const usdApproximation = formatUsdApproximation(amountNumber, tokenPriceUSD);

    const playerMessage = buildPlayerSelectionMessage(
      gameType,
      formattedAmount,
      tokenContext.tokenTicker,
      usdApproximation,
    );

    await respondWithMenu(ctx, {
      text: playerMessage,
      parseMode: "HTML",
      keyboard: createPlayerSelectionKeyboard(gameType, amount, creatorId),
    });

    updateSession({
      waitingFor: "setup",
      gameType,
      userBalance: session?.userBalance ?? 0,
      messageId: ctx.callbackQuery?.message?.message_id ?? session?.messageId,
      chatId: ctx.chat?.id ?? session?.chatId ?? 0,
      amount,
      tokenPriceUSD: tokenPriceUSD ?? undefined,
    });

    await safeAnswerCallbackQuery(ctx);
  };

  const registerHandlers = () => {
    deps.bot.on(
      "callback_query",
      deps.wrapCallbackHandler(handleGenericGameCallbackQuery, { action: "generic game callback" }),
    );

    // Pre-compact confirmation keyboards can remain in Telegram history after
    // their setup session expires. Acknowledge them without reviving stale state.
    deps.bot.callbackQuery(
      /^confirm_(?:game|timeout|visibility|min_players)_/,
      deps.wrapCallbackHandler(
        async (ctx) => {
          await safeAnswerCallbackQuery(
            ctx,
            "This setup uses retired buttons. Start a new game with /coinflip or /giveaway.",
          );
        },
        { action: "retired game confirmation" },
      ),
    );

    deps.bot.callbackQuery(
      /^amount_(coinflip|giveaway)_([0-9]+(?:\.[0-9]+)?)_(\d+)$/,
      deps.wrapCallbackHandler(
        deps.withCreatorContext(
          {
            name: "amount",
            resolveCreatorId: (ctx) => ctx.match?.[3],
            failureText: "🚫 Only the game creator can modify this game setup!",
          },
          async (ctx, creatorContext) => {
            const gameType = ctx.match![1] as "coinflip" | "giveaway";
            const amount = ctx.match![2] as string;
            await handleAmountSelection(ctx, creatorContext, {
              gameType,
              amount,
            });
          },
        ),
        { action: "amount", errorAck: "❌ Error selecting amount" },
      ),
    );

    deps.bot.callbackQuery(
      /^ga\|/,
      deps.wrapCallbackHandler(
        deps.withCreatorContext(
          {
            name: "amount_compact",
            resolveCreatorId: (ctx) =>
              decodeAmountSelectionPayload(ctx.callbackQuery?.data)?.creatorId,
            failureText: "🚫 Only the game creator can modify this game setup!",
          },
          async (ctx, creatorContext) => {
            // resolveCreatorId decoded this payload; undecodable data never reaches here.
            const payload = decodeAmountSelectionPayload(ctx.callbackQuery?.data)!;
            await handleAmountSelection(ctx, creatorContext, {
              gameType: payload.gameType,
              amount: payload.amount,
            });
          },
        ),
        { action: "amount_compact", errorAck: "❌ Error selecting amount" },
      ),
    );

    deps.bot.callbackQuery(
      /^gp\|/,
      deps.wrapCallbackHandler(
        deps.withCreatorContext(
          {
            name: "players_compact",
            resolveCreatorId: (ctx) =>
              decodePlayersSelectionPayload(ctx.callbackQuery?.data)?.creatorId,
            failureText: "🚫 Only the game creator can modify this game setup!",
          },
          async (ctx, { session, tokenContext, updateSession, creatorId }) => {
            // resolveCreatorId decoded this payload; undecodable data never reaches here.
            const payload = decodePlayersSelectionPayload(ctx.callbackQuery?.data)!;

            const { gameType, amount, players } = payload;
            if (await refusePlayersOutOfRange(ctx, gameType, players, session)) return;

            const chatSettings = resolveChatSettingsForContext(ctx, session);
            const advanced = resolveAdvancedOptionsForContext(
              ctx,
              gameType,
              players,
              session,
              session?.maxPlayersLimit ?? deps.getOracleMaxPlayers(),
              chatSettings,
            );

            const tokenPriceUSD = await resolveTokenPriceUSDForSetup({
              tokenMint: tokenContext.tokenMint,
              sessionPrice: session?.tokenPriceUSD,
            });
            const usdApproximation = formatUsdApproximation(Number(amount), tokenPriceUSD);

            await presentConfirmMenu({
              ctx,
              gameType,
              amount,
              players,
              tokenTicker: tokenContext.tokenTicker,
              tokenDecimals: tokenContext.tokenDecimals,
              creatorId,
              advanced,
              usdApproximation,
              logLabel: "players_confirm_menu",
            });

            updateSession({
              waitingFor: "setup",
              gameType,
              userBalance: session?.userBalance ?? 0,
              messageId: ctx.callbackQuery?.message?.message_id ?? session?.messageId,
              chatId: ctx.chat?.id ?? session?.chatId ?? 0,
              amount,
              players,
              tokenPriceUSD: tokenPriceUSD ?? undefined,
              timeoutSeconds: advanced.timeoutSeconds,
              minPlayers: advanced.minPlayers,
              isPrivate: advanced.isPrivate,
            });

            await safeAnswerCallbackQuery(ctx);
          },
        ),
        { action: "players_compact", errorAck: "❌ Error selecting players" },
      ),
    );

    deps.bot.callbackQuery(
      /^players_(coinflip|giveaway)_([0-9]+(?:\.[0-9]+)?)_(\d+)_(\d+)$/,
      deps.wrapCallbackHandler(
        deps.withCreatorContext(
          {
            name: "players",
            resolveCreatorId: (ctx) => ctx.match?.[4],
            failureText: "🚫 Only the game creator can modify this game setup!",
          },
          async (ctx, { session, tokenContext, updateSession, creatorId }) => {
            const gameType = ctx.match![1] as "coinflip" | "giveaway";
            const amount = ctx.match![2] as string;
            const players = Number.parseInt(ctx.match![3] as string, 10);
            if (await refusePlayersOutOfRange(ctx, gameType, players, session)) return;

            const chatSettings = resolveChatSettingsForContext(ctx, session);
            const advanced = resolveAdvancedOptionsForContext(
              ctx,
              gameType,
              players,
              session,
              session?.maxPlayersLimit ?? deps.getOracleMaxPlayers(),
              chatSettings,
            );

            const tokenPriceUSD = await resolveTokenPriceUSDForSetup({
              tokenMint: tokenContext.tokenMint,
              sessionPrice: session?.tokenPriceUSD,
            });
            const usdApproximation = formatUsdApproximation(Number(amount), tokenPriceUSD);

            await presentConfirmMenu({
              ctx,
              gameType,
              amount,
              players,
              tokenTicker: tokenContext.tokenTicker,
              tokenDecimals: tokenContext.tokenDecimals,
              creatorId,
              advanced,
              usdApproximation,
              logLabel: "players_confirm_menu",
            });

            updateSession({
              waitingFor: "setup",
              gameType,
              userBalance: session?.userBalance ?? 0,
              messageId: ctx.callbackQuery?.message?.message_id ?? session?.messageId,
              chatId: ctx.chat?.id ?? session?.chatId ?? 0,
              amount,
              players,
              tokenPriceUSD: tokenPriceUSD ?? undefined,
              timeoutSeconds: advanced.timeoutSeconds,
              minPlayers: advanced.minPlayers,
              isPrivate: advanced.isPrivate,
            });

            await safeAnswerCallbackQuery(ctx);
          },
        ),
        { action: "players", errorAck: "❌ Error selecting players" },
      ),
    );

    deps.bot.callbackQuery(
      /^cv\|/,
      deps.wrapCallbackHandler(
        deps.withCreatorContext(
          {
            name: "confirm_visibility",
            resolveCreatorId: (ctx) => decodeVisibilityPayload(ctx.callbackQuery?.data)?.creatorId,
            failureText: "🚫 Only the game creator can adjust visibility!",
          },
          async (ctx, { session, tokenContext, updateSession, creatorId }) => {
            // resolveCreatorId decoded this payload; undecodable data never reaches here.
            const payload = decodeVisibilityPayload(ctx.callbackQuery?.data)!;

            const { gameType, amount, players } = payload;
            if (await refusePlayersOutOfRange(ctx, gameType, players, session)) return;
            const isPrivate = payload.isPrivate;
            const advanced = resolveAdvancedOptionsForContext(
              ctx,
              gameType,
              players,
              { ...session, isPrivate },
              session?.maxPlayersLimit ?? deps.getOracleMaxPlayers(),
              resolveChatSettingsForContext(ctx, session),
            );

            const tokenPriceUSD = await resolveTokenPriceUSDForSetup({
              tokenMint: tokenContext.tokenMint,
              sessionPrice: session?.tokenPriceUSD,
            });
            const usdApproximation = formatUsdApproximation(Number(amount), tokenPriceUSD);

            await presentConfirmMenu({
              ctx,
              gameType,
              amount,
              players,
              tokenTicker: tokenContext.tokenTicker,
              tokenDecimals: tokenContext.tokenDecimals,
              creatorId,
              advanced,
              usdApproximation,
              logLabel: "confirm_visibility_toggle",
            });

            updateSession({
              ...(session ?? {}),
              waitingFor: "setup",
              gameType,
              userBalance: session?.userBalance ?? 0,
              messageId: ctx.callbackQuery?.message?.message_id ?? session?.messageId,
              chatId: ctx.chat?.id ?? session?.chatId ?? 0,
              amount,
              players,
              tokenPriceUSD: tokenPriceUSD ?? undefined,
              timeoutSeconds: advanced.timeoutSeconds,
              minPlayers: advanced.minPlayers,
              isPrivate: advanced.isPrivate,
            });

            await safeAnswerCallbackQuery(ctx);
          },
        ),
        { action: "confirm_visibility", errorAck: "❌ Error updating visibility" },
      ),
    );

    deps.bot.callbackQuery(
      /^ct\|/,
      deps.wrapCallbackHandler(
        deps.withCreatorContext(
          {
            name: "confirm_timeout",
            resolveCreatorId: (ctx) =>
              decodeTimeoutChangePayload(ctx.callbackQuery?.data)?.creatorId,
            failureText: "🚫 Only the game creator can set a custom timeout!",
          },
          async (ctx, { session, tokenContext, updateSession, creatorId }) => {
            // resolveCreatorId decoded this payload; undecodable data never reaches here.
            const payload = decodeTimeoutChangePayload(ctx.callbackQuery?.data)!;

            const { gameType, amount, players, deltaMinutes } = payload;
            if (await refusePlayersOutOfRange(ctx, gameType, players, session)) return;

            const nextTimeoutSeconds = clampTimeoutSeconds(
              (session?.timeoutSeconds ?? DEFAULT_GAME_TIMEOUT) + deltaMinutes * 60,
            );

            const advanced = resolveAdvancedOptionsForContext(
              ctx,
              gameType,
              players,
              { ...session, timeoutSeconds: nextTimeoutSeconds },
              session?.maxPlayersLimit ?? deps.getOracleMaxPlayers(),
              resolveChatSettingsForContext(ctx, session),
            );

            const tokenPriceUSD = await resolveTokenPriceUSDForSetup({
              tokenMint: tokenContext.tokenMint,
              sessionPrice: session?.tokenPriceUSD,
            });
            const usdApproximation = formatUsdApproximation(Number(amount), tokenPriceUSD);

            await presentConfirmMenu({
              ctx,
              gameType,
              amount,
              players,
              tokenTicker: tokenContext.tokenTicker,
              tokenDecimals: tokenContext.tokenDecimals,
              creatorId,
              advanced,
              usdApproximation,
              logLabel: "confirm_timeout_update",
            });

            updateSession({
              ...(session ?? {}),
              waitingFor: "setup",
              gameType,
              userBalance: session?.userBalance ?? 0,
              messageId: ctx.callbackQuery?.message?.message_id ?? session?.messageId,
              chatId: ctx.chat?.id ?? session?.chatId ?? 0,
              amount,
              players,
              tokenPriceUSD: tokenPriceUSD ?? undefined,
              timeoutSeconds: advanced.timeoutSeconds,
              minPlayers: advanced.minPlayers,
              isPrivate: advanced.isPrivate,
            });

            await safeAnswerCallbackQuery(ctx);
          },
        ),
        { action: "confirm_timeout", errorAck: "❌ Error updating timeout" },
      ),
    );

    deps.bot.callbackQuery(
      /^cm\|/,
      deps.wrapCallbackHandler(
        deps.withCreatorContext(
          {
            name: "confirm_min_players",
            resolveCreatorId: (ctx) =>
              decodeMinPlayersChangePayload(ctx.callbackQuery?.data)?.creatorId,
            failureText: "🚫 Only the game creator can adjust minimum players!",
          },
          async (ctx, { session, tokenContext, updateSession, creatorId }) => {
            // resolveCreatorId decoded this payload; undecodable data never reaches here.
            const payload = decodeMinPlayersChangePayload(ctx.callbackQuery?.data)!;

            const { gameType, amount, players, deltaPlayers: delta } = payload;
            if (await refusePlayersOutOfRange(ctx, gameType, players, session)) return;

            const minPlayersFloor = getMinPlayersFloor(gameType);
            const currentMinPlayers = clampMinPlayers(
              gameType,
              session?.minPlayers ?? minPlayersFloor,
              players,
              session?.maxPlayersLimit ?? deps.getOracleMaxPlayers(),
            );
            const nextMinPlayers = clampMinPlayers(
              gameType,
              currentMinPlayers + delta,
              players,
              session?.maxPlayersLimit ?? deps.getOracleMaxPlayers(),
            );

            const advanced = resolveAdvancedOptionsForContext(
              ctx,
              gameType,
              players,
              { ...session, minPlayers: nextMinPlayers },
              session?.maxPlayersLimit ?? deps.getOracleMaxPlayers(),
              resolveChatSettingsForContext(ctx, session),
            );

            const tokenPriceUSD = await resolveTokenPriceUSDForSetup({
              tokenMint: tokenContext.tokenMint,
              sessionPrice: session?.tokenPriceUSD,
            });
            const usdApproximation = formatUsdApproximation(Number(amount), tokenPriceUSD);

            await presentConfirmMenu({
              ctx,
              gameType,
              amount,
              players,
              tokenTicker: tokenContext.tokenTicker,
              tokenDecimals: tokenContext.tokenDecimals,
              creatorId,
              advanced,
              usdApproximation,
              logLabel: "confirm_min_players_update",
            });

            updateSession({
              ...(session ?? {}),
              waitingFor: "setup",
              gameType,
              userBalance: session?.userBalance ?? 0,
              messageId: ctx.callbackQuery?.message?.message_id ?? session?.messageId,
              chatId: ctx.chat?.id ?? session?.chatId ?? 0,
              amount,
              players,
              tokenPriceUSD: tokenPriceUSD ?? undefined,
              timeoutSeconds: advanced.timeoutSeconds,
              minPlayers: advanced.minPlayers,
              isPrivate: advanced.isPrivate,
            });

            await safeAnswerCallbackQuery(ctx);
          },
        ),
        {
          action: "confirm_min_players",
          errorAck: "❌ Error updating minimum players",
        },
      ),
    );

    deps.bot.callbackQuery(
      /^cg\|/,
      deps.withCreatorContext(
        {
          name: "confirm_game",
          resolveCreatorId: (ctx) => decodeGameConfirmPayload(ctx.callbackQuery?.data)?.creatorId,
          failureText: "❌ Only the game creator can confirm this setup!",
        },
        async (ctx, { session, tokenContext, clearSession, creatorId }) => {
          const gameManager = getGameManager();
          if (
            gameManager.hasGameCreationRequest?.(
              getTelegramId(ctx),
              ctx.chat?.id,
              ctx.callbackQuery?.message?.reply_to_message?.message_id ??
                ctx.callbackQuery?.message?.message_id,
            )
          ) {
            await safeAnswerCallbackQuery(ctx);
            return;
          }
          let createdGameAddress: string | undefined;
          // Put the confirm card back when creation fails or is interrupted, so
          // "Creating game…" never stays on screen without a way forward.
          let restoreConfirmCard: ((notice: string) => Promise<boolean>) | undefined;
          try {
            // resolveCreatorId decoded this payload; undecodable data never reaches here.
            const payload = decodeGameConfirmPayload(ctx.callbackQuery?.data)!;

            const gameType = payload.gameType;
            const amount = Number.parseFloat(payload.amount);
            const players = payload.players;
            if (await refusePlayersOutOfRange(ctx, gameType, players, session)) return;
            const timeoutSeconds = clampTimeoutSeconds(payload.timeoutSeconds);
            const minPlayersSelected = clampMinPlayers(
              gameType,
              payload.minPlayers,
              players,
              deps.getOracleMaxPlayers(),
            );
            // Force public visibility for DM-created games
            const isFromDM = ctx.chat?.type === "private";
            const isPrivate = isFromDM ? false : payload.isPrivate;

            // Validate before touching the confirm message: once the callback is
            // answered below, a second answer with this error would be dropped.
            const decimals = tokenContext.tokenDecimals;
            const amountFixed = amount.toFixed(decimals);
            const [wholePart = "0", fractionalPartRaw = ""] = amountFixed.split(".");
            const fractionalPart = fractionalPartRaw.padEnd(decimals, "0").slice(0, decimals);
            let amountRawBigInt: bigint | null = null;
            try {
              amountRawBigInt =
                BigInt(wholePart) * 10n ** BigInt(decimals) + BigInt(fractionalPart || "0");
            } catch {
              // toFixed returns exponent notation for very large amounts.
            }
            if (amountRawBigInt === null || amountRawBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
              await safeAnswerCallbackQuery(
                ctx,
                "Amount is too large; please enter a smaller value.",
              );
              return;
            }
            const amountRaw = Number(amountRawBigInt);

            const creationKey = `${creatorId}_${gameType}`;
            if (deps.pendingGameCreations.has(creationKey)) {
              await safeAnswerCallbackQuery(ctx, "Please wait...");
              return;
            }

            const chatId = ctx.chat?.id;
            const messageId = ctx.callbackQuery?.message?.message_id;
            let confirmMessageMissing = false;
            const confirmationFallbackReplyTo =
              ctx.callbackQuery?.message?.reply_to_message?.message_id;
            const confirmSnapshot = snapshotConfirmMessage(ctx.callbackQuery?.message);
            const confirmData = ctx.callbackQuery?.data;
            restoreConfirmCard = async (notice: string) => {
              if (!chatId || !messageId || confirmMessageMissing) return false;
              return restoreConfirmMessage(
                ctx.api,
                { chatId, messageId },
                buildRestoredConfirmMessage(confirmSnapshot, notice, confirmData),
              );
            };
            deps.pendingGameCreations.add(creationKey);

            try {
              if (chatId && messageId) {
                try {
                  await ctx.api.editMessageReplyMarkup(chatId, messageId);
                } catch (markError) {
                  console.warn("Failed to clear confirm keyboard before game creation:", markError);
                  if (isMessageMissing(markError)) {
                    confirmMessageMissing = true;
                  }
                }

                if (!confirmMessageMissing) {
                  try {
                    await ctx.api.editMessageText(chatId, messageId, "⏳ Creating game…", {
                      parse_mode: "HTML",
                    });
                  } catch (textError) {
                    console.warn("Failed to set progress text before game creation:", textError);
                    if (isMessageMissing(textError)) {
                      confirmMessageMissing = true;
                    }
                  }
                }
              }

              await safeAnswerCallbackQuery(ctx);

              const gameData = {
                amount: amountRaw,
                isSol: false,
                formattedAmount: amount.toString(),
                tokenMint: tokenContext.tokenMint,
                tokenTicker: tokenContext.tokenTicker,
                tokenWasSpecified: tokenContext.tokenMint !== DEFAULT_TOKEN_MINT,
              };

              const callerTelegramId = getTelegramId(ctx);
              const result = await gameManager.createGame(
                gameType,
                gameData,
                players,
                minPlayersSelected,
                timeoutSeconds,
                callerTelegramId,
                {
                  isPrivate,
                  replyToMessageId:
                    ctx.callbackQuery?.message?.reply_to_message?.message_id ??
                    ctx.callbackQuery?.message?.message_id,
                  creationMessageId: messageId,
                },
                ctx.chat?.id,
                ctx.callbackQuery?.message?.date != null
                  ? ctx.callbackQuery.message.date * 1_000
                  : undefined,
              );

              if (!result.success) {
                const options = {
                  allowContextEdit: !confirmMessageMissing,
                  skipEdit: confirmMessageMissing,
                  replyToMessageId: confirmMessageMissing ? confirmationFallbackReplyTo : undefined,
                  logLabel: "confirm_game_error",
                } as const;

                if (result.confirmedSignature && result.gameAddress) {
                  try {
                    await gameManager.recoverPendingGameCreationByAddress?.(
                      ctx,
                      result.gameAddress,
                    );
                  } catch (recoveryError) {
                    console.warn(
                      "Confirmed game delivery will be retried in the background:",
                      recoveryError,
                    );
                  }
                  if (chatId && messageId && !confirmMessageMissing) {
                    try {
                      await ctx.api.deleteMessage(chatId, messageId);
                    } catch (deleteError) {
                      if (!isMessageMissing(deleteError)) {
                        console.warn("Could not delete failed game confirmation:", deleteError);
                      }
                    }
                  }
                  return;
                }
                const rawError = result.error || "❌ Failed to create game";
                const hasBalanceInfo = containsBalanceInfo(rawError);
                const isCreationRateLimit = /game creation rate limit/i.test(rawError);
                const isActiveGameLimit = /active game limit/i.test(rawError);
                const displayText = hasBalanceInfo
                  ? "❌ Game creation failed (insufficient funds). Please add more funds and try again."
                  : isCreationRateLimit
                    ? "❌ Too many games are being created. Please try again shortly."
                    : isActiveGameLimit
                      ? "❌ You have too many active games. Finish or cancel one and try again."
                      : "❌ Failed to create game. Please try again.";

                if (await restoreConfirmCard(displayText)) {
                  return;
                }

                await respondWithMenu(
                  ctx,
                  {
                    text: displayText,
                    parseMode: "HTML",
                  },
                  options,
                );
                return;
              }

              if (!result.gameAddress) {
                await respondWithMenu(
                  ctx,
                  {
                    text: "❌ Game created but address not returned",
                    parseMode: "HTML",
                  },
                  {
                    allowContextEdit: !confirmMessageMissing,
                    skipEdit: confirmMessageMissing,
                    replyToMessageId: confirmMessageMissing
                      ? confirmationFallbackReplyTo
                      : undefined,
                    logLabel: "confirm_game_missing_address",
                  },
                );
                return;
              }
              createdGameAddress = result.gameAddress;

              const creatorUsername = ctx.from?.username ? `@${ctx.from.username}` : "Unknown";

              const replyToUserMessageId = ctx.callbackQuery?.message?.reply_to_message
                ?.message_id as number | undefined;

              if (chatId && messageId && !confirmMessageMissing) {
                try {
                  await ctx.api.deleteMessage(chatId, messageId);
                } catch (error) {
                  console.warn("Could not delete confirmation message:", error);
                  if (!isMessageMissing(error)) {
                    try {
                      await ctx.api.editMessageText(
                        chatId,
                        messageId,
                        `✅ Game created!\n\n<code>${result.gameAddress}</code>`,
                        { parse_mode: "HTML" },
                      );
                    } catch (fallbackError) {
                      console.warn(
                        "Failed to mark confirmation message as processed:",
                        fallbackError,
                      );
                    }
                  }
                }
              }

              const deliveredMessageId = await gameManager.createGameMessage(
                ctx,
                result.gameAddress,
                gameType.charAt(0).toUpperCase() + gameType.slice(1),
                gameData.amount,
                creatorUsername,
                gameData.tokenTicker,
                "Active",
                replyToUserMessageId,
                { reserveDelivery: true },
              );
              if (deliveredMessageId !== 0) {
                gameManager.clearPendingGameCreation?.(result.gameAddress);
              }

              clearSession();

              if (result.autoJoinResult?.success) {
                try {
                  await gameManager.updateGameMessageFromData(ctx, result.gameAddress, "Active");
                } catch (error) {
                  console.error("Failed to update game message after auto-join:", error);
                }
              }

              if (result.autoJoinResult && !result.autoJoinResult.success) {
                await ctx.reply(
                  "Failed to auto-join game. Please use the Join button to try again.",
                  {
                    parse_mode: "HTML",
                  },
                );
              }
            } finally {
              deps.pendingGameCreations.delete(creationKey);
            }
          } catch (error) {
            console.error("Error in confirm_game callback:", error);
            if (createdGameAddress) {
              try {
                await gameManager.recoverPendingGameCreationByAddress?.(ctx, createdGameAddress);
              } catch (recoveryError) {
                console.warn(
                  "Confirmed game delivery will be retried in the background:",
                  recoveryError,
                );
              }
              await safeAnswerCallbackQuery(ctx);
              return;
            }
            await safeAnswerCallbackQuery(ctx, "❌ Error creating game");

            if (
              restoreConfirmCard &&
              (await restoreConfirmCard("❌ Game creation was interrupted. Please try again."))
            ) {
              return;
            }

            try {
              await respondWithMenu(
                ctx,
                {
                  text: "❌ Failed to create game. Please try again.",
                  parseMode: "HTML",
                },
                {
                  allowContextEdit: false,
                  skipEdit: false,
                  replyToMessageId: undefined,
                  logLabel: "confirm_game_failure_notice",
                },
              );
            } catch (notifyError) {
              console.error("Failed to update confirmation message after error:", notifyError);
            }
          }
        },
      ),
    );

    deps.bot.callbackQuery(
      // type_amount_* is the legacy name of this button on older setup messages.
      /^(?:custom|type)_amount_(coinflip|giveaway)_(\d+)$/,
      deps.withCreatorContext(
        {
          name: "custom_amount",
          resolveCreatorId: (ctx) => ctx.match?.[2],
          failureText: "❌ Only the game creator can modify this setup!",
        },
        async (ctx, creatorContext) => {
          const { session, tokenContext, creatorId } = creatorContext;
          try {
            const gameType = ctx.match![1] as "coinflip" | "giveaway";
            // withCreatorSessionContext already refused callbacks without a sender id.
            const telegramId = requireTelegramId(ctx, "type amount prompt");

            const userBalance = await resolveSetupBalance({ session, tokenContext }, telegramId);
            const contractMin = await resolveSetupMinimum(tokenContext);

            const response = await presentCustomAmountPrompt({
              ctx,
              gameType,
              tokenTicker: tokenContext.tokenTicker,
              contractMin,
              creatorId,
            });

            storeSetupPromptSession(ctx, creatorContext, response, {
              waitingFor: "amount_input",
              gameType,
              userBalance,
              contractMinimum: contractMin,
              amount: session?.amount,
            });
            await safeAnswerCallbackQuery(ctx, "Type your amount...");
          } catch (error) {
            console.error("Error in creator-protected custom_amount callback:", error);
            await safeAnswerCallbackQuery(ctx, "❌ Error setting up text input");
          }
        },
      ),
    );

    deps.bot.callbackQuery(
      /^custom_players_(coinflip|giveaway)_(.+)_(\d+)$/,
      deps.withCreatorContext(
        {
          name: "custom_players",
          resolveCreatorId: (ctx) => ctx.match?.[3],
          failureText: "❌ Only the game creator can modify this setup!",
        },
        async (ctx, creatorContext) => {
          const { session, tokenContext, creatorId } = creatorContext;
          try {
            const gameType = ctx.match![1] as "coinflip" | "giveaway";
            const amount = ctx.match![2] as string;

            const amountNumber = Number(amount);
            const formattedAmount = amountNumber.toLocaleString("en-US", {
              minimumFractionDigits: 0,
              maximumFractionDigits: determineFractionDigits(amount, tokenContext.tokenDecimals),
            });

            const formattedGameType = toTitleCase(gameType);
            const { min: minPlayers, max: maxPlayers } = playersRangeFor(gameType);

            const playersMessage = [
              `👥 <b>Type Custom Players - ${formattedGameType}</b>`,
              "",
              `Amount: <b>${formattedAmount} ${tokenContext.tokenTicker}</b>`,
              "",
              "Please type the number of players for this game.",
              "",
              `Range: ${minPlayers}-${maxPlayers} players`,
            ].join("\n");

            const response = await respondWithMenu(ctx, {
              text: playersMessage,
              parseMode: "HTML",
              keyboard: new InlineKeyboard()
                .text("❌ Cancel", `cancel_game_setup_${creatorId}`)
                .row(),
            });

            storeSetupPromptSession(ctx, creatorContext, response, {
              waitingFor: "players_input",
              gameType,
              userBalance: 0,
              amount,
              contractMinimum: session?.contractMinimum,
              tokenMint: session?.tokenMint,
              tokenTicker: session?.tokenTicker,
              tokenDecimals: session?.tokenDecimals,
              maxPlayersLimit: maxPlayers,
              timeoutSeconds: session?.timeoutSeconds ?? DEFAULT_GAME_TIMEOUT,
              isPrivate: session?.isPrivate ?? false,
            });
            await safeAnswerCallbackQuery(ctx, "Type the number of players...");
          } catch (error) {
            console.error("Error in creator-protected custom_players callback:", error);
            await safeAnswerCallbackQuery(ctx, "❌ Error setting up players input");
          }
        },
      ),
    );

    deps.bot.callbackQuery(
      /^gcp\|/,
      deps.withCreatorContext(
        {
          name: "custom_players_compact",
          resolveCreatorId: (ctx) => decodeCustomPlayersPayload(ctx.callbackQuery?.data)?.creatorId,
          failureText: "❌ Only the game creator can modify this setup!",
        },
        async (ctx, creatorContext) => {
          // resolveCreatorId decoded this payload; undecodable data never reaches here.
          const payload = decodeCustomPlayersPayload(ctx.callbackQuery?.data)!;

          const { gameType, amount } = payload;
          const amountNumber = Number(amount);
          const formattedAmount = amountNumber.toLocaleString("en-US", {
            minimumFractionDigits: 0,
            maximumFractionDigits: determineFractionDigits(
              amount,
              creatorContext.tokenContext.tokenDecimals,
            ),
          });

          const formattedGameType = toTitleCase(gameType);
          const { min: minPlayers, max: maxPlayers } = playersRangeFor(gameType);

          const playersMessage = [
            `👥 <b>Type Custom Players - ${formattedGameType}</b>`,
            "",
            `Amount: <b>${formattedAmount} ${creatorContext.tokenContext.tokenTicker}</b>`,
            "",
            "Please type the number of players for this game.",
            "",
            `Range: ${minPlayers}-${maxPlayers} players`,
          ].join("\n");

          const response = await respondWithMenu(ctx, {
            text: playersMessage,
            parseMode: "HTML",
            keyboard: new InlineKeyboard()
              .text("❌ Cancel", `cancel_game_setup_${creatorContext.creatorId}`)
              .row(),
          });

          storeSetupPromptSession(ctx, creatorContext, response, {
            ...(creatorContext.session ?? {}),
            waitingFor: "players_input",
            gameType,
            amount,
            minPlayers,
            maxPlayersLimit: maxPlayers,
          });
          await safeAnswerCallbackQuery(ctx, "Type the number of players...");
        },
      ),
    );

    deps.bot.callbackQuery("noop", async (ctx) => {
      await safeAnswerCallbackQuery(ctx);
    });

    deps.bot.callbackQuery(
      /^cancel_game_setup_(\d+)$/,
      deps.withCreatorSessionContext(
        {
          name: "cancel_game_setup",
          resolveCreatorId: (ctx) => ctx.match?.[1],
          failureText: "❌ Only the game creator can cancel this setup!",
        },
        async (ctx, { clearSession }) => {
          try {
            clearSession();

            await respondWithMenu(ctx, {
              text: "❌ Game creation cancelled.",
              parseMode: "HTML",
            });
            await safeAnswerCallbackQuery(ctx, "Cancelled");
          } catch (error) {
            console.error("Error in creator-protected cancel callback:", error);
            await safeAnswerCallbackQuery(ctx, "❌ Error cancelling");
          }
        },
      ),
    );

    deps.bot.callbackQuery(
      /^back_to_amounts_(coinflip|giveaway)_(\d+)$/,
      deps.withCreatorContext(
        {
          name: "back_to_amounts",
          resolveCreatorId: (ctx) => ctx.match?.[2],
          failureText: "❌ Only the game creator can modify this setup!",
        },
        async (ctx, { session, tokenContext, clearSession, creatorId }) => {
          try {
            const gameType = ctx.match![1] as "coinflip" | "giveaway";
            // withCreatorSessionContext already refused callbacks without a sender id.
            const telegramId = requireTelegramId(ctx, "amount selection");

            // Leaving typed input is a local state transition. Complete it
            // before any wallet, contract, price, or Telegram request.
            clearSession();

            const userBalance = await resolveSetupBalance({ session, tokenContext }, telegramId);
            const contractMin = await resolveSetupMinimum(tokenContext);

            const tokenPriceUSD = await deps.fetchTokenPriceUSD({
              tokenMint: tokenContext.tokenMint,
            });

            const suggestedAmounts = getSuggestedStakeAmounts(
              contractMin,
              userBalance,
              tokenPriceUSD ?? undefined,
            );

            let warningMessage = getFeeWarningMessage(
              gameType,
              userBalance,
              contractMin,
              tokenContext.tokenTicker,
            );

            const suggestionLabel = deps.gameSetupCopy[gameType]?.suggestionLabel;

            if (suggestionLabel && suggestedAmounts.length > 0) {
              warningMessage += `\n\n${suggestionLabel}:\n`;
              for (const { amount, usdTarget } of suggestedAmounts) {
                const amountDisplay = formatTokenDisplay(amount, {
                  decimals: tokenContext.tokenDecimals,
                });
                warningMessage += `• ${amountDisplay} ${tokenContext.tokenTicker}`;
                // getSuggestedStakeAmounts sets usdTarget on every suggestion when priced.
                if (usdTarget !== undefined) {
                  const usdFormatted = formatUsdValue(usdTarget, {
                    minimumFractionDigits: 0,
                    maximumFractionDigits: 2,
                  });
                  warningMessage += ` ($${usdFormatted})`;
                }
                warningMessage += "\n";
              }
            }

            await respondWithMenu(ctx, {
              text: warningMessage,
              parseMode: "HTML",
              keyboard: createAmountSelectionKeyboard(
                gameType,
                userBalance,
                creatorId,
                contractMin,
                {
                  decimals: tokenContext.tokenDecimals,
                  tokenPriceUSD: tokenPriceUSD ?? undefined,
                },
              ),
            });

            await safeAnswerCallbackQuery(ctx);
          } catch (error) {
            console.error("Error in creator-protected back_to_amounts callback:", error);
            await safeAnswerCallbackQuery(ctx, "❌ Error going back");
          }
        },
      ),
    );
  };

  const createTextInputMiddleware = (): MiddlewareFn<Context> => {
    return async (ctx, next) => {
      // Guard next() to prevent "next already called" errors from concurrent callbacks
      const guardedNext = createNextGuard(next, "game-setup-text-input");

      if (ctx.message?.text === undefined) {
        await guardedNext();
        return;
      }

      await handleGameSetupTextInput(ctx, guardedNext);
    };
  };

  return {
    registerHandlers,
    createTextInputMiddleware,
    __test_handleGameSetupTextInput: handleGameSetupTextInput,
    __test_handleJoinGame: handleJoinGame,
    __test_handleGenericGameCallback: handleGenericGameCallbackQuery,
    __test_shouldSkipGenericGameCallback: shouldSkipGenericGameCallback,
  };
};
