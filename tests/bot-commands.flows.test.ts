import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { fake } from "./helpers/fakes";
import type { Context } from "grammy";
import type { TokenManager } from "../src/utils/token-manager";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bot, InputFile } from "grammy";
import { Keypair, PublicKey } from "#solana";
import {
  bot,
  botModule,
  callsTo,
  lastCall,
  lastText,
  messageCalls,
  messageIdOf,
  messageText,
  overrideApiMethod,
  press,
  buttons,
  resetCalls,
  restoreStubs,
  sendText,
  stub,
  texts,
  useBotHarness,
  wallet,
} from "./helpers/bot-harness";
import { buyAlertStartPayload } from "../src/services/buy-alerts/keyboard";
import { WSOL_MINT } from "../src/utils/constants";
import { MISSING_TELEGRAM_ID_MESSAGE } from "../src/utils/context-helpers";
import type { WalletManager } from "../src/utils/wallet";

useBotHarness();

let USER = 61_000;
const LAMPORTS = 1_000_000_000;
let recipient: string;
let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
let savedTokenManager: any;
let parseResult: any;
let parseAmount: ReturnType<typeof mock>;

beforeEach(async () => {
  USER += 1;
  resetCalls();
  recipient = (await Keypair.generate()).publicKey.toBase58();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  savedTokenManager = botModule.__test_getTokenManager();
  parseResult = {
    success: true,
    data: {
      amount: 2 * LAMPORTS,
      isSol: true,
      formattedAmount: "2 SOL",
      tokenMint: WSOL_MINT,
      tokenTicker: "SOL",
      tokenWasSpecified: true,
    },
  };
  parseAmount = mock(async () => parseResult);
  botModule.__test_setTokenManager({
    parseAmount,
    resolveSwapToken: async (mint: string) => ({
      token_mint: mint,
      token_ticker: "BONK",
      decimals: 5,
    }),
    getAllKnownTokensWithMetadata: () => [],
    resolveGameTokenContext: async (_chat: number, token: string) =>
      token === "BONK"
        ? { success: true, tokenMint: "BonkMint", tokenTicker: "BONK", decimals: 5 }
        : { success: false },
  } as any);
  stub(wallet, "getBalance", async () => 5 * LAMPORTS);
  stub(wallet, "getTokenBalance", async () => 10_000_000);
});

