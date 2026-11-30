import type { GameType } from "../types";
import { formatAmount } from "./format-amount";
import { MAX_MINT_DECIMALS } from "./token-decimals";

export const CALLBACK_DATA_LIMIT = 64;

const CALLBACK_SEPARATOR = "|";
const AMOUNT_SEPARATOR = ":";
const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

const CALLBACK_PREFIX = {
  confirmGame: "cg",
  timeoutChange: "ct",
  visibility: "cv",
  minPlayersChange: "cm",
  amountSelection: "ga",
  playersSelection: "gp",
  customPlayers: "gcp",
} as const;

type CallbackPrefix = (typeof CALLBACK_PREFIX)[keyof typeof CALLBACK_PREFIX];

const toGameTypeCode = (gameType: GameType): "c" | "g" => {
  return gameType === "coinflip" ? "c" : "g";
};

const fromGameTypeCode = (code: string | undefined): GameType | null => {
  if (code === "c") return "coinflip";
  if (code === "g") return "giveaway";
  return null;
};

const decodeBase36ToBigInt = (value: string): bigint | null => {
  if (value.length === 0) return null;
  let result = 0n;

  for (const char of value.toLowerCase()) {
    const idx = ALPHABET.indexOf(char);
    if (idx === -1) return null;
    result = result * 36n + BigInt(idx);
  }

  return result;
};

const encodeUnsigned = (value: number): string | null => {
  return value < 0 ? null : encodeSigned(value);
};

const encodeSigned = (value: number): string | null => {
  const rounded = Math.round(value);
  return Number.isSafeInteger(rounded) ? rounded.toString(36) : null;
};

const decodeUnsigned = (value: string | undefined): number | null => {
  const parsed = decodeSigned(value);
  // TypeScript needs the null check. Its false mutant is equivalent (null < 0 is false, so
  // null is returned on both paths) and stays a listed survivor.
  return parsed === null || parsed < 0 ? null : parsed;
};

