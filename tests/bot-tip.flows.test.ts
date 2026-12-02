import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { fake } from "./helpers/fakes";
import { Keypair } from "#solana";
import {
  bot,
  botModule,
  callsTo,
  failApiMethod,
  clearApiOverride,
  lastCall,
  lastText,
  messageIdOf,
  overrideApiMethod,
  resetCalls,
  restoreStubs,
  stub,
  texts,
  useBotHarness,
  wallet,
} from "./helpers/bot-harness";
import * as priceService from "../src/utils/price-service";
import { WSOL_MINT } from "../src/utils/constants";

useBotHarness();

const CHAT = -4_200;
const SENDER = 71_001;
const TARGET = 71_002;
const LAMPORTS = 1_000_000_000;
const USAGE =
  "Usage: Reply to a user's message or use /tip @username &lt;amount&gt; [TOKEN|USD] (or use $ for USD, e.g. /tip @username $10 WBTC)";
let updateId = 93_000_000;

let parseResult: any;
let parseCalls: any[][];
let lookups: Record<string, string | undefined>;
let primed: Array<[string, string]>;
let loosePrimed: Array<[string, string]>;
let savedTokenManager: any;
let savedGameManager: any;
let priceSpy: ReturnType<typeof spyOn>;
let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
let transferSol: ReturnType<typeof mock>;
let transferToken: ReturnType<typeof mock>;
let recipientKey: string;

const solAmount = {
  amount: 2 * LAMPORTS,
  isSol: true,
  formattedAmount: "2 SOL",
  tokenMint: WSOL_MINT,
  tokenTicker: "SOL",
  decimals: 9,
  tokenWasSpecified: true,
};

beforeEach(async () => {
  resetCalls();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  parseResult = { success: true, data: solAmount };
  parseCalls = [];
  lookups = {};
  primed = [];
  loosePrimed = [];
  savedTokenManager = botModule.__test_getTokenManager();
  savedGameManager = botModule.__test_getGameManager();
  botModule.__test_setTokenManager({
    parseAmount: async (...args: any[]) => {
      parseCalls.push(args);
      return parseResult;
    },
  } as any);
  botModule.__test_setGameManager({
    findTelegramIdByUsername: (username: string) => lookups[username],
    primeUsernameCache: (_ctx: unknown, id: string, name: string, isHandle?: boolean) => {
      // Only handles Telegram reported may claim a name; the rest must not be saved.
      if (isHandle === true) primed.push([id, name]);
      else loosePrimed.push([id, name]);
    },
  } as any);
  priceSpy = spyOn(priceService, "getUsdPrice").mockResolvedValue(
    fake<priceService.CachedPriceLookup>({ price: 150 }),
  );
  recipientKey = (await Keypair.generate()).publicKey.toBase58();
  const keypair = await Keypair.generate();
  stub(wallet, "getKeyPair", async () => keypair);
  stub(wallet, "getPublicKey", async () => recipientKey);
  stub(wallet, "getBalance", async () => 10 * LAMPORTS);
  stub(wallet, "getTokenBalance", async () => 1_000_000);
  transferSol = mock(async () => "sol-sig");
  transferToken = mock(async () => "token-sig");
  stub(wallet, "transferSol", transferSol);
  stub(wallet, "transferToken", transferToken);
  overrideApiMethod("getChatMember", (payload) => ({
    status: "member",
    user: {
      id: payload.user_id,
      is_bot: false,
      first_name: "Member",
      username: Object.entries(lookups)
        .find(([, id]) => id === String(payload.user_id))?.[0]
        .replace(/^@/, ""),
    },
  }));
});

