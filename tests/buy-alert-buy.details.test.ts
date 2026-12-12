import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import {
  BUY_ALERT_SWAP_FAILED,
  BUY_ALERT_SWAP_TOAST,
  BUY_ALERT_SWAP_UNAVAILABLE,
  buyAlertNeedDmText,
  handleBuyAlertBuy,
  handleBuyAlertDeepLink,
  type BuyAlertBuyDeps,
} from "../src/handlers/buy-alert-buy";
import { buyAlertCallbackData } from "../src/services/buy-alerts/keyboard";
import { WSOL_MINT } from "../src/utils/constants";
import { fake } from "./helpers/fakes";

const TIMBA_MINT = "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump";
const FORBIDDEN = {
  error_code: 403,
  description: "Forbidden: bot can't initiate conversation with a user",
};

/** Runs the Buy button and records the callback answers, the lookups and the opened swaps. */
const tapBuy = async (ctx: Context, overrides: Partial<BuyAlertBuyDeps> = {}) => {
  const acks: Array<[string | undefined, boolean | undefined]> = [];
  const lookups: string[] = [];
  const opened: unknown[] = [];
  await handleBuyAlertBuy(ctx, {
    resolveSwapToken: async (mint) => {
      lookups.push(mint);
      return { token_mint: mint, token_ticker: "TIMBA", decimals: 6 };
    },
    openPrivateSwap: async (args) => {
      opened.push(args);
    },
    ack: async (_ctx, text, showAlert) => {
      acks.push([text, showAlert]);
    },
    ...overrides,
  });
  return { acks, lookups, opened };
};

const buyTap = (members: Parameters<typeof fake<Context>>[0] = {}) =>
  fake<Context>({
    from: { id: 42 },
    me: { username: "timbabot" },
    callbackQuery: { id: "cb", data: buyAlertCallbackData(TIMBA_MINT) },
    ...members,
  });

let errorSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
});

describe("the texts of the Buy button", () => {
  test("the fixed answers", () => {
    expect(BUY_ALERT_SWAP_UNAVAILABLE).toBe("This token isn't available to buy here.");
    expect(BUY_ALERT_SWAP_FAILED).toBe("Couldn't open Swap. Try Wallet → Swap.");
    expect(BUY_ALERT_SWAP_TOAST).toBe("Swap opened in your private chat.");
  });

  test("the start instruction names the bot when its username is known", () => {
    expect(buyAlertNeedDmText("timbabot")).toBe(
      [
        "I can’t DM you yet",
        "",
        "Start a private chat with the bot so I can share your balances.",
        "Tap @timbabot and press Start, then tap Buy again.",
      ].join("\n"),
    );
  });

  test("the start instruction has no bot name when the username is unknown", () => {
    expect(buyAlertNeedDmText()).toBe(
      [
        "I can’t DM you yet",
        "",
        "Start a private chat with the bot so I can share your balances.",
        "Open a private chat with the bot, tap Start, then tap Buy again.",
      ].join("\n"),
    );
  });
});

describe("a Buy tap that cannot be read", () => {
  test.each([
    ["has no callback", buyTap({ callbackQuery: undefined })],
    ["has data that is no Buy button", buyTap({ callbackQuery: { id: "cb", data: "junk" } })],
    ["has no sender", buyTap({ from: undefined })],
  ])("fails without a token lookup when the update %s", async (_name, ctx) => {
    const { acks, lookups, opened } = await tapBuy(ctx);

    expect(acks).toEqual([[BUY_ALERT_SWAP_FAILED, true]]);
    expect(lookups).toEqual([]);
    expect(opened).toEqual([]);
  });
});

describe("a Buy tap for a token that resolves to wrapped SOL", () => {
  const wrappedSol = async () => ({ token_mint: WSOL_MINT, token_ticker: "SOL", decimals: 9 });

  test("the button says that the token is unavailable", async () => {
    const { acks, opened } = await tapBuy(buyTap(), { resolveSwapToken: wrappedSol });

    expect(acks).toEqual([[BUY_ALERT_SWAP_UNAVAILABLE, true]]);
    expect(opened).toEqual([]);
  });

  test("the start link says that the token is unavailable", async () => {
    const errors: string[] = [];
    const opened: unknown[] = [];

    await handleBuyAlertDeepLink(TIMBA_MINT, {
      resolveSwapToken: wrappedSol,
      openSwap: async (args) => {
        opened.push(args);
      },
      replyError: async (text) => {
        errors.push(text);
      },
    });

    expect(errors).toEqual([BUY_ALERT_SWAP_UNAVAILABLE]);
    expect(opened).toEqual([]);
  });
});

describe("a Buy tap that fails", () => {
  test("a bot without a known username still asks the user to start a private chat", async () => {
    const { acks } = await tapBuy(buyTap({ me: undefined }), {
      openPrivateSwap: async () => {
        throw FORBIDDEN;
      },
    });

    expect(acks).toEqual([[buyAlertNeedDmText(), true]]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("another failure is logged and answered as failed", async () => {
    const failure = new Error("send failed");

    const { acks } = await tapBuy(buyTap(), {
      openPrivateSwap: async () => {
        throw failure;
      },
    });

    expect(acks).toEqual([[BUY_ALERT_SWAP_FAILED, true]]);
    expect(errorSpy.mock.calls).toEqual([["Failed to open buy-alert swap:", failure]]);
  });

  test("a failed start link is logged and answered as failed", async () => {
    const failure = new Error("lookup failed");
    const errors: string[] = [];

    await handleBuyAlertDeepLink(TIMBA_MINT, {
      resolveSwapToken: async () => {
        throw failure;
      },
      openSwap: async () => undefined,
      replyError: async (text) => {
        errors.push(text);
      },
    });

    expect(errors).toEqual([BUY_ALERT_SWAP_FAILED]);
    expect(errorSpy.mock.calls).toEqual([["Failed to open buy-alert swap from start:", failure]]);
  });
});
