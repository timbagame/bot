import { InlineKeyboard } from "grammy";
import {
  DEFAULT_GAME_TIMEOUT,
  DEFAULT_TOKEN_TICKER,
  MIN_COINFLIP_PLAYERS,
  MIN_GIVEAWAY_PLAYERS,
} from "./constants";
import { clampMinPlayers, clampTimeoutSeconds } from "./game-settings";
import {
  encodeCustomPlayersPayload,
  encodeAmountSelectionPayload,
  encodeGameConfirmPayload,
  encodeMinPlayersChangePayload,
  encodePlayersSelectionPayload,
  encodeTimeoutChangePayload,
  encodeVisibilityPayload,
  isCallbackSafeLength,
} from "./callback-data";
import { formatCompactTokenDisplay, formatTokenDisplay, formatUsdValue } from "./format-amount";
import { formatDuration } from "./format-time";
import type { GameType } from "../types";

export type WalletPagination = { page: number; pageCount: number };

export const createWalletKeyboard = (
  pagination?: WalletPagination,
  actions = {
    swap: "cmd_swap",
    withdraw: "cmd_withdraw",
    positions: "wallet_positions",
    refresh: "wallet_refresh",
    settings: "wallet_settings",
  },
): InlineKeyboard => {
  const keyboard = new InlineKeyboard();
  if (actions.swap === "cmd_swap") {
    keyboard.text("💰 Deposit", "wallet_deposit").text("💸 Withdraw", actions.withdraw).row();
    keyboard.text("🔄 Swap", actions.swap);
    if (actions.positions) keyboard.text("📊 Positions", actions.positions);
    keyboard.row().text("🔁 Refresh", actions.refresh).text("⚙️ Settings", actions.settings);
  } else {
    if (actions.swap) keyboard.text("🔄 Swap", actions.swap);
    keyboard.text("💸 Withdraw", actions.withdraw).row();
    if (actions.positions) keyboard.text("📊 Positions", actions.positions);
    keyboard.text("🔁 Refresh", actions.refresh).row().text("⚙️ Settings", actions.settings);
  }

  if (pagination && pagination.pageCount > 1) {
    keyboard.row();
    if (pagination.page > 0) {
      keyboard.text("←", `wallet_page_${pagination.page - 1}`);
    }
    if (pagination.page + 1 < pagination.pageCount) {
      keyboard.text("→", `wallet_page_${pagination.page + 1}`);
    }
  }

  return keyboard;
};

export const createPositionsKeyboard = (options: {
  page?: number;
  pageCount?: number;
}): InlineKeyboard => {
  const page = options.page ?? 0;
  const pageCount = options.pageCount ?? 1;
  const keyboard = new InlineKeyboard();

  if (pageCount > 1) {
    if (page > 0) {
      keyboard.text("←", `wallet_pos_${page - 1}`);
    }
    if (page + 1 < pageCount) {
      keyboard.text("→", `wallet_pos_${page + 1}`);
    }
    keyboard.row();
  }

  keyboard.text("🔄 Swap", "cmd_swap").text("🔁 Refresh", `wallet_pos_r_${page}`).row();
  return appendBackToWalletButton(keyboard);
};

const appendBackToWalletButton = (keyboard: InlineKeyboard): InlineKeyboard => {
  return keyboard.text("← Back to Wallet", "main_wallet").row();
};

export const createBackToWalletKeyboard = (): InlineKeyboard => {
  return appendBackToWalletButton(new InlineKeyboard());
};

export const createBackToSettingsKeyboard = (): InlineKeyboard => {
  return new InlineKeyboard().text("← Back to Settings", "wallet_settings").row();
};

export const createCancelKeyboard = (callback: string, label = "❌ Cancel"): InlineKeyboard => {
  return new InlineKeyboard().text(label, callback).row();
};

