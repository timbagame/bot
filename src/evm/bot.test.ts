import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Bot, GrammyError, type Context } from "grammy";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { registerEvmBot, gameCallback } from "./bot";
import type { EvmAction } from "./store";
import { itemAt } from "../../tests/helpers/fakes";

const address = `0x${"11".repeat(20)}` as Address;
const tokenAddress = `0x${"22".repeat(20)}` as Address;
const usdcAddress = `0x${"33".repeat(20)}` as Address;
const recipient = `0x${"44".repeat(20)}` as Address;
const gameId = `0x${"55".repeat(32)}` as Hex;
const token = { address: tokenAddress, symbol: "TEST", decimals: 18, minimumAmount: "1" };
const usdc = { address: usdcAddress, symbol: "USDC", decimals: 6, minimumAmount: "1000" };
const metadataValue = {
  chainId: 31337,
  address,
  version: "0.1.0" as const,
  confirmations: 2,
  tokens: [token, usdc],
};

type Call = { method: string; payload: any };

type Harness = Awaited<ReturnType<typeof createHarness>>;

const createHarness = async (
  options: {
    resolveSolana?: (value: string | undefined) => { address: string; symbol: string } | null;
  } = {},
) => {
  const folder = mkdtempSync(join(tmpdir(), "evm-bot-"));
  writeFileSync(join(folder, "token"), "test-token", { mode: 0o600 });
  writeFileSync(
    join(folder, "config.json"),
    JSON.stringify({
      chainId: 31337,
      address,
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
  const bot = new Bot<Context>("123:test", {
    botInfo: {
      id: 123,
      is_bot: true,
      first_name: "Test",
      username: "TestBot",
      can_join_groups: true,
      can_read_all_group_messages: true,
      supports_inline_queries: false,
    } as any,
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
      return { ok: true, result: { status: memberStatus, user: { id: 1 } } } as any;
    }
    return {
      ok: true,
      result: method.startsWith("send")
        ? { message_id: ++messageId, date: 1, chat: { id: 1, type: "private", first_name: "T" } }
        : true,
    } as any;
  });
  const solanaDispatched: string[] = [];
  // Keep the background refresh timer out of the tests; they call refresh() directly.
  let intervalCallback: (() => void) | undefined;
  const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void) => {
    intervalCallback = fn;
    return { unref() {} };
  }) as any);
  const runtime = registerEvmBot(
    bot,
    join(folder, "config.json"),
    undefined,
    async (value) => options.resolveSolana?.(value) ?? null,
    async (ctx) => {
      solanaDispatched.push(ctx.message?.text ?? "");
    },
  );
  intervalSpy.mockRestore();
  const fallthrough: string[] = [];
  bot.on("message", (ctx) => {
    fallthrough.push(ctx.message.text ?? "");
  });
  const metadata = spyOn(runtime.service, "metadata").mockResolvedValue(metadataValue as any);
  const balances = new Map<string, bigint>();
  const client = runtime.service.client as any;
  const readContract = spyOn(client, "readContract").mockImplementation((async (args: any) => {
    if (args.functionName === "balanceOf") return balances.get(args.args[0]) ?? 10n ** 30n;
    if (args.functionName === "config") return [0n, 600n];
    throw new Error(`unexpected read ${args.functionName}`);
  }) as any);
  const getBalance = spyOn(client, "getBalance").mockResolvedValue((10n ** 18n) as never);
  const getBlock = spyOn(client, "getBlock").mockResolvedValue({ timestamp: 1_000n } as never);

  let id = 0;
  const chats = {
    private: { id: 1, type: "private", first_name: "T" },
    group: { id: -100, type: "supergroup", title: "G" },
  } as const;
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
        chat: chats[options.chat ?? "private"] as any,
        from: { id: options.from ?? 1, is_bot: false, first_name: "T" },
        text: value,
        ...(options.replyTo ? { reply_to_message: options.replyTo as any } : {}),
        ...(options.externalReply ? { external_reply: options.externalReply as any } : {}),
        entities: value.startsWith("/")
          ? [{ type: "bot_command", offset: 0, length: value.split(" ")[0]!.length }]
          : undefined,
      },
    });
    return updateId;
  };
  const click = async (
    data: string,
    options: { chat?: keyof typeof chats; from?: number; message?: number } = {},
  ) => {
    await bot.handleUpdate({
      update_id: ++id,
      callback_query: {
        id: String(id),
        chat_instance: "test",
        from: { id: options.from ?? 1, is_bot: false, first_name: "T" },
        data,
        message: {
          message_id: options.message ?? messageId,
          date: 1,
          chat: chats[options.chat ?? "private"] as any,
          text: "menu",
        },
      },
    });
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
    solanaDispatched,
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

const oldMnemonic = process.env.MNEMONIC;
const oldMnemonicFile = process.env.MNEMONIC_FILE;
let h: Harness;

beforeEach(async () => {
  delete process.env.MNEMONIC_FILE;
  process.env.MNEMONIC = "test test test test test test test test test test test junk";
  h = await createHarness();
});

afterEach(() => {
  h.cleanup();
  if (oldMnemonic === undefined) delete process.env.MNEMONIC;
  else process.env.MNEMONIC = oldMnemonic;
  if (oldMnemonicFile === undefined) delete process.env.MNEMONIC_FILE;
  else process.env.MNEMONIC_FILE = oldMnemonicFile;
});

const useEvm = (chat = 1) => h.store.setNetwork(String(chat), "evm");

describe("EVM command routing", () => {
  test("commands stay on Solana until the chat selects the EVM network", async () => {
    await h.text("/balance");
    expect(h.fallthrough).toEqual(["/balance"]);
    await h.text("/invite 0x12 34");
    expect(h.fallthrough).toEqual(["/balance", "/invite 0x12 34"]);
  });

  test("unknown tokens are rejected when the oracle is offline", async () => {
    h.metadata.mockRejectedValue(new Error("offline"));
    await h.text("/cf 1 usdc");
    expect(h.replies().at(-1)).toContain("Token lookup is temporarily unavailable");
  });

  test("tokens missing on both networks are rejected", async () => {
    await h.text("/cf 1 DOGE");
    expect(h.replies().at(-1)).toBe("Token unavailable. Check its symbol or address.");
  });

  test("an EVM-only token routes to the EVM handler", async () => {
    await h.text("/cf 1 TEST");
    expect(h.fallthrough).toEqual([]);
    expect(h.replies().at(-1)).toBe("⏳ Creating game…");
    expect(h.store.pending()).toHaveLength(1);
  });

  test("withdrawals route by token and need the oracle for ERC-20 symbols", async () => {
    h.metadata.mockRejectedValue(new Error("offline"));
    await h.text(`/withdraw ${recipient} 1 TEST`);
    expect(h.replies().at(-1)).toContain("Token lookup is temporarily unavailable");

    h.metadata.mockResolvedValue(metadataValue as any);
    await h.text(`/withdraw ${recipient} 0.5 TEST`);
    expect(h.replies().at(-1)).toContain(`Withdraw 0.5 TEST on Anvil to ${recipient}?`);

    await h.text(`/withdraw ${recipient} 0.5 SOL`);
    expect(h.fallthrough).toEqual([`/withdraw ${recipient} 0.5 SOL`]);
  });
});

describe("EVM token choice between networks", () => {
  beforeEach(async () => {
    h.cleanup();
    h = await createHarness({
      resolveSolana: (value) =>
        value === undefined
          ? { address: "sol-default", symbol: "SOL" }
          : value.toLowerCase() === "usdc"
            ? { address: "sol-usdc", symbol: "USDC" }
            : value.toLowerCase() === "only"
              ? { address: "sol-only", symbol: "ONLY" }
              : null,
    });
  });

  const askChoice = async () => {
    const updateId = await h.text("/cf 1 usdc");
    const prompt = h.calls.filter((c) => c.method === "sendMessage").at(-1)!;
    expect(prompt.payload.text).toBe("Choose the token for this game:");
    return { updateId, keyboard: prompt.payload.reply_markup.inline_keyboard[0] };
  };

  test("stale or foreign choices are refused", async () => {
    await h.click("game_choice:999:evm");
    expect(h.answers().at(-1)).toBe("Selection unavailable.");

    const { keyboard } = await askChoice();
    await h.click(keyboard[1].callback_data, { from: 2 });
    expect(h.answers().at(-1)).toBe("Only the creator can choose.");
  });

  test("choosing Solana replays the command through the Solana handler", async () => {
    const { keyboard } = await askChoice();
    await h.click(keyboard[0].callback_data);
    expect(h.solanaDispatched).toEqual(["/cf 1 sol-usdc"]);
    expect(h.calls.at(-1)!.method).toBe("editMessageReplyMarkup");
  });

  test("whoever a coinflip names is not its token, wherever the name goes", async () => {
    for (const [text, replayed] of [
      ["/cf 1 usdc @ana", "/cf 1 sol-usdc @ana"],
      ["/cf 1 @ana usdc", "/cf 1 @ana sol-usdc"],
      ["/cf @ana 1 usdc", "/cf @ana 1 sol-usdc"],
      ["/cf usdc @ana", "/cf sol-usdc @ana"],
    ]) {
      await h.text(text!);
      const prompt = h.calls.filter((c) => c.method === "sendMessage").at(-1)!;
      expect(prompt.payload.text).toBe("Choose the token for this game:");
      await h.click(prompt.payload.reply_markup.inline_keyboard[0][0].callback_data);
      expect(h.solanaDispatched.at(-1)).toBe(replayed);
    }
  });

  test("no one a coinflip names is its token, however many are named", async () => {
    for (const [text, replayed] of [
      ["/cf 1 @ana @bo usdc", "/cf 1 @ana @bo sol-usdc"],
      ["/cf 1 @ana usdc @bo", "/cf 1 @ana sol-usdc @bo"],
      ["/cf @ana @bo 1 usdc", "/cf @ana @bo 1 sol-usdc"],
    ]) {
      await h.text(text!);
      const prompt = h.calls.filter((c) => c.method === "sendMessage").at(-1)!;
      expect(prompt.payload.text).toBe("Choose the token for this game:");
      await h.click(prompt.payload.reply_markup.inline_keyboard[0][0].callback_data);
      expect(h.solanaDispatched.at(-1)).toBe(replayed);
    }
  });

  test("a giveaway still reads a name where its token goes", async () => {
    await h.text("/ga 1 @ana");
    expect(h.replies().at(-1)).toBe("Token unavailable. Check its symbol or address.");
  });

  test("choosing the EVM token creates the game there, and the first choice sticks", async () => {
    const { keyboard } = await askChoice();
    await h.click(keyboard[1].callback_data);
    expect(h.store.pending()).toHaveLength(1);
    expect(JSON.parse(itemAt(h.store.pending(), 0).body).token).toBe(usdcAddress);

    await h.click(keyboard[0].callback_data);
    expect(h.solanaDispatched).toEqual([]);
  });

  test("the default token of the preferred network skips the prompt", async () => {
    useEvm();
    h.store.setToken("1", usdcAddress);
    await h.text("/cf 1 usdc");
    expect(h.replies()).not.toContain("Choose the token for this game:");
    expect(h.store.pending()).toHaveLength(1);
  });

  test("a Solana-only withdrawal stays on Solana even when EVM is preferred", async () => {
    useEvm();
    const command = `/withdraw ${recipient} 1 ONLY`;

    await h.text(command);

    expect(h.fallthrough).toEqual([command]);
    expect(h.replies()).toEqual([]);
    expect(h.calls.some(({ method }) => method === "editMessageReplyMarkup")).toBe(false);
  });

  test("withdrawals of a token available on both networks follow the chat preference", async () => {
    const command = `/withdraw ${recipient} 1 USDC`;
    await h.text(command);
    expect(h.fallthrough).toEqual([command]);
    expect(h.replies()).toEqual([]);

    useEvm();
    await h.text(command);
    expect(h.fallthrough).toEqual([command]);
    expect(h.replies().at(-1)).toContain(`Withdraw 1 USDC on Anvil to ${recipient}?`);
  });
});

describe("network and token settings", () => {
  test("group members cannot change settings", async () => {
    await h.click("game_network:evm", { chat: "group" });
    expect(h.answers().at(-1)).toBe("Only group admins can change the network.");
    await h.click("game_token:" + tokenAddress, { chat: "group" });
    expect(h.answers().at(-1)).toBe("Only group admins can change the token.");
    expect(h.store.network("-100")).toBe("solana");
  });

  test("admins switch the chat network", async () => {
    h.setMemberStatus("administrator");
    await h.click("game_network:evm", { chat: "group" });
    expect(h.store.network("-100")).toBe("evm");
    expect(h.replies().at(-1)).toContain("Network: Anvil");
    await h.click("game_network", { chat: "group" });
    expect(h.replies().at(-1)).toContain("Network: Anvil");
    await h.click("game_network:solana");
    expect(h.replies().at(-1)).toContain("Network: Solana");
  });

  test("the token menu lists tokens and stores the chosen default", async () => {
    await h.click("game_network_token");
    expect(h.replies().at(-1)).toContain("Default token on Anvil: TEST");

    await h.click(`game_token:${usdcAddress}`);
    expect(h.store.token("1")).toBe(usdcAddress);
    expect(h.store.network("1")).toBe("evm");
    expect(h.replies().at(-1)).toContain("Default token on Anvil: USDC");

    await h.click(`game_token:${recipient}`);
    expect(h.answers().at(-1)).toBe("Token settings are temporarily unavailable.");
  });

  test("group admins can change the chat's default token", async () => {
    h.setMemberStatus("creator");
    await h.click(`game_token:${usdcAddress}`, { chat: "group" });
    expect(h.store.token("-100")).toBe(usdcAddress);
    expect(h.store.network("-100")).toBe("evm");
    expect(h.replies().at(-1)).toContain("Default token on Anvil: USDC");
  });
});

describe("EVM wallet commands", () => {
  test("the wallet opens only in private chats and shows balances", async () => {
    useEvm(-100);
    await h.text("/balance", { chat: "group" });
    expect(h.replies().at(-1)).toContain("Open a private chat with me");

    useEvm();
    await h.text("/balance");
    const wallet = h.calls.filter((c) => c.method === "sendMessage").at(-1)!;
    expect(wallet.payload.text).toContain("Anvil address");
    expect(wallet.payload.text).toContain("ETH");

    await h.click("evm_wallet_refresh");
    expect(h.calls.some((c) => c.method === "editMessageText")).toBe(true);

    h.metadata.mockRejectedValue(new Error("offline"));
    await h.text("/wallet");
    expect(h.replies().at(-1)).toBe("Anvil wallet is temporarily unavailable.");
  });

  test("the withdraw button explains the command in private chats only", async () => {
    await h.click("evm_wallet_withdraw", { chat: "group" });
    const before = h.replies().length;
    await h.click("evm_wallet_withdraw");
    expect(h.replies().length).toBe(before + 1);
    expect(h.replies().at(-1)).toContain("/withdraw ADDRESS AMOUNT TOKEN");
  });

  test("withdrawals need confirmation and can be cancelled", async () => {
    useEvm();
    await h.text(`/withdraw ${recipient} 1.5 ETH`);
    const markup = h.calls.filter((c) => c.method === "editMessageReplyMarkup").at(-1)!;
    const [confirm, cancel] = markup.payload.reply_markup.inline_keyboard[0];
    const actionId = confirm.callback_data.split(":")[2];
    expect(JSON.parse(h.store.action(actionId)!.body)).toMatchObject({
      native: true,
      amount: "1500000000000000000",
      recipient,
    });

    await h.click(confirm.callback_data, { from: 2 });
    expect(h.answers().at(-1)).toContain("Action unavailable");

    await h.click(cancel.callback_data);
    expect(h.store.action(actionId)!.phase).toBe("failed");

    await h.text(`/withdraw ${recipient} 2 TEST`);
    const second = h.calls.filter((c) => c.method === "editMessageReplyMarkup").at(-1)!;
    const confirmSecond = second.payload.reply_markup.inline_keyboard[0][0].callback_data;
    await h.click(confirmSecond);
    expect(h.store.action(confirmSecond.split(":")[2])!.phase).toBe("new");
  });

  test.each([
    ["eTh", "0.000000000000000001", "ETH", true],
    ["uSdC", "0.000001", "USDC", false],
  ] as const)(
    "a mixed-case %s withdrawal keeps one exact base unit",
    async (inputTicker, amount, ticker, native) => {
      useEvm();
      await h.text(`/withdraw ${recipient} ${amount} ${inputTicker}`);
      expect(h.replies().at(-1)).toBe(
        `Withdraw ${amount} ${ticker} on Anvil to ${recipient}? Network fees are paid from this wallet's ETH balance.`,
      );
      const markup = h.calls.filter(({ method }) => method === "editMessageReplyMarkup").at(-1);
      const confirmation = markup?.payload.reply_markup.inline_keyboard[0][0].callback_data;
      if (!confirmation) throw new Error("Expected a withdrawal confirmation button");
      const proposal = h.store.action(confirmation.split(":")[2]);
      if (!proposal) throw new Error("Expected a withdrawal proposal");
      expect(proposal).toMatchObject({
        kind: "withdraw",
        phase: "proposal",
        raw: null,
        hash: null,
      });
      expect(JSON.parse(proposal.body)).toMatchObject({
        recipient,
        native,
        amount: "1",
        ...(native ? {} : { token: usdcAddress }),
      });
    },
  );

  test("expired withdrawal proposals fail instead of sending", async () => {
    useEvm();
    await h.text(`/withdraw ${recipient} 1 ETH`);
    const markup = h.calls.filter((c) => c.method === "editMessageReplyMarkup").at(-1)!;
    const confirm = markup.payload.reply_markup.inline_keyboard[0][0].callback_data;
    const action = h.store.action(confirm.split(":")[2])!;
    h.store.update({
      ...action,
      body: JSON.stringify({ ...JSON.parse(action.body), createdAt: 0 }),
    });
    await h.click(confirm);
    expect(h.store.action(action.id)!.phase).toBe("failed");
  });

  test.each([
    [300_000, "new"],
    [300_001, "failed"],
  ] as const)("an unsigned withdrawal has the expected state at %i ms", async (age, phase) => {
    const start = 1_730_000_000_000;
    const clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      useEvm();
      await h.text(`/withdraw ${recipient} 1 ETH`);
      const markup = h.calls.filter(({ method }) => method === "editMessageReplyMarkup").at(-1);
      const confirm = markup?.payload.reply_markup.inline_keyboard[0][0].callback_data;
      if (!confirm) throw new Error("Expected a withdrawal confirmation button");
      clock.mockReturnValue(start + age);
      await h.click(confirm);
      expect(h.store.action(confirm.split(":")[2])).toMatchObject({ phase, raw: null, hash: null });
    } finally {
      clock.mockRestore();
    }
  });

  test("a busy wallet cannot confirm another withdrawal", async () => {
    useEvm();
    await h.text(`/withdraw ${recipient} 1 ETH`);
    const markup = h.calls.filter((c) => c.method === "editMessageReplyMarkup").at(-1)!;
    const confirm = markup.payload.reply_markup.inline_keyboard[0][0].callback_data;
    h.store.add({
      id: "busy",
      user: "1",
      chat: 1,
      message: 1,
      kind: "join",
      body: "{}",
      phase: "new",
      raw: null,
      hash: null,
    });
    await h.click(confirm);
    expect(h.answers().at(-1)).toContain("Action unavailable");
  });

  test("invalid withdrawals show usage", async () => {
    useEvm();
    for (const command of [
      `/withdraw ${recipient} abc ETH`,
      `/withdraw ${recipient} 0 ETH`,
      `/withdraw ${recipient} -1 ETH`,
      `/withdraw ${recipient} +1 ETH`,
      `/withdraw ${recipient} .1 ETH`,
      `/withdraw ${recipient} 1. ETH`,
      `/withdraw ${recipient} 1e-3 ETH`,
      `/withdraw ${recipient} 1.1234567 USDC`,
      `/withdraw not-an-address 1 ETH`,
    ]) {
      await h.text(command);
      expect(h.replies().at(-1)).toBe("Use /withdraw ADDRESS AMOUNT TOKEN in private chat.");
    }
    useEvm(-100);
    const before = h.replies().length;
    await h.text(`/withdraw ${recipient} 1 ETH`, { chat: "group" });
    expect(h.replies().length).toBe(before);
  });

  test("invitations are saved for the creator and rejected otherwise", async () => {
    useEvm();
    const invite = spyOn(h.runtime.service, "invite").mockResolvedValue({
      deadline: "1300",
      signature: "0x12",
    });
    await h.text(`/invite ${gameId} 202`);
    expect(invite).toHaveBeenCalledWith(gameId, "1", "202");
    expect(h.replies().at(-1)).toContain("Invitation saved for five minutes");
    expect(h.store.invitation(gameId, "202")).toEqual({
      body: JSON.stringify({ deadline: "1300", signature: "0x12" }),
    });

    await h.text("/invite nope");
    expect(h.replies().at(-1)).toContain("Only the creator can invite");
    invite.mockRestore();
  });

  test.each([
    ["extra prefix", `extra${gameId}`, "202"],
    ["extra suffix", `${gameId}a`, "202"],
    ["non-hex digits", `0x${"g".repeat(64)}`, "202"],
    ["a short ID", `0x${"a".repeat(63)}`, "202"],
    ["missing player", gameId, ""],
  ] as const)("does not call the invitation service with %s", async (_label, game, player) => {
    useEvm();
    const invite = spyOn(h.runtime.service, "invite").mockResolvedValue({
      deadline: "1300",
      signature: "0x12",
    });
    try {
      await h.text(`/invite ${game} ${player}`);
      expect(invite).not.toHaveBeenCalled();
      expect(h.replies().at(-1)).toBe(
        "Only the creator can invite a Telegram ID to an open private game. Use /invite GAME_ID TELEGRAM_ID.",
      );
    } finally {
      invite.mockRestore();
    }
  });
});

