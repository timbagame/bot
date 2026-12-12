import "./setup-env";
import { describe, expect, spyOn, test } from "bun:test";
import { InlineKeyboard } from "grammy";
import {
  WALLET_BACKGROUND_REFRESH_MIN_AGE_MS,
  WALLET_STALE_LABEL_REFRESH_MS,
  showWalletUI,
} from "../src/handlers/wallet";
import {
  WALLET_UPDATED_JUST_NOW_MS,
  buildWalletCaption,
  formatWalletUpdatedLabel,
  type WalletTokenBalance,
} from "../src/utils/wallet-ui";
import { RateLimitExceededError } from "../src/utils/rate-limiter";

const ADDRESS = "WALLETADDR11111111111111111111111111111111";
const NOW = 5_000_000;

const tgError = (description: string, code = 400) =>
  Object.assign(new Error(description), { description, error_code: code });

const page = (
  solBalance: number,
  fetchedAt?: number,
  tokenBalances: WalletTokenBalance[] = [],
) => ({
  solBalance,
  tokenBalances,
  page: 0,
  pageCount: 1,
  ...(fetchedAt === undefined ? {} : { fetchedAt }),
});

type Setup = {
  cached?: { data: ReturnType<typeof page>; fetchedAt: number };
  fresh?: () => Promise<ReturnType<typeof page>>;
  callbackData?: string;
  callbackMessage?: Record<string, unknown> | null;
  contextCanEditCaption?: boolean;
  editText?: (...args: any[]) => Promise<unknown>;
  editCaption?: (...args: any[]) => Promise<unknown>;
  isCurrent?: () => boolean;
  /** Extra members of the context, such as an edit adapter target. */
  ctxExtra?: Record<string, unknown>;
  /** What the context edit of the pressed message does. The default is a success. */
  contextEdit?: () => Promise<unknown>;
  /** What Telegram returns for a new reply. The default is message 500 in chat 99. */
  replyResult?: Record<string, unknown>;
  videoId?: string;
};

const run = async (setup: Setup) => {
  const calls: any[] = [];
  const requested: Array<[bigint, number, number]> = [];
  let fetches = 0;
  const callbackMessage =
    setup.callbackMessage === null
      ? undefined
      : {
          message_id: 11,
          chat: { id: 99 },
          from: { id: 42, is_bot: true },
          ...setup.callbackMessage,
        };
  const ctx: any = {
    from: { id: 1 },
    me: { id: 42 },
    chat: { id: 99, type: "private" },
    callbackQuery: callbackMessage
      ? { id: "cb", data: setup.callbackData, message: callbackMessage }
      : undefined,
    editMessageText: async (...args: any[]) => {
      calls.push(["ctxEditText", ...args]);
      return setup.contextEdit ? setup.contextEdit() : true;
    },
    ...(setup.contextCanEditCaption
      ? {
          editMessageCaption: async (...args: unknown[]) => {
            calls.push(["ctxEditCaption", ...args]);
            return true;
          },
        }
      : {}),
    reply: async (...args: any[]) => {
      calls.push(["reply", ...args]);
      return setup.replyResult ?? { message_id: 500, chat: { id: 99 } };
    },
    api: {
      editMessageText: async (...args: any[]) => {
        calls.push(["apiEditText", ...args]);
        return setup.editText ? setup.editText(...args) : true;
      },
      editMessageCaption: async (...args: any[]) => {
        calls.push(["apiEditCaption", ...args]);
        return setup.editCaption ? setup.editCaption(...args) : true;
      },
    },
    ...setup.ctxExtra,
  };
  const captured: string[] = [];
  await showWalletUI(ctx, {
    wallet: {
      getKeyPair: () => ({ publicKey: { toBase58: () => ADDRESS } }),
      formatSolBalance: (lamports: number) => (lamports / 1e9).toFixed(4),
    },
    getCachedWalletData: async () => {
      throw new Error("not used");
    },
    getWalletPageData: async (id, pageNumber, pageSize) => {
      fetches += 1;
      requested.push([id, pageNumber, pageSize]);
      return setup.fresh ? setup.fresh() : page(2e9, NOW);
    },
    peekWalletPageData: () => setup.cached,
    captureMessageView: setup.isCurrent ? () => setup.isCurrent! : undefined,
    fetchPricesUSD: async () => ({}),
    buildWalletCaption: (address, lines, options) => {
      const caption = buildWalletCaption(address, lines, { ...options, explorerUrl: null });
      captured.push(caption);
      return caption;
    },
    createWalletKeyboard: () => new InlineKeyboard().text("🔄 Refresh", "wallet_refresh"),
    WINNER_VIDEO_ID: setup.videoId ?? null,
    now: () => NOW,
  });
  await ctx.__walletBackgroundRefresh;
  return { calls, captured, requested, fetches: () => fetches };
};

