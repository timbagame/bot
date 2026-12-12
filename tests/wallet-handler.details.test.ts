import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { InlineKeyboard } from "grammy";
import {
  onBalance,
  onMainWallet,
  onWalletRefresh,
  onWalletSettings,
  showWalletUI,
  type ShowWalletUIDeps,
} from "../src/handlers/wallet";
import { MISSING_TELEGRAM_ID_MESSAGE } from "../src/utils/context-helpers";
import type { WalletPagination } from "../src/utils/keyboards";
import { RateLimitExceededError } from "../src/utils/rate-limiter";
import type { WalletCaptionOptions } from "../src/utils/wallet-ui";

const ADDRESS = "WALLETADDR11111111111111111111111111111111";
const NOW = 9_000_000;
const KEYBOARD = new InlineKeyboard().text("🔄 Refresh", "wallet_refresh");

type Call = [kind: string, ...args: unknown[]];

const forbidden = () =>
  Object.assign(new Error("Forbidden: bot can't initiate conversation with a user"), {
    error_code: 403,
    description: "Forbidden: bot can't initiate conversation with a user",
  });

const makeCtx = (overrides: Record<string, unknown> = {}) => {
  const calls: Call[] = [];
  const ctx: Record<string, unknown> = {
    from: { id: 1 },
    chat: { id: 1, type: "private" },
    me: { id: 42 },
    reply: async (...args: unknown[]) => {
      calls.push(["reply", ...args]);
      return { message_id: 500, chat: { id: 1 } };
    },
    answerCallbackQuery: async (...args: unknown[]) => {
      calls.push(["answer", ...args]);
      return true;
    },
    api: {
      sendMessage: async (...args: unknown[]) => {
        calls.push(["send", ...args]);
        return { message_id: 600, chat: { id: args[0] } };
      },
    },
    ...overrides,
  };
  return { ctx, calls };
};

const token = (index: number) => ({
  mint: `mint-${index}`,
  ticker: `T${index}`,
  balance: 1,
  decimals: 0,
});

/** The wallet dependencies, plus what the caption and the keyboard were built from. */
const makeDeps = (overrides: Partial<ShowWalletUIDeps> = {}) => {
  const captionOptions: Array<WalletCaptionOptions | undefined> = [];
  const paginations: Array<WalletPagination | undefined> = [];
  const deps: ShowWalletUIDeps = {
    wallet: {
      getKeyPair: () => ({ publicKey: { toBase58: () => ADDRESS } }),
      formatSolBalance: (lamports) => (lamports / 1e9).toString(),
    },
    getCachedWalletData: async () => ({ solBalance: 1e9, tokenBalances: [] }),
    fetchPricesUSD: async () => ({}),
    buildWalletCaption: (_address, lines, options) => {
      captionOptions.push(options);
      return `CAPTION ${lines.length}`;
    },
    createWalletKeyboard: (pagination) => {
      paginations.push(pagination);
      return KEYBOARD;
    },
    WINNER_VIDEO_ID: null,
    now: () => NOW,
    ...overrides,
  };
  return { deps, captionOptions, paginations };
};

let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

