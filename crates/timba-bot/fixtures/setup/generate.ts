/**
 * Writes `setup.json`: the buttons and texts of a game setup in the TypeScript bot, for
 * `src/setup/tests.rs`.
 *
 * Run from the repository root: bun crates/timba-bot/fixtures/setup/generate.ts
 */
import { join } from "node:path";
import type { InlineKeyboard } from "grammy";
import {
  decodeAmountSelectionPayload,
  decodeCustomPlayersPayload,
  decodeGameConfirmPayload,
  decodeMinPlayersChangePayload,
  decodePlayersSelectionPayload,
  decodeTimeoutChangePayload,
  decodeVisibilityPayload,
  encodeAmountSelectionPayload,
  encodeCustomPlayersPayload,
  encodeGameConfirmPayload,
  encodeMinPlayersChangePayload,
  encodePlayersSelectionPayload,
  encodeTimeoutChangePayload,
  encodeVisibilityPayload,
} from "../../../../src/utils/callback-data";
import { formatAmount } from "../../../../src/utils/format-amount";
import {
  createAmountSelectionKeyboard,
  createGameConfirmKeyboard,
  createPlayerSelectionKeyboard,
  getFeeWarningMessage,
} from "../../../../src/utils/keyboards";

let state = 1;
const next = () => {
  state = (state + 0x6d2b79f5) | 0;
  let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
};
const int = (limit: number) => Math.floor(next() * limit);
const pick = <T>(options: readonly T[]): T => options[int(options.length)]!;
const times = <T>(count: number, make: () => T) => Array.from({ length: count }, make);

const GAMES = ["coinflip", "giveaway"] as const;
const digits = (count: number) => times(count, () => int(10)).join("");
const amountText = () =>
  pick([
    () => String(int(1000)),
    () => digits(1 + int(20)),
    () => `${int(100)}.${digits(1 + int(9))}`,
    () => `0.${digits(1 + int(18))}`,
    () => `${int(9)}.${pick(["50", "0", "10", "00000"])}`,
  ])();
const creatorId = () => pick([String(1 + int(1000)), String(int(2 ** 40)), "18446744073709551615"]);
const count = () => pick([0, 1, 2, int(100), int(100_000), 2 ** 32 - 1]);
const change = () => pick([0, 1, -1, int(3000) - 1500, 2 ** 53 - 1, 1 - 2 ** 53]);

// Buttons: the data that the TypeScript bot writes for a step.
const encoded = times(250, () => {
  const gameType = pick(GAMES);
  const [amount, creator] = [amountText(), creatorId()];
  const shared = { gameType, amount, creatorId: creator };
  const players = count();
  const [delta, minPlayers, timeoutSeconds] = [change(), count(), int(100_000)];
  const isPrivate = next() < 0.5;
  const [step, values, data] = pick([
    () => ["amount", [], encodeAmountSelectionPayload(shared)] as const,
    () => ["custom_players", [], encodeCustomPlayersPayload(shared)] as const,
    () => ["players", [players], encodePlayersSelectionPayload({ ...shared, players })] as const,
    () =>
      [
        "timeout",
        [players, delta],
        encodeTimeoutChangePayload({ ...shared, players, deltaMinutes: delta }),
      ] as const,
    () =>
      [
        "min_players",
        [players, delta],
        encodeMinPlayersChangePayload({ ...shared, players, deltaPlayers: delta }),
      ] as const,
    () =>
      [
        "private",
        [players, isPrivate],
        encodeVisibilityPayload({ ...shared, players, isPrivate }),
      ] as const,
    () =>
      [
        "confirm",
        [players, timeoutSeconds, minPlayers, isPrivate],
        encodeGameConfirmPayload({ ...shared, players, timeoutSeconds, minPlayers, isPrivate }),
      ] as const,
  ])();
  return [step, gameType, creator, amount, values, data];
});

// The same patterns as in src/handlers/game-callbacks.ts, for the plain data of old buttons.
const PLAIN = [
  [/^amount_(coinflip|giveaway)_([0-9]+(?:\.[0-9]+)?)_(\d+)$/, "amount"],
  [/^players_(coinflip|giveaway)_([0-9]+(?:\.[0-9]+)?)_(\d+)_(\d+)$/, "players"],
  [/^custom_players_(coinflip|giveaway)_([0-9]+(?:\.[0-9]+)?)_(\d+)$/, "custom_players"],
  [/^(?:custom|type)_amount_(coinflip|giveaway)_(\d+)$/, "custom_amount"],
  [/^back_to_amounts_(coinflip|giveaway)_(\d+)$/, "back_to_amounts"],
  [/^cancel_game_setup_(\d+)$/, "cancel"],
] as const;

