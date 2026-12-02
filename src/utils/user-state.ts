// Utilities for managing per-user state and pending transactions

import { INPUT_TIMEOUT_MS } from "./constants";

const USER_STATE_TIMEOUT = INPUT_TIMEOUT_MS; // Keep aligned with user prompt timeout

type GenericState = { timestamp: number } & Record<string, any>;

const pruneExpiredEntries = (map: Map<string, GenericState>, now: number): void => {
  for (const [id, state] of map.entries()) {
    if (now - state.timestamp > USER_STATE_TIMEOUT) {
      map.delete(id);
    }
  }
};

const userStates = new Map<string, GenericState>();
const pendingTransactions = new Map<string, GenericState>();

const buildNamespacedKey = (namespace: string, key: string): string => `${namespace}:${key}`;

const stripTimestamp = <T>(state: GenericState): T => {
  const rest = { ...state };
  Reflect.deleteProperty(rest, "timestamp");
  return rest as T;
};

const getNamespacedState = <T>(namespace: string, key: string, clear = false): T | undefined => {
  const raw = getUserState<GenericState>(buildNamespacedKey(namespace, key), clear);
  return raw === undefined ? undefined : stripTimestamp<T>(raw);
};

const setNamespacedState = <T>(namespace: string, key: string, state: T): void => {
  setUserState(buildNamespacedKey(namespace, key), state as GenericState);
};

const clearNamespacedState = (namespace: string, key: string): void => {
  getUserState(buildNamespacedKey(namespace, key), true);
};

const clearNamespace = (namespace: string): void => {
  const prefix = `${namespace}:`;
  for (const key of userStates.keys()) {
    if (key.startsWith(prefix)) {
      userStates.delete(key);
    }
  }
};

const storeTimedEntry = (
  entries: Map<string, GenericState>,
  key: string,
  fields: Record<string, unknown>,
): void => {
  const now = Date.now();
  pruneExpiredEntries(entries, now);
  entries.set(key, { ...fields, timestamp: now });
};

const readTimedEntry = <T>(
  entries: Map<string, GenericState>,
  key: string,
  consume: boolean,
): (T & { timestamp: number }) | undefined => {
  const entry = entries.get(key) as (T & { timestamp: number }) | undefined;
  if (!entry) return undefined;

  const expired = Date.now() - entry.timestamp > USER_STATE_TIMEOUT;
  if (expired || consume) entries.delete(key);
  return expired ? undefined : entry;
};

export function setUserState(userId: string, state: Record<string, any>): void {
  storeTimedEntry(userStates, userId, state);
}

export function getUserState<T = any>(
  userId: string,
  clear = false,
): (T & { timestamp: number }) | undefined {
  return readTimedEntry<T>(userStates, userId, clear);
}

export function storePendingTransaction(txId: string, transaction: Record<string, any>): void {
  storeTimedEntry(pendingTransactions, txId, transaction);
}

export function getPendingTransaction<T = any>(
  txId: string,
  remove = true,
): (T & { timestamp: number }) | undefined {
  return readTimedEntry<T>(pendingTransactions, txId, remove);
}

export type GameSetupSessionState = {
  waitingFor: string;
  gameType: string;
  userBalance: number;
  messageId?: number;
  chatId?: number;
  amount?: string;
  players?: number;
  creatorId?: string;
  tokenMint?: string;
  tokenTicker?: string;
  tokenDecimals?: number;
  contractMinimum?: number;
  maxPlayersLimit?: number;
  tokenPriceUSD?: number;
  timeoutSeconds?: number;
  minPlayers?: number;
  isPrivate?: boolean;
};

const GAME_SETUP_NAMESPACE = "game_setup";

const DEFAULT_GAME_SETUP_SESSION: Pick<
  GameSetupSessionState,
  "waitingFor" | "gameType" | "userBalance"
> = {
  waitingFor: "setup",
  gameType: "",
  userBalance: 0,
};

export const upsertGameSetupSession = (
  key: string,
  updates: Partial<GameSetupSessionState>,
): GameSetupSessionState => {
  const existing = getNamespacedState<GameSetupSessionState>(GAME_SETUP_NAMESPACE, key);

  const next: GameSetupSessionState = {
    ...DEFAULT_GAME_SETUP_SESSION,
    ...existing,
    ...updates,
  };

  setNamespacedState(GAME_SETUP_NAMESPACE, key, next);
  return next;
};

export const getGameSetupSession = (key: string): GameSetupSessionState | undefined =>
  getNamespacedState<GameSetupSessionState>(GAME_SETUP_NAMESPACE, key);

export const clearGameSetupSession = (key: string): void => {
  clearNamespacedState(GAME_SETUP_NAMESPACE, key);
};

export const clearAllGameSetupSessions = (): void => {
  clearNamespace(GAME_SETUP_NAMESPACE);
};

export type InputSessionState = {
  type: string;
  messageId?: number;
  chatId?: number;
  initiatorId?: string;
  processing?: boolean;
  processingBy?: string;
  [key: string]: unknown;
};