describe("the wallet screen", () => {
  test("a sender without an ID gets the notice as a menu with the wallet keyboard", async () => {
    const { ctx, calls } = makeCtx({ from: undefined });

    await showWalletUI(ctx, makeDeps().deps);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, 2)).toEqual(["reply", MISSING_TELEGRAM_ID_MESSAGE]);
    expect(calls[0]?.[2]).toMatchObject({ reply_markup: KEYBOARD });
  });

  test("the caption lists one page of balances with the time of the read", async () => {
    const { ctx } = makeCtx();
    const { deps, captionOptions } = makeDeps({
      getWalletPageData: async () => ({
        solBalance: 1e9,
        tokenBalances: [],
        page: 0,
        pageCount: 1,
        fetchedAt: NOW - 30_000,
      }),
    });

    await showWalletUI(ctx, deps);

    expect(captionOptions).toEqual([{ page: 0, pageSize: 9, updatedAt: NOW - 30_000, now: NOW }]);
  });

  test("a read without its own time counts as read now", async () => {
    const { ctx } = makeCtx();
    const { deps, captionOptions } = makeDeps();

    await showWalletUI(ctx, deps);

    expect(captionOptions).toEqual([{ page: 0, pageSize: 9, updatedAt: NOW, now: NOW }]);
  });

  test.each([
    [0, 1],
    [8, 1],
    [9, 2],
    [17, 3],
  ])("without paged data, %i tokens make %i pages of eight", async (tokens, pageCount) => {
    const { ctx } = makeCtx();
    const { deps, paginations } = makeDeps({
      getCachedWalletData: async () => ({
        solBalance: 1e9,
        tokenBalances: Array.from({ length: tokens }, (_, index) => token(index)),
      }),
    });

    await showWalletUI(ctx, deps);

    expect(paginations.at(-1)).toEqual({ page: 0, pageCount });
  });

  test("paged data works without a cache to peek into", async () => {
    const { ctx, calls } = makeCtx();
    const { deps } = makeDeps({
      getWalletPageData: async () => ({
        solBalance: 1e9,
        tokenBalances: [],
        page: 0,
        pageCount: 1,
      }),
    });

    await showWalletUI(ctx, deps);

    expect(calls.map(([kind, text]) => [kind, text])).toEqual([["reply", "CAPTION 1"]]);
  });

  test("a rate limit shows the wait and logs it", async () => {
    const { ctx, calls } = makeCtx();
    const { deps } = makeDeps({
      getCachedWalletData: async () => {
        throw new RateLimitExceededError("slow down", 1_500);
      },
    });

    await showWalletUI(ctx, deps);

    expect(calls.map(([kind, text]) => [kind, text])).toEqual([
      [
        "reply",
        [
          "💳 <b>Wallet</b>",
          "",
          `<code>${ADDRESS}</code>`,
          "",
          "⏳ <i>Too many refreshes</i>",
          "<i>Try again in 2s.</i>",
        ].join("\n"),
      ],
    ]);
    expect(warnSpy.mock.calls).toEqual([["Rate limit hit for wallet UI 1: retry in 2s"]]);
  });

  test("a failed read shows the error card and logs the cause", async () => {
    const { ctx, calls } = makeCtx();
    const failure = new Error("rpc down");
    const { deps } = makeDeps({
      getCachedWalletData: async () => {
        throw failure;
      },
    });

    await showWalletUI(ctx, deps);

    expect(calls.map(([kind, text]) => [kind, text])).toEqual([
      [
        "reply",
        [
          "💳 <b>Wallet</b>",
          "",
          `<code>${ADDRESS}</code>`,
          "",
          "❌ <i>Error loading balances</i>",
          "<i>Tap Refresh to try again</i>",
        ].join("\n"),
      ],
    ]);
    expect(errorSpy.mock.calls).toEqual([["Error loading balances:", failure]]);
  });

  test("a failed edit into the wallet video is logged with its name, then the video is sent", async () => {
    const failure = new Error("edit refused");
    const videos: unknown[][] = [];
    const { ctx } = makeCtx({
      callbackQuery: {
        id: "cb",
        message: { message_id: 11, chat: { id: 1 }, from: { id: 42, is_bot: true } },
      },
      editMessageMedia: async () => {
        throw failure;
      },
      replyWithVideo: async (...args: unknown[]) => {
        videos.push(args);
        return { message_id: 700, chat: { id: 1 }, video: { file_id: "wallet-video" } };
      },
    });

    await showWalletUI(ctx, makeDeps({ WINNER_VIDEO_ID: "wallet-video" }).deps);

    expect(warnSpy.mock.calls).toEqual([["wallet media edit failed, attempting send", failure]]);
    expect(videos.map(([fileId]) => fileId)).toEqual(["wallet-video"]);
  });
});

describe("the wallet video", () => {
  const videoCtx = (overrides: Record<string, unknown>) => {
    const media: string[] = [];
    const made = makeCtx({
      editMessageMedia: async () => {
        media.push("edit");
        return true;
      },
      replyWithVideo: async () => {
        media.push("send");
        return { message_id: 700, chat: { id: 1 }, video: { file_id: "wallet-video" } };
      },
      ...overrides,
    });
    return { ...made, media };
  };
  const videoDeps = () => makeDeps({ WINNER_VIDEO_ID: "wallet-video" }).deps;

  test("is sent as a new message for a button without a message", async () => {
    const { ctx, media } = videoCtx({ callbackQuery: { id: "cb", data: "main_wallet" } });

    await showWalletUI(ctx, videoDeps());

    expect(media).toEqual(["send"]);
  });

  test("is sent as a new message when the bot does not know its own ID", async () => {
    const { ctx, media } = videoCtx({
      me: undefined,
      callbackQuery: {
        id: "cb",
        message: { message_id: 11, chat: { id: 1 }, from: { id: 42, is_bot: false } },
      },
    });

    await showWalletUI(ctx, videoDeps());

    expect(media).toEqual(["send"]);
  });
});