export const createWalletSettingsKeyboard = (): InlineKeyboard => {
  return appendBackToWalletButton(
    new InlineKeyboard()
      .text("🔧 Wrap SOL", "cmd_wrap")
      .text("🧼 Unwrap WSOL", "cmd_unwrap")
      .row()
      .text("🔐 Private Key", "cmd_privatekey")
      .row(),
  );
};

export const createConfirmWrapKeyboard = (callback: string): InlineKeyboard => {
  return new InlineKeyboard()
    .text("✅ Confirm Wrap", callback)
    .row()
    .text("❌ Cancel", "cmd_wrap")
    .row();
};

export const createConfirmUnwrapKeyboard = (callback?: string): InlineKeyboard => {
  const keyboard = new InlineKeyboard();

  if (callback) {
    keyboard.text("✅ Unwrap All WSOL", callback).row();
  } else {
    keyboard.text("❌ No WSOL to unwrap", "noop").row();
  }

  return keyboard;
};

export const createTradeConfirmKeyboard = ({
  confirmLabel,
  confirmCallback,
  cancelLabel,
  cancelCallback,
}: {
  confirmLabel: string;
  confirmCallback: string;
  cancelLabel: string;
  cancelCallback: string;
}): InlineKeyboard => {
  return new InlineKeyboard()
    .text(confirmLabel, confirmCallback)
    .row()
    .text(cancelLabel, cancelCallback)
    .row();
};

// ================================
// GAME SETUP KEYBOARDS
// ================================

const roundStakeAmount = (value: number): number => {
  const factor = 1_000_000;
  const scaled = value * factor;
  return Number.isFinite(scaled) ? Math.round(scaled) / factor : 0;
};

const withCreatorSuffix = (base: string, creatorId?: string): string =>
  creatorId ? `${base}_${creatorId}` : base;

/**
 * The compact callback of a setup step. An encoder gives null without a creator, or for a
 * value that it cannot pack. The plain callback then takes its place.
 */
const creatorCallback = (
  base: string,
  creatorId: string | undefined,
  encode: (creatorId: string) => string | null,
): string => encode(creatorId ?? "") ?? withCreatorSuffix(base, creatorId);

/** Number.isFinite is false for every value that is not a number. */
const isPositiveFinite = (value: number | undefined): value is number =>
  Number.isFinite(value) && Number(value) > 0;

const createOverflowKeyboard = (message = "⚠️ Unable to render options") => {
  return new InlineKeyboard().text(message, "noop").row();
};

const createCallbackGuard = () => {
  let overflowDetected = false;
  // The caller shows the overflow keyboard in place of a keyboard with a callback that is too long.
  const guard = (callback: string): string => {
    if (!isCallbackSafeLength(callback)) overflowDetected = true;
    return callback;
  };
  return { guard, hasOverflow: () => overflowDetected };
};

/**
 * Generate fee warning message for low balance users
 */
export const getFeeWarningMessage = (
  gameType: string,
  balance: number,
  contractMinimum: number = 20,
  tokenTicker: string = DEFAULT_TOKEN_TICKER,
  options?: { includeBalanceInfo?: boolean },
): string => {
  const formattedGameType =
    typeof gameType === "string" && gameType.length > 0
      ? `${gameType.charAt(0).toUpperCase()}${gameType.slice(1)}`
      : "Game";

  const includeBalance = options?.includeBalanceInfo ?? true;

  let message = `💰 <b>Select Amount - ${formattedGameType}</b>\n\n`;

  if (includeBalance && balance < contractMinimum) {
    message += `⚠️ <b>Low Balance Warning</b>\n`;
    message += `Your balance: ${balance.toFixed(0)} ${tokenTicker}\n`;
    message += `Contract minimum: ${contractMinimum} ${tokenTicker}\n\n`;
    message += `<i>Oracle fees (~5-10%) will reduce winnings significantly with small bets.</i>\n\n`;
  } else if (balance < contractMinimum) {
    message += `⚠️ <b>Low Balance Warning</b>\n`;
    message += `Contract minimum: ${contractMinimum} ${tokenTicker}\n\n`;
    message += `<i>Oracle fees (~5-10%) can impact small bets.</i>\n\n`;
  }

  message += `Choose how much you want to play with:`;

  return message;
};

