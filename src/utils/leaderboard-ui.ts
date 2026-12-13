import { escapeHtml } from "./format-amount";
import { sanitizeTelegramDisplayNameWithoutMention } from "./telegram-display";

export type LeaderboardPlayerStats = Omit<LeaderboardPlayerDisplay, "displayName">;

export type LeaderboardPlayerDisplay = {
  telegramId: string;
  displayName: string;
  totalGames: number;
  wins: number;
  losses: number;
  winRate: number;
  /** Net winnings in USD (positive = profit, negative = loss) */
  netWonUsd: number;
};

type BuildLeaderboardMessageArgs = {
  chatTitle?: string | null;
  players: LeaderboardPlayerDisplay[];
  /** Optional: all players for highlights calculation (defaults to players if not provided) */
  allPlayers?: LeaderboardPlayerDisplay[];
};

const MEDALS = ["🥇", "🥈", "🥉"] as const;

export const sanitizeLeaderboardDisplayName = (value: string | null | undefined): string =>
  sanitizeTelegramDisplayNameWithoutMention(value);

export const buildEmptyLeaderboardMessage = (): string =>
  [
    "🏆 <b>Leaderboard</b> [30D]",
    "No statistics available yet - play a coinflip to appear here.",
  ].join("\n\n");

export const buildEmptyGlobalLeaderboardMessage = (): string =>
  [
    "🌐 <b>Global Leaderboard</b> [30D]",
    "No statistics available yet - play a coinflip to appear here.",
  ].join("\n\n");

export const buildGlobalLeaderboardMessage = ({
  players,
  allPlayers,
}: Omit<BuildLeaderboardMessageArgs, "chatTitle">): string => {
  const heading = "🌐 <b>Global Leaderboard</b> [30D]";

  const rows = players.map((player, index) => formatLeaderboardRow(player, index)).join("\n\n");

  const highlightsSource = allPlayers ?? players;
  const champion = players[0];
  const highlights = buildLeaderboardHighlights(highlightsSource, champion);

  return [heading, rows, highlights].filter(Boolean).join("\n\n");
};

export const buildLeaderboardMessage = ({
  chatTitle,
  players,
  allPlayers,
}: BuildLeaderboardMessageArgs): string => {
  const heading = chatTitle
    ? `🏆 <b>${escapeHtml(chatTitle.trim())}</b> [30D]`
    : "🏆 <b>Leaderboard</b> [30D]";

  const rows = players.map((player, index) => formatLeaderboardRow(player, index)).join("\n\n");

  // Use allPlayers for highlights if provided, otherwise use displayed players
  const highlightsSource = allPlayers ?? players;
  const champion = players[0]; // Champion is from displayed players
  const highlights = buildLeaderboardHighlights(highlightsSource, champion);

  return [heading, rows, highlights].filter(Boolean).join("\n\n");
};

/** The stats that a highlight compares. buildLeaderboardHighlights names one player for each. */
const HIGHLIGHT_KEYS = ["winRate", "totalGames"] as const;

/**
 * Returns, in rank order, the players whose names a leaderboard message prints: the first
 * `limit` included players and each included player that wins a highlight. A message built
 * with this list as `allPlayers` and its first `limit` players as `players` is the same as a
 * message built from every included player, so a caller needs names only for this list.
 *
 * `ranked` is every candidate in rank order. `filterIncluded` gets at most `batchSize`
 * candidates at a time and returns the ones to keep (for example the chat members). It is
 * asked only about candidates that can change the result, and never twice about one.
 */
