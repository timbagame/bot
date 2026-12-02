import { mock } from "bun:test";
import type { Bot, Context, MiddlewareFn, NextFunction } from "grammy";
import {
  createGameCallbacksModule,
  type GameCallbacksModuleDeps,
} from "../../src/handlers/game-callbacks";
import { GAME_SETUP_COPY, createGameSetupModule } from "../../src/handlers/game-setup";
import {
  getTelegramId,
  getTelegramIdString,
  safeAnswerCallbackQuery,
} from "../../src/utils/context-helpers";
import { createAmountSelectionKeyboard, getSuggestedStakeAmounts } from "../../src/utils/keyboards";
import {
  clearGameSetupSession,
  getGameSetupSession,
  upsertGameSetupSession,
  type GameSetupSessionState,
} from "../../src/utils/user-state";
import type { ChatGameSettings } from "../../src/types";
import type { GameDatabase } from "../../src/utils/game-database";
import type { GameManager } from "../../src/utils/game";
import type { TimbaProgram } from "../../src/utils/timba-program";
import type { WalletManager } from "../../src/utils/wallet";
import { fake } from "./fakes";

export const HARNESS_CHAT = -100;
export const HARNESS_MESSAGE = 5;
export const HARNESS_CREATOR = "7";
export const HARNESS_SENT = 99;

type Handler = (ctx: Context, next?: NextFunction) => Promise<void> | void;

export type HarnessOptions = {
  tokenBalance?: (telegramId: bigint, mint: string) => Promise<number>;
  policyMinimum?: number;
  price?: () => Promise<number | null>;
  oracleMaxPlayers?: number;
  chatSettings?: ChatGameSettings | null;
  /** Extra or replaced members of the game manager fake. */
  manager?: Record<string, unknown>;
  db?: Record<string, unknown>;
  program?: Record<string, unknown>;
  wallet?: Record<string, unknown>;
  deps?: Partial<GameCallbacksModuleDeps>;
};

export type InvokeOptions = {
  from?: Record<string, unknown> | null;
  chat?: Record<string, unknown> | null;
  /** The callback message; null leaves it out, as for an inline message. */
  message?: Record<string, unknown> | null;
  /** Makes ctx.editMessageText fail with this error. */
  editError?: Error;
  onAnswer?: () => void;
  api?: Record<string, unknown>;
  reply?: (text: string, options?: unknown) => Promise<unknown>;
};

export type TextOptions = {
  from?: Record<string, unknown> | null;
  chat?: Record<string, unknown> | null;
  replyTo?: number | null;
  api?: Record<string, unknown>;
  reply?: (text: string, options?: unknown) => Promise<unknown>;
};

/**
 * The game callbacks module with the real setup module, a fake bot that keeps every
 * registration, and mock wallet, manager, database and program fakes.
 */