describe("EVM game commands", () => {
  test("a coinflip replying to someone is refused instead of opening an EVM game", async () => {
    useEvm(-100);
    await h.text("/cf 1 TEST", {
      chat: "group",
      replyTo: {
        message_id: 3,
        date: 0,
        chat: { id: -100 },
        from: { id: 5150, is_bot: false, first_name: "Ana" },
      },
    });
    expect(h.replies().at(-1)).toBe("Challenges only work with Solana tokens.");
    await h.text("/cf 1 TEST", { chat: "group" });
    expect(h.replies().at(-1)).not.toBe(
      "Your Anvil wallet still has a transaction awaiting confirmation.",
    );
  });

  test("a coinflip naming someone is refused instead of opening an EVM game", async () => {
    useEvm(-100);
    for (const text of [
      "/cf 1 TEST @ana",
      "/cf @ana 1 TEST",
      "/ecf 1 TEST @ana",
      "/cf 1 TEST @ana @bo",
    ]) {
      await h.text(text, { chat: "group" });
      expect(h.replies().at(-1)).toBe("Challenges only work with Solana tokens.");
    }
    expect(h.store.pending()).toEqual([]);
  });

  test("a coinflip naming someone while replying to a bot is refused too", async () => {
    useEvm(-100);
    await h.text("/ecf 1 TEST @ana", {
      chat: "group",
      replyTo: { message_id: 9, date: 0, from: { id: 7171, is_bot: true, first_name: "Bot" } },
    });
    expect(h.replies().at(-1)).toBe("Challenges only work with Solana tokens.");
    expect(h.store.pending()).toEqual([]);
  });

  test("a coinflip replying to another chat or topic is refused too", async () => {
    useEvm(-100);
    await h.text("/cf 1 TEST", {
      chat: "group",
      externalReply: {
        origin: {
          type: "user",
          date: 0,
          sender_user: { id: 5150, is_bot: false, first_name: "Ana" },
        },
      },
    });
    expect(h.replies().at(-1)).toBe("Challenges only work with Solana tokens.");
    expect(h.store.pending()).toEqual([]);
  });

  test("a giveaway replying to someone opens as usual", async () => {
    useEvm(-100);
    await h.text("/ga 1 TEST 5", {
      chat: "group",
      replyTo: {
        message_id: 3,
        date: 0,
        chat: { id: -100 },
        from: { id: 5150, is_bot: false, first_name: "Ana" },
      },
    });
    expect(JSON.parse(itemAt(h.store.pending(), 0).body)).toMatchObject({
      gameType: 1,
      maxPlayers: 5,
    });
  });

  test("a wallet with a pending transaction cannot start another game", async () => {
    useEvm();
    await h.text("/cf 1 TEST");
    await h.text("/cf 1 TEST");
    expect(h.replies().at(-1)).toBe(
      "Your Anvil wallet still has a transaction awaiting confirmation.",
    );
  });

  test.each(["/cf $5 TEST", "/cf 5 TEST UsD", "/ga 5 uSd TEST 2"])(
    "refuses EVM USD pricing in %s before looking up the balance",
    async (command) => {
      useEvm();
      await h.text(command);
      expect(h.replies()).toEqual([
        "USD pricing is unavailable for this token on this network. Enter the amount in token units.",
      ]);
      expect(h.readContract).not.toHaveBeenCalled();
      expect(h.store.pending()).toEqual([]);
    },
  );

  test("insufficient balances stop game creation", async () => {
    useEvm();
    h.balances.set(h.runtime.service.account("1").address, 0n);
    await h.text("/ga 1 TEST 5 private");
    expect(h.replies().at(-1)).toContain("Insufficient TEST");
  });

  test("the setup can retry creation when its balance reaches the exact stake", async () => {
    const account = h.runtime.service.account("1").address;
    h.balances.set(account, 0n);
    const button = (label: string): string => {
      const menu = h.calls.findLast(
        (call) => call.method === "editMessageText" && call.payload.reply_markup,
      );
      const data: unknown = menu?.payload.reply_markup.inline_keyboard
        .flat()
        .find((entry: { text: string }) => entry.text === label)?.callback_data;
      if (typeof data !== "string") throw new Error(`Missing setup button ${label}`);
      return data;
    };
    await h.text("/ecf TEST");
    await h.click(button("0.000000000000000001"));
    await h.click(button("👥 2"));
    const create = button("✅ Create Game");

    await h.click(create);
    expect(h.answers().at(-1)).toBe(
      "Unable to continue. Check the amount, players and wallet balance.",
    );
    expect(h.store.pending()).toEqual([]);

    h.balances.set(account, 1n);
    await h.click(create);
    expect(h.store.pending()).toHaveLength(1);
    expect(JSON.parse(itemAt(h.store.pending(), 0).body)).toMatchObject({
      token: tokenAddress,
      amount: "1",
      maxPlayers: 2,
    });
  });

  test.each([
    ["unknown token", "/egiveaway 1 TKN"],
    ["unknown token with a USD amount", "/egiveaway $1 TKN"],
    ["too many players", "/egiveaway 1 TEST 101"],
  ] as const)("gives the giveaway usage and creates nothing for %s", async (_case, text) => {
    await h.text(text);
    expect(h.replies()).toEqual([
      "Use /ga AMOUNT [TOKEN] [PLAYERS] [private]. Check the token minimum and your wallet balance.",
    ]);
    expect(h.store.pending()).toEqual([]);
    expect(h.readContract).not.toHaveBeenCalled();
  });

  test.each(["/egiveaway", "/egiveaway TEST"])(
    "the exact EVM command %s opens setup without reading a balance",
    async (command) => {
      await h.text(command);

      const menu = h.calls.find((call) => call.method === "editMessageText");
      expect(menu?.payload.text).toContain("Token: <b>TEST</b> (Anvil)");
      expect(h.store.pending()).toEqual([]);
      expect(h.readContract).not.toHaveBeenCalled();
    },
  );

  test.each(["", " TEST"])(
    "a direct EVM amount with token suffix %p keeps the first raw unit and player index",
    async (tokenSuffix) => {
      const amount = "0.000000000000000001";
      const account = h.runtime.service.account("1").address;
      h.balances.set(account, 1n);
      const createdAt = 1_700_000_000_001;
      const clock = spyOn(Date, "now").mockReturnValue(createdAt);
      try {
        await h.text(`/egiveaway ${amount}${tokenSuffix} 1 public`);
      } finally {
        clock.mockRestore();
      }

      const actions = h.store.pending();
      expect(actions).toHaveLength(1);
      const [pending] = actions;
      if (!pending) throw new Error("Expected a single queued giveaway");
      expect(JSON.parse(pending.body)).toEqual({
        token: tokenAddress,
        amount: "1",
        gameType: 1,
        createdAt,
        minPlayers: 1,
        maxPlayers: 1,
        isPrivate: false,
        timeout: 3_600,
      });
      expect(h.replies()).toEqual(["⏳ Creating game…"]);
    },
  );

  test.each(["0", "-1", "1e2"])(
    "the direct EVM route refuses amount %s before reading a balance",
    async (amount) => {
      await h.text(`/egiveaway ${amount} TEST 1`);

      expect(h.replies()).toEqual([
        "Use /ga AMOUNT [TOKEN] [PLAYERS] [private]. Check the token minimum and your wallet balance.",
      ]);
      expect(h.store.pending()).toEqual([]);
      expect(h.readContract).not.toHaveBeenCalled();
    },
  );

  test("giveaways record players, visibility and the chat default token", async () => {
    useEvm();
    h.store.setToken("1", usdcAddress);
    await h.text("/ga 2 5 public");
    const body = JSON.parse(itemAt(h.store.pending(), 0).body);
    expect(body).toMatchObject({
      token: usdcAddress,
      amount: "2000000",
      gameType: 1,
      maxPlayers: 5,
      isPrivate: false,
    });
  });

  test("a coinflip without a token reads the player count right after the amount", async () => {
    useEvm();
    h.store.setToken("1", usdcAddress);
    await h.text("/cf 2 7");
    const body = JSON.parse(itemAt(h.store.pending(), 0).body);
    expect(body).toMatchObject({ token: usdcAddress, gameType: 0, maxPlayers: 7 });
  });

  test("accepts two-digit giveaway limits while an unrelated wallet is busy", async () => {
    useEvm();
    h.store.add({
      id: "another-wallet",
      user: "2",
      chat: 2,
      message: 56,
      kind: "join",
      body: "{}",
      phase: "new",
      raw: null,
      hash: null,
    });
    await h.text(`/ga 2\t${usdcAddress} 12 private`);
    const action = h.store.pending().find(({ user }) => user === "1");
    if (!action) throw new Error("Expected a giveaway to be queued for the requesting wallet");
    expect(JSON.parse(action.body)).toMatchObject({
      token: usdcAddress,
      amount: "2000000",
      gameType: 1,
      maxPlayers: 12,
      isPrivate: true,
      timeout: 3_600,
    });
  });

  test("invalid game input shows usage", async () => {
    useEvm();
    await h.text("/cf 0.0000001 USDC");
    expect(h.replies().at(-1)).toContain("Use /cf AMOUNT [TOKEN] [PLAYERS] [private]");
    await h.text("/ga 1 NOPE");
    expect(h.replies().at(-1)).toBe("Token unavailable. Check its symbol or address.");
  });
});