export const selectNamedLeaderboardPlayers = async <T extends LeaderboardPlayerStats>(
  ranked: readonly T[],
  limit: number,
  batchSize: number,
  filterIncluded: (players: T[]) => Promise<T[]>,
): Promise<T[]> => {
  const included = new Map<T, boolean>();

  // The first `count` included players of `order`, read `batchSize` players at a time.
  const firstIncluded = async (order: readonly T[], count: number): Promise<T[]> => {
    const found: T[] = [];
    const batches = Array.from({ length: Math.ceil(order.length / batchSize) }, (_, index) =>
      order.slice(index * batchSize, (index + 1) * batchSize),
    );
    for (const batch of batches) {
      if (found.length >= count) break;
      const unknown = batch.filter((player) => !included.has(player));
      const kept = new Set(await filterIncluded(unknown));
      for (const player of unknown) included.set(player, kept.has(player));
      found.push(...batch.filter((player) => included.get(player)));
    }
    return found.slice(0, count);
  };

  const shown = await firstIncluded(ranked, limit);
  const champion = shown[0];
  if (!champion) return [];

  const named = new Set(shown);
  for (const key of HIGHLIGHT_KEYS) {
    // buildLeaderboardHighlights keeps the champion unless a player has a strictly higher
    // value, and then names the first such player in rank order with the highest value.
    // The sort is stable, so equal values keep their rank order.
    const better = ranked
      .filter((player) => player[key] > champion[key])
      .sort((a, b) => b[key] - a[key]);
    for (const winner of await firstIncluded(better, 1)) named.add(winner);
  }

  return ranked.filter((player) => named.has(player));
};

const formatDisplayName = (value: string): string => {
  const safeValue = sanitizeTelegramDisplayNameWithoutMention(value);
  return `<b>${escapeHtml(safeValue)}</b>`;
};

const formatLeaderboardRow = (player: LeaderboardPlayerDisplay, position: number): string => {
  const rank = `${position + 1}.`;
  const medal = MEDALS[position];
  const displayName = formatDisplayName(player.displayName);
  const netUsdFormatted = formatNetUsd(player.netWonUsd);

  const detailSegments = [
    netUsdFormatted,
    formatWinCount(player.wins),
    formatLossCount(player.losses),
    `${formatWinRate(player.winRate)}% WR`,
  ];

  const detailLine = detailSegments.join(" • ");

  const medalPart = medal ? `${medal} ` : "";
  const headerLine = `${rank} ${medalPart}${displayName}`;

  return `${headerLine}\n${detailLine}`;
};

const buildLeaderboardHighlights = (
  players: LeaderboardPlayerDisplay[],
  champion?: LeaderboardPlayerDisplay,
): string | null => {
  if (players.length < 2) {
    return null;
  }

  // Use provided champion or default to first player
  const leaderboardChampion = champion ?? players[0]!;

  const highestWinRate = players.reduce((best, current) => {
    return current.winRate > best.winRate ? current : best;
  }, leaderboardChampion);

  const mostGames = players.reduce((best, current) => {
    return current.totalGames > best.totalGames ? current : best;
  }, leaderboardChampion);

  const highlights: string[] = [];

  if (highestWinRate.telegramId !== leaderboardChampion.telegramId) {
    highlights.push(
      `• Best win rate: ${formatDisplayName(highestWinRate.displayName)} (${formatWinRate(highestWinRate.winRate)}%)`,
    );
  }

  if (mostGames.telegramId !== leaderboardChampion.telegramId) {
    highlights.push(
      `• Most games played: ${formatDisplayName(mostGames.displayName)} (${mostGames.totalGames})`,
    );
  }

  if (highlights.length === 0) {
    return null;
  }

  return `<b>Highlights</b>\n${highlights.join("\n")}`;
};

const formatWinRate = (value: number): string => {
  // A rate that is negative or not a finite number shows as zero.
  const rounded = Number.isFinite(value) ? Number(Math.max(value, 0).toFixed(1)) : 0;
  return Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1);
};

const formatWinCount = (wins: number): string => {
  const safeWins = Math.max(0, wins);
  return `${safeWins} ${safeWins === 1 ? "win" : "wins"}`;
};

const formatLossCount = (losses: number): string => {
  const safeLosses = Math.max(0, losses);
  return `${safeLosses} ${safeLosses === 1 ? "loss" : "losses"}`;
};

export const formatNetUsd = (value: number): string => {
  if (!Number.isFinite(value) || value === 0) {
    return "$0";
  }

  const absValue = Math.abs(value);
  const formatted =
    absValue >= 1000
      ? `$${(absValue / 1000).toFixed(1)}k`
      : absValue >= 1
        ? `$${absValue.toFixed(2)}`
        : `$${absValue.toFixed(4)}`;

  return `${Math.sign(value) === 1 ? "+" : "-"}${formatted}`;
};