test.each([
  ["wallet_page_12", 12],
  ["prefix_wallet_page_12", 0],
  ["wallet_page_12_extra", 0],
  ["wallet_page_-1", 0],
  [undefined, 0],
] as const)("fetches the intended wallet page for %p", async (callbackData, expectedPage) => {
  const result = await run({ callbackData });
  expect(result.requested).toEqual([[1n, expectedPage, 8]]);
});

describe("wallet updated label", () => {
  test("formats ages", () => {
    expect(formatWalletUpdatedLabel(NOW, NOW)).toBeNull();
    expect(formatWalletUpdatedLabel(NOW - WALLET_UPDATED_JUST_NOW_MS + 1, NOW)).toBeNull();
    expect(formatWalletUpdatedLabel(NOW - WALLET_UPDATED_JUST_NOW_MS, NOW)).toBe("Updated 5s ago");
    expect(formatWalletUpdatedLabel(NOW - 12_400, NOW)).toBe("Updated 12s ago");
    expect(formatWalletUpdatedLabel(NOW - 185_000, NOW)).toBe("Updated 3m ago");
    expect(formatWalletUpdatedLabel(NOW + 5_000, NOW)).toBeNull();
  });

  test("caption shows the footer after the balances and keeps it within Telegram limits", () => {
    const lines = Array.from({ length: 60 }, (_, index) => ({
      mint: `mint${index}`,
      ticker: `TK${index}`,
      amount: "123456789.123456",
    }));
    const caption = buildWalletCaption(ADDRESS, lines as any, {
      explorerUrl: null,
      pageSize: 60,
      updatedAt: NOW - 12_000,
      now: NOW,
    });
    expect(caption.endsWith("\n\n<i>Updated 12s ago</i>")).toBe(true);
    expect(caption.length).toBeLessThanOrEqual(1_024);

    const empty = buildWalletCaption(ADDRESS, [], { explorerUrl: null, updatedAt: NOW, now: NOW });
    expect(empty).not.toContain("\n\n\n");
    expect(empty).not.toContain("Updated");

    const staleEmpty = buildWalletCaption(ADDRESS, [], {
      explorerUrl: null,
      updatedAt: NOW - 12_000,
      now: NOW,
    });
    expect(staleEmpty).not.toContain("\n\n\n");
    expect(staleEmpty.endsWith("\n\n<i>Updated 12s ago</i>")).toBe(true);

    expect(buildWalletCaption(ADDRESS, [], { explorerUrl: null })).not.toContain("Updated");
  });
});

