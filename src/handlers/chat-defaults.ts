import { InlineKeyboard, type Bot, type Context } from "grammy";
import { GameDatabase } from "../utils/game-database";
import { formatDuration } from "../utils/format-time";
import { parseDecimalInteger } from "../utils/arg-parsing";

import {
  DEFAULT_COINFLIP_MAX_PLAYERS,
  DEFAULT_GAME_TIMEOUT,
  DEFAULT_GIVEAWAY_MAX_PLAYERS,
  INPUT_TIMEOUT_HINT,
  LAMPORTS_PER_SOL,
  MAX_GAME_TIMEOUT,
  MIN_COINFLIP_PLAYERS,
  MIN_GAME_TIMEOUT,
  MIN_GIVEAWAY_PLAYERS,
  CHAT_MEDIA_DISABLED_SENTINEL,
  DEFAULT_JOIN_NOTIFICATIONS_EXTERNAL,
  DEFAULT_JOIN_NOTIFICATIONS_PER_MINUTE,
  MAX_JOIN_NOTIFICATIONS_PER_MINUTE,
} from "../utils/constants";
import {
  clampChatPlayers,
  clampGameTimeout,
  resolveChatDefaultPlayers,
  resolveChatTimeout,
} from "../utils/chat-settings";
import { escapeHtml } from "../utils/format-amount";
import { withTelegramDeadline } from "../utils/telegram-deadline";
import { respondWithMenu } from "../utils/menu-response";
import {
  formatMinSolLabel,
  MAX_BUY_ALERT_SOL,
  MIN_BUY_ALERT_SOL,
  parseMinSolInput,
  resolveBuyAlertToken,
} from "../services/buy-alerts/resolve";
import {
  getTelegramId,
  getTelegramIdString,
  safeAnswerCallbackQuery,
} from "../utils/context-helpers";
import { clearInputSession, setInputSession, type InputSessionState } from "../utils/user-state";
import type { ChatDatabase } from "../utils/chat-database";
import type { TokenManager } from "../utils/token-manager";
import type { GameManager } from "../utils/game";
import type { WrapCallbackHandler } from "../utils/callback-registry";
import { PromptInputError } from "../utils/errors/prompt-input";

/** Refuses a reply to a settings prompt. The prompt stays open for a reply with a valid value. */
const refuseSettingReply = (reason: string): PromptInputError =>
  new PromptInputError(`${reason}\n\nReply to the prompt to try again.`);

export const formatDefaultTokenSetMessage = (tokenTicker: string, tokenMint: string) => {
  const safeTicker = escapeHtml(tokenTicker);
  const safeMint = escapeHtml(tokenMint);
  return (
    `✅ Default token set to ${safeTicker}\n` +
    `🏷️ Token mint: <code>${safeMint}</code>\n\n` +
    `All games and transactions will now use ${safeTicker} by default unless specified otherwise.`
  );
};

const formatMediaSummary = (mediaId: string | null | undefined): string => {
  if (mediaId === CHAT_MEDIA_DISABLED_SENTINEL) return "Text only";
  if (mediaId) return "Custom media";
  return "Default media";
};

const formatBuyAlertMediaSummary = (mediaId: string | null | undefined): string => {
  if (!mediaId || mediaId === CHAT_MEDIA_DISABLED_SENTINEL) return "None";
  return "Custom";
};

export const isChatDefaultsMediaSetting = (
  setting: string | undefined,
): setting is "video_coinflip" | "video_giveaway" | "video_buy_alerts" =>
  setting === "video_coinflip" || setting === "video_giveaway" || setting === "video_buy_alerts";

type SettingsTarget =
  | "token"
  | "coinflip"
  | "giveaway"
  | "timeout"
  | "privacy_coinflip"
  | "privacy_giveaway"
  | "video_coinflip"
  | "video_giveaway"
  | "video_buy_alerts";

type ChatDefaultsModuleDeps = {
  network?: (
    chatId: number,
  ) => { chain: "evm" | "solana"; name: string; token: string | undefined } | undefined;
  bot: Bot;
  chatDb: ChatDatabase;
  gameDb: GameDatabase;
  getTokenManager: () => TokenManager;
  getGameManager: () => GameManager;
  wrapCallbackHandler: WrapCallbackHandler;
  getOracleMaxPlayers: () => number;
  isUserGroupAdmin: (ctx: Context, userId: number) => Promise<boolean>;
  replyToMessage: (ctx: Context, text: string) => Promise<void>;
  /** Replies to the sender alone where Telegram allows it; for their own mistakes. */
  replyErrorToMessage: (ctx: Context, text: string) => Promise<void>;
  buyAlerts?: {
    refresh: () => void;
  };
};

export type ChatDefaultsModule = {
  handleDefaultCommand: (ctx: Context, args?: string[]) => Promise<void>;
  handleSettingsInput: (
    ctx: Context,
    session: InputSessionState,
    userMessage: string,
  ) => Promise<boolean>;
};

const buildMenuKeyboard = (evm = false): InlineKeyboard => {
  const keyboard = new InlineKeyboard()
    .text("🪙 Default token", evm ? "game_network_token" : "chat_defaults_token")
    .text("⏱️ Game timeout", "chat_defaults_timeout")
    .row()
    .text("👥 Coinflip", "chat_defaults_game_coinflip")
    .text("🎁 Giveaway", "chat_defaults_game_giveaway")
    .row()
    .text("📢 Join notifications", "chat_defaults_join_notifications")
    .text("🌐 Public game feed", "chat_defaults_public_game_feed")
    .row()
    .text("🚨 Buy alerts", "chat_defaults_buy_alerts");
  if (process.env["EVM_BOT_CONFIG_FILE"]) keyboard.row().text("⛓️ Network", "game_network");
  return keyboard;
};

