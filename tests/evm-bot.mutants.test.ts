import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Bot } from "grammy";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAddress, type Address } from "viem";
import { gameCallback, registerEvmBot } from "../src/evm/bot";
import { EvmBotStore, type EvmAction } from "../src/evm/store";
import {
  createEvmHarness,
  gameId,
  recipient,
  tokenAddress,
  usdcAddress,
  writeEvmConfig,
  type EvmHarness,
} from "./helpers/evm-bot";

const oldMnemonic = process.env.MNEMONIC;
const oldMnemonicFile = process.env.MNEMONIC_FILE;
let h: EvmHarness | undefined;

/** Builds a harness that the shared afterEach cleans up. */
const harness = async (options: Parameters<typeof createEvmHarness>[0] = {}) => {
  h?.cleanup();
  h = await createEvmHarness(options);
  return h;
};

beforeEach(() => {
  delete process.env.MNEMONIC_FILE;
  process.env.MNEMONIC = "test test test test test test test test test test test junk";
});

afterEach(() => {
  h?.cleanup();
  h = undefined;
  if (oldMnemonic === undefined) delete process.env.MNEMONIC;
  else process.env.MNEMONIC = oldMnemonic;
  if (oldMnemonicFile === undefined) delete process.env.MNEMONIC_FILE;
  else process.env.MNEMONIC_FILE = oldMnemonicFile;
});

const refusal = "Action unavailable. Check your wallet, invitation or pending transaction.";
/** A Solana token list where "usdc" exists on both networks. */
const bothNetworks = (defaultToken: { address: string; symbol: string } | null) => ({
  resolveSolana: (value: string | undefined) =>
    value === undefined
      ? defaultToken
      : value.toLowerCase() === "usdc"
        ? { address: "sol-usdc", symbol: "USDC" }
        : value.toLowerCase() === "only"
          ? { address: "sol-only", symbol: "ONLY" }
          : null,
});
const lastCall = (t: EvmHarness, method: string) =>
  t.calls.filter((call) => call.method === method).at(-1);
const count = (t: EvmHarness, method: string) =>
  t.calls.filter((call) => call.method === method).length;

