import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { telegramRefusal } from "./helpers/telegram-errors";

const originalEnv = {
  NODE_ENV: process.env.NODE_ENV,
  TELEGRAM_TOKEN: process.env.TELEGRAM_TOKEN,
  MNEMONIC: process.env.MNEMONIC,
  SOLANA_NETWORK: process.env.SOLANA_NETWORK,
};

let botModule: Awaited<typeof import("../src/bot")>;

beforeAll(async () => {
  process.env.NODE_ENV = "test";
  process.env.TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN || "test-token";
  process.env.MNEMONIC =
    process.env.MNEMONIC || "test test test test test test test test test test test junk";
  process.env.SOLANA_NETWORK = process.env.SOLANA_NETWORK || "http://localhost:8899";

  botModule = await import("../src/bot");
});

afterAll(() => {
  if (originalEnv.NODE_ENV === undefined) {
    Reflect.deleteProperty(process.env, "NODE_ENV");
  } else {
    process.env.NODE_ENV = originalEnv.NODE_ENV;
  }

  if (originalEnv.TELEGRAM_TOKEN === undefined) {
    Reflect.deleteProperty(process.env, "TELEGRAM_TOKEN");
  } else {
    process.env.TELEGRAM_TOKEN = originalEnv.TELEGRAM_TOKEN;
  }

  if (originalEnv.MNEMONIC === undefined) {
    Reflect.deleteProperty(process.env, "MNEMONIC");
  } else {
    process.env.MNEMONIC = originalEnv.MNEMONIC;
  }

  if (originalEnv.SOLANA_NETWORK === undefined) {
    Reflect.deleteProperty(process.env, "SOLANA_NETWORK");
  } else {
    process.env.SOLANA_NETWORK = originalEnv.SOLANA_NETWORK;
  }
});

let originalGameManager: any;
let originalParseAmount: any;
let originalTokenManager: any;
let createdTokenManagerStub: any;

beforeEach(() => {
  originalGameManager = botModule.gameManager;
  originalTokenManager = botModule.__test_getTokenManager();

  if (!originalTokenManager) {
    createdTokenManagerStub = {
      parseAmount: async () => ({ success: false, error: "invalid_amount" }) as const,
    };
    botModule.__test_setTokenManager(createdTokenManagerStub);
  } else {
    createdTokenManagerStub = undefined;
  }

  const tokenManager = botModule.__test_getTokenManager();
  originalParseAmount = tokenManager.parseAmount;
});

afterEach(() => {
  botModule.__test_setGameManager(originalGameManager);
  const tokenManager = botModule.__test_getTokenManager();
  if (tokenManager) {
    tokenManager.parseAmount = originalParseAmount;
  }

  if (originalTokenManager) {
    botModule.__test_setTokenManager(originalTokenManager);
  } else if (createdTokenManagerStub) {
    botModule.__test_setTokenManager(undefined as any);
    createdTokenManagerStub = undefined;
  }
});

test("handleTipCommand resolves username mentions via game manager lookup", async () => {
  const tokenManager = botModule.__test_getTokenManager();
  const parseCalls: Array<{ args: string[]; index: number; context: "game" | "tip" }> = [];
  tokenManager.parseAmount = async (
    args: string[],
    index: number,
    _chatId: number | undefined,
    context: "game" | "tip" = "game",
  ) => {
    parseCalls.push({ args, index, context });
    return { success: false, error: "invalid_amount" } as const;
  };

  const gameManagerCalls: string[] = [];
  botModule.__test_setGameManager({
    findTelegramIdByUsername: (username: string) => {
      gameManagerCalls.push(username);
      return "987654321";
    },
    primeUsernameCache: () => {},
  } as any);

  const replies: string[] = [];
  const chatMemberCalls: Array<{ chatId: number; userId: number }> = [];
  const ctx: any = {
    chat: { id: 99, type: "supergroup" },
    from: { id: 111, is_bot: false },
    message: {
      message_id: 42,
      text: "/tip @TargetUser 5",
      entities: [
        { type: "bot_command", offset: 0, length: 4 },
        { type: "mention", offset: 5, length: 11 },
      ],
    },
    reply: async (text: string) => {
      replies.push(text);
      return { message_id: 777 };
    },
    api: {
      getChatMember: async (chatId: number, userId: number) => {
        chatMemberCalls.push({ chatId, userId });
        return { user: { id: userId, is_bot: false, username: "TargetUser" } };
      },
    },
  };

  await botModule.__test_handleTipCommand(ctx);

  expect(gameManagerCalls).toEqual(["@TargetUser"]);
  expect(chatMemberCalls).toEqual([{ chatId: 99, userId: 987654321 }]);
  expect(parseCalls).toHaveLength(1);
  expect(parseCalls[0]?.args).toEqual(["/tip", "5"]);
  expect(parseCalls[0]?.index).toBe(1);
  expect(parseCalls[0]?.context).toBe("tip");
  expect(replies).toHaveLength(1);
  expect(replies[0]).toContain("Please provide a valid amount greater than 0.");
});

