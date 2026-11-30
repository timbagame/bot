import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import { Keypair } from "#solana";
import {
  answers,
  buttons,
  callsTo,
  failApiMethod,
  lastMessage,
  lastText,
  press,
  resetCalls,
  restoreStubs,
  stub,
  useBotHarness,
  wallet,
} from "./helpers/bot-harness";
import { MISSING_TELEGRAM_ID_MESSAGE } from "../src/utils/context-helpers";

useBotHarness();

let USER = 97_000;
let keypair: Keypair;
let errorSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;

beforeEach(async () => {
  USER += 1;
  resetCalls();
  keypair = await Keypair.generate();
  stub(wallet, "getKeyPair", async () => keypair);
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  restoreStubs();
  errorSpy.mockRestore();
  warnSpy.mockRestore();
});

const at = (data: string, userId = USER) => press(data, { userId });

describe("private key access checks", () => {
  test.each(["cmd_privatekey", "confirm_privatekey"])(
    "%s without a Telegram id only reports the missing id",
    async (data) => {
      await press(data, { userId: 0, chatId: 5, chatType: "private" });

      expect(warnSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual([
        "Missing Telegram ID for show private key",
      ]);
      expect(answers()).toHaveLength(1);
      expect(answers()[0]).not.toContain("Error");
      expect(callsTo("sendMessage").map((call) => call.payload.text)).toEqual([
        MISSING_TELEGRAM_ID_MESSAGE,
      ]);
      expect(errorSpy).not.toHaveBeenCalled();
    },
  );

  test("a failed confirmation screen is logged and answered", async () => {
    failApiMethod("editMessageText", "Forbidden: bot was blocked by the user", 403);
    failApiMethod("sendMessage", "Forbidden: bot was blocked by the user", 403);

    await at("cmd_privatekey");

    expect(errorSpy.mock.calls.map((call: unknown[]) => call[0])).toContain(
      "Error in cmd_privatekey:",
    );
    expect(answers().at(-1)).toBe("❌ Error preparing private key export");
  });

  test("a failed key lookup is logged and answered", async () => {
    await at("cmd_privatekey");
    stub(wallet, "getKeyPair", async () => {
      throw new Error("key store offline");
    });

    await at("confirm_privatekey");

    expect(errorSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      "Error in confirm_privatekey:",
    ]);
    expect(answers().at(-1)).toBe("❌ Error showing private key");
  });
});