const INPUT_SESSION_NAMESPACE = "input_session";

export const setInputSession = (key: string, session: InputSessionState): InputSessionState => {
  const sanitized: InputSessionState = {
    ...session,
  };

  // Never persist transient processing flags when storing sessions
  delete (sanitized as any).processing;
  delete (sanitized as any).processingBy;

  setNamespacedState(INPUT_SESSION_NAMESPACE, key, sanitized);
  return session;
};

export const getInputSession = (key: string): InputSessionState | undefined =>
  getNamespacedState<InputSessionState>(INPUT_SESSION_NAMESPACE, key);

export const findInputSession = (
  predicate: (key: string, session: InputSessionState) => boolean,
): { key: string; session: InputSessionState } | undefined => {
  pruneExpiredEntries(userStates, Date.now());
  const prefix = `${INPUT_SESSION_NAMESPACE}:`;
  let latest: { key: string; session: InputSessionState; timestamp: number } | undefined;

  for (const [namespacedKey, value] of userStates.entries()) {
    if (!namespacedKey.startsWith(prefix)) {
      continue;
    }
    const session = stripTimestamp<InputSessionState>(value);
    const key = namespacedKey.slice(prefix.length);
    if (predicate(key, session) && (!latest || value.timestamp >= latest.timestamp)) {
      latest = { key, session, timestamp: value.timestamp };
    }
  }
  return latest ? { key: latest.key, session: latest.session } : undefined;
};

export type InputSessionLock = { key: string; lockerId: string };

export const ownsInputSession = ({ key, lockerId }: InputSessionLock): boolean =>
  getInputSession(key)?.processingBy === lockerId;

export const clearInputSession = (key: string, lockerId?: string): void => {
  // An async handler may finish after another prompt has replaced this key.
  if (lockerId !== undefined && !ownsInputSession({ key, lockerId })) return;
  clearNamespacedState(INPUT_SESSION_NAMESPACE, key);
};

export const clearAllInputSessions = (): void => {
  clearNamespace(INPUT_SESSION_NAMESPACE);
};

const getInputSessionNamespacedKey = (key: string): string =>
  buildNamespacedKey(INPUT_SESSION_NAMESPACE, key);

export const markInputSessionProcessing = (key: string, lockerId: string): boolean => {
  const namespacedKey = getInputSessionNamespacedKey(key);
  const existing = getUserState<InputSessionState>(namespacedKey);
  if (!existing || existing.processing === true) return false;

  userStates.set(namespacedKey, {
    ...existing,
    processing: true,
    processingBy: lockerId,
  });

  return true;
};

/**
 * Marks a prompt that refused a reply: from now on only a direct reply may fill it.
 * The prompt keeps its expiry time.
 */
export const markInputSessionReplyOnly = (key: string): void => {
  const namespacedKey = getInputSessionNamespacedKey(key);
  const existing = userStates.get(namespacedKey);
  if (!existing) return;
  userStates.set(namespacedKey, { ...existing, replyOnly: true });
};

/** True when a prompt accepts only a direct reply. See `markInputSessionReplyOnly`. */
export const isInputSessionReplyOnly = (session: InputSessionState): boolean =>
  session["replyOnly"] === true;

export const clearInputSessionProcessing = (key: string, lockerId: string): void => {
  const namespacedKey = getInputSessionNamespacedKey(key);
  const existing = getUserState<InputSessionState>(namespacedKey);
  if (!existing || existing.processingBy !== lockerId) return;

  const sanitized = { ...existing };
  Reflect.deleteProperty(sanitized, "processing");
  Reflect.deleteProperty(sanitized, "processingBy");
  userStates.set(namespacedKey, sanitized);
};

const listNamespaceEntries = <T>(namespace: string): Array<[string, T]> => {
  pruneExpiredEntries(userStates, Date.now());
  const prefix = `${namespace}:`;
  const results: Array<[string, T]> = [];

  for (const [key, value] of userStates.entries()) {
    if (!key.startsWith(prefix)) {
      continue;
    }

    results.push([key.slice(prefix.length), stripTimestamp<T>(value)]);
  }

  return results;
};

export const clearInputSessionsWhere = (
  predicate: (key: string, session: InputSessionState) => boolean,
): void => {
  for (const [key, session] of listNamespaceEntries<InputSessionState>(INPUT_SESSION_NAMESPACE)) {
    if (predicate(key, session)) clearInputSession(key);
  }
};

export const __test_listGameSetupSessions = () =>
  listNamespaceEntries<GameSetupSessionState>(GAME_SETUP_NAMESPACE);

export const __test_listInputSessions = () =>
  listNamespaceEntries<InputSessionState>(INPUT_SESSION_NAMESPACE);

// Test-only helpers
export const __test_getRawUserState = (id: string) => userStates.get(id);
export const __test_clearUserState = (id: string) => userStates.delete(id);
export const __test_getRawPending = (id: string) => pendingTransactions.get(id);
