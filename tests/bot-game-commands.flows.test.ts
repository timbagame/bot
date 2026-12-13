import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Keypair } from "#solana";
import {
  botModule,
  clearApiOverride,
  lastCall,
  lastText,
  overrideApiMethod,
  resetCalls,
  restoreStubs,
  sendText,
  stub,
  texts,
  useBotHarness,
  wallet,
} from "./helpers/bot-harness";
import { OracleClient } from "../src/utils/oracle";
import { WSOL_MINT } from "../src/utils/constants";

useBotHarness();

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
let GROUP = -8_800;
let USER = 88_000;

let savedTokenManager: any;
let savedManager: any;
let manager: any;
let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;

beforeEach(async () => {
  GROUP -= 1;
  USER += 1;
  resetCalls();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  savedTokenManager = botModule.__test_getTokenManager();
  botModule.__test_setTokenManager({
    parseAmount: async () => ({
      success: true,
      data: {
        amount: 500_000,
        isSol: false,
        formattedAmount: "5 BONK",
        tokenMint: BONK,
        tokenTicker: "BONK",
        decimals: 5,
        tokenWasSpecified: true,
      },
    }),
    resolveGameTokenContext: async () => ({ success: false }),
    getChatDefaultToken: () => null,
  } as any);
  stub(wallet, "getTokenMetadata", async () => ({ decimals: 5 }));
  stub(wallet, "getTokenBalance", async () => 10_000_000);
  // The minimum comes from the per-token account (v0.2) or the oracle policy (v0.3).
  botModule.__test_setProgram({
    programId: (await Keypair.generate()).publicKey,
    account: { gameToken: { fetch: async () => ({ minAmount: 100_000 }) } },
  } as any);
  stub(OracleClient.getInstance(wallet) as any, "requireTokenPolicy", async () => ({
    minimumAmountRaw: 100_000n,
    revision: 1,
  }));
  savedManager = botModule.__test_getGameManager();
  manager = {
    hasGameCreationRequest: mock(() => false),
    createGame: mock(async () => ({
      success: false,
      confirmedSignature: "confirmed-sig",
      gameAddress: "ConfirmedGame",
      error: "message send failed",
    })),
    ownsPendingCreationMessage: mock(() => true),
    recoverPendingGameCreationByAddress: mock(async () => true),
    clearPendingGameCreation: mock(() => undefined),
  };
  botModule.__test_setGameManager(manager as any);
});