test("handleTipCommand positions amount after multi-word text mention", async () => {
  const tokenManager = botModule.__test_getTokenManager();
  const parseCalls: Array<{ args: string[]; index: number; context: "game" | "tip" }> = [];
  tokenManager.parseAmount = async (
    args: string[],
    index: number,
    _chatId: number | undefined,
    context: "game" | "tip" = "game",
  ) => {
    parseCalls.push({ args, index, context });
    return { success: false, error: "invalid_amount" } as const;
  };

  botModule.__test_setGameManager({
    findTelegramIdByUsername: () => null,
    primeUsernameCache: () => {},
  } as any);

  const replies: string[] = [];
  const chatMemberCalls: Array<{ chatId: number; userId: number }> = [];
  const ctx: any = {
    chat: { id: 55, type: "group" },
    from: { id: 222, is_bot: false },
    message: {
      message_id: 101,
      text: "/tip John Doe 5",
      entities: [
        { type: "bot_command", offset: 0, length: 4 },
        {
          type: "text_mention",
          offset: 5,
          length: 8,
          user: { id: 9999, is_bot: false, first_name: "John" },
        },
      ],
    },
    reply: async (text: string) => {
      replies.push(text);
      return { message_id: 202 };
    },
    api: {
      getChatMember: async (chatId: number, userId: number) => {
        chatMemberCalls.push({ chatId, userId });
        return { user: { is_bot: false } };
      },
    },
  };

  await botModule.__test_handleTipCommand(ctx);

  expect(chatMemberCalls).toEqual([{ chatId: 55, userId: 9999 }]);
  expect(parseCalls).toHaveLength(1);
  expect(parseCalls[0]?.args).toEqual(["/tip", "5"]);
  expect(parseCalls[0]?.index).toBe(1);
  expect(parseCalls[0]?.context).toBe("tip");
  expect(replies).toHaveLength(1);
  expect(replies[0]).toContain("Please provide a valid amount greater than 0.");
});

test("handleTipCommand allows mentions after the amount", async () => {
  const tokenManager = botModule.__test_getTokenManager();
  const parseCalls: Array<{ args: string[]; index: number; context: "game" | "tip" }> = [];
  tokenManager.parseAmount = async (
    args: string[],
    index: number,
    _chatId: number | undefined,
    context: "game" | "tip" = "game",
  ) => {
    parseCalls.push({ args, index, context });
    return { success: false, error: "invalid_amount" } as const;
  };

  botModule.__test_setGameManager({
    findTelegramIdByUsername: (username: string) =>
      username === "@TargetUser" ? "987654321" : null,
    primeUsernameCache: () => {},
  } as any);

  const replies: string[] = [];
  const chatMemberCalls: Array<{ chatId: number; userId: number }> = [];
  const ctx: any = {
    chat: { id: 77, type: "supergroup" },
    from: { id: 333, is_bot: false },
    message: {
      message_id: 303,
      text: "/tip 1 @TargetUser",
      entities: [
        { type: "bot_command", offset: 0, length: 4 },
        { type: "mention", offset: 7, length: 11 },
      ],
    },
    reply: async (text: string) => {
      replies.push(text);
      return { message_id: 808 };
    },
    api: {
      getChatMember: async (chatId: number, userId: number) => {
        chatMemberCalls.push({ chatId, userId });
        return { user: { id: userId, is_bot: false, username: "TargetUser" } };
      },
    },
  };

  await botModule.__test_handleTipCommand(ctx);

  expect(chatMemberCalls).toEqual([{ chatId: 77, userId: 987654321 }]);
  expect(parseCalls).toHaveLength(1);
  expect(parseCalls[0]?.args).toEqual(["/tip", "1"]);
  expect(parseCalls[0]?.index).toBe(1);
  expect(parseCalls[0]?.context).toBe("tip");
  expect(replies).toHaveLength(1);
  expect(replies[0]).toContain("Please provide a valid amount greater than 0.");
});