describe("showWalletUI stale-while-revalidate", () => {
  test("without a cached page it fetches and shows no updated label", async () => {
    const { captured, fetches, calls } = await run({});
    expect(fetches()).toBe(1);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain("SOL: <code>2</code>");
    expect(captured[0]).not.toContain("Updated");
    expect(calls.filter(([kind]) => kind.startsWith("api"))).toHaveLength(0);
  });

  test("young cached pages are shown without any background fetch", async () => {
    const { captured, fetches } = await run({
      cached: { data: page(1e9), fetchedAt: NOW - WALLET_BACKGROUND_REFRESH_MIN_AGE_MS + 1 },
    });
    expect(fetches()).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain("SOL: <code>1</code>");
  });

  test("balances at the five-second cache limit get a fresh read", async () => {
    const { fetches, calls } = await run({
      cached: { data: page(1e9), fetchedAt: NOW - 5_000 },
    });
    expect(fetches()).toBe(1);
    expect(calls.map(([kind]) => kind)).toEqual(["ctxEditText", "apiEditText"]);
  });

  test("older cached pages render at once, then the message is edited when balances changed", async () => {
    const { captured, fetches, calls } = await run({
      cached: { data: page(1e9), fetchedAt: NOW - 12_000 },
    });
    expect(captured[0]).toContain("SOL: <code>1</code>");
    expect(captured[0]).toContain("<i>Updated 12s ago</i>");
    expect(calls[0][0]).toBe("ctxEditText");
    expect(fetches()).toBe(1);

    const edit = calls.find(([kind]) => kind === "apiEditText");
    expect(edit).toBeDefined();
    expect(edit[1]).toBe(99);
    expect(edit[2]).toBe(11);
    expect(edit[3]).toContain("SOL: <code>2</code>");
    expect(edit[3]).not.toContain("Updated");
    expect(edit[4].reply_markup).toBeInstanceOf(InlineKeyboard);
  });

  test("unchanged balances are not re-sent while the label is still recent", async () => {
    const { fetches, calls } = await run({
      cached: { data: page(2e9), fetchedAt: NOW - 12_000 },
    });
    expect(fetches()).toBe(1);
    expect(calls.some(([kind]) => kind.startsWith("api"))).toBe(false);
  });

  const usdc: WalletTokenBalance = {
    mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    ticker: "USDC",
    balance: 9_007_199_254_740_992,
    decimals: 6,
    rawBalance: "9007199254740992",
  };

  test.each([
    ["mint", { ...usdc, mint: "So11111111111111111111111111111111111111112" }],
    ["numeric-only balance", { ...usdc, rawBalance: undefined, balance: 1 }],
  ])(
    "a change in %s refreshes the original message before its label expires",
    async (_name, token) => {
      const { calls, captured } = await run({
        cached: { data: page(1e9, undefined, [usdc]), fetchedAt: NOW - 12_000 },
        fresh: async () => page(1e9, NOW, [token]),
      });
      expect(calls.map(([kind]) => kind)).toEqual(["ctxEditText", "apiEditText"]);
      expect(calls[1]?.slice(1, 4)).toEqual([99, 11, captured[1]]);
      expect(captured[1]).not.toContain("Updated");
    },
  );

  test("refreshes a one-unit raw change beyond the safe number range", async () => {
    const { calls, captured } = await run({
      cached: { data: page(1e9, undefined, [usdc]), fetchedAt: NOW - 12_000 },
      fresh: async () => page(1e9, NOW, [{ ...usdc, rawBalance: "9007199254740993" }]),
    });
    expect(calls.map(([kind]) => kind)).toEqual(["ctxEditText", "apiEditText"]);
    expect(captured[0]).toContain("USDC: <code>9007199254.740992</code>");
    expect(captured[1]).toContain("USDC: <code>9007199254.740993</code>");
    const [, chatId, messageId, text, options] = calls[1];
    expect([chatId, messageId, text]).toEqual([99, 11, captured[1]]);
    expect(options).toMatchObject({
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  });

  test("keeps an unchanged raw amount when only the rounded numeric copy changes", async () => {
    const { calls, captured, fetches } = await run({
      cached: { data: page(1e9, undefined, [usdc]), fetchedAt: NOW - 12_000 },
      fresh: async () => page(1e9, NOW, [{ ...usdc, balance: 9_007_199_254_740_994 }]),
    });
    expect(fetches()).toBe(1);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain("USDC: <code>9007199254.740992</code>");
    expect(calls.map(([kind]) => kind)).toEqual(["ctxEditText"]);
  });

  test("refreshes a numeric-only balance even when cached and fresh SOL are equal", async () => {
    const token = { ...usdc, rawBalance: undefined, balance: 1_000_000 };
    const { calls, captured } = await run({
      cached: { data: page(1e9, undefined, [token]), fetchedAt: NOW - 12_000 },
      fresh: async () => page(1e9, NOW, [{ ...token, balance: 2_000_000 }]),
    });
    expect(calls.map(([kind]) => kind)).toEqual(["ctxEditText", "apiEditText"]);
    expect(captured[0]).toContain("USDC: <code>1</code>");
    expect(captured[1]).toContain("USDC: <code>2</code>");
  });

  test.each(["page", "pageCount"] as const)(
    "refreshes changed %s even when all balances match",
    async (field) => {
      const { calls } = await run({
        cached: { data: page(1e9), fetchedAt: NOW - 12_000 },
        fresh: async () => ({ ...page(1e9, NOW), [field]: 2 }),
      });
      expect(calls.map(([kind]) => kind)).toEqual(["ctxEditText", "apiEditText"]);
    },
  );

  test("unchanged balances still refresh a stale Updated label", async () => {
    const { calls } = await run({
      cached: { data: page(2e9), fetchedAt: NOW - WALLET_STALE_LABEL_REFRESH_MS },
    });
    const edit = calls.find(([kind]) => kind === "apiEditText");
    expect(edit).toBeDefined();
    expect(edit[3]).not.toContain("Updated");
  });

  test("background edits are skipped once the user moved on", async () => {
    const { fetches, calls } = await run({
      cached: { data: page(1e9), fetchedAt: NOW - 12_000 },
      isCurrent: () => false,
    });
    expect(fetches()).toBe(1);
    expect(calls.some(([kind]) => kind.startsWith("api"))).toBe(false);
  });

  test("caption messages are edited as captions and fall back to text", async () => {
    const { calls } = await run({
      cached: { data: page(1e9), fetchedAt: NOW - 12_000 },
      callbackMessage: { caption: "old" },
      editCaption: async () => {
        throw tgError("Bad Request: there is no caption in the message to edit");
      },
    });
    const apiCalls = calls.filter(([kind]) => kind.startsWith("api")).map(([kind]) => kind);
    expect(apiCalls).toEqual(["apiEditCaption", "apiEditText"]);
  });

  test.each([
    ["photo", { photo: [{ file_id: "photo" }] }, "apiEditCaption"],
    ["video", { video: { file_id: "video" } }, "apiEditCaption"],
    ["animation", { animation: { file_id: "animation" } }, "apiEditCaption"],
    ["document", { document: { file_id: "document" } }, "apiEditCaption"],
    ["empty caption", { caption: "" }, "apiEditCaption"],
    ["plain text", { text: "old" }, "apiEditText"],
  ] as const)(
    "refreshes a %s in the original message and mode",
    async (_label, callbackMessage, mode) => {
      const { calls } = await run({
        cached: { data: page(1e9), fetchedAt: NOW - 12_000 },
        callbackMessage,
        contextCanEditCaption: true,
      });
      const edits = calls
        .filter(([kind]) => kind.startsWith("apiEdit"))
        .map(([kind, chatId, messageId]) => [kind, chatId, messageId]);
      expect(edits).toEqual([[mode, 99, 11]]);
      expect(calls.some(([kind]) => kind === "reply")).toBe(false);
    },
  );

  test.each([
    ["not modified", tgError("Bad Request: message is not modified")],
    ["rate limited", tgError("Too Many Requests: retry after 5", 429)],
    ["other", tgError("Bad Request: chat not found")],
  ])("edit errors (%s) are swallowed without replies", async (_label, error) => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { calls } = await run({
        cached: { data: page(1e9), fetchedAt: NOW - 12_000 },
        editText: async () => {
          throw error;
        },
      });
      expect(calls.map(([kind]) => kind)).toEqual(["ctxEditText", "apiEditText"]);
      expect(warn.mock.calls).toEqual(
        _label === "other"
          ? [["Background wallet refresh could not edit the wallet message:", error]]
          : [],
      );
    } finally {
      warn.mockRestore();
    }
  });

  test("background fetch failures keep the cached view", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const rpcFailure = new Error("rpc down");
    try {
      for (const failure of [new RateLimitExceededError("slow down", 1_000), rpcFailure]) {
        const { calls, fetches } = await run({
          cached: { data: page(1e9), fetchedAt: NOW - 12_000 },
          fresh: async () => {
            throw failure;
          },
        });
        expect(fetches()).toBe(1);
        expect(calls.map(([kind]) => kind)).toEqual(["ctxEditText"]);
      }
      expect(warn.mock.calls).toEqual([["Background wallet refresh failed for 1:", rpcFailure]]);
    } finally {
      warn.mockRestore();
    }
  });

  const STALE = { data: page(1e9), fetchedAt: NOW - 12_000 };
  const NOT_EDITABLE = tgError("Bad Request: message can't be edited");
  /** The background edits as [method, chat, message]. */
  const backgroundEdits = (calls: any[]) =>
    calls
      .filter(([kind]) => kind.startsWith("apiEdit"))
      .map(([kind, chatId, messageId]) => [kind, chatId, messageId]);

  test("a text reply below a photo that cannot be edited is refreshed as text", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { calls } = await run({
        cached: STALE,
        callbackMessage: { photo: [{ file_id: "photo" }] },
        contextEdit: async () => {
          throw NOT_EDITABLE;
        },
      });

      expect(backgroundEdits(calls)).toEqual([["apiEditText", 99, 500]]);
    } finally {
      warn.mockRestore();
    }
  });

  test.each([
    ["below a photo with a button", { photo: [{ file_id: "photo" }] }],
    ["after a command", null],
  ] as const)(
    "a text wallet edited in another message %s is refreshed as text",
    async (_, message) => {
      const { calls } = await run({
        cached: STALE,
        callbackMessage: message,
        ctxExtra: { __editAdapterTarget: { messageId: 900, chatId: 99 } },
      });

      expect(backgroundEdits(calls)).toEqual([["apiEditText", 99, 900]]);
    },
  );

  test("a wallet in a message of an unknown chat is not refreshed", async () => {
    const { calls, fetches } = await run({
      cached: STALE,
      callbackMessage: null,
      ctxExtra: { chat: { type: "private" }, __editAdapterTarget: { messageId: 900 } },
    });

    expect(fetches()).toBe(1);
    expect(backgroundEdits(calls)).toEqual([]);
  });

  test("a text message that became the wallet video is refreshed by its caption", async () => {
    const mediaEdits: unknown[][] = [];
    const { calls } = await run({
      cached: STALE,
      callbackMessage: { text: "old" },
      videoId: "wallet-video",
      ctxExtra: {
        editMessageMedia: async (...args: unknown[]) => {
          mediaEdits.push(args);
          return true;
        },
      },
    });

    expect(mediaEdits).toHaveLength(1);
    expect(backgroundEdits(calls)).toEqual([["apiEditCaption", 99, 11]]);
  });

  test("a sent wallet video is refreshed by its caption", async () => {
    const { calls } = await run({
      cached: STALE,
      callbackMessage: null,
      videoId: "wallet-video",
      ctxExtra: {
        replyWithVideo: async () => ({
          message_id: 700,
          chat: { id: 99 },
          video: { file_id: "wallet-video" },
        }),
      },
    });

    expect(backgroundEdits(calls)).toEqual([["apiEditCaption", 99, 700]]);
    expect(calls.find(([kind]) => kind === "apiEditCaption")[3]).toEqual({
      caption: expect.stringContaining("SOL: <code>2</code>"),
      parse_mode: "HTML",
      reply_markup: expect.any(InlineKeyboard),
    });
  });

  test("a text message whose new copy has no ID is refreshed as text", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { calls } = await run({
        cached: STALE,
        callbackMessage: { text: "old" },
        contextEdit: async () => {
          throw NOT_EDITABLE;
        },
        replyResult: {},
      });

      expect(backgroundEdits(calls)).toEqual([["apiEditText", 99, 11]]);
    } finally {
      warn.mockRestore();
    }
  });

  test("the refreshed caption shows the time of the fresh read", async () => {
    const { captured } = await run({
      cached: STALE,
      fresh: async () => page(2e9, NOW - 20_000),
    });

    expect(captured[1]).toContain("<i>Updated 20s ago</i>");
  });

  test("the first caption shows the time of its read", async () => {
    const { captured } = await run({ fresh: async () => page(2e9, NOW - 20_000) });

    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain("<i>Updated 20s ago</i>");
  });

  test("a wallet sent as a new reply is refreshed in that new message", async () => {
    const { calls } = await run({
      cached: { data: page(1e9), fetchedAt: NOW - 12_000 },
      callbackMessage: null,
    });
    const edit = calls.find(([kind]) => kind === "apiEditText");
    expect(edit[1]).toBe(99);
    expect(edit[2]).toBe(500);
  });
});
