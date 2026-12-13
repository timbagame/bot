import { Bot } from "grammy";
import type { Update } from "grammy/types";
import { registerLightningDeposits } from "../../src/handlers/lightning";
import { FixedFloatClient } from "../../src/services/lightning/fixedfloat";
import { DepositStore } from "../../src/services/lightning/store";
import { clearAllInputSessions } from "../../src/utils/user-state";
import { patchReplyBehavior } from "../../src/utils/reply-patch";
import type { WalletManager } from "../../src/utils/wallet";

/** A Lightning deposit harness: a grammY bot with a recorded API and a FixedFloat double. */
export const address = "So11111111111111111111111111111111111111112";
export const owner = { id: 321, is_bot: false, first_name: "Synthetic" };
export const privateChat = { id: owner.id, type: "private" as const, first_name: owner.first_name };
export const groupChat = { id: -5, type: "supergroup" as const, title: "Group" };
export const botInfo = {
  id: 99,
  is_bot: true as const,
  first_name: "Test",
  username: "synthetic_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

export type ProviderOptions = {
  market?: "ok" | "down";
  quote?: "ok" | "limits-moved" | "error";
  orderStatus?: string;
};

/** A FixedFloat API double: ccies, price, create and order. */
export const fakeFixedFloat = (
  options: () => ProviderOptions,
  onCall: (method: string) => void = () => {},
) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split("/").pop()!;
    onCall(method);
    const payload = JSON.parse(String(init?.body));
    const current = options();
    if (method === "ccies")
      return Response.json({
        code: 0,
        data: [
          { code: "BTCLN", coin: "BTC", network: "LN", recv: 1, send: 1 },
          { code: "SOL", coin: "SOL", network: "SOL", recv: 1, send: 1 },
        ],
      });
    const btc = Number(payload.amount ?? 0.00025);
    const isMarketProbe = payload.amount === "0.00100000";
    const common = {
      from: {
        code: "BTCLN",
        amount: btc.toFixed(8),
        min: !isMarketProbe && current.quote === "limits-moved" ? "0.00100000" : "0.00015000",
        max: "0.00200000",
        usd: String(btc * 100_000),
        address: `lnbc${Math.round(btc * 1e9)}n1synthetic`,
      },
      to: { code: "SOL", amount: String(btc * 990), usd: String(btc * 99_000), address },
    };
    if (method === "price") {
      if (current.market === "down") return Response.json({ code: 1 });
      return Response.json({
        code: 0,
        data: {
          ...common,
          errors: !isMarketProbe && current.quote === "error" ? ["MAINTENANCE_FROM"] : [],
        },
      });
    }
    const order = {
      ...common,
      from: { ...common.from, amount: "0.00025000", address: "lnbc250u1synthetic" },
      to: {
        ...common.to,
        amount: "0.2475",
        ...(current.orderStatus === "DONE" ? { tx: { id: "settle-sig", amount: "0.2475" } } : {}),
      },
      id: "TEST01",
      token: "synthetic-token",
      type: "float",
      status: method === "create" ? "NEW" : (current.orderStatus ?? "NEW"),
      time: { expiration: Math.floor(Date.now() / 1000) + 600 },
    };
    return Response.json({ code: 0, data: order });
  }) as typeof fetch;

export type Harness = ReturnType<typeof createHarness>;