afterEach(() => {
  botModule.__test_setTokenManager(savedTokenManager);
  restoreStubs();
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

describe("/withdraw", () => {
  const withdraw = (args: string) => sendText(`/withdraw ${args}`.trim(), { userId: USER });

  test("explains usage and rejects invalid addresses", async () => {
    await withdraw("");
    expect(lastText()).toContain("Usage: /withdraw &lt;address&gt; &lt;amount&gt;");

    await withdraw("not-an-address 1");
    expect(lastText()).toBe("Invalid wallet address. Please provide a valid Solana address.");
  });

  test("/wh is a short name for /withdraw", async () => {
    await sendText("/wh", { userId: USER });

    expect(lastText()).toContain("Usage: /withdraw &lt;address&gt; &lt;amount&gt;");
  });

  test("all/max only works for SOL", async () => {
    await withdraw(`${recipient} all BONK`);
    expect(lastText()).toContain("`all` is only supported for SOL");
  });

  test("withdrawing everything with no SOL is refused", async () => {
    stub(wallet, "getBalance", async () => 0);
    await withdraw(`${recipient} max`);
    expect(lastText()).toBe("Your wallet has no SOL available to withdraw.");
  });

  test("withdraws the whole SOL balance with a Solscan link", async () => {
    const withdrawAll = mock(async () => ({
      signature: "all-sig",
      totalLamportsSent: 4 * LAMPORTS,
    }));
    stub(wallet, "withdrawAllSol", withdrawAll);

    await withdraw(`${recipient} ALL sol`);

    expect(String((withdrawAll.mock.calls[0] as any[])[1])).toBe(recipient);
    expect(texts()).toContain("⏳ SOL withdrawal…");
    expect(lastText()).toContain("4 SOL is on its way.");
  });

  test("reports a failed full withdrawal", async () => {
    stub(wallet, "withdrawAllSol", async () => {
      throw new Error("rpc down");
    });

    await withdraw(`${recipient} all`);

    expect(
      errorSpy.mock.calls.some((call: unknown[]) => call[0] === "Error in withdraw command:"),
    ).toBe(true);
  });

  test("rejects an amount that cannot be parsed", async () => {
    parseResult = { success: false, error: "invalid_amount" };
    await withdraw(`${recipient} lots`);
    expect(lastText()).toContain("Please provide a valid amount greater than 0.");
  });

  test("sends SOL amounts natively", async () => {
    const transferSol = mock(async () => "sol-sig");
    stub(wallet, "transferSol", transferSol);

    await withdraw(`${recipient} 2 SOL`);

    // SOL is not a game token, so the amount is read like a tip, not a bet.
    expect(parseAmount.mock.calls[0]).toEqual([
      ["/withdraw", recipient, "2", "SOL"],
      2,
      USER,
      "tip",
    ]);
    expect((transferSol.mock.calls[0] as any[])[2]).toBe(2 * LAMPORTS);
    expect(lastText()).toContain("✅ Withdrawal of 2 SOL sent");
  });

  const onMainnet = async (run: () => Promise<unknown>) => {
    const original = process.env["RPC_URL"];
    process.env["RPC_URL"] = "https://api.mainnet-beta.solana.com";
    try {
      await run();
    } finally {
      if (original === undefined) Reflect.deleteProperty(process.env, "RPC_URL");
      else process.env["RPC_URL"] = original;
    }
  };
  const confirmation = (text: string, linked: boolean) => {
    const progress = callsTo("sendMessage").at(0);
    return {
      chat_id: USER,
      message_id: messageIdOf(progress),
      text,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: linked },
    };
  };

  test("mainnet withdrawals link to the transaction on Solscan", async () => {
    // The signature is trimmed before it goes into the link.
    stub(wallet, "transferSol", async () => " mainnet-sig\n");

    await onMainnet(() => withdraw(`${recipient} 2 SOL`));

    expect(lastCall("editMessageText")?.payload).toEqual(
      confirmation(
        '✅ Withdrawal of 2 SOL sent\n\n<a href="https://solscan.io/tx/mainnet-sig">🔗 View transaction</a>',
        true,
      ),
    );
    expect(logSpy).toHaveBeenCalledWith(
      "🔗 Generated Solscan URL: https://solscan.io/tx/mainnet-sig",
    );
  });

  test("a withdrawal on a network Solscan cannot show is confirmed without a link", async () => {
    stub(wallet, "transferSol", async () => "local-sig");

    const command = await withdraw(`${recipient} 2 SOL`);

    expect(callsTo("sendMessage").at(0)?.payload).toMatchObject({
      text: "⏳ Withdrawal of 2 SOL…",
      reply_to_message_id: command,
    });
    expect(lastCall("editMessageText")?.payload).toEqual(
      confirmation("✅ Withdrawal of 2 SOL sent", false),
    );
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    "a confirmed command withdrawal keeps its signature when Telegram cannot edit the result (reply also fails: %s)",
    async (failReply) => {
      const transfer = mock(async () => "command-confirmed-signature");
      stub(wallet, "transferSol", transfer);
      overrideApiMethod("editMessageText", ({ text, message_id, chat_id }) =>
        typeof text === "string" && text.includes("Withdrawal of 2 SOL sent")
          ? { ok: false, error_code: 400, description: "Bad Request: message can't be edited" }
          : { message_id, chat: { id: chat_id }, date: 1, text },
      );
      if (failReply) {
        overrideApiMethod("sendMessage", ({ text, chat_id }) =>
          typeof text === "string" && text.startsWith("Transaction confirmed.")
            ? { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }
            : { message_id: 500_025, chat: { id: chat_id }, date: 1, text },
        );
      }
      await withdraw(`${recipient} 2 SOL`);
      expect(transfer).toHaveBeenCalledTimes(1);
      expect(lastText()).toBe(
        "Transaction confirmed. Do not retry.\nSignature: command-confirmed-signature",
      );
      expect(texts().some((text) => /didn.t go through|Try again/.test(text))).toBe(false);
      if (failReply) {
        expect(errorSpy.mock.calls).toContainEqual([
          "Could not reply with confirmed transaction signature:",
          "command-confirmed-signature",
          expect.objectContaining({ error_code: 403 }),
        ]);
      }
    },
  );

  test("a full withdrawal on mainnet shows its own message and the link", async () => {
    stub(wallet, "withdrawAllSol", async () => ({
      signature: " all-sig ",
      totalLamportsSent: 4 * LAMPORTS,
    }));

    await onMainnet(() => withdraw(`${recipient} all`));

    expect(lastCall("editMessageText")?.payload).toEqual(
      confirmation(
        '✅ <b>Withdrawal sent</b>\n\n4 SOL is on its way.\n\n<a href="https://solscan.io/tx/all-sig">🔗 View transaction</a>',
        true,
      ),
    );
  });

  test("sends token amounts and reports shortfalls by ticker", async () => {
    parseResult = {
      success: true,
      data: {
        amount: 5_000_000,
        isSol: false,
        formattedAmount: "50 BONK",
        tokenMint: "BonkMint",
        tokenTicker: "BONK",
        decimals: 5,
        tokenWasSpecified: true,
      },
    };
    const transferToken = mock(
      async (..._args: Parameters<WalletManager["transferToken"]>) => "token-sig",
    );
    stub(wallet, "transferToken", transferToken);

    await withdraw(`${recipient} 50 BONK`);
    expect(transferToken.mock.calls).toEqual([
      [
        BigInt(USER),
        new PublicKey(recipient),
        5_000_000,
        "BonkMint",
        undefined,
        { expectedDecimals: 5 },
      ],
    ]);

    stub(wallet, "getTokenBalance", async () => 1);
    await withdraw(`${recipient} 50 BONK`);
    expect(lastText()).toBe("❌ Not enough BONK. Deposit more with /deposit or lower the amount.");
  });

  test("a user without a Telegram id only gets the identity error", async () => {
    const transferSol = mock(async () => "sol-sig");
    stub(wallet, "transferSol", transferSol);

    await sendText(`/withdraw ${recipient} 2`, { userId: 0 });

    expect(texts()).toEqual([MISSING_TELEGRAM_ID_MESSAGE]);
    expect(parseAmount).not.toHaveBeenCalled();
    expect(transferSol).not.toHaveBeenCalled();
  });

  test("line breaks before the amount and the token are ignored", async () => {
    const withdrawAll = mock(async () => ({ signature: "all-sig", totalLamportsSent: LAMPORTS }));
    stub(wallet, "withdrawAllSol", withdrawAll);

    await withdraw(`${recipient} \nall \nsol`);

    expect(withdrawAll).toHaveBeenCalledTimes(1);
  });

  test("a wallet that cannot be read is reported", async () => {
    stub(wallet, "getKeyPair", async () => {
      throw new Error("rpc down");
    });
    const transferSol = mock(async () => "sol-sig");
    stub(wallet, "transferSol", transferSol);

    await withdraw(`${recipient} 2`);

    expect(texts()).toHaveLength(1);
    expect(errorSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      "Error in withdraw command:",
    ]);
    expect(transferSol).not.toHaveBeenCalled();
  });

  test("a failed transfer is reported", async () => {
    stub(wallet, "transferSol", async () => {
      throw new Error("Jupiter error: no route found");
    });

    await withdraw(`${recipient} 2`);

    expect(messageCalls().some((call) => messageText(call).includes("No swap route"))).toBe(true);
  });
});

describe("refused commands in a group", () => {
  const GROUP = -61_500;
  const COMMAND = 61_501;
  const inGroup = (text: string) =>
    sendText(text, { userId: USER, chatId: GROUP, messageId: COMMAND });
  const expectSenderOnly = (text: unknown) => {
    expect(lastCall("sendMessage")?.payload).toEqual({
      chat_id: GROUP,
      text,
      parse_mode: "HTML",
      reply_to_message_id: COMMAND,
      ephemeral_message_parameters: { receiver_user_id: USER },
    });
  };
  const INVALID_ADDRESS = "Invalid wallet address. Please provide a valid Solana address.";

  test("/withdraw usage reaches only the sender", async () => {
    await inGroup("/withdraw");
    expectSenderOnly(
      "Usage: /withdraw &lt;address&gt; &lt;amount&gt; [TOKEN|USD] (or use $ for USD, e.g. /withdraw &lt;address&gt; $10 WBTC)",
    );
  });

  test("/withdraw with an empty address reaches only the sender", async () => {
    await inGroup("/withdraw  1 SOL");
    expectSenderOnly(INVALID_ADDRESS);
  });

  test("/withdraw with an invalid address reaches only the sender", async () => {
    await inGroup("/withdraw not-an-address 1");
    expectSenderOnly(INVALID_ADDRESS);
  });

  test("/withdraw all of an SPL token reaches only the sender", async () => {
    await inGroup(`/withdraw ${recipient} all BONK`);
    expectSenderOnly(
      "Use a numeric amount when withdrawing SPL tokens. `all` is only supported for SOL.",
    );
  });

  test("/withdraw all without SOL reaches only the sender", async () => {
    stub(wallet, "getBalance", async () => 0);
    await inGroup(`/withdraw ${recipient} max`);
    expectSenderOnly("Your wallet has no SOL available to withdraw.");
  });

  test("/withdraw with an unreadable amount reaches only the sender", async () => {
    parseResult = { success: false, error: "invalid_amount" };
    await inGroup(`/withdraw ${recipient} lots`);
    expectSenderOnly("Please provide a valid amount greater than 0.");
  });

  test("/withdraw usage from an anonymous admin is answered as usual", async () => {
    await bot.handleUpdate({
      update_id: 61_502,
      message: {
        message_id: COMMAND,
        date: Math.floor(Date.now() / 1000),
        chat: { id: GROUP, type: "supergroup", title: "Test Group" },
        from: { id: 1087968824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" },
        sender_chat: { id: GROUP, type: "supergroup", title: "Test Group" },
        text: "/withdraw",
        entities: [{ type: "bot_command", offset: 0, length: 9 }],
      },
    } as any);

    expect(lastCall("sendMessage")?.payload).toEqual({
      chat_id: GROUP,
      text: "Usage: /withdraw &lt;address&gt; &lt;amount&gt; [TOKEN|USD] (or use $ for USD, e.g. /withdraw &lt;address&gt; $10 WBTC)",
      parse_mode: "HTML",
      reply_to_message_id: COMMAND,
    });
  });

  test("/public with an unknown filter reaches only the sender", async () => {
    await inGroup("/public coinflip giveaway");
    expectSenderOnly(
      "Usage: <code>/public [coinflip|giveaway] [TICKER]</code>\nExample: <code>/public coinflip TIMBA</code>",
    );
  });
});

describe("/start buy-alert deep links", () => {
  test("opens the swap screen for the alerted token in private chats", async () => {
    stub(wallet, "getAllWalletTokenBalances", async () => []);

    await sendText(
      `/start ${buyAlertStartPayload("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263")}`,
      { userId: USER },
    );

    expect(lastText()).toContain("💱 <b>Swap Amount</b>");
    expect(lastText()).toContain("<b>To:</b> BONK");
  });

  test("in a group chat the link only opens the wallet", async () => {
    stub(wallet, "getAllWalletTokenBalances", async () => []);

    await sendText("/start", { userId: USER, chatId: -USER });
    const walletScreen = texts();
    expect(walletScreen.length).toBeGreaterThan(0);
    resetCalls();

    await sendText(
      `/start ${buyAlertStartPayload("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263")}`,
      {
        userId: USER,
        chatId: -USER,
      },
    );

    expect(texts()).toEqual(walletScreen);
  });

  test("explains when the token cannot be bought", async () => {
    await sendText(`/start ${buyAlertStartPayload(WSOL_MINT)}`, { userId: USER });
    expect(lastText()).toBe("This token isn't available to buy here.");
  });
});

describe("/cf error handling", () => {
  test("apologises only to the sender when the coinflip handler throws", async () => {
    const game = await import("../src/handlers/game");
    const spy = spyOn(game, "handleCoinflipCommand").mockImplementation((async () => {
      throw new Error("boom");
    }) as any);
    try {
      await sendText("/cf", { userId: USER, chatId: -USER, messageId: 61_601 });
    } finally {
      spy.mockRestore();
    }

    expect(lastCall("sendMessage")?.payload).toEqual({
      chat_id: -USER,
      text: "❌ Error setting up coinflip game. Please try again.",
      reply_to_message_id: 61_601,
      ephemeral_message_parameters: { receiver_user_id: USER },
    });
    expect(errorSpy.mock.calls).toEqual([["Error in coinflip command:", new Error("boom")]]);
  });
});

describe("EVM integration hooks", () => {
  test("maps Solana chat defaults onto EVM games", () => {
    const chatDb = botModule.__test_getChatDatabase();
    chatDb.upsertChatGameSettings(-USER, { giveaway_max_players: 12, timeout_seconds: 900 });

    expect(botModule.__test_evmGameDefaults(-USER, "giveaway")).toMatchObject({
      maxPlayers: 12,
      timeout: 900,
    });
    expect(botModule.__test_evmGameDefaults(-USER - 1, "coinflip").maxPlayers).toBe(2);
    expect(botModule.__test_evmGameDefaults(-USER - 1, "giveaway").maxPlayers).toBe(10);
  });

  test("resolves Solana tokens for the EVM token prompt", async () => {
    expect(await botModule.__test_resolveEvmSolanaToken("BONK", -1)).toEqual({
      address: "BonkMint",
      symbol: "BONK",
    });
    expect(await botModule.__test_resolveEvmSolanaToken("NOPE", -1)).toBeNull();
  });

  test("the EVM token prompt resolves the token as a game token of the chat", async () => {
    const resolveGameTokenContext = mock(async (..._args: unknown[]) => ({ success: false }));
    botModule.__test_setTokenManager(fake<TokenManager>({ resolveGameTokenContext }));

    await botModule.__test_resolveEvmSolanaToken("BONK", -7);

    expect(resolveGameTokenContext.mock.calls).toEqual([[-7, "BONK", "game"]]);
  });

  test("dispatches game commands back to the Solana handlers", async () => {
    const handled: string[] = [];
    const game = await import("../src/handlers/game");
    const spy = spyOn(game, "handleCoinflipCommand").mockImplementation(async (ctx) => {
      handled.push(String(ctx.message?.text));
    });
    try {
      for (const text of ["/coinflip@bot 5", "/cf 5", "/CF"]) {
        await botModule.__test_dispatchSolanaGameCommand(fake<Context>({ message: { text } }));
      }
      // Other game commands go to the giveaway handler, not to the coinflip one.
      await botModule
        .__test_dispatchSolanaGameCommand(fake<Context>({ message: { text: "/ga 5" } }))
        .catch(() => {});
    } finally {
      spy.mockRestore();
    }
    expect(handled).toEqual(["/coinflip@bot 5", "/cf 5", "/CF"]);
  });

  test("the EVM runtime is only created when configured", () => {
    expect(botModule.createEvmRuntime(new Bot("1:x"), undefined)).toBeUndefined();

    const folder = mkdtempSync(join(tmpdir(), "evm-runtime-"));
    writeFileSync(join(folder, "token"), "t", { mode: 0o600 });
    writeFileSync(
      join(folder, "config.json"),
      JSON.stringify({
        chainId: 31337,
        address: `0x${"11".repeat(20)}`,
        version: "0.1.0",
        name: "Anvil",
        rpcUrls: ["http://127.0.0.1:1"],
        oracleUrl: "http://127.0.0.1:1",
        oracleTokenFile: join(folder, "token"),
        database: join(folder, "db.sqlite"),
        webUrl: "http://localhost/",
        confirmations: 2,
      }),
    );
    const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation((() => ({
      unref() {},
    })) as any);
    try {
      const runtime = botModule.createEvmRuntime(new Bot("1:x"), join(folder, "config.json"))!;
      expect(runtime.network(-1).name).toBe("Anvil");
      runtime.stop();
      runtime.service.store.close();

      // With no file argument, the configuration file comes from the environment.
      process.env["EVM_BOT_CONFIG_FILE"] = join(folder, "config.json");
      const fromEnvironment = botModule.createEvmRuntime(new Bot("1:x"))!;
      expect(fromEnvironment.network(-1).name).toBe("Anvil");
      fromEnvironment.stop();
      fromEnvironment.service.store.close();
    } finally {
      delete process.env["EVM_BOT_CONFIG_FILE"];
      intervalSpy.mockRestore();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

test("Wrapped launches once from the admin preview with a direct Mini App button", async () => {
  const admins = process.env["BOT_ADMIN_TELEGRAM_IDS"];
  try {
    process.env["BOT_ADMIN_TELEGRAM_IDS"] = String(USER);
    const choose = async () => {
      await sendText("/wrappedlaunch", { userId: USER });
      const picker = lastCall("sendMessage")!.payload.reply_markup.keyboard[0][0].request_chat;
      expect(picker.bot_is_member).toBe(true);
      await bot.handleUpdate({
        update_id: 90123,
        message: {
          message_id: 234,
          date: Math.floor(Date.now() / 1000),
          from: { id: USER, is_bot: false, first_name: "Tester" },
          chat: { id: USER, type: "private", first_name: "Tester" },
          chat_shared: { request_id: picker.request_id, chat_id: -90123 },
        },
      });
    };
    overrideApiMethod("getChat", () => ({
      id: -90123,
      type: "channel",
      title: "Wrong destination",
    }));
    await choose();
    expect(lastText()).toContain("not a group");
    resetCalls();
    await choose();
    const confirm = lastCall("sendMessage");
    const action = buttons(confirm)[0]!.data;
    expect(action).toStartWith("wrapped:post:");
    await press("other:" + action, { userId: USER, messageId: messageIdOf(confirm) });
    expect(callsTo("answerCallbackQuery")).toHaveLength(0);
    await press(action, { userId: USER, messageId: messageIdOf(confirm) });
    expect(callsTo("sendPhoto")).toHaveLength(2);
    for (const photo of callsTo("sendPhoto")) {
      expect(photo.payload.photo).toBeInstanceOf(InputFile);
      expect(photo.payload.photo.filename).toBe("wrapped-2026.png");
      expect(photo.payload.reply_markup.inline_keyboard[0][0].url).toEndWith(
        "/wrapped?startapp=wrapped_2026",
      );
    }
    expect(lastCall("sendPhoto")?.payload.chat_id).toBe(-90123);
  } finally {
    if (admins === undefined) Reflect.deleteProperty(process.env, "BOT_ADMIN_TELEGRAM_IDS");
    else process.env["BOT_ADMIN_TELEGRAM_IDS"] = admins;
  }
});
