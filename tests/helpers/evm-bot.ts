import { spyOn } from "bun:test";
import { Bot, type Context } from "grammy";
import type { Update } from "grammy/types";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { registerEvmBot } from "../../src/evm/bot";

/** An EVM bot harness: a grammY bot with a recorded API, a temporary config and RPC doubles. */
export const address = `0x${"11".repeat(20)}` as Address;
export const tokenAddress = `0x${"22".repeat(20)}` as Address;
export const usdcAddress = `0x${"33".repeat(20)}` as Address;
export const recipient = `0x${"44".repeat(20)}` as Address;
export const gameId = `0x${"55".repeat(32)}` as Hex;
export const token = { address: tokenAddress, symbol: "TEST", decimals: 18, minimumAmount: "1" };
export const usdc = { address: usdcAddress, symbol: "USDC", decimals: 6, minimumAmount: "1000" };
export const metadataValue = {
  chainId: 31337,
  address,
  version: "0.1.0" as const,
  confirmations: 2,
  tokens: [token, usdc],
};

export type Call = { method: string; payload: any };
export type SolanaToken = { address: string; symbol: string };
export type EvmHarness = Awaited<ReturnType<typeof createEvmHarness>>;

export const chats = {
  private: { id: 1, type: "private", first_name: "T" },
  group: { id: -100, type: "supergroup", title: "G" },
} as const;

/** Writes an Anvil config, an oracle token file and a database path in a new temporary folder. */
export const writeEvmConfig = (configAddress: string = address) => {
  const folder = mkdtempSync(join(tmpdir(), "evm-bot-"));
  const config = join(folder, "config.json");
  const database = join(folder, "db.sqlite");
  writeFileSync(join(folder, "token"), "test-token", { mode: 0o600 });
  writeFileSync(
    config,
    JSON.stringify({
      chainId: 31337,
      address: configAddress,
      version: "0.1.0",
      name: "Anvil",
      rpcUrls: ["http://127.0.0.1:1"],
      oracleUrl: "http://127.0.0.1:1",
      oracleTokenFile: join(folder, "token"),
      database,
      webUrl: "http://localhost/",
      confirmations: 2,
    }),
  );
  return { folder, config, database };
};