const SUGGESTION_MULTIPLIERS = [1, 2.5, 5, 10, 20, 30, 50, 75, 100, 150, 200, 250] as const;
const USD_STAKE_TARGETS = [0.25, 0.5, 1, 2, 3, 5, 7.5, 10, 15, 20, 25] as const;

type StakeSuggestion = {
  amount: number;
  usdTarget?: number;
};

export const getSuggestedStakeAmounts = (
  contractMinimum: number,
  _balance?: number,
  tokenPriceUSD?: number,
): StakeSuggestion[] => {
  const min = Math.max(contractMinimum, 0);

  const suggestions = isPositiveFinite(tokenPriceUSD)
    ? USD_STAKE_TARGETS.map((usdTarget) => ({
        amount: roundStakeAmount(usdTarget / tokenPriceUSD),
        usdTarget,
      }))
    : SUGGESTION_MULTIPLIERS.map((multiplier) => ({
        amount: roundStakeAmount(min * multiplier),
      }));

  const unique: StakeSuggestion[] = [];
  const eps = 1e-6;
  for (const suggestion of suggestions) {
    const value = suggestion.amount;
    if (value <= 0) continue;
    const exists = unique.some((item) => Math.abs(item.amount - value) < eps);
    if (!exists) {
      unique.push({
        ...suggestion,
        amount: Number(value.toFixed(6)),
      });
    }
  }

  return unique.length > 0 ? unique : [{ amount: min }];
};

/** Shared amount menu layout; adapters supply exact labels and callback identities. */
export const createAmountMenuKeyboard = (
  amounts: readonly { text: string; callback: string }[],
  custom: string,
  cancel: string,
): InlineKeyboard => {
  const keyboard = new InlineKeyboard();
  amounts.forEach(({ text, callback }, index) => {
    keyboard.text(text, callback);
    if (index % 2 === 1 && index < amounts.length - 1) keyboard.row();
  });
  return keyboard.row().text("✏️ Custom Amount", custom).row().text("❌ Cancel", cancel).row();
};

export const createAmountSelectionKeyboard = (
  gameType: string,
  userBalance?: number,
  creatorId?: string,
  contractMinimum: number = 20,
  options?: {
    decimals?: number;
    tokenPriceUSD?: number;
  },
): InlineKeyboard => {
  const typedGameType = gameType as GameType;
  const { guard, hasOverflow } = createCallbackGuard();
  const decimals = options?.decimals;
  const price = options?.tokenPriceUSD;
  const tokenPriceUSD = isPositiveFinite(price) ? price : undefined;

  // The contract minimum comes first. A priced suggestion always has its USD target.
  const stakes = [
    {
      amount: contractMinimum,
      usd: tokenPriceUSD === undefined ? undefined : contractMinimum * tokenPriceUSD,
    },
    ...getSuggestedStakeAmounts(contractMinimum, userBalance, tokenPriceUSD)
      .filter(({ amount }) => Math.abs(amount - contractMinimum) >= 1e-6)
      .map(({ amount, usdTarget }) => ({ amount, usd: usdTarget })),
  ];

  const amountButtons = stakes.map(({ amount, usd }) => ({
    text: `${formatCompactTokenDisplay(formatTokenDisplay(amount, { decimals }))}${
      usd === undefined ? "" : ` ($${formatUsdValue(usd)})`
    }`,
    callback: guard(
      creatorCallback(`amount_${gameType}_${amount}`, creatorId, (id) =>
        encodeAmountSelectionPayload({
          gameType: typedGameType,
          amount: String(amount),
          creatorId: id,
        }),
      ),
    ),
  }));

  const result = createAmountMenuKeyboard(
    amountButtons,
    guard(withCreatorSuffix(`custom_amount_${gameType}`, creatorId)),
    guard(withCreatorSuffix("cancel_game_setup", creatorId)),
  );

  if (hasOverflow()) {
    return createOverflowKeyboard();
  }

  return result;
};