describe("registration", () => {
  test("a checksummed deployment address opens a database saved with the lowercase identity", async () => {
    const checksummed = getAddress(`0x${"ab".repeat(20)}`);
    expect(checksummed).not.toBe(checksummed.toLowerCase());
    const t = await harness({
      configAddress: checksummed,
      prepare: (database) => {
        new EvmBotStore(database, `31337:${checksummed.toLowerCase()}`).close();
      },
    });
    expect(t.runtime.network(1).chain).toBe("solana");
  });

  // A failed harness restores setInterval and deletes its folder.
  const refuse = async (prepare: (database: string) => void, error: string) => {
    const timer = globalThis.setInterval;
    let folder = "";
    await expect(
      harness({
        prepare: (database) => {
          folder = dirname(database);
          prepare(database);
        },
      }),
    ).rejects.toThrow(error);
    expect(globalThis.setInterval).toBe(timer);
    expect(existsSync(folder)).toBe(false);
  };

  test("a database of another deployment is refused", async () => {
    await refuse(
      (database) => new EvmBotStore(database, `1:${"0x".padEnd(42, "9")}`).close(),
      "EVM bot database deployment mismatch",
    );
  });

  test("an oracle token file that others can read is refused by name", async () => {
    await refuse(
      (database) => chmodSync(join(dirname(database), "token"), 0o644),
      "EVM oracle API token",
    );
  });

  test("a failed registration closes its database", () => {
    const { folder, config, database } = writeEvmConfig();
    try {
      chmodSync(join(folder, "token"), 0o644);
      expect(() => registerEvmBot(new Bot("123:test"), config)).toThrow("EVM oracle API token");
      // The store opened the database in WAL mode. Closing the last connection removes the WAL file.
      expect(existsSync(database)).toBe(true);
      expect(existsSync(`${database}-wal`)).toBe(false);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("token choice", () => {
  const ask = async (t: EvmHarness, value = "/cf 1 usdc", options = {}) => {
    const updateId = await t.text(value, options);
    const prompt = lastCall(t, "sendMessage")!;
    expect(prompt.payload.text).toBe("Choose the token for this game:");
    return { updateId, keyboard: prompt.payload.reply_markup.inline_keyboard };
  };

  test("the prompt names each token with its network", async () => {
    const t = await harness(bothNetworks({ address: "sol-default", symbol: "SOL" }));
    const { updateId, keyboard } = await ask(t);
    expect(keyboard).toEqual([
      [
        { text: "USDC on Solana", callback_data: `game_choice:${updateId}:solana` },
        { text: "USDC on Anvil", callback_data: `game_choice:${updateId}:evm` },
      ],
    ]);
  });

  test("only whole choice callbacks are handled", async () => {
    const t = await harness(bothNetworks({ address: "sol-default", symbol: "SOL" }));
    await t.click("xgame_choice:1:evm");
    await t.click("game_choice:1:evmx");
    expect(t.answers()).toEqual([]);
  });

  test("the creator cannot choose from another chat or an inline message", async () => {
    const t = await harness(bothNetworks({ address: "sol-default", symbol: "SOL" }));
    const { keyboard } = await ask(t);
    await t.click(keyboard[0][1].callback_data, { chat: "group" });
    await t.click(keyboard[0][1].callback_data, { message: null });
    expect(t.answers()).toEqual(["Only the creator can choose.", "Only the creator can choose."]);
    expect(t.store.pending()).toEqual([]);
  });

  test("a replayed command keeps the network chosen for it", async () => {
    const t = await harness(bothNetworks({ address: "sol-default", symbol: "SOL" }));
    const { updateId, keyboard } = await ask(t);
    await t.click(keyboard[0][0].callback_data);
    expect(t.solanaDispatched).toEqual(["/cf 1 sol-usdc"]);

    // USDC is now the default EVM token, so the replay skips the prompt.
    t.store.setNetwork("1", "evm");
    t.store.setToken("1", usdcAddress);
    await t.text("/cf 1 usdc", { updateId });
    expect(t.fallthrough).toEqual(["/cf 1 usdc"]);
    expect(t.store.pending()).toEqual([]);
  });

  test("choosing Solana without a Solana dispatcher still clears the buttons", async () => {
    const t = await harness({
      ...bothNetworks({ address: "sol-default", symbol: "SOL" }),
      dispatchSolana: false,
    });
    const { keyboard } = await ask(t);
    await t.click(keyboard[0][0].callback_data);
    expect(t.answers()).toStrictEqual([undefined]);
    const edit = lastCall(t, "editMessageReplyMarkup")!;
    expect(edit.payload.reply_markup.inline_keyboard).toEqual([[]]);
  });

  test("choosing EVM replays a command with extra spaces", async () => {
    const t = await harness(bothNetworks({ address: "sol-default", symbol: "SOL" }));
    const { keyboard } = await ask(t, "/ga  1  usdc");
    await t.click(keyboard[0][1].callback_data);
    expect(t.store.pending()).toHaveLength(1);
    expect(JSON.parse(t.store.pending()[0]!.body)).toMatchObject({
      token: usdcAddress,
      gameType: 1,
    });
  });

  test("choosing EVM replays a menu command", async () => {
    const t = await harness(bothNetworks({ address: "sol-default", symbol: "SOL" }));
    const { keyboard } = await ask(t, "/cf  usdc");
    await t.click(keyboard[0][1].callback_data);
    const setup = t.store.db.query<{ body: string }, []>("SELECT body FROM setups").get();
    expect(JSON.parse(setup!.body)).toMatchObject({ token: { address: usdcAddress } });
    expect(t.store.pending()).toEqual([]);
    expect(t.fallthrough).toEqual([]);
  });

  test("the default Solana token skips the prompt on a Solana chat", async () => {
    const t = await harness(bothNetworks({ address: "sol-usdc", symbol: "USDC" }));
    await t.text("/cf 1 usdc");
    expect(t.replies()).toEqual([]);
    expect(t.fallthrough).toEqual(["/cf 1 usdc"]);
  });

  test("a Solana chat without a default Solana token asks", async () => {
    const t = await harness(bothNetworks(null));
    await ask(t);
    expect(t.solanaLookups).toStrictEqual(["usdc", undefined]);
  });

  test("an EVM chat compares with its EVM default and skips the Solana default", async () => {
    const t = await harness(bothNetworks({ address: "sol-usdc", symbol: "USDC" }));
    t.store.setNetwork("1", "evm");
    await ask(t);
    expect(t.solanaLookups).toStrictEqual(["usdc"]);

    t.store.setToken("1", usdcAddress);
    await t.text("/cf 1 usdc");
    expect(t.store.pending()).toHaveLength(1);
  });

  test("a token only on Solana goes to Solana from an EVM chat", async () => {
    const t = await harness(bothNetworks(null));
    t.store.setNetwork("1", "evm");
    await t.text("/cf 1 only");
    expect(t.fallthrough).toEqual(["/cf 1 only"]);
  });
});

describe("routing without a Solana resolver", () => {
  test("EVM games and withdrawals still route by token", async () => {
    const t = await harness({ resolveSolana: null });
    await t.text(`/withdraw ${recipient} 1 TEST`);
    await t.text("/cf 1 TEST");
    expect(t.replies()).toEqual([
      `Withdraw 1 TEST on Anvil to ${recipient}? Network fees are paid from this wallet's ETH balance.`,
      "⏳ Creating game…",
    ]);
    expect(t.fallthrough).toEqual([]);
  });
});

describe("routing while the token list is down", () => {
  const down = async () => {
    const t = await harness();
    t.metadata.mockRejectedValue(new Error("offline"));
    return t;
  };

  test("a Solana-shaped address that no network has is unavailable", async () => {
    const t = await down();
    await t.text(`/cf 1 ${"z".repeat(32)}`);
    await t.text(`/cf 1 ${"z".repeat(44)}`);
    expect(t.replies()).toEqual([
      "Token unavailable. Check its symbol or address.",
      "Token unavailable. Check its symbol or address.",
    ]);
  });

  test.each([
    ["too long", "z".repeat(45)],
    ["too short", "z".repeat(31)],
    ["a character outside base58 first", `0${"z".repeat(43)}`],
    ["a character outside base58 last", `${"z".repeat(43)}0`],
  ])("a token %s needs the token list", async (_case, value) => {
    const t = await down();
    await t.text(`/cf 1 ${value}`);
    expect(t.replies()).toEqual([
      "Token lookup is temporarily unavailable. Please try again shortly.",
    ]);
  });

  test("native ETH withdrawals do not need the token list", async () => {
    const t = await down();
    await t.text(`/withdraw ${recipient} 1 eth`);
    expect(t.replies()).toEqual(["Use /withdraw ADDRESS AMOUNT TOKEN in private chat."]);
    expect(t.fallthrough).toEqual([]);
  });
});

describe("withdrawal routing", () => {
  test("an EVM token in any letter case goes to EVM from a Solana chat", async () => {
    const t = await harness();
    await t.text(`/withdraw ${recipient} 1 test`);
    await t.text(`/withdraw ${recipient} 1 eth`);
    expect(t.replies()).toEqual([
      `Withdraw 1 TEST on Anvil to ${recipient}? Network fees are paid from this wallet's ETH balance.`,
      `Withdraw 1 ETH on Anvil to ${recipient}? Network fees are paid from this wallet's ETH balance.`,
    ]);
    expect(t.fallthrough).toEqual([]);
  });

  test("a token on neither network follows the chat network", async () => {
    const t = await harness();
    t.store.setNetwork("1", "evm");
    await t.text(`/withdraw ${recipient} 1 DOGE`);
    expect(t.replies()).toEqual(["Use /withdraw ADDRESS AMOUNT TOKEN in private chat."]);
  });
});

describe("replayed commands", () => {
  test("a replayed wallet command follows the current chat network", async () => {
    const t = await harness();
    const updateId = await t.text("/balance");
    expect(t.fallthrough).toEqual(["/balance"]);
    t.store.setNetwork("1", "evm");
    await t.text("/balance", { updateId });
    expect(t.fallthrough).toEqual(["/balance"]);
    expect(t.replies().at(-1)).toContain("Anvil address");
  });

  test("a replayed invitation keeps the network of its first delivery", async () => {
    const t = await harness();
    t.store.setNetwork("1", "evm");
    const updateId = await t.text("/invite x 2");
    t.store.setNetwork("1", "solana");
    await t.text("/invite x 2", { updateId });
    expect(t.fallthrough).toEqual([]);
    expect(t.replies()).toHaveLength(2);
  });
});

describe("network settings", () => {
  const networkReply = (name: string) =>
    `Network: ${name}\nThis applies to new commands. Existing games and pending transactions stay on their original network.`;

  test("only whole network callbacks are handled", async () => {
    const t = await harness();
    await t.click("xgame_network:evm");
    await t.click("game_network:evmx");
    expect(t.calls).toEqual([]);
  });

  test("the bare callback shows the network with exact buttons", async () => {
    const t = await harness();
    await t.click("game_network");
    expect(t.calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "sendMessage"]);
    const reply = lastCall(t, "sendMessage")!;
    expect(reply.payload.text).toBe(networkReply("Solana"));
    expect(reply.payload.reply_markup.inline_keyboard).toEqual([
      [
        { text: "Solana", callback_data: "game_network:solana" },
        { text: "Anvil", callback_data: "game_network:evm" },
      ],
    ]);
  });

  test("an inline message cannot change the network", async () => {
    const t = await harness();
    await t.click("game_network:evm", { message: null });
    expect(t.calls).toEqual([]);
    expect(t.runtime.network(1).chain).toBe("solana");
  });

  test("a private chat switches without a member check, both ways", async () => {
    const t = await harness();
    await t.click("game_network:evm");
    expect(t.runtime.network(1).chain).toBe("evm");
    expect(lastCall(t, "sendMessage")!.payload.text).toBe(networkReply("Anvil"));
    await t.click("game_network:solana");
    expect(t.runtime.network(1).chain).toBe("solana");
    expect(lastCall(t, "sendMessage")!.payload.text).toBe(networkReply("Solana"));
    expect(count(t, "getChatMember")).toBe(0);
  });

  test("the group creator can switch", async () => {
    const t = await harness();
    t.setMemberStatus("creator");
    await t.click("game_network:evm", { chat: "group" });
    expect(t.runtime.network(-100).chain).toBe("evm");
  });
});

describe("token settings", () => {
  test("only whole token callbacks are handled", async () => {
    const t = await harness();
    await t.click("xgame_network_token");
    await t.click(`game_token:${usdcAddress}x`);
    expect(t.calls).toEqual([]);
  });

  test("an inline message cannot change the token", async () => {
    const t = await harness();
    await t.click(`game_token:${usdcAddress}`, { message: null });
    expect(t.calls).toEqual([]);
    expect(t.runtime.network(1).token).toBeUndefined();
  });

  test.each(["creator", "administrator"])("a group %s can change the token", async (status) => {
    const t = await harness();
    t.setMemberStatus(status);
    await t.click(`game_token:${usdcAddress}`, { chat: "group" });
    expect(t.runtime.network(-100)).toEqual({ chain: "evm", name: "Anvil", token: usdcAddress });
  });

  test("the menu lists one token per row and names the default", async () => {
    const t = await harness();
    await t.click("game_network_token");
    const reply = lastCall(t, "sendMessage")!;
    expect(reply.payload.text).toBe("Default token on Anvil: TEST\nChoose a token for new games.");
    expect(reply.payload.reply_markup.inline_keyboard).toEqual([
      [{ text: "TEST", callback_data: `game_token:${tokenAddress}` }],
      [{ text: "USDC", callback_data: `game_token:${usdcAddress}` }],
      [],
    ]);
  });
});

describe("withdrawals", () => {
  const proposal = (amount: string, symbol = "TEST") =>
    `Withdraw ${amount} ${symbol} on Anvil to ${recipient}? Network fees are paid from this wallet's ETH balance.`;
  const propose = async (t: EvmHarness, amount = "1") => {
    t.store.setNetwork("1", "evm");
    const updateId = await t.text(`/withdraw ${recipient} ${amount} TEST`);
    return { updateId, id: String(updateId) };
  };

  test("the proposal shows exact buttons", async () => {
    const t = await harness();
    const { id } = await propose(t, "12");
    expect(t.replies()).toEqual([proposal("12")]);
    const edit = lastCall(t, "editMessageReplyMarkup")!;
    expect(edit.payload.reply_markup.inline_keyboard).toEqual([
      [
        { text: "Confirm withdrawal", callback_data: `evm:w:${id}` },
        { text: "Cancel", callback_data: `evm:x:${id}` },
      ],
    ]);
    expect(JSON.parse(t.store.action(id)!.body)).toMatchObject({ amount: "12000000000000000000" });
  });

  test("a replayed withdrawal shows the same proposal again", async () => {
    const t = await harness();
    const { updateId, id } = await propose(t);
    await t.text(`/withdraw ${recipient} 1 TEST`, { updateId });
    expect(t.replies()).toEqual([proposal("1"), proposal("1")]);
    expect(
      lastCall(t, "editMessageReplyMarkup")!.payload.reply_markup.inline_keyboard[0][0],
    ).toEqual({
      text: "Confirm withdrawal",
      callback_data: `evm:w:${id}`,
    });
  });

  test.each([".5", "1.", "1e3"])("the amount %s is refused", async (amount) => {
    const t = await harness();
    await propose(t, amount);
    expect(t.replies()).toEqual(["Use /withdraw ADDRESS AMOUNT TOKEN in private chat."]);
  });

  test("only whole withdrawal callbacks are handled", async () => {
    const t = await harness();
    const { id } = await propose(t);
    await t.click(`xevm:w:${id}`);
    await t.click(`evm:w:${id}\nx`);
    expect(t.answers()).toEqual([]);
    expect(t.store.action(id)!.phase).toBe("proposal");
  });

  test("a confirmation from another chat is refused", async () => {
    const t = await harness();
    const { id } = await propose(t);
    await t.click(`evm:w:${id}`, { chat: "group" });
    expect(lastCall(t, "answerCallbackQuery")!.payload).toEqual({
      callback_query_id: expect.any(String),
      text: refusal,
      show_alert: true,
    });
    expect(t.store.action(id)!.phase).toBe("proposal");
  });

  test("a cancelled proposal cannot be confirmed", async () => {
    const t = await harness();
    const { id } = await propose(t);
    await t.click(`evm:x:${id}`);
    expect(lastCall(t, "editMessageReplyMarkup")!.payload.reply_markup.inline_keyboard).toEqual([
      [],
    ]);
    await t.click(`evm:w:${id}`);
    expect(t.answers()).toStrictEqual([undefined, refusal]);
    expect(t.store.action(id)!.phase).toBe("failed");
  });

  test("a pending action of another user does not block a confirmation", async () => {
    const t = await harness();
    const { id } = await propose(t);
    t.store.add({
      id: "other",
      user: "2",
      chat: 2,
      message: 1,
      kind: "join",
      body: JSON.stringify({ createdAt: Date.now() }),
      phase: "new",
      raw: null,
      hash: null,
    });
    await t.click(`evm:w:${id}`);
    expect(t.answers()).toStrictEqual([undefined]);
    expect(t.store.action(id)!.phase).toBe("new");
  });
});

describe("wallet", () => {
  test("the wallet shows the balances of this account with exact buttons", async () => {
    const t = await harness();
    const account = t.runtime.service.account("1").address;
    t.nativeBalances.set(account, 5n * 10n ** 17n);
    t.balances.set(account, 7n * 10n ** 18n);
    t.store.setNetwork("1", "evm");
    await t.text("/balance");
    const reply = lastCall(t, "sendMessage")!;
    expect(reply.payload.parse_mode).toBe("HTML");
    expect(reply.payload.text).toContain(account);
    expect(reply.payload.text).toContain("0.5");
    expect(reply.payload.text).toContain("7");
    expect(reply.payload.text).not.toContain("1000000000000");
    expect(reply.payload.reply_markup.inline_keyboard).toEqual([
      [{ text: "💸 Withdraw", callback_data: "evm_wallet_withdraw" }],
      [{ text: "🔁 Refresh", callback_data: "evm_wallet_refresh" }],
      [{ text: "⚙️ Settings", callback_data: "game_network" }],
    ]);
  });

  test("the withdraw button stays quiet outside private chats", async () => {
    const t = await harness();
    await t.click("evm_wallet_withdraw", { chat: "group" });
    await t.click("evm_wallet_withdraw", { message: null });
    expect(t.calls.map((call) => call.method)).toEqual([
      "answerCallbackQuery",
      "answerCallbackQuery",
    ]);
  });
});

describe("game commands", () => {
  const body = (t: EvmHarness) => JSON.parse(t.store.pending()[0]!.body);

  test("chat defaults are read by game type and used for the game", async () => {
    const asked: [number, string][] = [];
    const t = await harness({
      defaults: (chat, type) => {
        asked.push([chat, type]);
        return type === "coinflip"
          ? { maxPlayers: 2, minPlayers: 2, timeout: 600, isPrivate: false }
          : { maxPlayers: 9, minPlayers: 5, timeout: 1200, isPrivate: true };
      },
    });
    t.store.setNetwork("1", "evm");
    await t.text("/cf 1 TEST");
    expect(asked).toEqual([[1, "coinflip"]]);
    expect(t.store.pending()[0]).toMatchObject({ kind: "create", user: "1", chat: 1 });
    expect(body(t)).toMatchObject({ gameType: 0, timeout: 600, isPrivate: false, minPlayers: 2 });
  });

  test("the player count caps the minimum and the word public overrides the default", async () => {
    const t = await harness({
      defaults: () => ({ maxPlayers: 9, minPlayers: 5, timeout: 1200, isPrivate: true }),
    });
    t.store.setNetwork("1", "evm");
    await t.text("/ga 1 TEST 3 public");
    expect(body(t)).toMatchObject({
      gameType: 1,
      maxPlayers: 3,
      minPlayers: 3,
      isPrivate: false,
      timeout: 1200,
    });
  });

  test("a giveaway can be for one player, and a coinflip cannot", async () => {
    const t = await harness();
    t.store.setNetwork("1", "evm");
    await t.text("/cf 1 TEST 1");
    expect(t.replies()).toEqual([
      "Use /cf AMOUNT [TOKEN] [PLAYERS] [private]. Check the token minimum and your wallet balance.",
    ]);
    await t.text("/ga 1 TEST 1");
    expect(t.replies().at(-1)).toBe("⏳ Creating game…");
    expect(body(t)).toMatchObject({ gameType: 1, maxPlayers: 1, minPlayers: 1 });
  });

  test("without chat defaults a game is public", async () => {
    const t = await harness();
    t.store.setNetwork("1", "evm");
    await t.text("/ga  1  TEST  3");
    expect(body(t)).toMatchObject({ isPrivate: false, maxPlayers: 3, timeout: 3600 });
  });

  test("an invitation reads its arguments across extra spaces", async () => {
    const t = await harness();
    t.store.setNetwork("1", "evm");
    const invite = spyOn(t.runtime.service, "invite").mockResolvedValue({
      deadline: "1",
      signature: "0x12",
    } as never);
    await t.text(`/invite  ${gameId}  7`);
    expect(invite).toHaveBeenCalledWith(gameId, "1", "7");
    expect(t.replies()).toEqual([
      "Invitation saved for five minutes. The invited player can use the game's Join button.",
    ]);
  });
});

describe("game setup", () => {
  const button = (t: EvmHarness, label: string) => {
    const menu = t.calls.findLast(
      (call) =>
        (call.method === "editMessageText" || call.method === "sendMessage") &&
        call.payload.reply_markup?.inline_keyboard,
    );
    const data: unknown = menu?.payload.reply_markup.inline_keyboard
      .flat()
      .find((entry: { text: string }) => entry.text.includes(label))?.callback_data;
    if (typeof data !== "string") throw new Error(`Missing setup button ${label}`);
    return data;
  };
  const toConfirm = async (t: EvmHarness, command: string) => {
    t.store.setNetwork("1", "evm");
    const updateId = await t.text(command);
    await t.click(button(t, "0.000000000000000001"));
    await t.click(button(t, "👥 2"));
    return updateId;
  };

  test.each([
    ["/ecf TEST", 0],
    ["/egiveaway TEST", 1],
  ])("%s creates a game of its type", async (command, gameType) => {
    const t = await harness();
    const updateId = await toConfirm(t, command);
    await t.click(button(t, "Create Game"));
    const action = t.store.pending()[0]!;
    expect(action).toMatchObject({ id: `setup:${updateId}`, kind: "create", phase: "new" });
    expect(JSON.parse(action.body)).toMatchObject({ gameType, isPrivate: false });
    expect(lastCall(t, "editMessageText")!.payload.text).toBe("⏳ Creating game…");
  });

  test("a private setup creates a private game", async () => {
    const t = await harness();
    await toConfirm(t, "/ecf TEST");
    await t.click(button(t, "Public"));
    await t.click(button(t, "Create Game"));
    expect(JSON.parse(t.store.pending()[0]!.body)).toMatchObject({ isPrivate: true });
  });

  test("a setup that already queued its game does not read or edit again", async () => {
    const t = await harness();
    await toConfirm(t, "/ecf TEST");
    const create = button(t, "Create Game");
    await t.click(create);
    expect(t.store.pending()).toHaveLength(1);
    // Simulate a crash after the game was queued but before the setup was closed.
    t.store.db.query("UPDATE setups SET body=json_remove(body,'$.done')").run();
    const reads = t.readContract.mock.calls.length;
    const edits = count(t, "editMessageText");
    await t.click(create);
    expect(t.readContract.mock.calls.length).toBe(reads);
    expect(count(t, "editMessageText")).toBe(edits);
    expect(t.store.pending()).toHaveLength(1);
  });
});

describe("game buttons", () => {
  type Game = Awaited<ReturnType<EvmHarness["runtime"]["service"]["game"]>>;
  const game = (t: EvmHarness, overrides: Partial<Game> = {}) =>
    spyOn(t.runtime.service, "game").mockResolvedValue({
      creator: t.runtime.service.account("1").address,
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
      participants: [],
      ...overrides,
    });

  test("an unknown action is refused even when the creator could close", async () => {
    const t = await harness();
    game(t);
    await t.click(gameCallback("z", gameId));
    expect(t.answers()).toEqual([refusal]);
    await t.click(gameCallback("c", gameId), { message: 77 });
    expect(t.answers()).toStrictEqual([refusal, undefined]);
    expect(t.store.pending()).toHaveLength(1);
    expect(t.store.pending()[0]).toMatchObject({ kind: "close", message: 77 });
  });

  test("a giveaway creator closes an empty giveaway", async () => {
    const t = await harness();
    game(t, { gameType: 1, minPlayers: 1, maxPlayers: 5 });
    await t.click(gameCallback("c", gameId));
    expect(t.store.pending()[0]).toMatchObject({ kind: "close" });
  });

  test("a participant refunds a private game without an invitation", async () => {
    const t = await harness();
    game(t, {
      creator: t.runtime.service.account("2").address,
      isPrivate: true,
      expiresAt: 0,
      participants: [t.runtime.service.account("1").address],
    });
    await t.click(gameCallback("r", gameId));
    expect(t.answers()).toStrictEqual([undefined]);
    expect(t.store.pending()[0]).toMatchObject({ kind: "refund" });
  });
});

describe("refresh", () => {
  const player = `0x${"66".repeat(20)}` as Address;
  type Game = Awaited<ReturnType<EvmHarness["runtime"]["service"]["game"]>>;
  const onChain = (overrides: Partial<Game> = {}) =>
    ({
      creator: player,
      token: tokenAddress,
      gameType: 1,
      status: 1,
      ticketAmount: 0n,
      totalAmount: 2n * 10n ** 18n,
      minPlayers: 1,
      maxPlayers: 5,
      participants: [player],
      ...overrides,
    }) as Game;
  const add = (t: EvmHarness, action: Partial<EvmAction> & { id: string }) =>
    t.store.add({
      user: "1",
      chat: 1,
      message: 5,
      kind: "join",
      body: JSON.stringify({ createdAt: Date.now() }),
      phase: "new",
      raw: null,
      hash: null,
      ...action,
    });

  test("a finished game creation and a finished join send nothing", async () => {
    const t = await harness();
    spyOn(t.runtime.service, "step").mockResolvedValue(undefined as never);
    add(t, { id: "create", kind: "create", phase: "done" });
    add(t, { id: "join", user: "2", phase: "done" });
    await t.runtime.refresh();
    expect(t.calls).toEqual([]);
    expect(t.store.unnotified()).toEqual([]);
  });

  test("the card matches the game token in any letter case", async () => {
    const t = await harness();
    t.store.message({ game: gameId, chat: 1, message: 9, body: "", creator: "1" });
    spyOn(t.runtime.service, "game").mockResolvedValue(
      onChain({
        token: usdcAddress.toUpperCase().replace("0X", "0x") as Address,
        totalAmount: 2_000_000n,
      }),
    );
    await t.runtime.refresh();
    const text: string = lastCall(t, "editMessageText")!.payload.text;
    expect(text).toContain("Prize pool: 2 USDC");
    expect(text).toContain("Status: ");
  });

  test("a game of an unknown token is checked again on the next pass", async () => {
    const t = await harness();
    t.store.message({ game: gameId, chat: 1, message: 9, body: "", creator: "1" });
    spyOn(t.runtime.service, "game").mockResolvedValue(onChain({ token: recipient }));
    await t.runtime.refresh();
    expect(t.calls).toEqual([]);
    expect(t.store.messages()).toHaveLength(1);
  });

  test("an open game card shows its spots and exact game buttons", async () => {
    const t = await harness();
    t.store.message({ game: gameId, chat: 1, message: 9, body: "", creator: "1" });
    spyOn(t.runtime.service, "game").mockResolvedValue(onChain());
    await t.runtime.refresh();
    const edit = lastCall(t, "editMessageText")!;
    expect(edit.payload.parse_mode).toBe("HTML");
    expect(edit.payload.text).toMatch(/\nStatus: \S+ Ready, 4 spots left\n/);
    expect(edit.payload.reply_markup.inline_keyboard[1]).toEqual([
      { text: "Join", callback_data: gameCallback("j", gameId) },
      { text: "Refund", callback_data: gameCallback("r", gameId) },
      { text: "Close", callback_data: gameCallback("c", gameId) },
    ]);
  });

  test("a closed game says so", async () => {
    const t = await harness();
    t.store.message({ game: gameId, chat: 1, message: 9, body: "", creator: "1" });
    spyOn(t.runtime.service, "game").mockResolvedValue(onChain({ status: 3 }));
    await t.runtime.refresh();
    expect(lastCall(t, "editMessageText")!.payload.text).toContain("\nStatus: Closed\n");
  });

  test("the winner comes from the completed event, not the first event", async () => {
    const t = await harness();
    t.store.message({ game: gameId, chat: 1, message: 9, body: "", creator: "1" });
    spyOn(t.runtime.service, "game").mockResolvedValue(onChain({ status: 2 }));
    spyOn(t.runtime.service, "oracle").mockResolvedValue({
      events: [
        { event: { kind: "joined" } },
        { event: { kind: "completed", winner: player, prize: "2000000000000000000" } },
      ],
    });
    await t.runtime.refresh();
    const text: string = lastCall(t, "editMessageText")!.payload.text;
    expect(text).toContain(`Winner: ${player}`);
    expect(text).toContain("Prize: 2 TEST");
  });

  test("the unavailable warning repeats only after more than a minute", async () => {
    const t = await harness();
    t.metadata.mockRejectedValue(new Error("offline"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const clock = spyOn(Date, "now");
    try {
      clock.mockReturnValue(1_000_000);
      await t.runtime.refresh();
      clock.mockReturnValue(1_060_000);
      await t.runtime.refresh();
      expect(warn).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(1_060_001);
      await t.runtime.refresh();
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
      warn.mockRestore();
    }
  });

  test("the refresh timer does not hold the process open and stops with the runtime", async () => {
    const t = await harness();
    expect(t.timer.unrefs).toBe(1);
    const clear = spyOn(globalThis, "clearInterval");
    try {
      t.runtime.stop();
      expect(clear).toHaveBeenCalledWith(t.timer as never);
    } finally {
      clear.mockRestore();
    }
  });
});