test("handleTipCommand keeps token hints when mention is last", async () => {
  const tokenManager = botModule.__test_getTokenManager();
  const parseCalls: Array<{ args: string[]; index: number; context: "game" | "tip" }> = [];
  tokenManager.parseAmount = async (
    args: string[],
    index: number,
    _chatId: number | undefined,
    context: "game" | "tip" = "game",
  ) => {
    parseCalls.push({ args, index, context });
    return { success: false, error: "invalid_amount" } as const;
  };

  botModule.__test_setGameManager({
    findTelegramIdByUsername: (username: string) => (username === "@TargetUser" ? "222222" : null),
    primeUsernameCache: () => {},
  } as any);

  const replies: string[] = [];
  const ctx: any = {
    chat: { id: 66, type: "group" },
    from: { id: 444, is_bot: false },
    message: {
      message_id: 404,
      text: "/tip 1 SOL @TargetUser",
      entities: [
        { type: "bot_command", offset: 0, length: 4 },
        { type: "mention", offset: 11, length: 11 },
      ],
    },
    reply: async (text: string) => {
      replies.push(text);
      return { message_id: 909 };
    },
    api: {
      getChatMember: async () => ({ user: { id: 222222, is_bot: false, username: "TargetUser" } }),
    },
  };

  await botModule.__test_handleTipCommand(ctx);

  expect(parseCalls).toHaveLength(1);
  expect(parseCalls[0]?.args).toEqual(["/tip", "1", "SOL"]);
  expect(parseCalls[0]?.index).toBe(1);
  expect(parseCalls[0]?.context).toBe("tip");
  expect(replies).toHaveLength(1);
  expect(replies[0]).toContain("Please provide a valid amount greater than 0.");
});

test("handleTipCommand surfaces overflow message when amount is too large", async () => {
  const tokenManager = botModule.__test_getTokenManager();
  tokenManager.parseAmount = async (
    _args: string[],
    _index: number,
    _chatId: number | undefined,
    _context: "game" | "tip" = "game",
  ) => ({ success: false, error: "amount_too_large" }) as const;

  botModule.__test_setGameManager({
    findTelegramIdByUsername: () => ({ telegram_id: 5678n, username: "target" }),
    primeUsernameCache: () => {},
  } as any);

  const replies: string[] = [];
  const ctx: any = {
    chat: { id: 22, type: "group" },
    from: { id: 1111, is_bot: false },
    message: {
      message_id: 303,
      text: "/tip 9999999999999999",
      reply_to_message: {
        from: { id: 2222, is_bot: false, first_name: "Target" },
      },
    },
    reply: async (text: string) => {
      replies.push(text);
      return { message_id: 404 };
    },
    api: {
      getChatMember: async () => ({ user: { is_bot: false } }),
    },
  };

  await botModule.__test_handleTipCommand(ctx);

  expect(replies).toHaveLength(1);
  expect(replies[0]).toContain("Amount is too large; please use a smaller value.");
});