describe("private key export", () => {
  test("asks for confirmation before revealing the key", async () => {
    await at("cmd_privatekey");

    expect(lastText()).toContain("⚠️ <b>Reveal private key?</b>");
    expect(buttons(lastMessage())).toEqual([
      { text: "Reveal private key", data: "confirm_privatekey" },
      { text: "Cancel", data: "settings" },
    ]);
    expect(answers().at(-1)).toBe("Confirmation required");
  });

  test("reveals the key once after confirmation and deletes the message after a minute", async () => {
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      ms: number,
    ) => {
      timers.push({ fn, ms });
      return { unref: () => undefined } as any;
    }) as any);

    try {
      await at("cmd_privatekey");
      await at("confirm_privatekey");
    } finally {
      timeoutSpy.mockRestore();
    }

    const secret = Buffer.from(keypair.secretKey).toString("base64");
    const shown = callsTo("sendMessage").at(-1)!;
    expect(shown.payload).toMatchObject({ chat_id: USER, parse_mode: "HTML" });
    expect(shown.payload.text).toBe(
      [
        "🔐 <b>Private Key</b>",
        "",
        "⚠️ <b>Keep This Secret!</b>",
        "Never share your private key with anyone.",
        "Store it securely offline.",
        "",
        `Wallet Address: <code>${keypair.publicKey.toBase58()}</code>`,
        "",
        "<b>Secret Key (Base64):</b>",
        `<span class="tg-spoiler"><code>${secret}</code></span>`,
        "",
        "You can import this key into Phantom, Solflare, or other Solana wallets.",
      ].join("\n"),
    );
    expect(answers().at(-1)).toBe("🔐 Private key shown");

    const deletion = timers.find((timer) => timer.ms === 60_000)!;
    deletion.fn();
    await Bun.sleep(0);
    expect(callsTo("deleteMessage").at(-1)?.payload).toMatchObject({
      chat_id: USER,
      message_id: shown.result.message_id,
    });

    // The confirmation is single-use.
    await at("confirm_privatekey");
    expect(answers().at(-1)).toBe("❌ Confirmation expired. Try again.");
  });

  test("a failed auto-delete is ignored", async () => {
    let deletion: (() => void) | undefined;
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
      deletion = fn;
      return {} as any;
    }) as any);
    try {
      await at("cmd_privatekey");
      await at("confirm_privatekey");
    } finally {
      timeoutSpy.mockRestore();
    }
    failApiMethod("deleteMessage", "Bad Request: message to delete not found");

    deletion!();
    await Bun.sleep(0);

    expect(callsTo("deleteMessage")).toHaveLength(1);
  });

  test("confirming without a pending request is refused", async () => {
    await at("confirm_privatekey");
    expect(answers().at(-1)).toBe("❌ Confirmation expired. Try again.");
  });

  test("a confirmation older than a minute expires", async () => {
    await at("cmd_privatekey");
    const realNow = Date.now();
    const nowSpy = spyOn(Date, "now").mockReturnValue(realNow + 61_000);
    try {
      await at("confirm_privatekey");
    } finally {
      nowSpy.mockRestore();
    }

    expect(answers().at(-1)).toBe("❌ Confirmation expired. Try again.");
    expect(callsTo("sendMessage")).toHaveLength(0);
  });

  test.each([
    [60_000, 1],
    [60_001, 0],
  ] as const)(
    "sends the private reply the expected number of times at %i ms",
    async (age, sends) => {
      vi.useFakeTimers();
      const clock = spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
      try {
        await at("cmd_privatekey");
        clock.mockReturnValue(1_700_000_000_000 + age);
        await at("confirm_privatekey");
        expect(callsTo("sendMessage")).toHaveLength(sends);
      } finally {
        clock.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  test("at most three exports are allowed per hour", async () => {
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(
      (() => ({}) as any) as any,
    );
    try {
      for (let i = 0; i < 3; i++) {
        await at("cmd_privatekey");
        await at("confirm_privatekey");
        expect(answers().at(-1)).toBe("🔐 Private key shown");
      }
      await at("cmd_privatekey");
      await at("confirm_privatekey");
    } finally {
      timeoutSpy.mockRestore();
    }

    expect(answers().at(-1)).toBe("❌ Too many exports. Try again later.");
    expect(callsTo("sendMessage")).toHaveLength(3);
  });

  test("a pending confirmation belongs only to the requester and can be consumed once", async () => {
    vi.useFakeTimers();
    try {
      await at("cmd_privatekey");
      await at("confirm_privatekey", USER + 1_000_000);
      expect(answers().at(-1)).toBe("❌ Confirmation expired. Try again.");
      expect(callsTo("sendMessage")).toHaveLength(0);

      await Promise.all([at("confirm_privatekey"), at("confirm_privatekey")]);
      const sent = callsTo("sendMessage");
      expect(sent).toHaveLength(1);
      expect(sent[0]?.payload).toMatchObject({ chat_id: USER, parse_mode: "HTML" });
      expect(answers().slice(-2)).toContain("🔐 Private key shown");
      expect(answers().slice(-2)).toContain("❌ Confirmation expired. Try again.");
    } finally {
      vi.useRealTimers();
    }
  });

  test("a fourth export is refused until the exact one-hour boundary", async () => {
    vi.useFakeTimers();
    const start = 1_730_000_000_000;
    const clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      for (let request = 0; request < 3; request += 1) {
        await at("cmd_privatekey");
        await at("confirm_privatekey");
      }
      clock.mockReturnValue(start + 3_599_999);
      await at("cmd_privatekey");
      await at("confirm_privatekey");
      expect(answers().at(-1)).toBe("❌ Too many exports. Try again later.");
      expect(callsTo("sendMessage")).toHaveLength(3);

      clock.mockReturnValue(start + 3_600_000);
      await at("confirm_privatekey");
      expect(answers().at(-1)).toBe("❌ Confirmation expired. Try again.");
      await at("cmd_privatekey");
      await at("confirm_privatekey");
      expect(answers().at(-1)).toBe("🔐 Private key shown");
      expect(callsTo("sendMessage")).toHaveLength(4);
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  test("both steps are refused outside private chats", async () => {
    await press("cmd_privatekey", { userId: USER, chatId: -77 });
    expect(answers().at(-1)).toBe("❌ Private key only available in private chat");

    await press("confirm_privatekey", { userId: USER, chatId: -77 });
    expect(answers().at(-1)).toBe("❌ Private key only available in private chat");
    expect(callsTo("sendMessage")).toHaveLength(0);
  });

  test("a wallet failure is acknowledged with an error", async () => {
    stub(wallet, "getKeyPair", async () => {
      throw new Error("keystore unavailable");
    });

    await at("cmd_privatekey");
    await at("confirm_privatekey");

    expect(answers().at(-1)).toBe("❌ Error showing private key");
    expect(callsTo("sendMessage")).toHaveLength(0);
  });
});
