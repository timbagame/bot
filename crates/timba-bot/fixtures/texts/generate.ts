/**
 * Writes `texts.json`: messages and keyboards of the TypeScript bot, for the tests in
 * `src/game_text.rs`, `src/keyboards.rs` and `src/leaderboard.rs`.
 *
 * Run from the repository root: bun crates/timba-bot/fixtures/texts/generate.ts
 */
import { join } from "node:path";
import type { InlineKeyboard } from "grammy";
import {
  buildChallengeHeader,
  buildChallengeStatus,
  buildExpirationText,
  buildGameHeader,
  buildGameStateUnavailableMessage,
  buildGameStatus,
  buildParticipantsList,
  buildPlayerProfileLink,
  buildPrizeLine,
  buildUserMention,
  buildWinnerPrizeDetails,
  type ParticipantDisplay,
} from "../../../../src/utils/game-ui";
import {
  createBackToWalletKeyboard,
  createCancelKeyboard,
  createConfirmUnwrapKeyboard,
  createConfirmWrapKeyboard,
  createPositionsKeyboard,
  createTradeConfirmKeyboard,
  createWalletKeyboard,
  createWalletSettingsKeyboard,
} from "../../../../src/utils/keyboards";
import {
  buildEmptyGlobalLeaderboardMessage,
  buildEmptyLeaderboardMessage,
  buildGlobalLeaderboardMessage,
  buildLeaderboardMessage,
  selectNamedLeaderboardPlayers,
} from "../../../../src/utils/leaderboard-ui";
import { buildProcessingStatus } from "../../../../src/utils/trade-ui";

let state = 1;
const next = () => {
  state = (state + 0x6d2b79f5) | 0;
  let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
};
const int = (limit: number) => Math.floor(next() * limit);
const pick = <T>(options: readonly T[]): T => options[int(options.length)]!;
const times = <T>(count: number, make: (index: number) => T) =>
  Array.from({ length: count }, (_, index) => make(index));

const names = ["Ana", "<b>Bob</b>", 'C "D" & E', "🎲 dice", "x"];
const address = () =>
  times(44, () => pick([..."123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"])).join("");
const optional = (value: string) => pick([null, value, value]);

const headers = times(40, () => {
  const label = pick(["🪙 Coinflip", "🎁 Giveaway", "A & B"]);
  const amount = pick(["1,500", "0.50", "1234567", "12.345678"]);
  const ticker = pick(["TIMBA", "<SOL>"]);
  const usd = optional(pick(["$1.50", "~$1,000"]));
  const url = optional("https://solscan.io/account/x?cluster=devnet&a=1");
  const [name, wallet] = [pick(names), optional(address())];
  const [joined, max] = [int(5), 1 + int(50)];
  const others = times(1 + int(3), () => pick(["Ana", "Bob", "Cid"]));
  const accepted = next() < 0.5;
  const shown = next() < 0.8 ? ticker : "";
  return [
    [label, amount, ticker, usd, url, name, wallet, joined, max, others, accepted, shown],
    buildGameHeader(label, amount, ticker, name, joined, max, usd, url, wallet),
    buildChallengeHeader(amount, ticker, name, others, accepted, usd, url, wallet),
    buildPrizeLine(true, amount, ticker, usd),
    buildWinnerPrizeDetails(amount, shown, usd),
    buildChallengeStatus(accepted, others),
  ];
});

const statuses = times(12, (max) =>
  times(max + 3, (joined) => [joined, 2, max, buildGameStatus(joined, 2, max)]),
).flat();
statuses.push(
  ...times(200, () => {
    const [joined, min, max] = [int(130), int(20), 1 + int(100)];
    return [joined, min, max, buildGameStatus(joined, min, max)];
  }),
);

const lists = times(4, (count) => {
  const players = times(count, (index): ParticipantDisplay => {
    if (index === 1) return { address: address() };
    if (index === 2) return { address: address(), label: "Wallet <x>" };
    return pick(names);
  });
  return [players, buildParticipantsList(players)];
});