describe("EVM game buttons", () => {
  type Game = Awaited<ReturnType<Harness["runtime"]["service"]["game"]>>;
  const openGame = (overrides: Partial<Game> = {}): Game => ({
    creator: h.runtime.service.account("2").address,
    token: tokenAddress,
    gameType: 0,
    status: 1,
    isPrivate: false,
    ticketAmount: 10n,
    totalAmount: 10n,
    minPlayers: 2,
    maxPlayers: 2,
    expiresAt: 5_000,
    lastEntryBlock: 1,
    commitment: gameId,
    participants: [h.runtime.service.account("2").address],
    ...overrides,
  });

  test("joining an open game queues a join", async () => {
    const game = spyOn(h.runtime.service, "game").mockResolvedValue(openGame());
    await h.click(gameCallback("j", gameId), { chat: "group" });
    expect(h.answers().at(-1)).toBeUndefined();
    expect(h.store.pending()[0]).toMatchObject({ kind: "join", chat: -100 });
    game.mockRestore();
  });

  test("private games require an invitation", async () => {
    const game = spyOn(h.runtime.service, "game").mockResolvedValue(openGame({ isPrivate: true }));
    await h.click(gameCallback("j", gameId));
    expect(h.answers().at(-1)).toContain("Action unavailable");

    h.store.invite(gameId, "1", JSON.stringify({ deadline: "1300", signature: "0x12" }));
    await h.click(gameCallback("j", gameId));
    expect(JSON.parse(itemAt(h.store.pending(), 0).body).invitation).toEqual({
      deadline: "1300",
      signature: "0x12",
    });
    game.mockRestore();
  });

  test("unavailable actions and malformed callbacks are refused", async () => {
    const game = spyOn(h.runtime.service, "game").mockResolvedValue(openGame());
    await h.click(gameCallback("r", gameId));
    expect(h.answers().at(-1)).toContain("Action unavailable");
    await h.click(gameCallback("z", gameId));
    expect(h.answers().at(-1)).toContain("Action unavailable");
    await h.click("evm:j:not-a-game");
    expect(h.answers().at(-1)).toContain("Action unavailable");
    expect(h.store.pending()).toHaveLength(0);
    game.mockRestore();
  });

  test("the creator can close a timed-out coinflip by refunding the first player", async () => {
    const creator = h.runtime.service.account("1").address;
    const player = h.runtime.service.account("3").address;
    const game = spyOn(h.runtime.service, "game").mockResolvedValue(
      openGame({ creator, participants: [player], expiresAt: 0 }),
    );
    await h.click(gameCallback("c", gameId));
    expect(h.store.pending()[0]).toMatchObject({ kind: "close" });
    game.mockRestore();
  });

  test("a timed-out participant queues a refund, not a close", async () => {
    const participant = h.runtime.service.account("1").address;
    const game = spyOn(h.runtime.service, "game").mockResolvedValue(
      openGame({ participants: [participant], expiresAt: 1_000 }),
    );

    await h.click(gameCallback("r", gameId), { chat: "group", message: 91 });

    expect(h.answers()).toEqual([undefined]);
    expect(h.store.pending()).toHaveLength(1);
    expect(h.store.pending()[0]).toMatchObject({ kind: "refund", chat: -100, message: 91 });
    expect(JSON.parse(itemAt(h.store.pending(), 0).body)).toMatchObject({ game: gameId });
    game.mockRestore();
  });

  test("coinflip cleanup does not let the creator join or refund someone else's ticket", async () => {
    const creator = h.runtime.service.account("1").address;
    const player = h.runtime.service.account("3").address;
    const game = spyOn(h.runtime.service, "game").mockResolvedValue(
      openGame({ creator, participants: [player], expiresAt: 1_000 }),
    );

    await h.click(gameCallback("j", gameId));
    await h.click(gameCallback("r", gameId));

    expect(h.answers()).toEqual([
      "Action unavailable. Check your wallet, invitation or pending transaction.",
      "Action unavailable. Check your wallet, invitation or pending transaction.",
    ]);
    expect(h.store.pending()).toEqual([]);
    game.mockRestore();
  });

  test.each([
    ["from a non-creator", 2, 1_000, [3]],
    ["before the refund buffer", 1, 500, [3, 4]],
  ] as const)("refuses a close %s", async (_case, creatorId, expiresAt, playerIds) => {
    const creator = h.runtime.service.account(String(creatorId)).address;
    const participants = playerIds.map((id) => h.runtime.service.account(String(id)).address);
    const game = spyOn(h.runtime.service, "game").mockResolvedValue(
      openGame({ creator, participants, expiresAt }),
    );

    await h.click(gameCallback("c", gameId));

    expect(h.answers()).toEqual([
      "Action unavailable. Check your wallet, invitation or pending transaction.",
    ]);
    expect(h.store.pending()).toEqual([]);
    game.mockRestore();
  });
});