const buildSettingsSummary = async (
  chatId: number,
  deps: ChatDefaultsModuleDeps,
): Promise<string> => {
  const tokenManager = deps.getTokenManager();
  const chatToken = tokenManager.getChatDefaultToken(chatId);
  const defaultToken = tokenManager.getDefaultToken();
  const chatSettings = deps.chatDb.getChatGameSettings(chatId);

  let tokenLine: string;

  if (chatToken) {
    // Look up display name from game database (username mappings)
    const setByDisplayName = deps.gameDb.getPlayerDisplayName(chatToken.set_by_telegram_id);
    const setByDisplay = setByDisplayName
      ? setByDisplayName.startsWith("@")
        ? escapeHtml(setByDisplayName)
        : `@${escapeHtml(setByDisplayName)}`
      : `User ${chatToken.set_by_telegram_id}`;
    tokenLine = `🪙 Token: ${escapeHtml(chatToken.token_ticker)} (set by ${setByDisplay})\n🏷️ Mint: <code>${escapeHtml(chatToken.token_mint)}</code>`;
  } else {
    tokenLine = `🪙 Token: ${escapeHtml(defaultToken.tokenTicker)}\n🏷️ Mint: <code>${escapeHtml(defaultToken.tokenMint)}</code>`;
  }

  const coinflipPlayers = resolveChatDefaultPlayers(
    chatSettings,
    "coinflip",
    DEFAULT_COINFLIP_MAX_PLAYERS,
    deps.getOracleMaxPlayers(),
  );
  const giveawayPlayers = resolveChatDefaultPlayers(
    chatSettings,
    "giveaway",
    DEFAULT_GIVEAWAY_MAX_PLAYERS,
    deps.getOracleMaxPlayers(),
  );

  const network = deps.network?.(chatId);
  if (network?.chain === "evm")
    tokenLine = `Network: ${escapeHtml(network.name)}\n🪙 Token: ${network.token ? escapeHtml(network.token) : "Network default"}`;
  const timeoutSeconds = resolveChatTimeout(chatSettings, DEFAULT_GAME_TIMEOUT);

  const coinflipPrivacy = chatSettings?.coinflip_default_privacy;
  const isCoinflipPrivate = coinflipPrivacy ? coinflipPrivacy !== "public" : false;
  const coinflipPrivacyDisplay = isCoinflipPrivate ? "Private 🔒" : "Public 🌍";

  const giveawayPrivacy = chatSettings?.giveaway_default_privacy;
  const isGiveawayPrivate = giveawayPrivacy !== "public";
  const giveawayPrivacyDisplay = isGiveawayPrivate ? "Private 🔒" : "Public 🌍";
  const coinflipLine = `👥 Coinflip: ${coinflipPlayers} players, ${coinflipPrivacyDisplay}, ${formatMediaSummary(chatSettings?.coinflip_video_id)}`;
  const giveawayLine = `🎁 Giveaway: ${giveawayPlayers} players, ${giveawayPrivacyDisplay}, ${formatMediaSummary(chatSettings?.giveaway_video_id)}`;

  // Join notification settings
  const joinNotificationsExternal =
    chatSettings?.join_notifications_external ?? DEFAULT_JOIN_NOTIFICATIONS_EXTERNAL;
  const joinNotificationsPerMinute =
    chatSettings?.join_notifications_per_minute ?? DEFAULT_JOIN_NOTIFICATIONS_PER_MINUTE;
  const externalDisplay = joinNotificationsExternal ? "On" : "Off";
  const rateDisplay =
    joinNotificationsPerMinute === 0 ? "Off" : `up to ${joinNotificationsPerMinute}/min`;

  const joinNotificationsLine = `📢 Join notifications: ${rateDisplay}, other groups ${externalDisplay}`;
  const publicGameFeedEnabled = Boolean(chatSettings?.global_public_game_feed);
  const publicGameFeedLine = `🌐 Public game feed: ${publicGameFeedEnabled ? "On" : "Off"}`;

  const buyAlerts = deps.chatDb.getChatBuyAlerts(chatId);
  const buyToken = resolveBuyAlertToken(
    buyAlerts,
    tokenManager.getChatDefaultToken(chatId),
    tokenManager.getDefaultToken(),
  );
  const buyAlertsLine = buyAlerts?.enabled
    ? `🚨 Buy alerts: On, ${escapeHtml(buyToken.ticker)}, min ${formatMinSolLabel(buyAlerts.min_sol_lamports)}, media ${formatBuyAlertMediaSummary(buyAlerts.media_file_id)}`
    : "🚨 Buy alerts: Off";

  return [
    "<b>⚙️ Chat settings</b>",
    "<i>Admins can tap a button below to change a setting.</i>",
    "",
    "<b>General</b>",
    tokenLine,
    `⏱️ Game timeout: ${formatDuration(timeoutSeconds)}`,
    "",
    "<b>Games</b>",
    coinflipLine,
    giveawayLine,
    "",
    "<b>Alerts</b>",
    joinNotificationsLine,
    publicGameFeedLine,
    buyAlertsLine,
  ].join("\n");
};

const ensureAdmin = async (ctx: Context, deps: ChatDefaultsModuleDeps) => {
  const telegramId = getTelegramId(ctx);
  if (telegramId === 0n) return false;

  const isAdmin = await deps.isUserGroupAdmin(ctx, Number(telegramId));
  return isAdmin;
};

const checkCallbackAdmin = async (ctx: Context, deps: ChatDefaultsModuleDeps): Promise<boolean> => {
  const isAdmin = await ensureAdmin(ctx, deps);
  if (!isAdmin) {
    await safeAnswerCallbackQuery(ctx, "Only admins can change chat defaults");
    return false;
  }
  return true;
};

const buildJoinNotificationsMenu = (ctx: Context, deps: ChatDefaultsModuleDeps) => {
  const chatSettings = deps.chatDb.getChatGameSettings(ctx.chat!.id);
  const currentExternal =
    chatSettings?.join_notifications_external ?? DEFAULT_JOIN_NOTIFICATIONS_EXTERNAL;
  const currentRate =
    chatSettings?.join_notifications_per_minute ?? DEFAULT_JOIN_NOTIFICATIONS_PER_MINUTE;

  const externalLabel = currentExternal ? "On" : "Off";
  const rateLabel = currentRate === 0 ? "Off" : `up to ${currentRate}/min`;

  return {
    text: [
      "<b>📢 Join notifications</b>",
      "Post a message here when someone joins a game.",
      "",
      `<b>Limit:</b> ${rateLabel}`,
      `<i>Choose how many per minute (0 turns them off, max ${MAX_JOIN_NOTIFICATIONS_PER_MINUTE}).</i>`,
      "",
      `<b>Games from other groups:</b> ${externalLabel}`,
      "<i>Also announce joins for games created in other groups.</i>",
    ].join("\n"),
    parseMode: "HTML" as const,
    keyboard: new InlineKeyboard()
      .text(
        currentExternal ? "🔕 Hide other groups" : "🔔 Show other groups",
        currentExternal
          ? "chat_defaults_set_join_external_off"
          : "chat_defaults_set_join_external_on",
      )
      .row()
      .text("0", "chat_defaults_set_join_rate_0")
      .text("1", "chat_defaults_set_join_rate_1")
      .text("5", "chat_defaults_set_join_rate_5")
      .text("10", "chat_defaults_set_join_rate_10")
      .row()
      .text("✏️ Custom", "chat_defaults_set_join_rate_custom")
      .row()
      .text("↩️ Restore defaults", "chat_defaults_clear_join_notifications")
      .row()
      .text("← Back", "chat_defaults_cancel"),
  };
};