const wallet = address();
const others = [
  buildGameStateUnavailableMessage(wallet, " Coinflip "),
  buildGameStateUnavailableMessage(wallet, "GIVEAWAY"),
  buildGameStateUnavailableMessage(wallet, "poker"),
  buildPlayerProfileLink(wallet),
  buildUserMention("7", "<Ana>"),
  buildExpirationText(4800),
  buildProcessingStatus("swap", "1.5", "SOL", "TIMBA").message,
];

// Leaderboards.
const player = (index: number) => {
  const games = 1 + int(30);
  const wins = int(games + 1);
  return {
    telegramId: String(index + 1),
    totalGames: games,
    wins,
    losses: games - wins,
    winRate: Math.round((wins / games) * 1000) / 10,
    netWonUsd: pick([0, next(), next() * 1000, next() * 1e6, 999.996, -1]) * pick([1, -1]),
  };
};
const leaderboards = await Promise.all(
  times(60, async (index) => {
    const ranked = times(int(25), player).sort((a, b) => b.netWonUsd - a.netWonUsd);
    const share = pick([0.1, 0.5, 1]);
    const members = new Set(ranked.filter(() => next() < share).map((row) => row.telegramId));
    const limit = 1 + int(6);
    const named = await selectNamedLeaderboardPlayers(ranked, limit, 1 + int(8), async (rows) =>
      rows.filter((row) => members.has(row.telegramId)),
    );
    const allPlayers = named.map((row) => ({
      ...row,
      displayName: `${names[index % 5]} ${row.telegramId}`,
    }));
    const players = allPlayers.slice(0, limit);
    const chatTitle = pick(["Timba & <Friends>", " A ", "", null]);
    const rows = ranked.map((row) => [
      row.telegramId,
      row.totalGames,
      row.wins,
      row.winRate,
      row.netWonUsd,
      members.has(row.telegramId),
    ]);
    const isEmpty = players.length === 0;
    return [
      rows,
      limit,
      names[index % 5],
      allPlayers.map((row) => row.telegramId),
      chatTitle ?? "",
      isEmpty
        ? buildEmptyLeaderboardMessage()
        : buildLeaderboardMessage({ chatTitle, players, allPlayers }),
      isEmpty
        ? buildEmptyGlobalLeaderboardMessage()
        : buildGlobalLeaderboardMessage({ players, allPlayers }),
    ];
  }),
);

// Keyboards. grammY keeps empty rows, which Telegram ignores.
const rows = (keyboard: InlineKeyboard) =>
  keyboard.inline_keyboard
    .filter((row) => row.length > 0)
    .map((row) =>
      row.map((button) => [button.text, "callback_data" in button ? button.callback_data : ""]),
    );
const pages = [
  [0, 0],
  [0, 1],
  [0, 3],
  [1, 3],
  [2, 3],
  [5, 3],
].map(([page = 0, pageCount = 0]) => [
  page,
  pageCount,
  rows(createWalletKeyboard({ page, pageCount })),
  rows(createPositionsKeyboard({ page, pageCount })),
]);
const evmActions = {
  swap: "",
  positions: "",
  withdraw: "evm_wallet_withdraw",
  refresh: "evm_wallet_refresh",
  settings: "game_network",
};
const keyboards = [
  createWalletKeyboard(undefined, evmActions),
  createBackToWalletKeyboard(),
  createWalletSettingsKeyboard(),
  createCancelKeyboard("cmd_swap"),
  createConfirmWrapKeyboard("confirm_wrap_x"),
  createConfirmUnwrapKeyboard("confirm_unwrap_x"),
  createConfirmUnwrapKeyboard(undefined),
  createTradeConfirmKeyboard({
    confirmLabel: "✅ Confirm Send",
    confirmCallback: "confirm_send_x",
    cancelLabel: "❌ Cancel",
    cancelCallback: "cancel_send_x",
  }),
].map(rows);

const sections = {
  headers,
  statuses,
  lists,
  others: [[wallet, others]],
  leaderboards,
  pages,
  keyboards,
};
const lines = Object.entries(sections).map(
  ([name, list]) => `"${name}": [\n${list.map((row) => JSON.stringify(row)).join(",\n")}\n]`,
);
await Bun.write(join(import.meta.dir, "texts.json"), `{\n${lines.join(",\n")}\n}\n`);