test("handleTipCommand reports shortage using the specified token ticker", async () => {
  const tokenManager = botModule.__test_getTokenManager();
  tokenManager.parseAmount = async (
    _args: string[],
    _index: number,
    _chatId: number | undefined,
    _context: "game" | "tip" = "game",
  ) => {
    return {
      success: true,
      data: {
        amount: 10,
        isSol: false,
        formattedAmount: "10 GLORP",
        tokenMint: "GLORP_MINT",
        tokenTicker: "GLORP",
        decimals: 0,
        tokenWasSpecified: true,
        requestedNativeSol: false,
      },
    };
  };

  const originalTokenBalanceCall = botModule.wallet.getTokenBalance;
  const originalSolBalanceCall = botModule.wallet.getBalance;
  botModule.wallet.getTokenBalance = async (_telegramId: bigint, _mint: string) => 0;
  botModule.wallet.getBalance = async (_telegramId: bigint) => 0;

  try {
    botModule.__test_setGameManager({ primeUsernameCache: () => {} } as any);

    const replies: string[] = [];
    const ctx: any = {
      chat: { id: 55, type: "group" },
      from: { id: 123, is_bot: false },
      message: {
        message_id: 1,
        text: "/tip 5 GLORP",
        reply_to_message: {
          from: { id: 321, is_bot: false, first_name: "Target" },
        },
      },
      reply: async (text: string) => {
        replies.push(text);
        return { message_id: 900 };
      },
      api: {},
    };

    await botModule.__test_handleTipCommand(ctx);

    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("Not enough GLORP");
  } finally {
    botModule.wallet.getTokenBalance = originalTokenBalanceCall;
    botModule.wallet.getBalance = originalSolBalanceCall;
  }
});

test("handleTipCommand reports shortage for SOL when tipping SOL", async () => {
  const tokenManager = botModule.__test_getTokenManager();
  tokenManager.parseAmount = async (
    _args: string[],
    _index: number,
    _chatId: number | undefined,
    _context: "game" | "tip" = "game",
  ) => {
    return {
      success: true,
      data: {
        amount: 1,
        isSol: true,
        formattedAmount: "1 SOL",
        tokenMint: "SOL",
        tokenTicker: "SOL",
        decimals: 9,
        tokenWasSpecified: false,
        requestedNativeSol: false,
      },
    };
  };

  const originalTokenBalanceCall = botModule.wallet.getTokenBalance;
  const originalBalanceCall = botModule.wallet.getBalance;
  botModule.wallet.getTokenBalance = async (_telegramId: bigint, _mint: string) => 0;
  botModule.wallet.getBalance = async (_telegramId: bigint) => 0;

  try {
    botModule.__test_setGameManager({ primeUsernameCache: () => {} } as any);

    const replies: string[] = [];
    const ctx: any = {
      chat: { id: 88, type: "group" },
      from: { id: 444, is_bot: false },
      message: {
        message_id: 2,
        text: "/tip 1",
        reply_to_message: {
          from: { id: 555, is_bot: false, first_name: "Friend" },
        },
      },
      reply: async (text: string) => {
        replies.push(text);
        return { message_id: 901 };
      },
      api: {},
    };

    await botModule.__test_handleTipCommand(ctx);

    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("Not enough SOL");
  } finally {
    botModule.wallet.getTokenBalance = originalTokenBalanceCall;
    botModule.wallet.getBalance = originalBalanceCall;
  }
});