const PLAYER_SELECTION_LAYOUTS = new Map<string, number[][]>([
  [
    "coinflip",
    [
      [2, 3, 4],
      [5, 10, 15],
      [20, 25, 50],
    ],
  ],
  [
    "giveaway",
    [
      [1, 2, 3],
      [5, 10, 15],
      [20, 25, 50],
    ],
  ],
]);

export const createPlayerSelectionKeyboard = (
  gameType: string,
  amount: string,
  creatorId?: string,
): InlineKeyboard => {
  const keyboard = new InlineKeyboard();
  const typedGameType = gameType as GameType;
  const { guard, hasOverflow } = createCallbackGuard();
  const layout = PLAYER_SELECTION_LAYOUTS.get(gameType) ?? [];

  for (const row of layout) {
    for (const count of row) {
      keyboard.text(
        `👥 ${count}`,
        guard(
          creatorCallback(`players_${gameType}_${amount}_${count}`, creatorId, (id) =>
            encodePlayersSelectionPayload({
              gameType: typedGameType,
              amount,
              players: count,
              creatorId: id,
            }),
          ),
        ),
      );
    }

    keyboard.row();
  }

  keyboard
    .text(
      "📊 Custom Players",
      guard(
        creatorCallback(`custom_players_${gameType}_${amount}`, creatorId, (id) =>
          encodeCustomPlayersPayload({ gameType: typedGameType, amount, creatorId: id }),
        ),
      ),
    )
    .row()
    .text("← Back to Amount", guard(withCreatorSuffix(`back_to_amounts_${gameType}`, creatorId)))
    .row();

  if (hasOverflow()) {
    return createOverflowKeyboard();
  }

  return keyboard;
};

type GameAdvancedOptions = {
  timeoutSeconds: number;
  minPlayers: number;
  isPrivate: boolean;
};

// Every step is inside the allowed timeout range, from MIN_GAME_TIMEOUT to MAX_GAME_TIMEOUT.
const TIMEOUT_SNAP_LADDER_SECONDS = [
  // Minutes
  5 * 60,
  10 * 60,
  15 * 60,
  20 * 60,
  30 * 60,
  45 * 60,
  // Hours (including 1h30m)
  1 * 60 * 60,
  90 * 60,
  2 * 60 * 60,
  3 * 60 * 60,
  4 * 60 * 60,
  6 * 60 * 60,
  8 * 60 * 60,
  12 * 60 * 60,
  18 * 60 * 60,
  24 * 60 * 60,
] as const;

/** The step nearest to the timeout. Between two steps at the same distance, the longer one. */
const snapTimeoutSeconds = (candidateSeconds: number): number => {
  const clamped = clampTimeoutSeconds(candidateSeconds);
  return TIMEOUT_SNAP_LADDER_SECONDS.reduce((best, seconds) =>
    Math.abs(clamped - seconds) <= Math.abs(clamped - best) ? seconds : best,
  );
};