describe("EVM refresh loop", () => {
  test("the background timer drives refresh", async () => {
    const step = spyOn(h.runtime.service, "step").mockResolvedValue(undefined as never);
    h.store.add({
      id: "timer",
      user: "1",
      chat: 1,
      message: 5,
      kind: "join",
      body: JSON.stringify({ createdAt: Date.now() }),
      phase: "new",
      raw: null,
      hash: null,
    } as any);

    h.tickInterval();
    await Bun.sleep(20);

    expect(step).toHaveBeenCalledTimes(1);
    expect((step.mock.calls[0] as any[])[0].id).toBe("timer");
  });

  const addAction = (overrides: Partial<EvmAction>) =>
    h.store.add({
      id: crypto.randomUUID(),
      user: "1",
      chat: 1,
      message: 5,
      kind: "join",
      body: JSON.stringify({ createdAt: Date.now() }),
      phase: "new",
      raw: null,
      hash: null,
      ...overrides,
    });

  test("stale unsigned actions fail and every outcome is announced once", async () => {
    const step = spyOn(h.runtime.service, "step").mockRejectedValue(new Error("rpc"));
    addAction({ id: "old", body: JSON.stringify({ createdAt: 0 }) });
    addAction({ id: "fresh", user: "2" });
    addAction({ id: "create", user: "3", kind: "create", phase: "failed" });
    addAction({ id: "withdraw-done", user: "4", kind: "withdraw", phase: "done", hash: "0xab" });
    addAction({ id: "withdraw-failed", user: "5", kind: "withdraw", phase: "failed" });
    addAction({ id: "join-done", user: "6", kind: "join", phase: "done" });
    addAction({ id: "create-done", user: "7", kind: "create", phase: "done" });

    await h.runtime.refresh();

    expect(h.store.action("old")!.phase).toBe("failed");
    expect(h.store.action("fresh")!.phase).toBe("new");
    const edits = h.calls.filter((c) => c.method === "editMessageText").map((c) => c.payload.text);
    expect(edits.sort()).toEqual([
      "Game creation failed. Check your Anvil wallet balance.",
      "Withdrawal confirmed on Anvil. Transaction: 0xab",
      "Withdrawal failed. Check your token and ETH balances.",
    ]);
    expect(h.replies()).toEqual([
      "Your Anvil join could not complete. Use /balance to check your wallet and try the game button again.",
    ]);
    expect(h.store.unnotified()).toHaveLength(0);
    const telegramCalls = h.calls.length;
    await h.runtime.refresh();
    expect(h.calls).toHaveLength(telegramCalls);
    step.mockRestore();
  });

  test("failed unsigned actions expire only after two minutes and signed actions stay pending", async () => {
    const now = 1_700_000_000_000;
    const clock = spyOn(Date, "now").mockReturnValue(now);
    const step = spyOn(h.runtime.service, "step").mockRejectedValue(new Error("RPC offline"));
    try {
      addAction({ id: "known-boundary", body: JSON.stringify({ createdAt: now - 120_000 }) });
      addAction({ id: "expired", user: "2", body: JSON.stringify({ createdAt: now - 120_001 }) });
      addAction({
        id: "signed",
        user: "3",
        body: JSON.stringify({ createdAt: now - 120_001 }),
        phase: "transaction",
        raw: "0x12",
        hash: "0x34",
      });

      await h.runtime.refresh();

      expect(h.store.action("known-boundary")).toMatchObject({ phase: "new" });
      expect(h.store.action("expired")).toMatchObject({ phase: "failed" });
      expect(h.store.action("signed")).toMatchObject({
        phase: "transaction",
        raw: "0x12",
        hash: "0x34",
      });
    } finally {
      step.mockRestore();
      clock.mockRestore();
    }
  });

  test("does not run another refresh while one is in flight or after stop", async () => {
    addAction({ id: "in-flight" });
    const rpc = Promise.withResolvers<void>();
    const step = spyOn(h.runtime.service, "step").mockReturnValue(rpc.promise);
    const first = h.runtime.refresh();
    const duplicate = h.runtime.refresh();
    rpc.resolve();
    await Promise.all([first, duplicate]);

    expect(step).toHaveBeenCalledTimes(1);
    h.runtime.stop();
    await h.runtime.refresh();
    expect(step).toHaveBeenCalledTimes(1);
    step.mockRestore();
  });

  test("blocked notification targets are marked notified, transient errors retry", async () => {
    addAction({ id: "blocked", phase: "failed" });
    h.failApi(
      new GrammyError(
        "Forbidden",
        { ok: false, error_code: 403, description: "blocked" },
        "sendMessage",
        {},
      ),
    );
    await h.runtime.refresh();
    expect(h.store.unnotified()).toHaveLength(0);

    addAction({ id: "transient", user: "2", phase: "failed" });
    h.failApi(
      new GrammyError(
        "Rate limited",
        { ok: false, error_code: 429, description: "Too Many Requests" },
        "sendMessage",
        {},
      ),
    );
    await h.runtime.refresh();
    expect(h.store.unnotified().map((row) => row.id)).toEqual(["transient"]);
    h.failApi(new Error("network"));
    await h.runtime.refresh();
    expect(h.store.unnotified().map((row) => row.id)).toEqual(["transient"]);
    h.failApi(undefined);
    const retryCount = h.replies().length;
    await h.runtime.refresh();
    expect(h.replies()).toHaveLength(retryCount + 1);
    expect(h.store.unnotified()).toHaveLength(0);
  });

  test("game messages are rendered, deferred when unchanged and show winners", async () => {
    h.store.message({ game: gameId, chat: 1, message: 9, body: "", creator: "1" });
    const player = h.runtime.service.account("2").address;
    const players = Array.from(
      { length: 12 },
      (_, index): Address => `0x${(index + 1).toString(16).padStart(40, "0")}`,
    );
    const game = spyOn(h.runtime.service, "game").mockResolvedValue({
      creator: player,
      token: tokenAddress,
      gameType: 0,
      status: 1,
      ticketAmount: 10n ** 18n,
      totalAmount: 3n * 10n ** 18n,
      minPlayers: 2,
      maxPlayers: 20,
      participants: players,
    } as any);

    await h.runtime.refresh();
    const open = h.calls.filter((c) => c.method === "editMessageText").at(-1)!;
    expect(open.payload.text.split("\n")[0]).toBe("<b>🪙 Coinflip 🔎 • 1 TEST</b>");
    expect(open.payload.text).toContain(`Creator: ${player} • 12/20 players`);
    expect(open.payload.text).toContain("Network: Anvil");
    expect(open.payload.text).toContain("Prize pool: 3 TEST");
    expect(open.payload.text).toContain(`Game: ${gameId}`);
    expect(open.payload.text.split("\n").filter((line: Address) => players.includes(line))).toEqual(
      players.slice(0, 10),
    );
    const buttons = open.payload.reply_markup.inline_keyboard.flat().map((b: any) => b.text);
    expect(buttons).toEqual(["View game", "Join", "Refund", "Close"]);
    expect(open.payload.reply_markup.inline_keyboard[0][0].url).toBe(
      `http://localhost/en/play/games/${gameId}?chainId=31337&deployment=${address}`,
    );

    // Unchanged text is deferred instead of edited again.
    const editsBefore = h.calls.filter((c) => c.method === "editMessageText").length;
    h.store.db.query("UPDATE game_messages SET next_check=0").run();
    await h.runtime.refresh();
    expect(h.calls.filter((c) => c.method === "editMessageText").length).toBe(editsBefore);

    game.mockResolvedValue({
      creator: player,
      token: tokenAddress,
      gameType: 1,
      status: 2,
      ticketAmount: 0n,
      totalAmount: 2n * 10n ** 18n,
      minPlayers: 1,
      maxPlayers: 5,
      participants: [player],
    } as any);
    const oracle = spyOn(h.runtime.service, "oracle").mockResolvedValue({
      events: [
        { event: { kind: "completed", winner: player, prize: (2n * 10n ** 18n).toString() } },
      ],
    });
    h.store.db.query("UPDATE game_messages SET next_check=0").run();
    await h.runtime.refresh();
    const completed = h.calls.filter((c) => c.method === "editMessageText").at(-1)!;
    expect(completed.payload.text.split("\n")[0]).toBe("<b>🎁 Giveaway 🔎 • 2 TEST</b>");
    expect(completed.payload.text).toContain("Status: Completed");
    expect(completed.payload.text).toContain(`Winner: ${player}`);
    expect(completed.payload.text).toContain("Prize: 2 TEST");
    expect(completed.payload.reply_markup.inline_keyboard).toEqual([
      [
        {
          text: "View game",
          url: `http://localhost/en/play/games/${gameId}?chainId=31337&deployment=${address}`,
        },
      ],
    ]);
    oracle.mockRestore();

    game.mockResolvedValue({
      creator: player,
      token: recipient,
      gameType: 1,
      status: 3,
      participants: [],
    } as any);
    h.store.db.query("UPDATE game_messages SET next_check=0").run();
    const beforeUnknown = h.calls.length;
    await h.runtime.refresh();
    expect(h.calls.length).toBe(beforeUnknown);

    game.mockRejectedValue(new Error("rpc"));
    h.store.db.query("UPDATE game_messages SET next_check=0").run();
    await h.runtime.refresh();
    expect(h.store.messages()).toHaveLength(0);
    game.mockRestore();
  });

  test.each([
    { label: "open", status: 1, withPrize: false, delay: 2_000, followUp: false },
    {
      label: "completed without a result",
      status: 2,
      withPrize: false,
      delay: 2_000,
      followUp: true,
    },
    {
      label: "completed with a result",
      status: 2,
      withPrize: true,
      delay: 3_600_000,
      followUp: true,
    },
    { label: "closed", status: 3, withPrize: false, delay: 3_600_000, followUp: false },
  ])(
    "defers the unchanged $label game until its next check",
    async ({ status, withPrize, delay, followUp }) => {
      const start = 1_800_000_000_000;
      const clock = spyOn(Date, "now").mockReturnValue(start);
      const player = h.runtime.service.account("2").address;
      const onChainGame = {
        creator: player,
        token: tokenAddress,
        gameType: 1,
        status,
        ticketAmount: 0n,
        totalAmount: 2n * 10n ** 18n,
        minPlayers: 1,
        maxPlayers: 5,
        participants: [player],
      } as unknown as Awaited<ReturnType<typeof h.runtime.service.game>>;
      const game = spyOn(h.runtime.service, "game").mockResolvedValue(onChainGame);
      const oracle = spyOn(h.runtime.service, "oracle").mockResolvedValue({
        events: withPrize
          ? [{ event: { kind: "completed", winner: player, prize: "2000000000000000000" } }]
          : [{ event: { kind: "joined" } }],
      });
      try {
        h.store.message({ game: gameId, chat: -100, message: 9, body: "", creator: "1" });
        await h.runtime.refresh();
        await h.runtime.refresh();
        const edits = h.calls.filter((call) => call.method === "editMessageText");
        expect(edits).toHaveLength(1);
        expect(edits[0]?.payload).toMatchObject({
          chat_id: -100,
          message_id: 9,
          parse_mode: "HTML",
        });
        if (status === 2) expect(edits[0]?.payload.text).toContain("Status: Completed");
        if (status === 3) expect(edits[0]?.payload.text).toContain("Status: Closed");
        if (withPrize) expect(edits[0]?.payload.text).toContain(`Winner: ${player}\nPrize: 2 TEST`);
        else expect(edits[0]?.payload.text).not.toContain("Winner:");
        expect(oracle.mock.calls).toEqual(
          followUp ? [[`/evm/games/${gameId}`], [`/evm/games/${gameId}`]] : [],
        );

        clock.mockReturnValue(start + delay - 1);
        expect(h.store.messages()).toEqual([]);
        clock.mockReturnValue(start + delay);
        expect(h.store.messages()).toEqual([
          expect.objectContaining({ game: gameId, chat: -100, message: 9 }),
        ]);
      } finally {
        oracle.mockRestore();
        game.mockRestore();
        clock.mockRestore();
      }
    },
  );

  test("retries a game card exactly thirty seconds after a failed edit", async () => {
    const start = 1_800_000_000_000;
    const clock = spyOn(Date, "now").mockReturnValue(start);
    const player = h.runtime.service.account("2").address;
    const onChainGame = {
      creator: player,
      token: tokenAddress,
      gameType: 0,
      status: 1,
      ticketAmount: 10n ** 18n,
      totalAmount: 2n * 10n ** 18n,
      minPlayers: 2,
      maxPlayers: 4,
      participants: [player],
    } as unknown as Awaited<ReturnType<typeof h.runtime.service.game>>;
    const game = spyOn(h.runtime.service, "game").mockResolvedValue(onChainGame);
    try {
      h.store.message({ game: gameId, chat: -100, message: 9, body: "old card", creator: "1" });
      h.failApi(new Error("Telegram offline"));
      await h.runtime.refresh();
      h.failApi();

      clock.mockReturnValue(start + 29_999);
      await h.runtime.refresh();
      expect(game).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(start + 30_000);
      expect(h.store.messages()).toEqual([expect.objectContaining({ body: "old card" })]);
      await h.runtime.refresh();

      const edits = h.calls.filter((call) => call.method === "editMessageText");
      expect(edits).toHaveLength(2);
      expect(edits[1]?.payload.text).toBe(edits[0]?.payload.text);
      expect(h.store.messages()).toEqual([
        expect.objectContaining({ body: edits[1]?.payload.text }),
      ]);
    } finally {
      h.failApi();
      game.mockRestore();
      clock.mockRestore();
    }
  });

  test("an unavailable oracle is logged once per minute", async () => {
    h.metadata.mockRejectedValue(new Error("offline"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    await h.runtime.refresh();
    await h.runtime.refresh();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  test("the runtime exposes the chat network settings", () => {
    h.store.setNetwork("-100", "evm");
    h.store.setToken("-100", usdcAddress);
    expect(h.runtime.network(-100)).toEqual({ chain: "evm", name: "Anvil", token: usdcAddress });
  });
});