test("handleTipCommand notifies the recipient after showing confirmed success", async () => {
  const tokenManager = botModule.__test_getTokenManager();
  tokenManager.parseAmount = async () => ({
    success: true,
    data: {
      amount: 100,
      isSol: true,
      formattedAmount: "0.0000001 SOL",
      tokenMint: "SOL",
      tokenTicker: "SOL",
      decimals: 9,
      tokenWasSpecified: false,
      requestedNativeSol: true,
    },
  });

  const original = {
    getKeyPair: botModule.wallet.getKeyPair,
    getTokenBalance: botModule.wallet.getTokenBalance,
    getBalance: botModule.wallet.getBalance,
    getPublicKey: botModule.wallet.getPublicKey,
    transferSol: botModule.wallet.transferSol,
    sendMessage: botModule.bot.api.sendMessage.bind(botModule.bot.api),
  };

  const db = botModule.__test_getGameDatabase();
  db.clearForTesting();
  const events: string[] = [];
  const directMessages: Array<{ chatId: number; text: string; options: any }> = [];
  try {
    botModule.__test_setGameManager({ primeUsernameCache: () => {} } as any);
    botModule.wallet.getKeyPair = (() => ({
      publicKey: { toBase58: () => "sender-wallet" },
    })) as any;
    botModule.wallet.getTokenBalance = (async () => 0) as any;
    botModule.wallet.getBalance = (async () => 1_000) as any;
    botModule.wallet.getPublicKey = (() => ({ toBase58: () => "recipient-wallet" })) as any;
    botModule.wallet.transferSol = (async () => {
      events.push("transfer");
      return "confirmed-tip-signature";
    }) as any;
    (botModule.bot.api as any).sendMessage = async (chatId: number, text: string, options: any) => {
      events.push("dm");
      directMessages.push({ chatId, text, options });
      return { message_id: 902 };
    };

    const edits: string[] = [];
    const editTargets: number[][] = [];
    const ctx: any = {
      chat: { id: 88, type: "group" },
      from: { id: 444, is_bot: false, first_name: "<Sender & Friend>" },
      message: {
        message_id: 2,
        text: "/tip 0.0000001",
        reply_to_message: {
          from: { id: 555, is_bot: false, first_name: "Recipient" },
        },
      },
      reply: async () => ({ message_id: 901, chat: { id: 88 } }),
      api: {
        editMessageText: async (chatId: number, messageId: number, text: string) => {
          events.push("edit");
          edits.push(text);
          editTargets.push([chatId, messageId]);
        },
      },
    };

    await botModule.__test_handleTipCommand(ctx);

    const sqlite: unknown = Reflect.get(db, "db");
    if (!(sqlite instanceof Database)) throw new Error("Expected the SQLite fixture");
    expect(
      sqlite
        .query("SELECT signature, sender, recipient FROM wrapped_tips ORDER BY signature")
        .all(),
    ).toEqual([{ signature: "confirmed-tip-signature", sender: "444", recipient: "555" }]);
    expect(events).toEqual(["transfer", "edit", "dm"]);
    expect(editTargets).toEqual([[88, 901]]);
    expect(edits[0]).toContain("sent");
    expect(directMessages).toEqual([
      expect.objectContaining({
        chatId: 555,
        text: expect.stringContaining("&lt;Sender &amp; Friend&gt;"),
        options: { parse_mode: "HTML" },
      }),
    ]);
  } finally {
    db.clearForTesting();
    botModule.wallet.getKeyPair = original.getKeyPair;
    botModule.wallet.getTokenBalance = original.getTokenBalance;
    botModule.wallet.getBalance = original.getBalance;
    botModule.wallet.getPublicKey = original.getPublicKey;
    botModule.wallet.transferSol = original.transferSol;
    (botModule.bot.api as any).sendMessage = original.sendMessage;
  }
});