export const createGameConfirmKeyboard = (
  gameType: string,
  amount: string,
  players: string,
  creatorId?: string,
  options?: Partial<GameAdvancedOptions>,
  ui?: { lockVisibilityToPublic?: boolean },
): InlineKeyboard => {
  const typedGameType = gameType as GameType;
  // No payload can be encoded without a creator, so every control is then inert.
  const creator = creatorId ?? "";
  const timeoutSeconds = options?.timeoutSeconds ?? DEFAULT_GAME_TIMEOUT;
  const lockVisibilityToPublic = ui?.lockVisibilityToPublic === true;
  const isPrivate = lockVisibilityToPublic ? false : (options?.isPrivate ?? true);

  const minPlayersFloor = gameType === "coinflip" ? MIN_COINFLIP_PLAYERS : MIN_GIVEAWAY_PLAYERS;
  const playersCount = Number.parseInt(players, 10);
  const maxPlayers = Number.isFinite(playersCount)
    ? Math.max(playersCount, minPlayersFloor)
    : minPlayersFloor;
  // A missing minimum becomes the floor of the game type.
  const currentMinPlayers = clampMinPlayers(typedGameType, options?.minPlayers, maxPlayers);

  const timeoutCallback = (targetSeconds: number): string => {
    const deltaMinutes = Math.round((snapTimeoutSeconds(targetSeconds) - timeoutSeconds) / 60);
    // A change of zero minutes has no effect, so its button is inert.
    if (deltaMinutes === 0) return "noop";
    return (
      encodeTimeoutChangePayload({
        gameType: typedGameType,
        amount,
        players: maxPlayers,
        deltaMinutes,
        creatorId: creator,
      }) ?? "noop"
    );
  };

  const minPlayersCallback = (candidate: number): string => {
    const deltaPlayers = clampMinPlayers(typedGameType, candidate, maxPlayers) - currentMinPlayers;
    if (deltaPlayers === 0) return "noop";
    return (
      encodeMinPlayersChangePayload({
        gameType: typedGameType,
        amount,
        players: maxPlayers,
        deltaPlayers,
        creatorId: creator,
      }) ?? "noop"
    );
  };

  const confirmCallback =
    encodeGameConfirmPayload({
      gameType: typedGameType,
      amount,
      players: maxPlayers,
      timeoutSeconds,
      minPlayers: currentMinPlayers,
      isPrivate,
      creatorId: creator,
    }) ?? "noop";

  const visibilityCallback = lockVisibilityToPublic
    ? "noop"
    : (encodeVisibilityPayload({
        gameType: typedGameType,
        amount,
        players: maxPlayers,
        isPrivate: !isPrivate,
        creatorId: creator,
      }) ?? "noop");

  const backToPlayersCallback = creatorCallback(`amount_${gameType}_${amount}`, creatorId, (id) =>
    encodeAmountSelectionPayload({ gameType: typedGameType, amount, creatorId: id }),
  );

  // Each encoder gives null in place of a callback that is too long. Only the plain
  // back callback can pass the limit.
  if (!isCallbackSafeLength(backToPlayersCallback)) {
    console.warn(
      "Refusing to render confirm keyboard due to callback overflow",
      backToPlayersCallback,
    );
    return createOverflowKeyboard();
  }

  return new InlineKeyboard()
    .text("✅ Create Game", confirmCallback)
    .row()
    .text("-50%", timeoutCallback(timeoutSeconds * 0.5))
    .text("-25%", timeoutCallback(timeoutSeconds * 0.75))
    .text(`⏱️ ${formatDuration(timeoutSeconds)}`, "noop")
    .text("+50%", timeoutCallback(timeoutSeconds * 1.5))
    .text("+100%", timeoutCallback(timeoutSeconds * 2))
    .row()
    .text("1h", timeoutCallback(1 * 60 * 60))
    .text("6h", timeoutCallback(6 * 60 * 60))
    .text("12h", timeoutCallback(12 * 60 * 60))
    .text("24h", timeoutCallback(24 * 60 * 60))
    .row()
    .text(isPrivate ? "🔒 Private" : "🌐 Public", visibilityCallback)
    .row()
    .text("-50%", minPlayersCallback(Math.floor(currentMinPlayers * 0.5)))
    .text("-25%", minPlayersCallback(Math.floor(currentMinPlayers * 0.75)))
    .text(`Min ${currentMinPlayers}`, "noop")
    .text("+50%", minPlayersCallback(Math.ceil(currentMinPlayers * 1.5)))
    .text("MAX", minPlayersCallback(maxPlayers))
    .row()
    .text("← Back to Players", backToPlayersCallback)
    .row();
};