afterEach(() => {
  botModule.__test_setTokenManager(savedTokenManager);
  botModule.__test_setGameManager(savedGameManager);
  clearApiOverride("getChatMember");
  restoreStubs();
  priceSpy.mockRestore();
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

type TipOptions = {
  entities?: any[];
  replyFrom?: Record<string, unknown>;
  from?: Record<string, unknown> | null;
  /** Send the command as a photo caption instead of a text message. */
  caption?: boolean;
};

const tip = (text: string, options: TipOptions = {}) => {
  const chat = { id: CHAT, type: "supergroup", title: "Group" };
  const command = text.split(/\s+/)[0]!;
  return bot.handleUpdate({
    update_id: ++updateId,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat,
      ...(options.from === null
        ? { sender_chat: { id: CHAT, type: "supergroup", title: "Group" } }
        : { from: options.from ?? { id: SENDER, is_bot: false, first_name: "Sender" } }),
      ...(options.caption
        ? {
            photo: [{ file_id: "photo", file_unique_id: "photo", width: 1, height: 1 }],
            caption: text,
            caption_entities: [
              { type: "bot_command", offset: 0, length: command.length },
              ...(options.entities ?? []),
            ],
          }
        : {
            text,
            entities: [
              { type: "bot_command", offset: 0, length: command.length },
              ...(options.entities ?? []),
            ],
          }),
      ...(options.replyFrom
        ? {
            reply_to_message: {
              message_id: 5,
              date: 1,
              chat,
              from: options.replyFrom,
              text: "hi",
            },
          }
        : {}),
    },
  } as any);
};

// In a group, a refused /tip reaches only its sender, as a reply to the command.
const expectSenderOnly = (text: unknown) => {
  expect(lastCall("sendMessage")?.payload).toEqual({
    chat_id: CHAT,
    text,
    parse_mode: "HTML",
    reply_to_message_id: updateId,
    ephemeral_message_parameters: { receiver_user_id: SENDER },
  });
};

const mentionEntity = (text: string, mention: string) => ({
  type: "mention",
  offset: text.indexOf(mention),
  length: mention.length,
});

describe("/tip argument validation", () => {
  test("anonymous senders get no tip processed", async () => {
    await tip("/tip @bob 1", { from: null });

    expect(parseCalls).toHaveLength(0);
    expect(transferSol).not.toHaveBeenCalled();
  });

  test("a bare /tip without a reply explains usage", async () => {
    await tip("/tip");
    expectSenderOnly(USAGE);
  });

  test("replying to a bot is refused", async () => {
    await tip("/tip 1", { replyFrom: { id: 1, is_bot: true, first_name: "Bot" } });
    expectSenderOnly("You cannot tip bots!");
  });

  test("replying to your own message is refused", async () => {
    await tip("/tip 1", { replyFrom: { id: SENDER, is_bot: false, first_name: "Me" } });
    expectSenderOnly("You can't tip yourself!");
  });

  test("a mention with no amount explains usage", async () => {
    lookups["@bob"] = String(TARGET);
    const text = "/tip @bob";

    await tip(text, { entities: [mentionEntity(text, "@bob")] });

    expectSenderOnly(USAGE);
    expect(parseCalls).toHaveLength(0);
  });

  test("args without any mention explain usage", async () => {
    await tip("/tip 5 SOL");
    expectSenderOnly(USAGE);
  });

  test("unknown usernames ask the recipient to start the bot", async () => {
    const text = "/tip @ghost<x> 1";

    await tip(text, { entities: [mentionEntity(text, "@ghost<x>")] });

    expectSenderOnly(
      "Unable to resolve <code>@ghost&lt;x&gt;</code>. Ask them to start a chat with the bot first.",
    );
  });

  test("a saved @display name cannot receive a tip, while a verified username can", async () => {
    const db = botModule.__test_getGameDatabase();
    const manager = botModule.__test_getGameManager();
    manager.findTelegramIdByUsername = db.findTelegramIdByUsername.bind(db);
    db.savePlayerMapping("fictional-tip-impersonator", "71003", "@tip_impersonated");
    const recipientIds: bigint[] = [];
    stub(wallet, "getPublicKey", async (id: bigint) => {
      recipientIds.push(id);
      return recipientKey;
    });

    await tip("/tip @tip_impersonated 2 SOL");

    expectSenderOnly(
      "Unable to resolve <code>@tip_impersonated</code>. Ask them to start a chat with the bot first.",
    );
    expect(transferSol).not.toHaveBeenCalled();
    expect(transferToken).not.toHaveBeenCalled();
    expect(recipientIds).toEqual([]);
    expect(callsTo("getChatMember")).toHaveLength(0);

    db.saveUsernameMapping("tip_impersonated", String(TARGET), "@tip_impersonated");
    overrideApiMethod("getChatMember", (payload) => ({
      user: { id: payload.user_id, is_bot: false, username: "tip_impersonated" },
    }));
    await tip("/tip @tip_impersonated 2 SOL");

    expect(recipientIds).toEqual([BigInt(TARGET)]);
    expect(transferSol).toHaveBeenCalledWith(BigInt(SENDER), recipientKey, 2 * LAMPORTS);
  });

  test("an unusable stored id is reported instead of crashing", async () => {
    lookups["@weird"] = "not-a-number";
    const text = "/tip @weird 1";

    await tip(text, { entities: [mentionEntity(text, "@weird")] });

    expectSenderOnly(
      "Unable to resolve the specified user. Please try replying to their message instead.",
    );
  });

  test("mentioning yourself is refused", async () => {
    lookups["@me"] = String(SENDER);
    const text = "/tip @me 1";

    await tip(text, { entities: [mentionEntity(text, "@me")] });

    expectSenderOnly("You can't tip yourself!");
  });

  test("a mention that Telegram reports as a bot is refused", async () => {
    lookups["@helper_bot"] = String(TARGET);
    overrideApiMethod("getChatMember", (payload) => ({
      status: "member",
      user: { id: payload.user_id, is_bot: true, first_name: "Helper" },
    }));
    const text = "/tip @helper_bot 1";

    await tip(text, { entities: [mentionEntity(text, "@helper_bot")] });

    expectSenderOnly("You cannot tip bots!");
  });

  test("a text mention of a bot is refused without asking Telegram", async () => {
    const text = "/tip Robo 1";

    await tip(text, {
      entities: [
        {
          type: "text_mention",
          offset: 5,
          length: 4,
          user: { id: TARGET, is_bot: true, first_name: "Robo" },
        },
      ],
    });

    expectSenderOnly("You cannot tip bots!");
    expect(callsTo("getChatMember")).toHaveLength(0);
  });

  test("amount parse errors are shown, with a friendly message for overflow", async () => {
    parseResult = { success: false, error: "amount_too_large" };
    await tip("/tip 99999999999", { replyFrom: { id: TARGET, is_bot: false, first_name: "T" } });
    expectSenderOnly("Amount is too large; please use a smaller value.");

    parseResult = { success: false, error: "invalid_amount" };
    await tip("/tip lots", { replyFrom: { id: TARGET, is_bot: false, first_name: "T" } });
    expectSenderOnly("Please provide a valid amount greater than 0.");
  });
});

describe("/tip recipients and amounts", () => {
  test("replying to a user with a username tips them with a USD value and notifies them", async () => {
    await tip("/tip 2", {
      replyFrom: { id: TARGET, is_bot: false, first_name: "Target", username: "target" },
    });

    expect(primed).toContainEqual([String(TARGET), "@target"]);
    expect(texts()).toContain("⏳ Tip of 2 SOL ($300) to @target…");
    expect(lastText()).toContain("sent you <b>2 SOL ($300)</b>");
    expect(String((transferSol.mock.calls[0] as any[])[1])).toBe(recipientKey);
    expect((transferSol.mock.calls[0] as any[])[2]).toBe(2 * LAMPORTS);
    const dm = callsTo("sendMessage").at(-1)!;
    expect(dm.payload.chat_id).toBe(TARGET);
    expect(priceSpy.mock.calls[0]?.[0]).toMatchObject({ tokenMint: WSOL_MINT });
  });

  test("replying to a user without a username uses their first name", async () => {
    await tip("/tip 2", { replyFrom: { id: TARGET, is_bot: false, first_name: "Tina" } });

    expect(texts()).toContain("⏳ Tip of 2 SOL ($300) to Tina…");
    expect(primed).toHaveLength(0);
  });

  test("replying to a user with no names falls back to 'User'", async () => {
    await tip("/tip 2", { replyFrom: { id: TARGET, is_bot: false } });
    expect(texts()).toContain("⏳ Tip of 2 SOL ($300) to User…");
  });

  test("token tips transfer the SPL token and value whole-unit tokens without decimals", async () => {
    parseResult = {
      success: true,
      data: {
        amount: 3,
        isSol: false,
        formattedAmount: "3 NFT",
        tokenMint: "NftMint",
        tokenTicker: "NFT",
        decimals: 0,
        tokenWasSpecified: true,
      },
    };
    priceSpy.mockResolvedValue({ price: 2 } as any);

    await tip("/tip 3 NFT", { replyFrom: { id: TARGET, is_bot: false, first_name: "T" } });

    expect(transferToken.mock.calls[0]?.slice(2)).toEqual([
      3,
      "NftMint",
      undefined,
      { expectedDecimals: 0 },
    ]);
    expect(texts()).toContain("⏳ Tip of 3 NFT ($6) to T…");
    expect(priceSpy.mock.calls[0]?.[0]).toMatchObject({ tokenMint: "NftMint" });
  });

  test("the USD suffix is omitted when the price is missing, non-positive or unavailable", async () => {
    const replyFrom = { id: TARGET, is_bot: false, first_name: "T" };

    priceSpy.mockResolvedValue(null);
    await tip("/tip 2", { replyFrom });
    priceSpy.mockResolvedValue({ price: -1 });
    await tip("/tip 2", { replyFrom });
    priceSpy.mockResolvedValue({ price: 0 });
    await tip("/tip 2", { replyFrom });
    priceSpy.mockResolvedValue({ price: Infinity });
    await tip("/tip 2", { replyFrom });
    priceSpy.mockRejectedValue(new Error("price api down"));
    await tip("/tip 2", { replyFrom });

    expect(texts().filter((text) => text === "⏳ Tip of 2 SOL to T…")).toHaveLength(5);
    // Only the failed lookup is logged.
    expect(warnSpy.mock.calls).toEqual([
      ["Failed to fetch token price for tip:", new Error("price api down")],
    ]);
  });

  test("a failed transfer is reported through the command error handler", async () => {
    transferSol.mockImplementation(async () => {
      throw new Error("blockhash not found");
    });

    await tip("/tip 2", { replyFrom: { id: TARGET, is_bot: false, first_name: "T" } });

    expect(errorSpy).toHaveBeenCalledWith("Error in tip command:", expect.any(Error));
  });

  test("an @username typed without an entity is still resolved and removed from the amount", async () => {
    lookups["@bob"] = String(TARGET);

    await tip("/tip 2 @bob SOL");

    expect(parseCalls[0]?.[0]).toEqual(["/tip", "2", "SOL"]);
    expect(parseCalls[0]?.slice(2)).toEqual([CHAT, "tip"]);
    // The typed name found this account; it proves nothing to save.
    expect(primed).toEqual([]);
    expect(loosePrimed).toEqual([]);
    expect(texts()).toContain("⏳ Tip of 2 SOL ($300) to @bob…");
  });

  test("a mention entity pointing past the text is ignored in favour of the typed username", async () => {
    lookups["@bob"] = String(TARGET);

    await tip("/tip @bob 2", { entities: [{ type: "mention", offset: 400, length: 4 }] });

    expect(parseCalls[0]?.[0]).toEqual(["/tip", "2"]);
  });

  test("entities without a type are skipped", async () => {
    lookups["@bob"] = String(TARGET);
    const text = "/tip @bob 2";

    await tip(text, { entities: [{ offset: 5, length: 4 }, mentionEntity(text, "@bob")] });

    expect(parseCalls[0]?.[0]).toEqual(["/tip", "2"]);
  });

  test("a multi-word text mention is removed from the amount and uses the user's username", async () => {
    const text = "/tip Ana Maria 2 SOL";

    await tip(text, {
      entities: [
        {
          type: "text_mention",
          offset: 5,
          length: 9,
          user: { id: TARGET, is_bot: false, first_name: "Ana", username: "ana" },
        },
      ],
    });

    expect(parseCalls[0]?.[0]).toEqual(["/tip", "2", "SOL"]);
    expect(primed).toContainEqual([String(TARGET), "@ana"]);
    expect(texts()).toContain("⏳ Tip of 2 SOL ($300) to @ana…");
  });

  test("an @word typed next to a picked user without a username is not saved as theirs", async () => {
    const text = "/tip Ana 2 @bob";

    await tip(text, {
      entities: [
        {
          type: "text_mention",
          offset: 5,
          length: 3,
          user: { id: TARGET, is_bot: false, first_name: "Ana" },
        },
      ],
    });

    expect(parseCalls[0]?.[0]).toEqual(["/tip", "2", "@bob"]);
    expect(primed).toEqual([]);
    expect(loosePrimed).toEqual([]);
  });

  test("a picked user whose name starts with @ is not saved under that name", async () => {
    const text = "/tip @bob 2";

    await tip(text, {
      entities: [
        { type: "text_mention", offset: 5, length: 4, user: { id: TARGET, is_bot: false } },
      ],
    });

    expect(primed).toEqual([]);
    expect(loosePrimed).toEqual([]);
  });

  test("a text mention covering an @handle uses that handle", async () => {
    const text = "/tip @ana 2";

    await tip(text, {
      entities: [
        { type: "text_mention", offset: 5, length: 4, user: { id: TARGET, is_bot: false } },
      ],
    });

    expect(texts()).toContain("⏳ Tip of 2 SOL ($300) to @ana…");
  });

  test("a text mention without usable offsets falls back to chat member details", async () => {
    overrideApiMethod("getChatMember", (payload) => ({
      status: "member",
      user: { id: payload.user_id, is_bot: false, first_name: "Marta", username: "marta" },
    }));

    await tip("/tip 2 SOL", {
      entities: [{ type: "text_mention", user: { id: TARGET, is_bot: false } }],
    });

    expect(primed).toContainEqual([String(TARGET), "@marta"]);
    // Without a known position nothing is stripped from the amount arguments.
    expect(parseCalls[0]?.[0]).toEqual(["/tip", "2", "SOL"]);
  });

  test("chat member first names are used when there is no username", async () => {
    await tip("/tip 2", {
      entities: [
        { type: "text_mention", offset: -1, length: 3, user: { id: TARGET, is_bot: false } },
      ],
    });

    expect(texts()).toContain("⏳ Tip of 2 SOL ($300) to Member…");
  });

  test("a text mention with a zero length keeps the amount arguments intact", async () => {
    const text = "/tip Zed 2";

    await tip(text, {
      entities: [
        {
          type: "text_mention",
          offset: 5,
          length: 0,
          user: { id: TARGET, is_bot: false, first_name: "Zed" },
        },
      ],
    });

    // Index 1 with a default single-token span removes "Zed".
    expect(parseCalls[0]?.[0]).toEqual(["/tip", "2"]);
    expect(texts()).toContain("⏳ Tip of 2 SOL ($300) to Zed…");
  });

  test("a whitespace-only text mention is treated as a single token", async () => {
    const text = "/tip   Zed 2";

    await tip(text, {
      entities: [
        {
          type: "text_mention",
          offset: 4,
          length: 2,
          user: { id: TARGET, is_bot: false, first_name: "Zed" },
        },
      ],
    });

    expect(parseCalls[0]?.[0]).toEqual(["/tip", "2"]);
  });

  test("chat member lookup failures block a typed username tip", async () => {
    failApiMethod("getChatMember", "Bad Request: user not found");
    lookups["@bob"] = String(TARGET);
    const text = "/tip @bob 2";

    await tip(text, { entities: [mentionEntity(text, "@bob")] });

    expectSenderOnly(
      "I couldn't verify <code>@bob</code>. Reply to their message or pick them from Telegram's mention list.",
    );
    expect(transferSol).not.toHaveBeenCalled();
  });

  test("usernames resolving to ids beyond the safe integer range skip the member lookup", async () => {
    lookups["@huge"] = "123456789012345678901234567890";
    const text = "/tip @huge 2";

    await tip(text, { entities: [mentionEntity(text, "@huge")] });

    expect(callsTo("getChatMember")).toHaveLength(0);
    expect(transferSol).not.toHaveBeenCalled();
  });
});

describe("/tip when the usernames cannot be read", () => {
  test("a failed username read is raised, never answered as an unknown user", async () => {
    botModule.__test_setGameManager({
      findTelegramIdByUsername: () => {
        throw new Error("synthetic-db-down");
      },
      primeUsernameCache: () => {},
    } as any);
    const text = "/tip @bob 1";

    await tip(text, { entities: [mentionEntity(text, "@bob")] });

    expect(errorSpy).toHaveBeenCalledWith(
      "Error in text input handler:",
      expect.objectContaining({ message: "synthetic-db-down" }),
    );
    expect(texts()).toEqual([]);
  });
});

describe("/tip to a mentioned username", () => {
  test("refuses a stale username instead of paying an account with a different handle", async () => {
    lookups["@bob"] = String(TARGET);
    overrideApiMethod("getChatMember", (payload) => ({
      status: "member",
      user: { id: payload.user_id, is_bot: false, first_name: "Member", username: "someone_else" },
    }));
    const text = "/tip @bob 2";

    await tip(text, { entities: [mentionEntity(text, "@bob")] });

    expect(primed).toEqual([]);
    expect(loosePrimed).toEqual([]);
    expectSenderOnly(
      "I couldn't verify <code>@bob</code>. Reply to their message or pick them from Telegram's mention list.",
    );
    expect(transferSol).not.toHaveBeenCalled();
    expect(transferToken).not.toHaveBeenCalled();
  });

  test("a Telegram outage prevents a typed username tip", async () => {
    lookups["@bob"] = String(TARGET);
    failApiMethod("getChatMember", "Bad Request: user not found");
    await tip("/tip @bob 2 SOL");
    expectSenderOnly(
      "I couldn't verify <code>@bob</code>. Reply to their message or pick them from Telegram's mention list.",
    );
    expect(transferSol).not.toHaveBeenCalled();
    expect(transferToken).not.toHaveBeenCalled();
  });
});

describe("/tip inputs that reach the handler", () => {
  test("an anonymous sender is only told to open a direct chat", async () => {
    lookups["@bob"] = String(TARGET);
    const text = "/tip @bob 1";

    await tip(text, { from: null, entities: [mentionEntity(text, "@bob")] });

    expect(texts()).toEqual([
      "❌ Unable to resolve your Telegram identity. Please open a direct chat with the bot and try again.",
    ]);
    expect(callsTo("getChatMember")).toHaveLength(0);
  });

  test("a reply tip reads each word of the command, however it is spaced", async () => {
    await tip("/tip  2 \t SOL ", { replyFrom: { id: TARGET, is_bot: false, first_name: "T" } });

    expect(parseCalls).toEqual([[["/tip", "2", "SOL"], 1, CHAT, "tip"]]);
  });

  test("a /tip in a photo caption only explains usage, even as a reply", async () => {
    await tip("/tip 2", {
      caption: true,
      replyFrom: { id: TARGET, is_bot: false, first_name: "T" },
    });

    expectSenderOnly(USAGE);
    expect(parseCalls).toHaveLength(0);
  });

  test("a bare /tip that replies to a bot refuses the bot", async () => {
    await tip("/tip", { replyFrom: { id: TARGET, is_bot: true, first_name: "Bot" } });

    expectSenderOnly("You cannot tip bots!");
  });

  test("a bare /tip explains usage before it looks at any mention", async () => {
    await tip("/tip", {
      entities: [
        { type: "text_mention", offset: 1, length: 3, user: { id: TARGET, is_bot: true } },
      ],
    });

    expectSenderOnly(USAGE);
  });

  test("a picked user is tipped by first name when Telegram cannot find the member", async () => {
    failApiMethod("getChatMember", "Bad Request: user not found");

    await tip("/tip 2", {
      entities: [
        {
          type: "text_mention",
          offset: -1,
          length: 3,
          user: { id: TARGET, is_bot: false, first_name: "Pat" },
        },
      ],
    });

    expect(texts()).toContain("⏳ Tip of 2 SOL ($300) to Pat…");
    expect(transferSol).toHaveBeenCalledTimes(1);
  });

  test("a picked user without a name or member details is tipped as 'User'", async () => {
    failApiMethod("getChatMember", "Bad Request: user not found");

    await tip("/tip 2", {
      entities: [
        { type: "text_mention", offset: -1, length: 3, user: { id: TARGET, is_bot: false } },
      ],
    });

    expect(texts()).toContain("⏳ Tip of 2 SOL ($300) to User…");
    expect(transferSol).toHaveBeenCalledTimes(1);
  });

  test("a sender with a blank name is named by id in the recipient's notice", async () => {
    await tip("/tip 2", {
      from: { id: SENDER, is_bot: false, first_name: " " },
      replyFrom: { id: TARGET, is_bot: false, first_name: "T" },
    });

    expect(lastCall("sendMessage")?.payload).toEqual({
      chat_id: TARGET,
      text: `💸 <a href="tg://user?id=${SENDER}">User ${SENDER}</a> sent you <b>2 SOL ($300)</b>.`,
      parse_mode: "HTML",
    });
  });
});

describe("the tip confirmation", () => {
  const MAINNET = "https://api.mainnet-beta.solana.com";
  const onMainnet = async (run: () => Promise<unknown>) => {
    const original = process.env["RPC_URL"];
    process.env["RPC_URL"] = MAINNET;
    try {
      await run();
    } finally {
      if (original === undefined) Reflect.deleteProperty(process.env, "RPC_URL");
      else process.env["RPC_URL"] = original;
    }
  };
  const replyFrom = { id: TARGET, is_bot: false, first_name: "Target", username: "target" };

  test("the progress reply becomes the confirmation, with no transaction link on mainnet", async () => {
    await onMainnet(() => tip("/tip 2", { replyFrom }));

    const progress = callsTo("sendMessage").find(
      (call) => call.payload.text === "⏳ Tip of 2 SOL ($300) to @target…",
    );
    expect(progress?.payload).toMatchObject({ chat_id: CHAT, reply_to_message_id: updateId });
    expect(lastCall("editMessageText")?.payload).toEqual({
      chat_id: CHAT,
      message_id: messageIdOf(progress),
      text: "✅ Tip of 2 SOL ($300) to @target sent",
      parse_mode: "HTML",
      link_preview_options: { is_disabled: false },
    });
  });

  test("a recipient who cannot get the message is logged, and the tip still counts", async () => {
    overrideApiMethod("sendMessage", (payload) =>
      payload.chat_id === TARGET
        ? { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }
        : { message_id: 77, date: 0, chat: { id: payload.chat_id, type: "supergroup" } },
    );

    await tip("/tip 2", { replyFrom });

    expect(lastCall("editMessageText")?.payload.text).toBe(
      "✅ Tip of 2 SOL ($300) to @target sent",
    );
    expect(warnSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      "Post-transaction action failed:",
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