const buildBuyAlertsMenu = (ctx: Context, deps: ChatDefaultsModuleDeps) => {
  const chatId = ctx.chat!.id;
  const config = deps.chatDb.getChatBuyAlerts(chatId);
  const enabled = Boolean(config?.enabled);
  const token = resolveBuyAlertToken(
    config,
    deps.getTokenManager().getChatDefaultToken(chatId),
    deps.getTokenManager().getDefaultToken(),
  );
  const minLabel = formatMinSolLabel(config?.min_sol_lamports ?? null);

  return {
    text: [
      "<b>🚨 Buy alerts</b>",
      "",
      `Current: ${enabled ? "✅ Enabled" : "❌ Disabled"}`,
      `Token: ${escapeHtml(token.ticker)} (chat default)`,
      `Min buy: ${minLabel}`,
      `Media: ${formatBuyAlertMediaSummary(config?.media_file_id)}`,
    ].join("\n"),
    parseMode: "HTML" as const,
    keyboard: new InlineKeyboard()
      .text(
        enabled ? "Disable" : "Enable",
        enabled ? "chat_defaults_set_buy_alerts_off" : "chat_defaults_set_buy_alerts_on",
      )
      .text("Media", "chat_defaults_buy_alerts_media")
      .row()
      .text("Off", "chat_defaults_set_buy_alerts_min_off")
      .text("0.1", "chat_defaults_set_buy_alerts_min_01")
      .text("0.5", "chat_defaults_set_buy_alerts_min_05")
      .text("1", "chat_defaults_set_buy_alerts_min_1")
      .row()
      .text("✏️ Custom min", "chat_defaults_set_buy_alerts_min_custom")
      .row()
      .text("← Back", "chat_defaults_cancel"),
  };
};

const notifyBuyAlertsChanged = (deps: ChatDefaultsModuleDeps) => {
  deps.buyAlerts?.refresh();
};

const buildGameSettingsMenu = (
  ctx: Context,
  deps: ChatDefaultsModuleDeps,
  gameType: "coinflip" | "giveaway",
) => {
  const settings = deps.chatDb.getChatGameSettings(ctx.chat!.id);
  const isCoinflip = gameType === "coinflip";
  const players = resolveChatDefaultPlayers(
    settings,
    gameType,
    isCoinflip ? DEFAULT_COINFLIP_MAX_PLAYERS : DEFAULT_GIVEAWAY_MAX_PLAYERS,
    deps.getOracleMaxPlayers(),
  );
  const privacy = isCoinflip
    ? settings?.coinflip_default_privacy || "public"
    : settings?.giveaway_default_privacy || "private";
  const media = formatMediaSummary(
    isCoinflip ? settings?.coinflip_video_id : settings?.giveaway_video_id,
  );
  const label = isCoinflip ? "Coinflip" : "Giveaway";

  return {
    text: [
      `<b>${label} defaults</b>`,
      "",
      `👥 Players: ${players}`,
      `👁️ Privacy: ${privacy === "private" ? "Private 🔒" : "Public 🌍"}`,
      `🎬 Media: ${media}`,
    ].join("\n"),
    parseMode: "HTML" as const,
    keyboard: new InlineKeyboard()
      .text("👥 Max players", `chat_defaults_${gameType}`)
      .row()
      .text("👁️ Privacy", `chat_defaults_privacy_${gameType}`)
      .row()
      .text("🎬 Media", `chat_defaults_video_${gameType}`)
      .row()
      .text("← Back", "chat_defaults_cancel"),
  };
};

/** Sets or clears the chat default token. Returns the refusal text for an unknown token. */
const handleTokenChange = async (
  ctx: Context,
  tokenInput: string,
  deps: ChatDefaultsModuleDeps,
): Promise<string | undefined> => {
  // Handle 'clear' command to remove chat default token
  if (/^(clear|remove)$/i.test(tokenInput.trim())) {
    deps.getTokenManager().removeChatDefaultToken(ctx.chat!.id);
    notifyBuyAlertsChanged(deps);
    await deps.replyToMessage(
      ctx,
      "✅ Default token cleared for this chat. Using bot default token now.",
    );
    return undefined;
  }

  const tokenManager = deps.getTokenManager();
  const knownToken =
    tokenManager.getKnownTokenByTicker(tokenInput) ??
    (typeof tokenManager.resolveSwapToken === "function"
      ? await tokenManager.resolveSwapToken(tokenInput)
      : null);
  if (!knownToken) {
    const allTokens = tokenManager.getSupportedGameTokens();
    const escapedTokenInput = escapeHtml(tokenInput.toUpperCase());
    let response = `❌ Token "${escapedTokenInput}" not found.\n\n`;

    if (allTokens.length > 0) {
      response += "📋 Supported tokens:\n";
      for (const token of allTokens.slice(0, 10)) {
        response += `• ${escapeHtml(token.ticker)}\n`;
      }
      if (allTokens.length > 10) {
        response += `... and ${allTokens.length - 10} more.`;
      }
    } else {
      response += "💡 Contact the bot administrator to add new tokens.";
    }

    return response;
  }

  tokenManager.setChatDefaultToken(
    ctx.chat!.id,
    knownToken.token_mint,
    knownToken.token_ticker,
    getTelegramId(ctx).toString(),
  );
  notifyBuyAlertsChanged(deps);

  await deps.replyToMessage(
    ctx,
    formatDefaultTokenSetMessage(knownToken.token_ticker, knownToken.token_mint),
  );
  return undefined;
};