export function createHarness(
  options: {
    enabled?: boolean;
    provider?: ProviderOptions;
    useEnvConfig?: boolean;
    parsedTransaction?: unknown;
  } = {},
) {
  clearAllInputSessions();
  const provider: ProviderOptions = { ...options.provider };
  const calls: { method: string; payload: any }[] = [];
  const failures = new Map<string, Array<() => Error>>();
  const results = new Map<string, unknown[]>();
  const holds = new Map<string, Promise<void>>();
  const providerCalls: string[] = [];
  const parsedTransactionCalls: unknown[][] = [];
  const cleared: bigint[] = [];
  const bot = new Bot("99:synthetic", { botInfo });
  let messageId = 100;
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    await holds.get(method);
    const failure = failures.get(method)?.shift();
    if (failure) throw failure();
    const given = results.get(method);
    if (given?.length) return { ok: true, result: given.shift() } as never;
    if (method === "answerCallbackQuery" || method === "deleteMessage")
      return { ok: true, result: true } as never;
    return {
      ok: true,
      result: {
        message_id: (payload as { message_id?: number }).message_id ?? ++messageId,
        date: 0,
        chat: privateChat,
        text: (payload as { text?: string }).text,
      },
    } as never;
  });
  bot.use(async (ctx, next) => {
    patchReplyBehavior(ctx);
    await next();
  });
  const wallet = {
    getPublicKey: async () => ({ toBase58: () => address }),
    getConnection: () => ({
      getParsedTransaction: async (...args: unknown[]) => {
        parsedTransactionCalls.push(args);
        return options.parsedTransaction ?? null;
      },
    }),
  } as unknown as WalletManager;
  let store: DepositStore | undefined;
  let dependencies: { client: FixedFloatClient; store: DepositStore } | undefined;
  if (options.enabled !== false && !options.useEnvConfig) {
    store = new DepositStore("synthetic-secret", ":memory:");
    dependencies = {
      client: new FixedFloatClient(
        { key: "k", secret: "s", refcode: "r" },
        fakeFixedFloat(
          () => provider,
          (method) => providerCalls.push(method),
        ),
      ),
      store,
    };
  }
  const flow = registerLightningDeposits(
    bot,
    wallet,
    (id) => {
      cleared.push(id);
    },
    dependencies,
  );
  bot.command("deposit", flow.open);
  let updateId = 1;
  const text = () =>
    [...calls]
      .reverse()
      .map((call) => call.payload?.text ?? call.payload?.caption)
      .find((value) => typeof value === "string") as string;
  return {
    bot,
    flow,
    calls,
    cleared,
    provider,
    providerCalls,
    parsedTransactionCalls,
    store,
    text,
    /** Holds every call to `method` until the returned function runs. */
    hold(method: string) {
      let release = () => {};
      holds.set(
        method,
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      return () => {
        holds.delete(method);
        release();
      };
    },
    answers: () =>
      calls.filter((call) => call.method === "answerCallbackQuery").map((c) => c.payload.text),
    failNext: (method: string, error: () => Error, times = 1) => {
      failures.set(
        method,
        Array.from({ length: times }, () => error),
      );
    },
    /** Makes the next call to `method` return this result in place of a message. */
    answerNext: (method: string, result: unknown) => {
      results.set(method, [...(results.get(method) ?? []), result]);
    },
    /** Presses a button. `message` replaces fields of the card, or is null for no card. */
    async click(data: string, chat: object = privateChat, message: object | null = {}) {
      await bot.handleUpdate({
        update_id: updateId++,
        callback_query: {
          id: String(updateId),
          from: owner,
          chat_instance: "synthetic",
          data,
          ...(message === null
            ? { inline_message_id: "inline" }
            : { message: { message_id: 10, date: 0, chat, text: "Wallet", ...message } }),
        },
      } as Update);
    },
    async send(value: string, chat: object = privateChat, extra: object = {}) {
      await bot.handleUpdate({
        update_id: updateId++,
        message: {
          message_id: 20 + updateId,
          date: 0,
          chat,
          from: owner,
          text: value,
          ...(value.startsWith("/")
            ? {
                entities: [{ type: "bot_command", offset: 0, length: value.split(" ")[0]!.length }],
              }
            : {}),
          ...extra,
        },
      } as Update);
    },
    /** Sends any other update, such as an edited message. */
    async update(update: object) {
      await bot.handleUpdate({ update_id: updateId++, ...update } as Update);
    },
    close() {
      flow.stop();
      store?.close();
      clearAllInputSessions();
    },
  };
}

export const withHarness = async (
  options: Parameters<typeof createHarness>[0],
  run: (h: Harness) => Promise<void>,
) => {
  const h = createHarness(options);
  try {
    await run(h);
  } finally {
    h.close();
  }
};

export const settle = async () => {
  for (let i = 0; i < 20; i += 1) await Bun.sleep(1);
};

/** Run `fn` with the clock moved past the deposit's next poll time. */
export const later = async (fn: () => Promise<void>) => {
  const realNow = Date.now;
  Date.now = () => realNow() + 60_000;
  try {
    await fn();
  } finally {
    Date.now = realNow;
  }
};