export const createEvmHarness = async (
  options: {
    /** Finds a Solana token. Null registers the bot without a Solana resolver. */
    resolveSolana?: ((value: string | undefined) => SolanaToken | null) | null;
    /** False registers the bot without a Solana command dispatcher. */
    dispatchSolana?: boolean;
    defaults?: Parameters<typeof registerEvmBot>[2];
    /** The deployment address the config file names. */
    configAddress?: string;
    /** Runs before registration with the database path, to prepare an existing database. */
    prepare?: (database: string) => void;
    /** Registers middleware before the EVM handlers, as src/bot.ts does. */
    before?: (bot: Bot<Context>) => void;
  } = {},
) => {
  const { folder, config, database } = writeEvmConfig(options.configAddress);
  options.prepare?.(database);
  const bot = new Bot<Context>("123:test", {
    botInfo: {
      id: 123,
      is_bot: true,
      first_name: "Test",
      username: "TestBot",
      can_join_groups: true,
      can_read_all_group_messages: true,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
      has_topics_enabled: false,
      allows_users_to_create_topics: false,
      can_manage_bots: false,
      supports_join_request_queries: false,
    },
  });
  const calls: Call[] = [];
  let messageId = 100;
  let memberStatus = "member";
  let apiFailure: Error | undefined;
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    if (apiFailure && (method === "editMessageText" || method === "sendMessage")) {
      throw apiFailure;
    }
    if (method === "getChatMember") {
      return { ok: true, result: { status: memberStatus, user: { id: 1 } } } as never;
    }
    return {
      ok: true,
      result: method.startsWith("send")
        ? { message_id: ++messageId, date: 1, chat: chats.private }
        : true,
    } as never;
  });
  const solanaDispatched: string[] = [];
  const solanaLookups: (string | undefined)[] = [];
  // Keep the background refresh timer out of the tests; they call refresh() directly.
  let intervalCallback: (() => void) | undefined;
  const timer = {
    unrefs: 0,
    unref() {
      timer.unrefs += 1;
    },
  };
  const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void) => {
    intervalCallback = fn;
    return timer;
  }) as unknown as typeof setInterval);
  const resolveSolana = options.resolveSolana;
  let runtime: ReturnType<typeof registerEvmBot>;
  try {
    options.before?.(bot);
    runtime = registerEvmBot(
      bot,
      config,
      options.defaults,
      resolveSolana === null
        ? undefined
        : async (value) => {
            solanaLookups.push(value);
            return resolveSolana?.(value) ?? null;
          },
      options.dispatchSolana === false
        ? undefined
        : async (ctx) => {
            solanaDispatched.push(ctx.message?.text ?? "");
          },
    );
  } catch (error) {
    // registerEvmBot closes its database when it fails, so only the files remain.
    rmSync(folder, { recursive: true, force: true });
    throw error;
  } finally {
    intervalSpy.mockRestore();
  }
  const fallthrough: string[] = [];
  bot.on("message", (ctx) => {
    fallthrough.push(ctx.message.text ?? "");
  });
  const metadata = spyOn(runtime.service, "metadata").mockResolvedValue(metadataValue as never);
  const balances = new Map<string, bigint>();
  const nativeBalances = new Map<string, bigint>();
  const client = runtime.service.client;
  const readContract = spyOn(client, "readContract").mockImplementation((async (args: {
    functionName: string;
    args?: readonly unknown[];
  }) => {
    if (args.functionName === "balanceOf")
      return balances.get(String(args.args?.[0])) ?? 10n ** 30n;
    if (args.functionName === "config") return [0n, 600n];
    throw new Error(`unexpected read ${args.functionName}`);
  }) as never);
  const getBalance = spyOn(client, "getBalance").mockImplementation(
    (async (args: { address?: string }) =>
      nativeBalances.get(String(args.address)) ?? 10n ** 18n) as never,
  );
  const getBlock = spyOn(client, "getBlock").mockResolvedValue({ timestamp: 1_000n } as never);

  let id = 0;
  const text = async (
    value: string,
    options: {
      chat?: keyof typeof chats;
      from?: number;
      updateId?: number;
      replyTo?: Record<string, unknown>;
      externalReply?: Record<string, unknown>;
    } = {},
  ) => {
    const updateId = options.updateId ?? ++id;
    await bot.handleUpdate({
      update_id: updateId,
      message: {
        message_id: updateId,
        date: Math.floor(Date.now() / 1000),
        chat: chats[options.chat ?? "private"],
        from: { id: options.from ?? 1, is_bot: false, first_name: "T" },
        text: value,
        ...(options.replyTo ? { reply_to_message: options.replyTo } : {}),
        ...(options.externalReply ? { external_reply: options.externalReply } : {}),
        entities: value.startsWith("/")
          ? [{ type: "bot_command", offset: 0, length: value.split(" ")[0]!.length }]
          : undefined,
      },
    } as Update);
    return updateId;
  };
  /** Presses a button. A null message is a button on an inline message, without a chat. */
  const click = async (
    data: string,
    options: { chat?: keyof typeof chats; from?: number; message?: number | null } = {},
  ) => {
    await bot.handleUpdate({
      update_id: ++id,
      callback_query: {
        id: String(id),
        chat_instance: "test",
        from: { id: options.from ?? 1, is_bot: false, first_name: "T" },
        data,
        ...(options.message === null
          ? { inline_message_id: "inline" }
          : {
              message: {
                message_id: options.message ?? messageId,
                date: 1,
                chat: chats[options.chat ?? "private"],
                text: "menu",
              },
            }),
      },
    } as Update);
  };
  const replies = () =>
    calls.filter((c) => c.method === "sendMessage").map((c) => c.payload.text as string);
  const answers = () =>
    calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => c.payload.text as string | undefined);
  return {
    bot,
    runtime,
    store: runtime.service.store,
    database,
    calls,
    replies,
    answers,
    text,
    click,
    metadata,
    readContract,
    getBalance,
    getBlock,
    balances,
    nativeBalances,
    timer,
    solanaDispatched,
    solanaLookups,
    fallthrough,
    tickInterval: () => intervalCallback?.(),
    setMemberStatus: (status: string) => {
      memberStatus = status;
    },
    failApi: (error?: Error) => {
      apiFailure = error;
    },
    cleanup: () => {
      runtime.stop();
      runtime.service.store.close();
      rmSync(folder, { recursive: true, force: true });
    },
  };
};