describe("the notice that the bot cannot write to the user", () => {
  const NOTICE_OPTIONS = { parse_mode: "HTML", link_preview_options: { is_disabled: true } };

  test("goes to the sender alone, with no quoted message when there is none", async () => {
    const { ctx, calls } = makeCtx({
      chat: { id: -50, type: "supergroup" },
      reply: async () => {
        throw forbidden();
      },
    });

    await showWalletUI(ctx, makeDeps().deps);

    expect(calls.map(([kind, chatId, , options]) => [kind, chatId, options])).toEqual([
      ["send", -50, { ...NOTICE_OPTIONS, ephemeral_message_parameters: { receiver_user_id: 1 } }],
    ]);
  });

  test("goes to the whole group for an anonymous admin, who cannot get a message alone", async () => {
    const { ctx, calls } = makeCtx({
      from: { id: 1087968824, is_bot: true, first_name: "Group" },
      chat: { id: -50, type: "supergroup" },
      __originMessageId: 31,
      reply: async () => {
        throw forbidden();
      },
    });

    await showWalletUI(ctx, makeDeps().deps);

    expect(calls.map(([kind, chatId, , options]) => [kind, chatId, options])).toEqual([
      [
        "send",
        -50,
        {
          ...NOTICE_OPTIONS,
          reply_parameters: { message_id: 31, allow_sending_without_reply: true },
        },
      ],
    ]);
  });
});

describe("a cached wallet page that the bot cannot send", () => {
  test("gets one notice in the group and no error card", async () => {
    const pageData = { solBalance: 1e9, tokenBalances: [], page: 0, pageCount: 1 };
    const { ctx, calls } = makeCtx({
      __originChatId: -7,
      reply: async () => {
        throw forbidden();
      },
    });
    const { deps } = makeDeps({
      getWalletPageData: async () => pageData,
      peekWalletPageData: () => ({ data: pageData, fetchedAt: NOW - 60_000 }),
    });

    await showWalletUI(ctx, deps);

    expect(calls.map(([kind, chatId]) => [kind, chatId])).toEqual([["send", -7]]);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe("the wallet buttons", () => {
  const handlerDeps = (showWalletUI: () => Promise<void>) => ({
    showWalletUI,
    clearWalletCache: () => {},
    createSettingsKeyboard: () => KEYBOARD,
  });

  test("a failed wallet menu is logged as main_wallet and answered with the error", async () => {
    const failure = new Error("menu failed");
    const { ctx, calls } = makeCtx();

    await onMainWallet(
      ctx,
      handlerDeps(async () => {
        throw failure;
      }),
    );

    expect(errorSpy.mock.calls).toEqual([["❌ Error in main_wallet:", failure]]);
    expect(calls.map(([kind, text]) => [kind, text])).toEqual([
      ["answer", "❌ Error loading wallet menu"],
    ]);
  });

  test("a failed refresh is logged as wallet_refresh and answered with the error", async () => {
    const failure = new Error("refresh failed");
    const { ctx, calls } = makeCtx();

    await onWalletRefresh(
      ctx,
      handlerDeps(async () => {
        throw failure;
      }),
    );

    expect(errorSpy.mock.calls).toEqual([["Error in wallet_refresh:", failure]]);
    expect(calls.map(([kind, text]) => [kind, text])).toEqual([
      ["answer", "❌ Error refreshing wallet"],
    ]);
  });

  test("the settings menu has its title and keyboard", async () => {
    const { ctx, calls } = makeCtx();

    await onWalletSettings(
      ctx,
      handlerDeps(async () => {}),
    );

    expect(calls.map(([kind, text]) => [kind, text])).toEqual([
      ["reply", "⚙️ Settings\n\nChoose an option:"],
      ["answer", "⚙️ Settings"],
    ]);
    expect(calls[0]?.[2]).toMatchObject({ reply_markup: KEYBOARD });
  });

  test("a failed settings menu is logged as wallet_settings and answered with the error", async () => {
    const failure = new Error("keyboard failed");
    const { ctx, calls } = makeCtx();

    await onWalletSettings(ctx, {
      ...handlerDeps(async () => {}),
      createSettingsKeyboard: () => {
        throw failure;
      },
    });

    expect(errorSpy.mock.calls).toEqual([["Error in wallet_settings:", failure]]);
    expect(calls.map(([kind, text]) => [kind, text])).toEqual([
      ["answer", "❌ Error loading settings"],
    ]);
  });
});

describe("/balance in a group", () => {
  test("drops the cached balances of the sender before it shows the wallet in private", async () => {
    const steps: string[] = [];
    const { ctx } = makeCtx({ chat: { id: -50, type: "supergroup" } });

    await onBalance(ctx, {
      isPrivateChat: () => false,
      clearWalletCache: (telegramId) => {
        steps.push(`clear ${telegramId}`);
      },
      showWalletUI: async () => {
        steps.push("show");
      },
      handleCommandError: async () => {
        steps.push("error");
      },
    });

    expect(steps).toEqual(["clear 1", "show"]);
  });
});

describe("/balance in a private chat", () => {
  test("drops the cached balances of the sender before it shows the wallet", async () => {
    const steps: string[] = [];
    const { ctx } = makeCtx();

    await onBalance(ctx, {
      isPrivateChat: () => true,
      clearWalletCache: (telegramId) => {
        steps.push(`clear ${telegramId}`);
      },
      showWalletUI: async () => {
        steps.push("show");
      },
      handleCommandError: async () => {
        steps.push("error");
      },
    });

    expect(steps).toEqual(["clear 1", "show"]);
  });
});