afterEach(() => {
  botModule.__test_setTokenManager(savedTokenManager);
  botModule.__test_setGameManager(savedManager);
  botModule.__test_resetProgram();
  restoreStubs();
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

describe("/coinflip through the bot", () => {
  test("a confirmed game whose card failed is handed to recovery with its placeholder", async () => {
    const getTokenBalance = mock(async () => 10_000_000);
    stub(wallet, "getTokenBalance", getTokenBalance);

    await sendText("/cf 5 BONK 2", { userId: USER, chatId: GROUP });

    expect((getTokenBalance.mock.calls[0] as any[]).slice(0, 2)).toEqual([BigInt(USER), BONK]);
    const [gameType, tokenArgs, maxPlayers] = manager.createGame!.mock.calls[0] as any[];
    expect(gameType).toBe("coinflip");
    expect(tokenArgs).toMatchObject({ amount: 500_000, tokenMint: BONK, tokenTicker: "BONK" });
    expect(maxPlayers).toBe(2);
    const creationMessage = texts().indexOf("⏳ Creating game…");
    expect(creationMessage).toBeGreaterThanOrEqual(0);
    const [address, chatId] = manager.ownsPendingCreationMessage!.mock.calls[0] as any[];
    expect([address, chatId]).toEqual(["ConfirmedGame", GROUP]);
    expect(manager.recoverPendingGameCreationByAddress).toHaveBeenCalled();
  });

  test("amounts below the token minimum are refused", async () => {
    botModule.__test_setTokenManager({
      ...(botModule.__test_getTokenManager() as any),
      parseAmount: async () => ({
        success: true,
        data: {
          amount: 10,
          isSol: false,
          formattedAmount: "0.0001 BONK",
          tokenMint: BONK,
          tokenTicker: "BONK",
          decimals: 5,
          tokenWasSpecified: true,
        },
      }),
    } as any);

    await sendText("/cf 0.0001 BONK", { userId: USER, chatId: GROUP });

    expect(lastText()).toBe("❌ Amount below current minimum of 1 BONK.");
    expect(manager.createGame).not.toHaveBeenCalled();
  });

  test("a repeated request for the same message creates nothing", async () => {
    manager.hasGameCreationRequest = mock(() => true);

    await sendText("/cf 5 BONK 2", { userId: USER, chatId: GROUP, messageId: 4401 });

    expect(manager.hasGameCreationRequest.mock.calls).toEqual([[BigInt(USER), GROUP, 4401]]);
    expect(manager.createGame).not.toHaveBeenCalled();
    expect(texts()).toHaveLength(0);
  });

  test("a repeated request for the setup menu opens nothing", async () => {
    manager.hasGameCreationRequest = mock(() => true);

    await sendText("/cf", { userId: USER, chatId: GROUP, messageId: 4402 });

    expect(manager.hasGameCreationRequest.mock.calls).toEqual([[BigInt(USER), GROUP, 4402]]);
    expect(texts()).toHaveLength(0);
  });

  test("a created game gets its card, and the pending creation is cleared", async () => {
    manager.createGame = mock(async () => ({ success: true, gameAddress: "NewGame" }));
    manager.createGameMessage = mock(async () => 77);

    await sendText("/cf 5 BONK 2", { userId: USER, chatId: GROUP });

    const [, address, label, amount, creator, ticker, status] = manager.createGameMessage.mock
      .calls[0] as unknown[];
    expect([address, label, amount, creator, ticker, status]).toEqual([
      "NewGame",
      "Coinflip",
      500_000,
      "Tester",
      "BONK",
      "Active",
    ]);
    expect(manager.clearPendingGameCreation.mock.calls).toEqual([["NewGame"]]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("a SOL game needs SOL or wrapped SOL for the whole stake", async () => {
    botModule.__test_setTokenManager({
      parseAmount: async () => ({
        success: true,
        data: {
          amount: 500_000,
          isSol: true,
          requestedNativeSol: true,
          formattedAmount: "0.0005 SOL",
          tokenMint: WSOL_MINT,
          tokenTicker: "SOL",
          decimals: 9,
          tokenWasSpecified: true,
        },
      }),
    } as any);
    stub(wallet, "getTokenBalance", async () => 200_000);
    const getBalance = mock(async (_telegramId: bigint) => 299_999);
    stub(wallet, "getBalance", getBalance);

    await sendText("/cf 0.0005 SOL 2", { userId: USER, chatId: GROUP });

    expect(getBalance.mock.calls).toEqual([[BigInt(USER)]]);
    expect(lastText()).toBe(
      "❌ Not enough SOL or wrapped SOL. Add more SOL or wrapped SOL and try again.",
    );
    expect(manager.createGame).not.toHaveBeenCalled();

    getBalance.mockImplementation(async () => 300_000);
    await sendText("/cf 0.0005 SOL 2", { userId: USER, chatId: GROUP });

    expect(manager.createGame).toHaveBeenCalledTimes(1);
  });

  test("without a player count, the game takes the player count of the chat", async () => {
    botModule.__test_getChatDatabase().upsertChatGameSettings(GROUP, { coinflip_max_players: 7 });

    await sendText("/cf 5 BONK", { userId: USER, chatId: GROUP });

    expect((manager.createGame.mock.calls[0] as unknown[])[2]).toBe(7);
  });

  test("a known token opens the setup menu for that token", async () => {
    const resolveGameTokenContext = mock(async (..._args: unknown[]) => ({
      success: true,
      tokenMint: BONK,
      tokenTicker: "BONK",
      decimals: 5,
    }));
    botModule.__test_setTokenManager({ resolveGameTokenContext } as any);

    await sendText("/cf bonk", { userId: USER, chatId: GROUP });

    expect(resolveGameTokenContext.mock.calls).toEqual([[GROUP, "bonk", "game"]]);
    expect(lastText()).toBe(
      "🪙 <b>Create Coinflip</b>\n\nToken: <b>BONK</b>\n\nSelect stake per player:",
    );
  });

  test("an unknown token for the setup menu is reported", async () => {
    await sendText("/cf NOPE", { userId: USER, chatId: GROUP });

    expect(lastText()).toBe("Token unavailable. Check its symbol or address.");
  });
});

describe("/coinflip naming who to challenge through the bot", () => {
  afterEach(() => clearApiOverride("getChatMember"));

  test("a mismatched or unverifiable username never opens a challenge", async () => {
    manager.findTelegramIdByUsername = () => "5150";
    for (const username of ["someone_else", undefined]) {
      overrideApiMethod("getChatMember", () => ({ user: { id: 5150, is_bot: false, username } }));
      await sendText("/cf 5 BONK @rival", { userId: USER, chatId: GROUP });
      expect(lastText()).toBe(
        "I couldn't verify <code>@rival</code>. Reply to their message or pick them from Telegram's mention list.",
      );
      expect(manager.createGame).not.toHaveBeenCalled();
    }
  });

  test("a saved @display name cannot become a challenge target", async () => {
    const db = botModule.__test_getGameDatabase();
    db.savePlayerMapping("fictional-cf-impersonator", "5151", "@cf_impersonated");
    manager.findTelegramIdByUsername = db.findTelegramIdByUsername.bind(db);

    await sendText("/cf 5 BONK @cf_impersonated", { userId: USER, chatId: GROUP });

    expect(lastText()).toBe(
      "I don't know who <code>@cf_impersonated</code> is. Reply to one of their messages to challenge them.",
    );
    expect(manager.createGame).not.toHaveBeenCalled();
  });

  test("a known @username is challenged one on one, privately", async () => {
    manager.findTelegramIdByUsername = mock(() => "5150");
    overrideApiMethod("getChatMember", (payload) => ({
      status: "member",
      user: { id: payload.user_id, is_bot: false, first_name: "Rival", username: "rival" },
    }));

    await sendText("/cf 5 BONK @rival", { userId: USER, chatId: GROUP });

    expect(manager.findTelegramIdByUsername).toHaveBeenCalledWith("@rival");
    const call = manager.createGame!.mock.calls[0] as any[];
    expect(call.slice(2, 4)).toEqual([2, 2]);
    expect(call[6]).toMatchObject({
      isPrivate: true,
      challenge: [{ telegramId: "5150", displayName: "@rival" }],
    });
  });

  test("several known @usernames are all challenged in one private game that needs every one of them", async () => {
    const ids: Record<string, string> = { "@rival": "5150", "@bo": "6160" };
    manager.findTelegramIdByUsername = mock((username: string) => ids[username] ?? null);
    overrideApiMethod("getChatMember", (payload) => ({
      status: "member",
      user: {
        id: payload.user_id,
        is_bot: false,
        first_name: "Player",
        username: payload.user_id === 5150 ? "rival" : "bo",
      },
    }));

    await sendText("/cf 5 BONK @rival @bo", { userId: USER, chatId: GROUP });

    expect(manager.findTelegramIdByUsername.mock.calls).toEqual([["@rival"], ["@bo"]]);
    const call = manager.createGame!.mock.calls[0] as any[];
    expect(call.slice(2, 4)).toEqual([3, 3]);
    expect(call[6].isPrivate).toBe(true);
    expect(call[6].challenge).toEqual([
      { telegramId: "5150", displayName: "@rival" },
      { telegramId: "6160", displayName: "@bo" },
    ]);
  });

  test("one unknown @username among several opens nothing", async () => {
    manager.findTelegramIdByUsername = mock((username: string) =>
      username === "@rival" ? "5150" : null,
    );
    overrideApiMethod("getChatMember", (payload) => ({
      status: "member",
      user: { id: payload.user_id, is_bot: false, first_name: "Rival", username: "rival" },
    }));

    await sendText("/cf 5 BONK @rival @ghost", { userId: USER, chatId: GROUP });

    expect(lastText()).toBe(
      "I don't know who <code>@ghost</code> is yet. Ask them to use the bot here, then try again.",
    );
    expect(manager.createGame).not.toHaveBeenCalled();
  });

  test("naming more than five people is refused to the sender alone and opens nothing", async () => {
    manager.findTelegramIdByUsername = mock(() => "5150");

    const command = await sendText("/cf 5 BONK @p1 @p2 @p3 @p4 @p5 @p6", {
      userId: USER,
      chatId: GROUP,
    });

    expect(lastCall("sendMessage")?.payload).toEqual({
      chat_id: GROUP,
      text: `You can challenge up to ${Math.min(5, botModule.__test_getOracleMaxPlayers() - 1)} people at once.`,
      parse_mode: "HTML",
      reply_to_message_id: command,
      ephemeral_message_parameters: { receiver_user_id: USER },
    });
    expect(manager.findTelegramIdByUsername).not.toHaveBeenCalled();
    expect(manager.createGame).not.toHaveBeenCalled();
  });

  test("a failed read is answered as such and opens nothing", async () => {
    manager.findTelegramIdByUsername = mock(() => {
      throw new Error("synthetic-db-down");
    });

    await sendText("/cf 5 BONK @rival", { userId: USER, chatId: GROUP });

    expect(lastText()).toBe(
      "I couldn't look up <code>@rival</code>. Try again, or reply to one of their messages.",
    );
    expect(manager.createGame).not.toHaveBeenCalled();
  });
});