test("handleTipCommand records confirmed SPL token tips for Wrapped", async () => {
  const tokenManager = botModule.__test_getTokenManager();
  tokenManager.parseAmount = async () => ({
    success: true,
    data: {
      amount: 500_000,
      isSol: false,
      formattedAmount: "0.5 USDC",
      tokenMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      tokenTicker: "USDC",
      decimals: 6,
      tokenWasSpecified: true,
      requestedNativeSol: false,
    },
  });

  const original = {
    getKeyPair: botModule.wallet.getKeyPair,
    getTokenBalance: botModule.wallet.getTokenBalance,
    getBalance: botModule.wallet.getBalance,
    getPublicKey: botModule.wallet.getPublicKey,
    transferToken: botModule.wallet.transferToken,
    sendMessage: botModule.bot.api.sendMessage.bind(botModule.bot.api),
  };

  const db = botModule.__test_getGameDatabase();
  db.clearForTesting();
  try {
    botModule.__test_setGameManager({ primeUsernameCache: () => {} } as any);
    botModule.wallet.getKeyPair = (() => ({
      publicKey: { toBase58: () => "sender-wallet" },
    })) as any;
    botModule.wallet.getTokenBalance = (async () => 1_000_000) as any;
    botModule.wallet.getBalance = (async () => 1_000) as any;
    botModule.wallet.getPublicKey = (() => ({ toBase58: () => "recipient-wallet" })) as any;
    botModule.wallet.transferToken = (async () => "confirmed-spl-tip-signature") as any;
    (botModule.bot.api as any).sendMessage = async () => ({ message_id: 903 });

    const ctx: any = {
      chat: { id: 88, type: "group" },
      from: { id: 444, is_bot: false, first_name: "Sender" },
      message: {
        message_id: 3,
        text: "/tip 0.5 USDC",
        reply_to_message: {
          from: { id: 555, is_bot: false, first_name: "Recipient" },
        },
      },
      reply: async () => ({ message_id: 901, chat: { id: 88 } }),
      api: {
        editMessageText: async () => {},
      },
    };

    await botModule.__test_handleTipCommand(ctx);

    const sqlite: unknown = Reflect.get(db, "db");
    if (!(sqlite instanceof Database)) throw new Error("Expected the SQLite fixture");
    expect(
      sqlite
        .query("SELECT signature, sender, recipient FROM wrapped_tips ORDER BY signature")
        .all(),
    ).toEqual([{ signature: "confirmed-spl-tip-signature", sender: "444", recipient: "555" }]);
  } finally {
    db.clearForTesting();
    botModule.wallet.getKeyPair = original.getKeyPair;
    botModule.wallet.getTokenBalance = original.getTokenBalance;
    botModule.wallet.getBalance = original.getBalance;
    botModule.wallet.getPublicKey = original.getPublicKey;
    botModule.wallet.transferToken = original.transferToken;
    (botModule.bot.api as any).sendMessage = original.sendMessage;
  }
});

test("handleTipCommand logs a warning and still confirms delivery when Wrapped storage fails", async () => {
  const tokenManager = botModule.__test_getTokenManager();
  tokenManager.parseAmount = async () => ({
    success: true,
    data: {
      amount: 100,
      isSol: true,
      formattedAmount: "0.0000001 SOL",
      tokenMint: "SOL",
      tokenTicker: "SOL",
      decimals: 9,
      tokenWasSpecified: false,
      requestedNativeSol: true,
    },
  });

  const original = {
    getKeyPair: botModule.wallet.getKeyPair,
    getTokenBalance: botModule.wallet.getTokenBalance,
    getBalance: botModule.wallet.getBalance,
    getPublicKey: botModule.wallet.getPublicKey,
    transferSol: botModule.wallet.transferSol,
    sendMessage: botModule.bot.api.sendMessage.bind(botModule.bot.api),
  };

  const db = botModule.__test_getGameDatabase();
  const originalRecord = db.recordWrappedTip;
  const storageError = new Error("Simulated storage failure");
  const recorded: string[][] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  const events: string[] = [];
  try {
    db.recordWrappedTip = (...args) => {
      recorded.push(args);
      throw storageError;
    };
    botModule.__test_setGameManager({ primeUsernameCache: () => {} } as any);
    botModule.wallet.getKeyPair = (() => ({
      publicKey: { toBase58: () => "sender-wallet" },
    })) as any;
    botModule.wallet.getTokenBalance = (async () => 0) as any;
    botModule.wallet.getBalance = (async () => 1_000) as any;
    botModule.wallet.getPublicKey = (() => ({ toBase58: () => "recipient-wallet" })) as any;
    botModule.wallet.transferSol = (async () => {
      events.push("transfer");
      return "confirmed-tip-signature";
    }) as any;
    (botModule.bot.api as any).sendMessage = async () => {
      events.push("dm");
      return { message_id: 902 };
    };

    const edits: string[] = [];
    const ctx: any = {
      chat: { id: 88, type: "group" },
      from: { id: 444, is_bot: false, first_name: "Sender" },
      message: {
        message_id: 4,
        text: "/tip 0.0000001",
        reply_to_message: {
          from: { id: 555, is_bot: false, first_name: "Recipient" },
        },
      },
      reply: async () => ({ message_id: 901, chat: { id: 88 } }),
      api: {
        editMessageText: async (_chatId: number, _messageId: number, text: string) => {
          events.push("edit");
          edits.push(text);
        },
      },
    };

    await botModule.__test_handleTipCommand(ctx);

    expect(recorded).toEqual([["confirmed-tip-signature", "444", "555"]]);
    expect(warnSpy).toHaveBeenCalledWith(
      "Could not record confirmed tip for Wrapped:",
      storageError,
    );
    expect(events).toEqual(["transfer", "edit", "dm"]);
    expect(edits[0]).toContain("sent");
  } finally {
    warnSpy.mockRestore();
    db.recordWrappedTip = originalRecord;
    botModule.wallet.getKeyPair = original.getKeyPair;
    botModule.wallet.getTokenBalance = original.getTokenBalance;
    botModule.wallet.getBalance = original.getBalance;
    botModule.wallet.getPublicKey = original.getPublicKey;
    botModule.wallet.transferSol = original.transferSol;
    (botModule.bot.api as any).sendMessage = original.sendMessage;
  }
});