const decode = (data: string): unknown[] | null => {
  const amount = decodeAmountSelectionPayload(data);
  if (amount) return ["amount", amount.gameType, amount.creatorId, amount.amount, []];
  const custom = decodeCustomPlayersPayload(data);
  if (custom) return ["custom_players", custom.gameType, custom.creatorId, custom.amount, []];
  const players = decodePlayersSelectionPayload(data);
  if (players)
    return ["players", players.gameType, players.creatorId, players.amount, [players.players]];
  const timeout = decodeTimeoutChangePayload(data);
  if (timeout) {
    const values = [timeout.players, timeout.deltaMinutes];
    return ["timeout", timeout.gameType, timeout.creatorId, timeout.amount, values];
  }
  const fewest = decodeMinPlayersChangePayload(data);
  if (fewest) {
    const values = [fewest.players, fewest.deltaPlayers];
    return ["min_players", fewest.gameType, fewest.creatorId, fewest.amount, values];
  }
  const visibility = decodeVisibilityPayload(data);
  if (visibility) {
    const values = [visibility.players, visibility.isPrivate];
    return ["private", visibility.gameType, visibility.creatorId, visibility.amount, values];
  }
  const confirm = decodeGameConfirmPayload(data);
  if (confirm) {
    const { players: most, timeoutSeconds, minPlayers, isPrivate } = confirm;
    const values = [most, timeoutSeconds, minPlayers, isPrivate];
    return ["confirm", confirm.gameType, confirm.creatorId, confirm.amount, values];
  }
  for (const [pattern, step] of PLAIN) {
    const match = pattern.exec(data);
    if (!match) continue;
    if (step === "cancel") return [step, null, match[1], null, []];
    if (step === "players")
      return [step, match[1], match[4], match[2], [Number.parseInt(match[3]!, 10)]];
    if (step === "custom_amount" || step === "back_to_amounts")
      return [step, match[1], match[2], null, []];
    return [step, match[1], match[3], match[2], []];
  }
  return null;
};

const plain = times(80, () => {
  const [gameType, creator] = [pick([...GAMES, "poker"]), creatorId()];
  return pick([
    `amount_${gameType}_${amountText()}_${creator}`,
    `players_${gameType}_${amountText()}_${int(200)}_${creator}`,
    `custom_players_${gameType}_${amountText()}_${creator}`,
    `custom_amount_${gameType}_${creator}`,
    `type_amount_${gameType}_${creator}`,
    `back_to_amounts_${gameType}_${creator}`,
    `cancel_game_setup_${creator}`,
  ]);
});
const written = encoded.map((row) => row[5] as string | null).filter((data) => data !== null);
/** Changes one place of the data, as someone who forges a button would. */
const forge = (data: string) => {
  const at = int(data.length + 1);
  const added = pick([
    "",
    "",
    "|",
    ":",
    "-",
    "+",
    ".",
    "_",
    "0",
    "z",
    "Z",
    " ",
    "é",
    "n",
    "s",
    "1",
  ]);
  return data.slice(0, at) + added + data.slice(at + int(3));
};
const forged = [...times(450, () => forge(pick(written))), ...times(250, () => forge(pick(plain)))];
const decoded = [...written, ...plain, ...forged].map((data) => [data, decode(data)]);

// Keyboards. grammY keeps empty rows, which Telegram ignores.
const rows = (keyboard: InlineKeyboard) =>
  keyboard.inline_keyboard
    .filter((row) => row.length > 0)
    .map((row) =>
      row.map((button) => [button.text, "callback_data" in button ? button.callback_data : ""]),
    );

const playerKeyboards = times(12, () => {
  const [gameType, creator] = [pick(GAMES), creatorId()];
  const amount = pick([String(int(1000)), `${int(100)}.${1 + int(99)}`, "9".repeat(90)]);
  return [
    gameType,
    creator,
    amount,
    rows(createPlayerSelectionKeyboard(gameType, amount, creator)),
  ];
});

const confirmKeyboards = times(120, () => {
  const [gameType, creator] = [pick(GAMES), String(1 + int(2 ** 36))];
  const amount = pick([String(int(1000)), `${int(100)}.${1 + int(99)}`]);
  const players = pick([1, 2, 3, 5, 10, 25, 100, int(100)]);
  const timeoutSeconds = pick([
    300 + int(86_101),
    300 + 60 * int(1436),
    3600 * (1 + int(24)),
    ...[300, 330, 390, 1500, 3600, 4500, 86_400],
  ]);
  const minPlayers = 1 + int(players);
  const isPrivate = next() < 0.5;
  const canHide = next() < 0.8;
  const keyboard = createGameConfirmKeyboard(
    gameType,
    amount,
    String(players),
    creator,
    { timeoutSeconds, minPlayers, isPrivate },
    { lockVisibilityToPublic: !canHide },
  );
  const options = [timeoutSeconds, minPlayers, isPrivate, canHide];
  return [gameType, creator, amount, players, options, rows(keyboard)];
});

const amountKeyboards = times(60, () => {
  const [gameType, creator] = [pick(GAMES), creatorId()];
  const decimals = 6 + int(4);
  const units = pick([int(1000), int(10 ** 9), 10 ** decimals, 20 * 10 ** decimals, 10 ** int(13)]);
  const minimum = Number(formatAmount(units, decimals));
  const price = pick([undefined, 0, 1, 10 ** (int(12) - 9), next() * 10 ** (int(12) - 8)]);
  const balance = pick([int(10 ** 12), int(units), units]);
  const ticker = pick(["TIMBA", "SOL"]);
  const keyboard = createAmountSelectionKeyboard(gameType, 0, creator, minimum, {
    decimals,
    tokenPriceUSD: price,
  });
  const text = getFeeWarningMessage(
    gameType,
    Number(formatAmount(balance, decimals)),
    minimum,
    ticker,
  );
  const input = [units, decimals, price ?? null, balance, ticker];
  // Without decimals, a small number would be written with an exponent.
  return minimum > 0 && minimum < 1e-6 ? null : [gameType, creator, input, text, rows(keyboard)];
}).filter((row) => row !== null);

const sections = { encoded, decoded, playerKeyboards, confirmKeyboards, amountKeyboards };
const lines = Object.entries(sections).map(
  ([name, list]) => `"${name}": [\n${list.map((row) => JSON.stringify(row)).join(",\n")}\n]`,
);
await Bun.write(join(import.meta.dir, "setup.json"), `{\n${lines.join(",\n")}\n}\n`);