const promptForSetting = async (
  ctx: Context,
  deps: ChatDefaultsModuleDeps,
  target: SettingsTarget,
): Promise<void> => {
  const messageLines: string[] = [];
  if (target === "token") {
    messageLines.push(
      "Send the SPL token ticker or mint you want to set as the chat default.",
      "",
      INPUT_TIMEOUT_HINT,
    );
  } else if (target === "timeout") {
    messageLines.push(
      "Send the default game timeout in seconds.",
      `Must be between ${MIN_GAME_TIMEOUT}-${MAX_GAME_TIMEOUT} seconds.`,
      "",
      INPUT_TIMEOUT_HINT,
    );
  } else if (target === "video_coinflip" || target === "video_giveaway") {
    const gameType = target === "video_coinflip" ? "coinflip" : "giveaway";
    messageLines.push(
      `Send a video, image, or GIF for the ${gameType} game.`,
      "",
      "Send the media directly (video, photo, or GIF).",
      "If you paste a video file ID from this bot, a quiet preview appears here before saving.",
      "",
      INPUT_TIMEOUT_HINT,
    );
  } else if (target === "video_buy_alerts") {
    messageLines.push(
      "Send a video, image, or GIF for buy alerts.",
      "",
      "Send the media directly (video, photo, or GIF).",
      "If you paste a video file ID from this bot, a quiet preview appears here before saving.",
      "",
      INPUT_TIMEOUT_HINT,
    );
  } else {
    const minPlayers = target === "coinflip" ? MIN_COINFLIP_PLAYERS : MIN_GIVEAWAY_PLAYERS;
    messageLines.push(
      "Send the default maximum players for new games.",
      `Must be between ${minPlayers}-${deps.getOracleMaxPlayers()} players.`,
      "",
      INPUT_TIMEOUT_HINT,
    );
  }

  const keyboard = new InlineKeyboard()
    .text("↩️ Restore defaults", `chat_defaults_clear_${target}`)
    .row()
    .text("← Back", "chat_defaults_cancel");

  const { messageId, chatId } = await respondWithMenu(ctx, {
    text: messageLines.join("\n"),
    parseMode: "HTML",
    keyboard,
  });

  if (messageId == null || chatId == null) {
    return;
  }

  setInputSession(`${chatId}_${messageId}`, {
    type: "chat_defaults",
    setting: target,
    messageId,
    chatId,
    initiatorId: getTelegramIdString(ctx),
  });
};

const handlePlayersUpdate = async (
  ctx: Context,
  deps: ChatDefaultsModuleDeps,
  input: string,
  target: "coinflip" | "giveaway",
): Promise<void> => {
  const chatId = ctx.chat?.id;
  if (chatId == null) return;
  const telegramId = getTelegramId(ctx);
  const maxLimit = deps.getOracleMaxPlayers();
  const minValue = target === "coinflip" ? MIN_COINFLIP_PLAYERS : MIN_GIVEAWAY_PLAYERS;

  if (/^(clear|remove)$/i.test(input.trim())) {
    // Only update the target field, don't touch the other one
    const updateData: any = {
      set_by_telegram_id: telegramId.toString(),
    };
    if (target === "coinflip") {
      updateData.coinflip_max_players = null;
    } else {
      updateData.giveaway_max_players = null;
    }
    deps.chatDb.upsertChatGameSettings(chatId, updateData);
    await deps.replyToMessage(ctx, "✅ Reset to bot default.");
    return;
  }

  const parsed = parseDecimalInteger(input);
  // clampChatPlayers returns null for a null candidate.
  const clamped = clampChatPlayers(parsed, target, maxLimit);
  if (clamped === null) {
    throw refuseSettingReply(
      `❌ Invalid number. Please enter a value between ${minValue}-${maxLimit}.`,
    );
  }

  // Only update the target field, don't touch the other one
  const updateData: any = {
    set_by_telegram_id: telegramId.toString(),
  };
  if (target === "coinflip") {
    updateData.coinflip_max_players = clamped;
  } else {
    updateData.giveaway_max_players = clamped;
  }
  deps.chatDb.upsertChatGameSettings(chatId, updateData);

  await deps.replyToMessage(
    ctx,
    target === "coinflip"
      ? `✅ Default coinflip players set to ${clamped}.`
      : `✅ Default giveaway players set to ${clamped}.`,
  );
};

const handleTimeoutUpdate = async (
  ctx: Context,
  deps: ChatDefaultsModuleDeps,
  input: string,
): Promise<void> => {
  const chatId = ctx.chat?.id;
  if (chatId == null) return;
  const telegramId = getTelegramId(ctx);

  if (/^(clear|remove)$/i.test(input.trim())) {
    deps.chatDb.upsertChatGameSettings(chatId, {
      timeout_seconds: null,
      set_by_telegram_id: telegramId.toString(),
    });
    await deps.replyToMessage(ctx, "✅ Reset timeout to bot default.");
    return;
  }

  const parsed = parseDecimalInteger(input);
  if (parsed === null) {
    throw refuseSettingReply("❌ Please enter a valid number of seconds.");
  }

  const clamped = clampGameTimeout(parsed);
  deps.chatDb.upsertChatGameSettings(chatId, {
    timeout_seconds: clamped,
    set_by_telegram_id: telegramId.toString(),
  });

  await deps.replyToMessage(ctx, `✅ Default game timeout set to ${formatDuration(clamped)}.`);
};

const refuseInvalidMediaId = () =>
  refuseSettingReply("❌ Invalid file ID. Please send a valid Telegram file ID.");

type SettingsMedia = { fileId: string; type: "photo" | "video" | "animation" };

const previewVideoId = async (ctx: Context, fileId: string): Promise<void> => {
  // sendVideo also accepts URLs and upload references. Only accept Telegram's file ID alphabet.
  if (!/^[A-Za-z0-9_-]+$/.test(fileId)) throw refuseInvalidMediaId();

  // getFile does not prove the file is a video and cannot download large files.
  // Preview with the same method used to deliver the saved video. The deadline
  // includes waits inside grammY's retry transformer, not just one request.
  const preview = await withTelegramDeadline(5_000, (signal) =>
    ctx.replyWithVideo(
      fileId,
      {
        caption: "Video preview for this setting.",
        disable_notification: true,
      },
      signal,
    ),
  ).catch(() => undefined);

  if (!preview?.video) {
    throw refuseSettingReply(
      "❌ Telegram could not preview this video. Check that the file ID is for a video from this bot, or send the media directly. Your current media was not changed.",
    );
  }
};