export function makeGameCallbacksHarness(options: HarnessOptions = {}) {
  const registered: Array<{
    pattern: RegExp | string;
    handle: Handler;
    wrap?: { action?: string; errorAck?: string };
  }> = [];
  const onHandlers: Array<{
    event: string;
    handle: Handler;
    wrap?: { action?: string; errorAck?: string };
  }> = [];
  const creatorOptions: Array<{
    name: string;
    resolveCreatorId: (ctx: Context) => string | undefined;
    failureText?: string;
  }> = [];
  const wrapOptions = new Map<Handler, { action?: string; errorAck?: string } | undefined>();
  const bot = fake<Bot>({
    on: (event: string, handle: Handler) => {
      onHandlers.push({ event, handle, wrap: wrapOptions.get(handle) });
    },
    callbackQuery: (pattern: RegExp | string, handle: Handler) => {
      registered.push({ pattern, handle, wrap: wrapOptions.get(handle) });
    },
  });
  const wallet = fake<WalletManager>({
    getTokenBalance: mock(options.tokenBalance ?? (async () => 3_000_000)),
    getKeyPair: mock(async () => ({ publicKey: { toBase58: () => "PLAYER" } })),
    ...options.wallet,
  });
  const policyMinimum = options.policyMinimum ?? 1;
  const getTokenPolicyMinimumAmount = mock(async (_mint?: string, _decimals?: number) => ({
    formatted: policyMinimum,
    raw: policyMinimum * 1_000_000,
    decimals: 6,
  }));
  const getDefaultTokenMetadata = mock(async () => ({ decimals: 6 }));
  const fetchTokenPriceUSD = mock(async (_input: { tokenMint: string }): Promise<number | null> =>
    options.price ? options.price() : null,
  );
  const manager = {
    hasGameCreationRequest: mock((_id: bigint, _chat?: number, _message?: number) => false),
    createGame: mock(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({
      success: true,
      gameAddress: "GAME",
    })),
    createGameMessage: mock(async (..._args: unknown[]) => 1),
    clearPendingGameCreation: mock((_address: string) => {}),
    recoverPendingGameCreationByAddress: mock(async (..._args: unknown[]) => {}),
    updateGameMessageFromData: mock(async (..._args: unknown[]) => {}),
    joinGame: mock(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({
      success: true,
      ticketsCount: 1,
      maxTickets: 2,
      gameAccount: { ticketsCount: 1, maxTickets: 2 },
    })),
    getActiveGameMessages: mock(
      (_address: string): Map<number, number> | undefined => new Map([[HARNESS_CHAT, 1]]),
    ),
    getGameCreatorUsername: mock(async (..._args: unknown[]) => "@creator"),
    primeUsernameCache: mock((..._args: unknown[]) => {}),
    ensureGameDataFromChain: mock(async (_address: string): Promise<unknown> => null),
    ...options.manager,
  };
  const db = {
    getGame: mock((_address: string): unknown => null),
    savePlayerMapping: mock((..._args: unknown[]) => {}),
    getGameChallenge: mock((_address: string): unknown => []),
    ...options.db,
  };
  const program = {
    account: {
      game: { fetch: mock(async (_pda: unknown): Promise<unknown> => ({})) },
    },
    ...options.program,
  };
  const getChatGameSettings = mock(
    (_chatId: number): ChatGameSettings | null => options.chatSettings ?? null,
  );
  const setup = createGameSetupModule({
    wallet,
    getTokenManager: () => undefined,
    getDefaultTokenMetadata,
    getTokenPolicyMinimumAmount,
    fetchTokenPriceUSD,
    createAmountSelectionKeyboard,
    getSuggestedStakeAmounts,
    getGameSetupSession,
    upsertGameSetupSession,
    clearGameSetupSession,
    safeAnswerCallbackQuery,
    getTelegramId,
    getTelegramIdString,
  });
  const pendingGameCreations = new Set<string>();
  const module = createGameCallbacksModule({
    bot,
    wallet,
    getGameManager: () => fake<GameManager>(manager),
    gameDb: fake<GameDatabase>(db),
    wrapCallbackHandler: (handler, wrap) => {
      const wrapped = async (ctx: Parameters<typeof handler>[0], next: NextFunction) => {
        await handler(ctx, next);
      };
      wrapOptions.set(wrapped as Handler, wrap);
      return wrapped;
    },
    withCreatorContext: (opts, handler) => {
      creatorOptions.push(opts);
      return setup.withCreatorContext(opts, handler);
    },
    withCreatorSessionContext: (opts, handler) => {
      creatorOptions.push(opts);
      return setup.withCreatorSessionContext(opts, handler);
    },
    pendingGameCreations,
    getOracleMaxPlayers: () => options.oracleMaxPlayers ?? 20,
    getDefaultTokenMetadata,
    getTokenPolicyMinimumAmount,
    fetchTokenPriceUSD,
    getProgram: () => fake<TimbaProgram>(program),
    validateGameTokenData: () => ({ isValid: true }),
    gameSetupCopy: GAME_SETUP_COPY,
    getChatGameSettings,
    ...options.deps,
  });
  module.registerHandlers();

  const find = (data: string) => {
    for (const entry of registered) {
      const match =
        typeof entry.pattern === "string"
          ? entry.pattern === data
            ? [data]
            : null
          : data.match(entry.pattern);
      if (match) return { entry, match };
    }
    return null;
  };

  const callbackCtx = (data: string, match: unknown, extra: InvokeOptions = {}) => {
    const answerCallbackQuery = mock(async (_text?: unknown, _other?: unknown) => {
      extra.onAnswer?.();
      return true;
    });
    const reply = mock(
      extra.reply ??
        (async (_text: string, _options?: unknown): Promise<unknown> => ({
          message_id: HARNESS_SENT,
          chat: { id: HARNESS_CHAT },
        })),
    );
    const editMessageText = mock(async (_text: string, _options?: unknown) => {
      if (extra.editError) throw extra.editError;
      return true;
    });
    const api = {
      editMessageText: mock(async (..._args: unknown[]): Promise<unknown> => true),
      editMessageReplyMarkup: mock(async (..._args: unknown[]): Promise<unknown> => true),
      deleteMessage: mock(async (..._args: unknown[]): Promise<unknown> => true),
      ...extra.api,
    };
    const chat =
      extra.chat === null ? undefined : (extra.chat ?? { id: HARNESS_CHAT, type: "supergroup" });
    const message =
      extra.message === null
        ? undefined
        : { message_id: HARNESS_MESSAGE, chat: { id: HARNESS_CHAT }, ...extra.message };
    const ctx = fake<Context>({
      from: extra.from === null ? undefined : (extra.from ?? { id: Number(HARNESS_CREATOR) }),
      chat,
      match,
      callbackQuery: { id: "cb", data, ...(message ? { message } : {}) },
      answerCallbackQuery,
      reply,
      editMessageText,
      api,
    });
    const next = mock(async () => {});
    return { ctx, answerCallbackQuery, reply, editMessageText, api, next };
  };

  /** Runs the registered handler whose pattern matches `data`. */
  const invoke = async (data: string, extra: InvokeOptions = {}) => {
    const found = find(data);
    if (!found) throw new Error(`No callback handler accepts ${data}`);
    const call = callbackCtx(data, found.match, extra);
    await found.entry.handle(call.ctx, call.next);
    return call;
  };

  /** Runs the generic game card handler (join and refresh buttons). */
  const generic = async (data: string, extra: InvokeOptions = {}) => {
    const call = callbackCtx(data, undefined, extra);
    await module.__test_handleGenericGameCallback(call.ctx, call.next);
    return call;
  };

  const middleware: MiddlewareFn<Context> = module.createTextInputMiddleware();
  const text = async (body: string | undefined, extra: TextOptions = {}) => {
    const reply = mock(
      extra.reply ??
        (async (_text: string, _options?: unknown): Promise<unknown> => ({
          message_id: HARNESS_SENT,
          chat: { id: HARNESS_CHAT },
        })),
    );
    const api = {
      editMessageText: mock(async (..._args: unknown[]): Promise<unknown> => true),
      ...extra.api,
    };
    const replyTo = extra.replyTo === undefined ? HARNESS_MESSAGE : extra.replyTo;
    const ctx = fake<Context>({
      from: extra.from === null ? undefined : (extra.from ?? { id: Number(HARNESS_CREATOR) }),
      chat:
        extra.chat === null ? undefined : (extra.chat ?? { id: HARNESS_CHAT, type: "supergroup" }),
      message: {
        message_id: 50,
        ...(body === undefined ? {} : { text: body }),
        ...(replyTo === null ? {} : { reply_to_message: { message_id: replyTo } }),
      },
      reply,
      api,
    });
    const next = mock(async () => {});
    await middleware(ctx, next);
    return { ctx, reply, api, next };
  };

  return {
    module,
    registered,
    onHandlers,
    creatorOptions,
    find,
    invoke,
    generic,
    text,
    manager,
    db,
    program,
    wallet,
    pendingGameCreations,
    getTokenPolicyMinimumAmount,
    getDefaultTokenMetadata,
    fetchTokenPriceUSD,
    getChatGameSettings,
  };
}

/** A setup session for the harness creator on the harness callback message. */
export function seedHarnessSession(overrides: Partial<GameSetupSessionState> = {}, key?: string) {
  upsertGameSetupSession(key ?? `${HARNESS_CHAT}_${HARNESS_MESSAGE}`, {
    waitingFor: "setup",
    userBalance: 10,
    creatorId: HARNESS_CREATOR,
    gameType: "coinflip",
    amount: "2",
    chatId: HARNESS_CHAT,
    messageId: HARNESS_MESSAGE,
    tokenMint: "mint-fixture",
    tokenTicker: "TKN",
    tokenDecimals: 6,
    contractMinimum: 1,
    ...overrides,
  });
}