const decodeSigned = (value: string | undefined): number | null => {
  if (!value || !/^-?[0-9a-z]+$/i.test(value)) return null;
  const parsed = Number.parseInt(value, 36);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

const normalizeAmount = (amount: string): { digits: bigint; scale: number } | null => {
  if (typeof amount !== "string") return null;
  const trimmed = amount.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const decimalPoint = trimmed.indexOf(".");
  if (decimalPoint === -1) return { digits: BigInt(trimmed), scale: 0 };
  const fraction = trimmed.slice(decimalPoint + 1).replace(/0+$/, "");
  if (fraction.length > MAX_MINT_DECIMALS) return null;
  return { digits: BigInt(trimmed.slice(0, decimalPoint) + fraction), scale: fraction.length };
};

const encodeAmount = (amount: string): string | null => {
  const normalized = normalizeAmount(amount);
  if (!normalized) return null;
  const scalePart = normalized.scale.toString(36);
  const digitsPart = normalized.digits.toString(36);
  return [scalePart, digitsPart].join(AMOUNT_SEPARATOR);
};

const decodeAmount = (encoded: string | undefined): string | null => {
  // Stryker disable next-line StringLiteral: parseCallbackParts checks the part count, so every part is defined.
  const raw = encoded ?? "";
  const separator = raw.indexOf(AMOUNT_SEPARATOR);
  if (separator < 1) return null;
  const scale = decodeUnsigned(raw.slice(0, separator));
  if (scale === null || scale > MAX_MINT_DECIMALS) return null;
  const digits = decodeBase36ToBigInt(raw.slice(separator + 1));
  if (digits === null) return null;

  return formatAmount(digits, scale);
};

const encodeCreatorId = (creatorId?: string): string | null => {
  if (!creatorId) return null;
  if (/^\d+$/.test(creatorId)) {
    const big = BigInt(creatorId);
    return `n${big.toString(36)}`;
  }
  const encoded = Buffer.from(creatorId, "utf8").toString("base64url");
  return `s${encoded}`;
};

const decodeCreatorId = (encoded: string | undefined): string | null => {
  // Stryker disable next-line OptionalChaining: parseCallbackParts checks the part count, so every part is defined.
  const mode = encoded?.charAt(0);
  // Stryker disable next-line OptionalChaining,StringLiteral: parseCallbackParts checks the part count, so every part is defined.
  const value = encoded?.slice(1) ?? "";

  if (mode === "n") {
    const decoded = decodeBase36ToBigInt(value);
    return decoded?.toString(10) ?? null;
  }

  if (mode === "s") {
    // base64url decoding never throws; invalid characters are skipped.
    return Buffer.from(value, "base64url").toString("utf8") || null;
  }

  return null;
};

const buildCallback = (parts: string[]): string | null => {
  const payload = parts.join(CALLBACK_SEPARATOR);
  return isCallbackSafeLength(payload) ? payload : null;
};

const parseCallbackParts = (
  data: string | undefined,
  expectedPrefix: CallbackPrefix,
  totalParts: number,
): string[] | null => {
  if (!data || !isCallbackSafeLength(data)) return null;
  const parts = data.split(CALLBACK_SEPARATOR);
  if (parts[0] !== expectedPrefix) return null;
  if (parts.length !== totalParts) return null;
  return parts;
};

export type EncodedGameConfirmPayload = {
  gameType: GameType;
  amount: string;
  players: number;
  timeoutSeconds: number;
  minPlayers: number;
  isPrivate: boolean;
  creatorId: string;
};

export const encodeGameConfirmPayload = (payload: EncodedGameConfirmPayload) => {
  const amountPart = encodeAmount(payload.amount);
  const creatorPart = encodeCreatorId(payload.creatorId);
  const playersPart = encodeUnsigned(payload.players);
  const timeoutPart = encodeUnsigned(payload.timeoutSeconds);
  const minPlayersPart = encodeUnsigned(payload.minPlayers);
  const visibilityPart = payload.isPrivate ? "1" : "0";

  if (!amountPart || !creatorPart || !playersPart || !timeoutPart || !minPlayersPart) {
    return null;
  }

  return buildCallback([
    CALLBACK_PREFIX.confirmGame,
    toGameTypeCode(payload.gameType),
    amountPart,
    playersPart,
    timeoutPart,
    minPlayersPart,
    visibilityPart,
    creatorPart,
  ]);
};

export const decodeGameConfirmPayload = (
  data: string | undefined,
): EncodedGameConfirmPayload | null => {
  const parts = parseCallbackParts(data, CALLBACK_PREFIX.confirmGame, 8);
  if (!parts) return null;
  const gameType = fromGameTypeCode(parts[1]);
  const amount = decodeAmount(parts[2]);
  const players = decodeUnsigned(parts[3]);
  const timeoutSeconds = decodeUnsigned(parts[4]);
  const minPlayers = decodeUnsigned(parts[5]);
  const visibility = parts[6];
  const creatorId = decodeCreatorId(parts[7]);

  if (
    !gameType ||
    amount === null ||
    players === null ||
    timeoutSeconds === null ||
    minPlayers === null ||
    (visibility !== "0" && visibility !== "1") ||
    !creatorId
  ) {
    return null;
  }

  return {
    gameType,
    amount,
    players,
    timeoutSeconds,
    minPlayers,
    isPrivate: visibility === "1",
    creatorId,
  };
};

export type EncodedTimeoutChangePayload = {
  gameType: GameType;
  amount: string;
  players: number;
  deltaMinutes: number;
  creatorId: string;
};

export const encodeTimeoutChangePayload = (payload: EncodedTimeoutChangePayload) => {
  const amountPart = encodeAmount(payload.amount);
  const creatorPart = encodeCreatorId(payload.creatorId);
  const playersPart = encodeUnsigned(payload.players);
  const deltaPart = encodeSigned(payload.deltaMinutes);

  if (!amountPart || !creatorPart || !playersPart || !deltaPart) {
    return null;
  }

  return buildCallback([
    CALLBACK_PREFIX.timeoutChange,
    toGameTypeCode(payload.gameType),
    amountPart,
    playersPart,
    deltaPart,
    creatorPart,
  ]);
};

export const decodeTimeoutChangePayload = (
  data: string | undefined,
): EncodedTimeoutChangePayload | null => {
  const parts = parseCallbackParts(data, CALLBACK_PREFIX.timeoutChange, 6);
  if (!parts) return null;
  const gameType = fromGameTypeCode(parts[1]);
  const amount = decodeAmount(parts[2]);
  const players = decodeUnsigned(parts[3]);
  const deltaMinutes = decodeSigned(parts[4]);
  const creatorId = decodeCreatorId(parts[5]);

  if (!gameType || amount === null || players === null || deltaMinutes === null || !creatorId) {
    return null;
  }

  return {
    gameType,
    amount,
    players,
    deltaMinutes,
    creatorId,
  };
};

export type EncodedVisibilityPayload = {
  gameType: GameType;
  amount: string;
  players: number;
  isPrivate: boolean;
  creatorId: string;
};

export const encodeVisibilityPayload = (payload: EncodedVisibilityPayload) => {
  const amountPart = encodeAmount(payload.amount);
  const creatorPart = encodeCreatorId(payload.creatorId);
  const playersPart = encodeUnsigned(payload.players);
  const visibilityPart = payload.isPrivate ? "1" : "0";

  if (!amountPart || !creatorPart || !playersPart) {
    return null;
  }

  return buildCallback([
    CALLBACK_PREFIX.visibility,
    toGameTypeCode(payload.gameType),
    amountPart,
    playersPart,
    visibilityPart,
    creatorPart,
  ]);
};

export const decodeVisibilityPayload = (
  data: string | undefined,
): EncodedVisibilityPayload | null => {
  const parts = parseCallbackParts(data, CALLBACK_PREFIX.visibility, 6);
  if (!parts) return null;
  const gameType = fromGameTypeCode(parts[1]);
  const amount = decodeAmount(parts[2]);
  const players = decodeUnsigned(parts[3]);
  const visibility = parts[4];
  const creatorId = decodeCreatorId(parts[5]);

  if (
    !gameType ||
    amount === null ||
    players === null ||
    (visibility !== "0" && visibility !== "1") ||
    !creatorId
  ) {
    return null;
  }

  return {
    gameType,
    amount,
    players,
    isPrivate: visibility === "1",
    creatorId,
  };
};

export type EncodedMinPlayersChangePayload = {
  gameType: GameType;
  amount: string;
  players: number;
  deltaPlayers: number;
  creatorId: string;
};

export const encodeMinPlayersChangePayload = (payload: EncodedMinPlayersChangePayload) => {
  const amountPart = encodeAmount(payload.amount);
  const creatorPart = encodeCreatorId(payload.creatorId);
  const playersPart = encodeUnsigned(payload.players);
  const deltaPart = encodeSigned(payload.deltaPlayers);

  if (!amountPart || !creatorPart || !playersPart || !deltaPart) {
    return null;
  }

  return buildCallback([
    CALLBACK_PREFIX.minPlayersChange,
    toGameTypeCode(payload.gameType),
    amountPart,
    playersPart,
    deltaPart,
    creatorPart,
  ]);
};

export const decodeMinPlayersChangePayload = (
  data: string | undefined,
): EncodedMinPlayersChangePayload | null => {
  const parts = parseCallbackParts(data, CALLBACK_PREFIX.minPlayersChange, 6);
  if (!parts) return null;
  const gameType = fromGameTypeCode(parts[1]);
  const amount = decodeAmount(parts[2]);
  const players = decodeUnsigned(parts[3]);
  const deltaPlayers = decodeSigned(parts[4]);
  const creatorId = decodeCreatorId(parts[5]);

  if (!gameType || amount === null || players === null || deltaPlayers === null || !creatorId) {
    return null;
  }

  return {
    gameType,
    amount,
    players,
    deltaPlayers,
    creatorId,
  };
};

export type EncodedAmountSelectionPayload = {
  gameType: GameType;
  amount: string;
  creatorId: string;
};

export const encodeAmountSelectionPayload = (payload: EncodedAmountSelectionPayload) => {
  const amountPart = encodeAmount(payload.amount);
  const creatorPart = encodeCreatorId(payload.creatorId);

  if (!amountPart || !creatorPart) {
    return null;
  }

  return buildCallback([
    CALLBACK_PREFIX.amountSelection,
    toGameTypeCode(payload.gameType),
    amountPart,
    creatorPart,
  ]);
};

export const decodeAmountSelectionPayload = (
  data: string | undefined,
): EncodedAmountSelectionPayload | null => {
  const parts = parseCallbackParts(data, CALLBACK_PREFIX.amountSelection, 4);
  if (!parts) return null;
  const gameType = fromGameTypeCode(parts[1]);
  const amount = decodeAmount(parts[2]);
  const creatorId = decodeCreatorId(parts[3]);

  if (!gameType || amount === null || !creatorId) {
    return null;
  }

  return {
    gameType,
    amount,
    creatorId,
  };
};

export type EncodedPlayersSelectionPayload = {
  gameType: GameType;
  amount: string;
  players: number;
  creatorId: string;
};

export const encodePlayersSelectionPayload = (payload: EncodedPlayersSelectionPayload) => {
  const amountPart = encodeAmount(payload.amount);
  const creatorPart = encodeCreatorId(payload.creatorId);
  const playersPart = encodeUnsigned(payload.players);

  if (!amountPart || !creatorPart || !playersPart) {
    return null;
  }

  return buildCallback([
    CALLBACK_PREFIX.playersSelection,
    toGameTypeCode(payload.gameType),
    amountPart,
    playersPart,
    creatorPart,
  ]);
};

export const decodePlayersSelectionPayload = (
  data: string | undefined,
): EncodedPlayersSelectionPayload | null => {
  const parts = parseCallbackParts(data, CALLBACK_PREFIX.playersSelection, 5);
  if (!parts) return null;
  const gameType = fromGameTypeCode(parts[1]);
  const amount = decodeAmount(parts[2]);
  const players = decodeUnsigned(parts[3]);
  const creatorId = decodeCreatorId(parts[4]);

  if (!gameType || amount === null || players === null || !creatorId) {
    return null;
  }

  return {
    gameType,
    amount,
    players,
    creatorId,
  };
};

export type EncodedCustomPlayersPayload = {
  gameType: GameType;
  amount: string;
  creatorId: string;
};

export const encodeCustomPlayersPayload = (payload: EncodedCustomPlayersPayload) => {
  const amountPart = encodeAmount(payload.amount);
  const creatorPart = encodeCreatorId(payload.creatorId);

  if (!amountPart || !creatorPart) {
    return null;
  }

  return buildCallback([
    CALLBACK_PREFIX.customPlayers,
    toGameTypeCode(payload.gameType),
    amountPart,
    creatorPart,
  ]);
};

export const decodeCustomPlayersPayload = (
  data: string | undefined,
): EncodedCustomPlayersPayload | null => {
  const parts = parseCallbackParts(data, CALLBACK_PREFIX.customPlayers, 4);
  if (!parts) return null;
  const gameType = fromGameTypeCode(parts[1]);
  const amount = decodeAmount(parts[2]);
  const creatorId = decodeCreatorId(parts[3]);

  if (!gameType || amount === null || !creatorId) {
    return null;
  }

  return {
    gameType,
    amount,
    creatorId,
  };
};

export const isCallbackSafeLength = (callback: string | undefined | null) => {
  return Boolean(callback && Buffer.byteLength(callback) <= CALLBACK_DATA_LIMIT);
};