const handleVideoIdUpdate = async (
  ctx: Context,
  deps: ChatDefaultsModuleDeps,
  input: string,
  target: "video_coinflip" | "video_giveaway" | "video_buy_alerts",
  attachment: SettingsMedia | undefined,
): Promise<void> => {
  const chatId = ctx.chat?.id;
  if (chatId == null) return;
  const telegramId = getTelegramId(ctx);

  const videoId = (attachment?.fileId ?? input).trim();
  if (/^(clear|remove)$/i.test(videoId)) {
    if (target === "video_buy_alerts") {
      deps.chatDb.upsertChatBuyAlerts(chatId, {
        media_file_id: "",
        media_type: null,
        set_by_telegram_id: telegramId.toString(),
      });
      notifyBuyAlertsChanged(deps);
      await deps.replyToMessage(ctx, "✅ Buy alert media cleared.");
      return;
    }
    const updateData: any = {
      set_by_telegram_id: telegramId.toString(),
    };
    if (target === "video_coinflip") {
      updateData.coinflip_video_id = "";
      updateData.coinflip_media_type = null;
    } else {
      updateData.giveaway_video_id = "";
      updateData.giveaway_media_type = null;
    }
    deps.chatDb.upsertChatGameSettings(chatId, updateData);
    await deps.replyToMessage(ctx, "✅ Reset to bot default.");
    return;
  }

  if (!videoId) throw refuseInvalidMediaId();
  if (attachment === undefined) await previewVideoId(ctx, videoId);
  const mediaType = attachment?.type ?? "video";

  if (target === "video_buy_alerts") {
    deps.chatDb.upsertChatBuyAlerts(chatId, {
      media_file_id: videoId,
      media_type: mediaType,
      set_by_telegram_id: telegramId.toString(),
    });
    notifyBuyAlertsChanged(deps);
    const mediaTypeLabel =
      mediaType === "photo" ? "image" : mediaType === "animation" ? "GIF" : "video";
    await deps.replyToMessage(ctx, `✅ Buy alert ${mediaTypeLabel} set.`);
    return;
  }

  const updateData: any = {
    set_by_telegram_id: telegramId.toString(),
  };
  if (target === "video_coinflip") {
    updateData.coinflip_video_id = videoId;
    updateData.coinflip_media_type = mediaType;
  } else {
    updateData.giveaway_video_id = videoId;
    updateData.giveaway_media_type = mediaType;
  }
  deps.chatDb.upsertChatGameSettings(chatId, updateData);

  const mediaTypeLabel =
    mediaType === "photo" ? "image" : mediaType === "animation" ? "GIF" : "video";
  await deps.replyToMessage(
    ctx,
    target === "video_coinflip"
      ? `✅ Default coinflip ${mediaTypeLabel} set. New games will use this ${mediaTypeLabel}.`
      : `✅ Default giveaway ${mediaTypeLabel} set. New games will use this ${mediaTypeLabel}.`,
  );
};

