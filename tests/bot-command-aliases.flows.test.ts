import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { TokenManager } from "../src/utils/token-manager";
import {
  botModule,
  calls,
  lastCall,
  overrideApiMethod,
  resetCalls,
  sendText,
  texts,
  useBotHarness,
} from "./helpers/bot-harness";
import { fake } from "./helpers/fakes";

useBotHarness();

let USER = 451_000;
let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  USER += 1;
  resetCalls();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

/** What the bot answers to `text` from a new user: method and text of each call. */
const answerTo = async (
  text: string,
  options: {
    caption?: boolean;
    chatId?: number;
    chatType?: "private" | "group" | "supergroup";
  } = {},
) => {
  resetCalls();
  await sendText(text, { userId: USER, ...options });
  return calls.map((call) => ({
    method: call.method,
    text: (call.payload?.text ?? call.payload?.caption) as unknown,
  }));
};

describe("command aliases answer like their main command", () => {
  test.each([
    ["/default", "/settings"],
    ["/config", "/settings"],
    ["/configs", "/settings"],
  ])("%s opens the chat settings like %s", async (alias, main) => {
    const expected = await answerTo(main);
    expect(texts()).toEqual(["🚫 Default tokens can only be set in groups or channels."]);
    expect(await answerTo(alias)).toEqual(expected);
  });

  test("a /settings alias with a token answers like /settings with that token", async () => {
    const group = { chatId: -100_451_000 - USER, chatType: "supergroup" as const };
    const asAdmin = () =>
      overrideApiMethod("getChatMember", () => ({
        status: "administrator",
        user: { id: USER },
      }));
    const savedTokens = botModule.__test_getTokenManager();
    botModule.__test_setTokenManager(
      fake<TokenManager>({
        removeChatDefaultToken: () => {},
      }),
    );
    try {
      resetCalls();
      asAdmin();
      await sendText("/settings CLEAR", { userId: USER, ...group });
      const expected = calls.map((call) => ({
        method: call.method,
        text: (call.payload?.text ?? call.payload?.caption) as unknown,
      }));
      expect(texts()).toEqual([
        "✅ Default token cleared for this chat. Using bot default token now.",
      ]);

      resetCalls();
      asAdmin();
      await sendText("/config CLEAR", { userId: USER, ...group });
      const aliasCalls = calls.map((call) => ({
        method: call.method,
        text: (call.payload?.text ?? call.payload?.caption) as unknown,
      }));
      expect(aliasCalls).toEqual(expected);
    } finally {
      botModule.__test_setTokenManager(savedTokens);
    }
  });
});

describe("commands sent as a photo caption", () => {
  // A caption has no message text, so the command gets no arguments.
  test.each(["/withdraw", "/settings", "/public"])(
    "%s in a caption answers like the command with no arguments",
    async (command) => {
      const errors = () => errorSpy.mock.calls.map((call: unknown[]) => call[0]);
      const expected = await answerTo(command);
      const expectedErrors = errors();
      expect(expected.length).toBeGreaterThan(0);

      expect(await answerTo(command, { caption: true })).toEqual(expected);
      // The caption logs the same errors as the text command, and no others.
      expect(errors()).toEqual([...expectedErrors, ...expectedErrors]);
    },
  );
});

describe("/help", () => {
  test("shows the complete command guide as a reply", async () => {
    const id = await sendText("/help", { userId: USER });

    const reply = lastCall("sendMessage");
    expect(reply?.payload.parse_mode).toBe("HTML");
    expect(reply?.payload.reply_to_message_id).toBe(id);
    expect(reply?.payload.text).toBe(
      [
        "<b>🎲 How to use the bot</b>",
        "",
        "<b>🎮 Games</b>",
        "/coinflip &lt;amount&gt; [token] [players]: Start a coinflip (or /cf); add one or more @users, or reply to someone, to challenge them",
        "/giveaway &lt;amount&gt; [token] [players]: Start a giveaway (or /ga)",
        "/faucet &lt;amount&gt; [token] [users]: First come, first served drop (or /rain)",
        "/active: Games in progress",
        "/public [coinflip|giveaway] [TICKER]: Browse open public games",
        "/games: Your recent games",
        "/leaderboard: Top players in this group (or /lb)",
        "/globalboard: Top players everywhere (or /gb)",
        "",
        "<b>💰 Wallet</b>",
        "/balance: Open your wallet (or /wallet)",
        "/deposit: Add funds (private chat)",
        "/withdraw &lt;address&gt; &lt;amount&gt; [token]: Send to another wallet (or /wh)",
        "/tip @user &lt;amount&gt; [token]: Tip someone, or reply to their message",
        "",
        "<b>⚙️ Chat</b>",
        "/settings: Default token, players, privacy, media, timeout and buy alerts for group admins (or /config)",
        "/oracle: Fees and game limits",
        "",
        "<b>💡 Amounts</b>",
        "• Add a token after the amount: <code>/cf 100 TIMBA 2</code>",
        "• Bet in USD: <code>/cf 12 USD</code> or <code>/cf $10 WBTC</code>",
        "• Works for tips and withdrawals too: <code>/tip @user $5 SOL</code>",
        "",
        "<i>Need another SPL token? Ask the bot admin.</i>",
      ].join("\n"),
    );
  });
});