const makeGroupTipCtx = (text: string, refusals: string[] = []) => {
  const replies: Array<[string, any]> = [];
  const ctx: any = {
    chat: { id: -100731, type: "supergroup" },
    from: { id: 6181, is_bot: false },
    message: {
      message_id: 512,
      text,
      reply_to_message: { message_id: 511, from: { id: 6181, is_bot: false, first_name: "Me" } },
    },
    reply: async (replyText: string, options: any) => {
      replies.push([replyText, options]);
      const refusal = refusals.shift();
      if (refusal) throw telegramRefusal(refusal);
      return { message_id: 0 };
    },
    api: {},
  };
  return { ctx, replies };
};

test("a tip to yourself in a group is shown only to the sender", async () => {
  botModule.__test_setGameManager({ primeUsernameCache: () => {} } as any);
  const { ctx, replies } = makeGroupTipCtx("/tip 5");

  await botModule.__test_handleTipCommand(ctx);

  expect(replies).toEqual([
    [
      "You can't tip yourself!",
      {
        parse_mode: "HTML",
        reply_to_message_id: 512,
        ephemeral_message_parameters: { receiver_user_id: 6181 },
      },
    ],
  ]);
});

test("a tip to yourself is answered in the group when the bot is not an admin", async () => {
  botModule.__test_setGameManager({ primeUsernameCache: () => {} } as any);
  const { ctx, replies } = makeGroupTipCtx("/tip 5", ["Bad Request: BOT_NOT_ADMIN"]);

  await botModule.__test_handleTipCommand(ctx);

  expect(replies).toEqual([
    [
      "You can't tip yourself!",
      {
        parse_mode: "HTML",
        reply_to_message_id: 512,
        ephemeral_message_parameters: { receiver_user_id: 6181 },
      },
    ],
    ["You can't tip yourself!", { parse_mode: "HTML", reply_to_message_id: 512 }],
  ]);
});

test("a tip without enough balance is shown only to the sender", async () => {
  const tokenManager = botModule.__test_getTokenManager();
  tokenManager.parseAmount = async () => ({
    success: true,
    data: {
      amount: 10,
      isSol: false,
      formattedAmount: "10 GLORP",
      tokenMint: "GLORP_MINT",
      tokenTicker: "GLORP",
      decimals: 0,
      tokenWasSpecified: true,
      requestedNativeSol: false,
    },
  });
  const originalTokenBalanceCall = botModule.wallet.getTokenBalance;
  const originalSolBalanceCall = botModule.wallet.getBalance;
  botModule.wallet.getTokenBalance = async () => 0;
  botModule.wallet.getBalance = async () => 0;
  try {
    botModule.__test_setGameManager({ primeUsernameCache: () => {} } as any);
    const { ctx, replies } = makeGroupTipCtx("/tip 10 GLORP");
    ctx.message.reply_to_message.from = { id: 7290, is_bot: false, first_name: "Target" };

    await botModule.__test_handleTipCommand(ctx);

    expect(replies).toEqual([
      [
        "❌ Not enough GLORP. Deposit more with /deposit or lower the amount.",
        { reply_to_message_id: 512, ephemeral_message_parameters: { receiver_user_id: 6181 } },
      ],
    ]);
  } finally {
    botModule.wallet.getTokenBalance = originalTokenBalanceCall;
    botModule.wallet.getBalance = originalSolBalanceCall;
  }
});