export const createChatDefaultsModule = (deps: ChatDefaultsModuleDeps): ChatDefaultsModule => {
  const renderMenu = async (ctx: Context) => {
    const chatId = ctx.chat?.id;
    if (chatId == null) return;

    const summary = await buildSettingsSummary(chatId, deps);

    await respondWithMenu(ctx, {
      text: summary,
      parseMode: "HTML",
      keyboard: buildMenuKeyboard(deps.network?.(chatId)?.chain === "evm"),
    });
  };

  const handleDefaultCommand = async (ctx: Context, args?: string[]): Promise<void> => {
    const chat = ctx.chat;
    if (!chat) return;
    if (chat.type === "private") {
      await deps.replyToMessage(ctx, "🚫 Default tokens can only be set in groups or channels.");
      return;
    }

    if (!args || args.length < 2) {
      await renderMenu(ctx);
      return;
    }

    const hasAdmin = await ensureAdmin(ctx, deps);
    if (!hasAdmin) return;

    const tokenInput = args[1];
    if (!tokenInput) {
      await deps.replyErrorToMessage(ctx, "Please provide a token ticker.");
      return;
    }

    const refusal = await handleTokenChange(ctx, tokenInput, deps);
    if (refusal) await deps.replyErrorToMessage(ctx, refusal);
  };

  deps.bot.callbackQuery(
    /^chat_defaults_game_(coinflip|giveaway)$/,
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return;
      if (!(await checkCallbackAdmin(ctx, deps))) return;

      const gameType = ctx.match![1] as "coinflip" | "giveaway";
      await respondWithMenu(ctx, buildGameSettingsMenu(ctx, deps, gameType));
      await safeAnswerCallbackQuery(ctx);
    }),
  );

  deps.bot.callbackQuery(
    /^chat_defaults_clear_(token|coinflip|giveaway|timeout|video_coinflip|video_giveaway|video_buy_alerts)$/,
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return;
      const target = ctx.match?.[1] as
        | "token"
        | "coinflip"
        | "giveaway"
        | "timeout"
        | "video_coinflip"
        | "video_giveaway"
        | "video_buy_alerts";
      if (!target) return;

      if (!(await checkCallbackAdmin(ctx, deps))) return;

      const chatId = ctx.chat.id;
      const telegramId = getTelegramId(ctx);

      if (target === "token") {
        deps.getTokenManager().removeChatDefaultToken(chatId);
        notifyBuyAlertsChanged(deps);
      } else if (target === "timeout") {
        deps.chatDb.upsertChatGameSettings(chatId, {
          timeout_seconds: null,
          set_by_telegram_id: telegramId.toString(),
        });
      } else if (target === "coinflip") {
        deps.chatDb.upsertChatGameSettings(chatId, {
          coinflip_max_players: null,
          set_by_telegram_id: telegramId.toString(),
        });
      } else if (target === "giveaway") {
        deps.chatDb.upsertChatGameSettings(chatId, {
          giveaway_max_players: null,
          set_by_telegram_id: telegramId.toString(),
        });
      } else if (target === "video_coinflip") {
        deps.chatDb.upsertChatGameSettings(chatId, {
          coinflip_video_id: "",
          coinflip_media_type: null,
          set_by_telegram_id: telegramId.toString(),
        });
      } else if (target === "video_giveaway") {
        deps.chatDb.upsertChatGameSettings(chatId, {
          giveaway_video_id: "",
          giveaway_media_type: null,
          set_by_telegram_id: telegramId.toString(),
        });
      } else if (target === "video_buy_alerts") {
        deps.chatDb.upsertChatBuyAlerts(chatId, {
          media_file_id: "",
          media_type: null,
          set_by_telegram_id: telegramId.toString(),
        });
        notifyBuyAlertsChanged(deps);
      }

      clearInputSession(`${ctx.chat.id}_${ctx.msgId}`);

      if (target === "video_buy_alerts") {
        await respondWithMenu(ctx, buildBuyAlertsMenu(ctx, deps));
      } else {
        await renderMenu(ctx);
      }
      await safeAnswerCallbackQuery(ctx, "Setting reset to default");
    }),
  );

  deps.bot.callbackQuery(
    /^chat_defaults_(token|coinflip|giveaway|timeout|privacy_coinflip|privacy_giveaway|video_coinflip|video_giveaway|join_notifications|public_game_feed|buy_alerts)$/,
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return;
      const action = ctx.match?.[1] as
        SettingsTarget | "join_notifications" | "public_game_feed" | "buy_alerts" | undefined;
      if (!action) return;

      if (!(await checkCallbackAdmin(ctx, deps))) return;

      if (action === "privacy_coinflip") {
        await respondWithMenu(ctx, {
          text: "Choose the default privacy setting for new Coinflip games.",
          keyboard: new InlineKeyboard()
            .text("🌍 Public", "chat_defaults_set_privacy_coinflip_public")
            .text("🔒 Private", "chat_defaults_set_privacy_coinflip_private")
            .row()
            .text("↩️ Restore defaults", "chat_defaults_set_privacy_coinflip_clear")
            .row()
            .text("← Back", "chat_defaults_cancel"),
        });
      } else if (action === "privacy_giveaway") {
        await respondWithMenu(ctx, {
          text: "Choose the default privacy setting for new Giveaway games.",
          keyboard: new InlineKeyboard()
            .text("🌍 Public", "chat_defaults_set_privacy_giveaway_public")
            .text("🔒 Private", "chat_defaults_set_privacy_giveaway_private")
            .row()
            .text("↩️ Restore defaults", "chat_defaults_set_privacy_giveaway_clear")
            .row()
            .text("← Back", "chat_defaults_cancel"),
        });
      } else if (action === "video_coinflip" || action === "video_giveaway") {
        const gameType = action === "video_coinflip" ? "coinflip" : "giveaway";
        await respondWithMenu(ctx, {
          text: `Choose an option for the ${gameType} game media.`,
          keyboard: new InlineKeyboard()
            .text("📤 Set custom media", `chat_defaults_set_${action}`)
            .row()
            .text("🚫 Disable (no media)", `chat_defaults_disable_${action}`)
            .row()
            .text("↩️ Restore defaults", `chat_defaults_clear_${action}`)
            .row()
            .text("← Back", "chat_defaults_cancel"),
        });
      } else if (action === "join_notifications") {
        await respondWithMenu(ctx, {
          ...buildJoinNotificationsMenu(ctx, deps),
        });
      } else if (action === "public_game_feed") {
        const enabled = Boolean(
          deps.chatDb.getChatGameSettings(ctx.chat.id)?.global_public_game_feed,
        );
        await respondWithMenu(ctx, {
          text: [
            "<b>Global Public Game Feed</b>",
            "",
            "Automatically post new public games created through the bot, web, or external wallets in this group.",
            "",
            `Current: ${enabled ? "✅ Enabled" : "❌ Disabled"}`,
          ].join("\n"),
          parseMode: "HTML",
          keyboard: new InlineKeyboard()
            .text(
              enabled ? "🔕 Disable" : "🔔 Enable",
              enabled
                ? "chat_defaults_set_public_game_feed_off"
                : "chat_defaults_set_public_game_feed_on",
            )
            .row()
            .text("← Back", "chat_defaults_cancel"),
        });
      } else if (action === "buy_alerts") {
        // The Back button on the custom minimum prompt returns here.
        clearInputSession(`${ctx.chat.id}_${ctx.msgId}`);
        await respondWithMenu(ctx, buildBuyAlertsMenu(ctx, deps));
      } else {
        await promptForSetting(ctx, deps, action);
      }
      await safeAnswerCallbackQuery(ctx);
    }),
  );

  deps.bot.callbackQuery(
    /^chat_defaults_set_public_game_feed_(on|off)$/,
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return;
      if (!(await checkCallbackAdmin(ctx, deps))) return;

      const enabled = ctx.match![1] === "on";
      deps.chatDb.upsertChatGameSettings(ctx.chat.id, {
        global_public_game_feed: enabled,
        set_by_telegram_id: getTelegramId(ctx).toString(),
      });

      await renderMenu(ctx);
      await safeAnswerCallbackQuery(
        ctx,
        enabled ? "Global public game feed enabled" : "Global public game feed disabled",
      );
    }),
  );

  deps.bot.callbackQuery(
    /^chat_defaults_set_buy_alerts_(on|off)$/,
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return;
      if (!(await checkCallbackAdmin(ctx, deps))) return;

      const enabled = ctx.match![1] === "on";
      deps.chatDb.upsertChatBuyAlerts(ctx.chat.id, {
        enabled,
        set_by_telegram_id: getTelegramId(ctx).toString(),
      });
      notifyBuyAlertsChanged(deps);
      await respondWithMenu(ctx, buildBuyAlertsMenu(ctx, deps));
      await safeAnswerCallbackQuery(ctx, enabled ? "Buy alerts enabled" : "Buy alerts disabled");
    }),
  );

  deps.bot.callbackQuery(
    /^chat_defaults_set_buy_alerts_min_(off|01|05|1)$/,
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return;
      if (!(await checkCallbackAdmin(ctx, deps))) return;

      const key = ctx.match![1];
      const minSolLamports =
        key === "off"
          ? null
          : key === "01"
            ? 100_000_000
            : key === "05"
              ? 500_000_000
              : LAMPORTS_PER_SOL;
      deps.chatDb.upsertChatBuyAlerts(ctx.chat.id, {
        min_sol_lamports: minSolLamports,
        set_by_telegram_id: getTelegramId(ctx).toString(),
      });
      notifyBuyAlertsChanged(deps);
      await respondWithMenu(ctx, buildBuyAlertsMenu(ctx, deps));
      await safeAnswerCallbackQuery(ctx, `Min buy set to ${formatMinSolLabel(minSolLamports)}`);
    }),
  );

  deps.bot.callbackQuery(
    "chat_defaults_set_buy_alerts_min_custom",
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return;
      if (!(await checkCallbackAdmin(ctx, deps))) return;

      const { messageId, chatId } = await respondWithMenu(ctx, {
        text: [
          "Send the minimum buy in SOL.",
          "Examples: <code>0.05</code>, <code>0.25</code>, <code>2</code>.",
          "Send <code>0</code> or <code>off</code> to post every buy.",
          `Must be between ${MIN_BUY_ALERT_SOL} and ${MAX_BUY_ALERT_SOL} SOL.`,
          "",
          INPUT_TIMEOUT_HINT,
        ].join("\n"),
        parseMode: "HTML",
        keyboard: new InlineKeyboard().text("← Back", "chat_defaults_buy_alerts"),
      });

      if (messageId != null && chatId != null) {
        setInputSession(`${chatId}_${messageId}`, {
          type: "chat_defaults",
          target: "buy_alerts_min_custom",
          chatId,
          messageId,
          initiatorId: getTelegramIdString(ctx),
        });
      }
      await safeAnswerCallbackQuery(ctx);
    }),
  );

  deps.bot.callbackQuery(
    "chat_defaults_buy_alerts_media",
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return;
      if (!(await checkCallbackAdmin(ctx, deps))) return;

      await respondWithMenu(ctx, {
        text: "Choose an option for buy alert media.",
        keyboard: new InlineKeyboard()
          .text("📤 Set custom media", "chat_defaults_set_video_buy_alerts")
          .row()
          .text("🚫 Disable (no media)", "chat_defaults_disable_video_buy_alerts")
          .row()
          .text("↩️ Restore defaults", "chat_defaults_clear_video_buy_alerts")
          .row()
          .text("← Back", "chat_defaults_buy_alerts"),
      });
      await safeAnswerCallbackQuery(ctx);
    }),
  );

  deps.bot.callbackQuery(
    /^chat_defaults_set_(video_coinflip|video_giveaway|video_buy_alerts)$/,
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return;
      const target = ctx.match?.[1] as "video_coinflip" | "video_giveaway" | "video_buy_alerts";
      if (!target) return;

      if (!(await checkCallbackAdmin(ctx, deps))) return;

      await promptForSetting(ctx, deps, target);
      await safeAnswerCallbackQuery(ctx);
    }),
  );

  deps.bot.callbackQuery(
    /^chat_defaults_disable_(video_coinflip|video_giveaway|video_buy_alerts)$/,
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return;
      const target = ctx.match?.[1] as "video_coinflip" | "video_giveaway" | "video_buy_alerts";
      if (!target) return;

      const allowed = await ensureAdmin(ctx, deps);
      if (!allowed) {
        await safeAnswerCallbackQuery(ctx, "Only admins can change chat defaults");
        return;
      }

      const chatId = ctx.chat.id;
      const telegramId = getTelegramId(ctx);

      if (target === "video_buy_alerts") {
        deps.chatDb.upsertChatBuyAlerts(chatId, {
          media_file_id: CHAT_MEDIA_DISABLED_SENTINEL,
          media_type: null,
          set_by_telegram_id: telegramId.toString(),
        });
        notifyBuyAlertsChanged(deps);
        await respondWithMenu(ctx, buildBuyAlertsMenu(ctx, deps));
        await safeAnswerCallbackQuery(ctx, "Buy alert media disabled");
        return;
      }

      const gameType = target === "video_coinflip" ? "coinflip" : "giveaway";
      const updateData: any = {
        set_by_telegram_id: telegramId.toString(),
      };
      if (target === "video_coinflip") {
        updateData.coinflip_video_id = CHAT_MEDIA_DISABLED_SENTINEL;
        updateData.coinflip_media_type = null;
      } else {
        updateData.giveaway_video_id = CHAT_MEDIA_DISABLED_SENTINEL;
        updateData.giveaway_media_type = null;
      }
      deps.chatDb.upsertChatGameSettings(chatId, updateData);

      await renderMenu(ctx);
      await safeAnswerCallbackQuery(ctx, `${gameType} media disabled - games will send text only`);
    }),
  );

  deps.bot.callbackQuery(
    /^chat_defaults_set_privacy_(coinflip|giveaway)_(public|private|clear)$/,
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return;

      if (!(await checkCallbackAdmin(ctx, deps))) return;

      const target = ctx.match![1] as "coinflip" | "giveaway";
      const value = ctx.match![2];
      const telegramId = getTelegramId(ctx);
      const newPrivacy = value === "public" || value === "private" ? value : null;

      const updateData: any = {
        set_by_telegram_id: telegramId.toString(),
      };

      if (target === "coinflip") {
        updateData.coinflip_default_privacy = newPrivacy;
      } else {
        updateData.giveaway_default_privacy = newPrivacy;
      }

      deps.chatDb.upsertChatGameSettings(ctx.chat.id, updateData);

      await renderMenu(ctx);
      await safeAnswerCallbackQuery(
        ctx,
        value === "clear" ? "Privacy setting reset" : "Privacy setting updated",
      );
    }),
  );

  // Join notification external toggle handler
  deps.bot.callbackQuery(
    /^chat_defaults_set_join_external_(on|off)$/,
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return;

      if (!(await checkCallbackAdmin(ctx, deps))) return;

      const value = ctx.match![1] === "on";
      const telegramId = getTelegramId(ctx);

      deps.chatDb.upsertChatGameSettings(ctx.chat.id, {
        join_notifications_external: value,
        set_by_telegram_id: telegramId.toString(),
      });

      await renderMenu(ctx);
      await safeAnswerCallbackQuery(
        ctx,
        value ? "External notifications enabled" : "External notifications disabled",
      );
    }),
  );

  // Join notification rate limit handler (preset values)
  deps.bot.callbackQuery(
    /^chat_defaults_set_join_rate_(0|1|5|10)$/,
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return;

      if (!(await checkCallbackAdmin(ctx, deps))) return;

      const rateString = ctx.match?.[1] ?? "5";
      const rate = parseInt(rateString, 10);
      const telegramId = getTelegramId(ctx);

      deps.chatDb.upsertChatGameSettings(ctx.chat.id, {
        join_notifications_per_minute: rate,
        set_by_telegram_id: telegramId.toString(),
      });

      const rateLabel = rate === 0 ? "disabled" : `${rate}/min`;
      await renderMenu(ctx);
      await safeAnswerCallbackQuery(ctx, `Rate limit set to ${rateLabel}`);
    }),
  );

  // Join notification custom rate handler - prompt for input
  deps.bot.callbackQuery(
    "chat_defaults_set_join_rate_custom",
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return;

      if (!(await checkCallbackAdmin(ctx, deps))) return;

      const keyboard = new InlineKeyboard().text("← Back", "chat_defaults_cancel");
      const { messageId, chatId } = await respondWithMenu(ctx, {
        text: `Enter a custom rate limit (0-${MAX_JOIN_NOTIFICATIONS_PER_MINUTE} per minute):`,
        keyboard,
      });

      if (messageId != null && chatId != null) {
        setInputSession(`${chatId}_${messageId}`, {
          type: "chat_defaults",
          target: "join_rate_custom",
          chatId,
          messageId,
          initiatorId: getTelegramIdString(ctx),
        });
      }
      await safeAnswerCallbackQuery(ctx);
    }),
  );

  // Join notification clear/reset handler
  deps.bot.callbackQuery(
    "chat_defaults_clear_join_notifications",
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return;

      if (!(await checkCallbackAdmin(ctx, deps))) return;

      const telegramId = getTelegramId(ctx);

      deps.chatDb.upsertChatGameSettings(ctx.chat.id, {
        join_notifications_external: null,
        join_notifications_per_minute: null,
        set_by_telegram_id: telegramId.toString(),
      });

      await renderMenu(ctx);
      await safeAnswerCallbackQuery(ctx, "Join notifications reset to defaults");
    }),
  );

  deps.bot.callbackQuery(
    "chat_defaults_cancel",
    deps.wrapCallbackHandler(async (ctx) => {
      if (!ctx.chat) return; // ensure chat context

      if (!(await checkCallbackAdmin(ctx, deps))) return;

      clearInputSession(`${ctx.chat.id}_${ctx.msgId}`);
      await renderMenu(ctx);
      await safeAnswerCallbackQuery(ctx);
    }),
  );

  const handleSettingsInput = async (
    ctx: Context,
    session: InputSessionState,
    userMessage: string,
  ): Promise<boolean> => {
    if (session.type !== "chat_defaults") return false;

    const initiatorId = session.initiatorId;
    const currentUserId = getTelegramIdString(ctx);
    if (
      typeof initiatorId === "string" &&
      initiatorId.length > 0 &&
      initiatorId !== currentUserId
    ) {
      await deps.replyErrorToMessage(
        ctx,
        "❌ <b>This prompt is no longer active for you.</b>\n\nOpen the defaults menu again to continue.",
      );
      return true;
    }

    const telegramId = getTelegramId(ctx);
    const admin = await deps.isUserGroupAdmin(ctx, Number(telegramId));
    if (!admin) {
      await deps.replyErrorToMessage(ctx, "🔒 Only group administrators can update chat defaults.");
      return true;
    }

    const setting = session["setting"] as SettingsTarget | undefined;
    const target = session["target"] as string | undefined;

    if (target === "buy_alerts_min_custom") {
      const chatId = session.chatId;
      if (typeof chatId !== "number") {
        await deps.replyErrorToMessage(ctx, "❌ Session expired. Please try again.");
        return true;
      }

      const parsed = parseMinSolInput(userMessage);
      if (!parsed.ok) {
        throw refuseSettingReply(
          `❌ Invalid amount. Enter a number between ${MIN_BUY_ALERT_SOL} and ${MAX_BUY_ALERT_SOL} SOL, or 0 / off.`,
        );
      }

      deps.chatDb.upsertChatBuyAlerts(chatId, {
        min_sol_lamports: parsed.minSolLamports,
        set_by_telegram_id: telegramId.toString(),
      });
      notifyBuyAlertsChanged(deps);

      await deps.replyToMessage(
        ctx,
        `✅ Min buy set to ${formatMinSolLabel(parsed.minSolLamports)}`,
      );
      await renderMenu(ctx);
      return true;
    }

    // Handle custom join rate input
    if (target === "join_rate_custom") {
      const chatId = session.chatId;
      if (typeof chatId !== "number") {
        await deps.replyErrorToMessage(ctx, "❌ Session expired. Please try again.");
        return true;
      }

      const rate = parseDecimalInteger(userMessage);
      if (rate === null || rate < 0 || rate > MAX_JOIN_NOTIFICATIONS_PER_MINUTE) {
        throw refuseSettingReply(
          `❌ Invalid rate. Please enter a number between 0 and ${MAX_JOIN_NOTIFICATIONS_PER_MINUTE}.`,
        );
      }

      deps.chatDb.upsertChatGameSettings(chatId, {
        join_notifications_per_minute: rate,
        set_by_telegram_id: telegramId.toString(),
      });

      const rateLabel = rate === 0 ? "disabled" : `${rate}/min`;
      await deps.replyToMessage(ctx, `✅ Rate limit set to ${rateLabel}`);
      await renderMenu(ctx);
      return true;
    }

    if (
      setting === "video_coinflip" ||
      setting === "video_giveaway" ||
      setting === "video_buy_alerts"
    ) {
      const message = ctx.message;
      let attachment: SettingsMedia | undefined;

      // A Telegram attachment already tells us its type. Documents are handled by bot.ts.
      if (message?.video) {
        attachment = { type: "video", fileId: message.video.file_id };
      } else if (message?.animation) {
        attachment = { type: "animation", fileId: message.animation.file_id };
      } else {
        const photo = message?.photo?.at(-1);
        if (photo) attachment = { type: "photo", fileId: photo.file_id };
      }

      await handleVideoIdUpdate(ctx, deps, userMessage, setting, attachment);
    } else if (setting === "token") {
      const refusal = await handleTokenChange(ctx, userMessage, deps);
      if (refusal) throw refuseSettingReply(refusal);
    } else if (setting === "timeout") {
      await handleTimeoutUpdate(ctx, deps, userMessage);
    } else if (setting === "coinflip" || setting === "giveaway") {
      await handlePlayersUpdate(ctx, deps, userMessage, setting);
    }

    await renderMenu(ctx);
    return true;
  };

  return { handleDefaultCommand, handleSettingsInput };
};

export const __test_buildSettingsSummary = buildSettingsSummary;
export const __test_buildMenuKeyboard = buildMenuKeyboard;
