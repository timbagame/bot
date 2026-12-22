/**
 * Writes what the TypeScript bot does on an EVM chain, for `src/handlers/evm/tests.rs`:
 *
 * - `flows.json`: for each step of a flow its update, the requests with their answers, the calls to
 *   Telegram, and the tables that it changed. A step without an update is one turn of the
 *   background work.
 * - `values.json`: what the flows share, configurations, commands, amounts and button data.
 *
 * Run from the repository root: bun crates/timba-bot/fixtures/evm/generate.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatTokenAmount, parseTokenAmount } from "@timbagame/protocol/amounts";
import { gameIdFor } from "@timbagame/protocol/evm/v0.1.0";
import { Bot, type Context } from "grammy";
import type { Update } from "grammy/types";
import type { Hex } from "viem";
import { gameCallback, registerEvmBot } from "../../../../src/evm/bot";
import { routeNetworkCommand } from "../../../../src/evm/command-router";
import { evmBotConfigSchema } from "../../../../src/evm/config";
import { evmAccount } from "../../../../src/evm/wallet";
import { resolveChatDefaultPlayers } from "../../../../src/utils/chat-settings";
import { resolveAdvancedOptions } from "../../../../src/utils/game-settings";
import { FakeChain, NO_GAME, TEST, USDC, deployment, type Game } from "./chain";

const PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
process.env["MNEMONIC"] = PHRASE;
delete process.env["MNEMONIC_FILE"];

const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const ALICE = { id: 7, is_bot: false, first_name: "Alice", username: "alice" };
const BOB = { id: 8, is_bot: false, first_name: "Bob", username: "bob" };
const alice = evmAccount(PHRASE, "7").address;
const bob = evmAccount(PHRASE, "8").address;
const GROUP = -100;

const settings = {
  chainId: deployment.chainId,
  address: deployment.address,
  version: "0.1.0",
  name: "Anvil",
  rpcUrls: ["http://node.invalid/"],
  oracleUrl: "http://oracle.invalid",
  webUrl: "https://timba.example/",
};

/** The options of a chat without settings, as `src/bot.ts` passes them. */
const defaults = (_: number, type: "coinflip" | "giveaway") => {
  const maxPlayers = resolveChatDefaultPlayers(null, type, type === "coinflip" ? 2 : 10, 100);
  const options = resolveAdvancedOptions(type, maxPlayers, undefined, 100, null);
  const { minPlayers, timeoutSeconds: timeout, isPrivate } = options;
  return { maxPlayers, minPlayers, timeout, isPrivate };
};

interface Step {
  update?: Update;
  rpc: unknown[];
  oracle: unknown[];
  telegram: [string, object][];
  database: Record<string, unknown[]>;
}

const TABLES: Record<string, string> = {
  actions: "id",
  command_networks: "id",
  game_messages: "game, chat, message",
  invitations: "game, user",
  network_preferences: "chat",
  network_tokens: "chat",
  setups: "id",
  token_choices: "id",
};

/** One TypeScript bot with its database, its chain and what Telegram got from it. */
class Flow {
  readonly chain = new FakeChain();
  readonly steps: Step[] = [];
  private readonly folder = mkdtempSync(join(tmpdir(), "evm-flow-"));
  private readonly bot = new Bot<Context>("123:test", {
    botInfo: { id: 99, is_bot: true, first_name: "Timba", username: "timba_bot" } as never,
  });
  private readonly telegram: [string, object][] = [];
  private readonly runtime: ReturnType<typeof registerEvmBot>;
  /** The database after the last step. */
  known: Record<string, unknown[]> = {};
  private updates = 0;
  private messages = 1000;
  /** The last message with buttons. */
  private menu: { message: number; buttons: { text: string; callback_data: string }[] } = {
    message: 0,
    buttons: [],
  };

  constructor() {
    globalThis.fetch = this.chain.fetch as typeof fetch;
    const file = join(this.folder, "config.json");
    writeFileSync(join(this.folder, "token"), "oracle token", { mode: 0o600 });
    const files = {
      oracleTokenFile: join(this.folder, "token"),
      database: join(this.folder, "evm.sqlite"),
    };
    writeFileSync(file, JSON.stringify({ ...settings, ...files }));
    this.bot.api.config.use(async (_, method, payload: any) => {
      this.telegram.push([method, payload]);
      const message = method.startsWith("send") ? ++this.messages : payload.message_id;
      const buttons = payload.reply_markup?.inline_keyboard?.flat();
      if (buttons?.length) this.menu = { message, buttons };
      if (!method.startsWith("send")) return { ok: true, result: true } as never;
      const chat = { id: payload.chat_id, type: "private" };
      return { ok: true, result: { message_id: message, date: 1, chat } } as never;
    });
    this.runtime = registerEvmBot(this.bot, file, defaults, async (token) => {
      if (token === undefined) return { address: SOL_MINT, symbol: "SOL" };
      return token.toUpperCase() === "USDC" ? { address: USDC_MINT, symbol: "USDC" } : null;
    });
    // The Rust bot leaves more room for a rising base fee. The signed bytes hold the highest fee.
    Object.assign(this.runtime.service.chain, {
      fees: {
        baseFeeMultiplier: ({ block }: { block: { baseFeePerGas: bigint | null } }) =>
          block.baseFeePerGas ? 2 : 1.2,
      },
    });
  }

  private async step(update: Update | undefined, act: () => Promise<void>) {
    // The Rust bot reads a block where the TypeScript bot reads only its number.
    this.chain.rpcRows = [this.chain.latestBlock()];
    this.chain.oracleRows = [];
    this.telegram.length = 0;
    await act();
    const unique = <T>(rows: T[]) => [
      ...new Map(rows.map((row) => [JSON.stringify(row), row])).values(),
    ];
    // The Rust bot does not ask for these: how a node fills in a transaction, and whether a
    // contract that does not exist yet knows a signature.
    const isShared = ([method, params]: [string, any, unknown]) =>
      method !== "eth_fillTransaction" && (method !== "eth_call" || params[0].to);
    const database = this.database();
    const isNew = ([table, rows]: [string, unknown[]]) =>
      JSON.stringify(rows) !== JSON.stringify(this.known[table] ?? []);
    const changes = Object.fromEntries(Object.entries(database).filter(isNew));
    this.known = database;
    this.steps.push({
      ...(update ? { update } : {}),
      rpc: unique(this.chain.rpcRows.filter(isShared)),
      oracle: unique(this.chain.oracleRows.filter(([path]) => path !== "/evm/config")),
      telegram: structuredClone(this.telegram),
      database: changes,
    });
  }

  private database(): Record<string, unknown[]> {
    const rows = Object.entries(TABLES).map(([table, order]) => {
      const query = this.runtime.service.store.db.query(`SELECT * FROM ${table} ORDER BY ${order}`);
      const all = (query.all() as Record<string, any>[]).map(({ next_check: _, ...row }) => {
        // The text of a message is no JSON.
        if (table === "game_messages" || !row["body"]) return row;
        const { createdAt: _time, update: _update, ...body } = JSON.parse(row["body"]);
        return { ...row, body };
      });
      return [table, all] as const;
    });
    return Object.fromEntries(rows);
  }

  private async handle(update: object) {
    const known = { update_id: ++this.updates, ...update } as Update;
    await this.step(known, () => this.bot.handleUpdate(known));
  }

  private place(from: typeof ALICE, isGroup: boolean) {
    const chat = isGroup
      ? { id: GROUP, type: "supergroup", title: "Group" }
      : { id: from.id, type: "private", first_name: from.first_name };
    return { from, chat, date: 1_800_000_000 };
  }

  text(text: string, { from = ALICE, isGroup = false, answers = 0 } = {}) {
    const place = this.place(from, isGroup);
    const [command] = text.split(" ");
    return this.handle({
      message: {
        message_id: 500 + this.updates,
        ...place,
        text,
        ...(text.startsWith("/")
          ? { entities: [{ type: "bot_command", offset: 0, length: command!.length }] }
          : {}),
        ...(answers
          ? {
              reply_to_message: {
                ...place,
                message_id: answers,
                text: "?",
                from: { ...ALICE, id: 99 },
              },
            }
          : {}),
      },
    });
  }

  press(data: string, { from = ALICE, isGroup = false, message = this.messages } = {}) {
    const under = { ...this.place(from, isGroup), message_id: message, text: "menu" };
    const id = String(this.updates);
    const callback_query = { id, from, chat_instance: "1", data, message: under };
    return this.handle({ callback_query });
  }

  /** Presses a button of the last menu. */
  choose(label: string, options: { from?: typeof ALICE; isGroup?: boolean } = {}) {
    const { message, buttons } = this.menu;
    const button = buttons.find(({ text }) => text.includes(label));
    if (!button) throw new Error(`no button ${label} in ${JSON.stringify(buttons)}`);
    return this.press(button.callback_data, { ...options, message });
  }

  work(turns = 1): Promise<void> {
    const turn = async () => {
      this.runtime.service.store.db.exec("UPDATE game_messages SET next_check = 0");
      await this.step(undefined, () => this.runtime.refresh());
      if (turns > 1) await this.work(turns - 1);
    };
    return turn();
  }

  /** Signs a transaction, puts it into a block with its `effect`, and waits for the confirmation. */
  async transact(effect: () => unknown = () => undefined, status: "0x0" | "0x1" = "0x1") {
    await this.work();
    this.chain.land(status);
    effect();
    await this.work();
  }

  close() {
    this.runtime.stop();
    this.runtime.service.store.close();
    rmSync(this.folder, { recursive: true });
  }
}

const gameOf = (nonce: bigint) => gameIdFor(deployment, alice, nonce);
const openGame = (terms: Partial<Game>): Game => ({
  ...NO_GAME,
  creator: alice,
  minPlayers: 2,
  maxPlayers: 3,
  status: 1,
  token: TEST.address,
  expiresAt: 1_800_003_600,
  ticketAmount: 1_500_000n,
  totalAmount: 1_500_000n,
  participants: [alice],
  ...terms,
});

const flows: Record<string, (flow: Flow) => Promise<void>> = {
  async "a coinflip from its command to its end"(flow) {
    const { chain } = flow;
    await flow.text("/ecf 1.5 TEST 3");
    await flow.work(2);
    chain.land("0x1", 0);
    await flow.work();
    chain.block += 1;
    chain.allowance = 1_500_000n;
    await flow.work();
    await flow.transact();
    const id = gameOf(0n);
    const game = (chain.games[id] = openGame({}));
    await flow.work(2);
    game.participants.push(bob);
    game.ticketAmount = 1_234_567_890n;
    game.totalAmount = 98_765_432_100_001n;
    await flow.work();
    game.status = 2;
    await flow.work(2);
    chain.results[id] = { winner: bob, prize: "2850000" };
    await flow.work(2);
  },
  async "a private giveaway of a group on an old chain"(flow) {
    const { chain } = flow;
    chain.baseFee = undefined;
    chain.nonce = 200;
    chain.creationNonce = 4n;
    chain.allowance = 5n;
    await flow.text("/egiveaway .25 5 private", { isGroup: true });
    await flow.transact(() => (chain.allowance = 0n));
    await flow.transact(() => (chain.allowance = 250_000n));
    await flow.transact();
    const id = gameOf(4n);
    const terms = { gameType: 1, isPrivate: true, minPlayers: 1, maxPlayers: 5 };
    const pot = { ticketAmount: 0n, totalAmount: 250_000n, participants: [] };
    const game = (chain.games[id] = openGame({ ...terms, ...pot }));
    await flow.work();
    await flow.choose("Join", { from: BOB, isGroup: true });
    await flow.text(`/einvite ${id} 8`, { from: BOB, isGroup: true });
    await flow.text(`/einvite ${id} 8`, { isGroup: true });
    chain.nonce = 0;
    await flow.press(gameCallback("j", id), { from: BOB, isGroup: true, message: 1001 });
    await flow.transact();
    game.participants = [bob];
    await flow.work();
    game.status = 3;
    await flow.work();
  },
  async "the menus of a coinflip"(flow) {
    await flow.text("/ecf");
    await flow.choose("Custom Amount");
    await flow.text("0.05", { answers: 1002 });
    await flow.text("2.50", { answers: 1002 });
    await flow.press("evs:1:1:0", { message: 1001 });
    const step = async (index: number) => {
      const generation = generationOf(flow);
      await flow.press(`evs:1:${generation}:${index}`, { message: 1001 });
    };
    for (let index = 0; index < 17; index++) await step(index);
    await flow.text("1", { answers: 1003 });
  },
  async "a giveaway from its menus"(flow) {
    flow.chain.allowance = 10n ** 9n;
    await flow.text("/egiveaway test");
    await flow.choose("0.2");
    await flow.choose("10");
    for (const label of ["+100%", "24h", "Private", "Public", "MAX", "-50%"])
      await flow.choose(label);
    await flow.choose("Back to Players");
    await flow.choose("10");
    await flow.choose("Create Game");
    await flow.transact();
  },
  async "a setup that is cancelled"(flow) {
    await flow.text("/egiveaway");
    await flow.choose("Cancel");
    await flow.press("evs:1:1:0");
  },
  async "refund, close and a failed join"(flow) {
    const { chain } = flow;
    const [flip, prize, other] = [gameOf(0n), gameOf(1n), gameOf(2n)];
    const expired = { expiresAt: 1_799_999_000 };
    chain.games[flip] = openGame({
      ...expired,
      participants: [bob, alice],
      totalAmount: 3_000_000n,
    });
    chain.games[prize] = openGame({ gameType: 1, participants: [], ticketAmount: 0n });
    chain.games[other] = openGame({ creator: bob, participants: [bob] });
    await flow.press(gameCallback("j", flip), { message: 5 });
    await flow.press(gameCallback("r", flip), { message: 5 });
    await flow.transact(() => (chain.games[flip]!.participants = [bob]));
    await flow.press(gameCallback("c", flip), { message: 5 });
    await flow.transact(() => (chain.games[flip]!.participants = []));
    await flow.transact();
    await flow.press(gameCallback("c", prize), { message: 5 });
    chain.games[prize]!.status = 3;
    await flow.work();
    chain.allowance = 1_500_000n;
    await flow.press(gameCallback("j", other), { message: 5 });
    await flow.transact(undefined, "0x0");
  },
  async withdrawals(flow) {
    const { chain } = flow;
    chain.knowsPriority = false;
    await flow.text(`/ewithdraw eth 0.125 ${bob}`);
    await flow.choose("Confirm withdrawal");
    await flow.text(`/ewithdraw test 1 ${bob}`);
    await flow.transact();
    await flow.text(`/ewithdraw test 1.5 ${bob.toLowerCase()}`);
    await flow.choose("Confirm withdrawal");
    await flow.transact(undefined, "0x0");
    await flow.text(`/withdraw ${bob} 2 USDC`);
    await flow.press("game_network:evm");
    await flow.text(`/withdraw ${bob} 2 USDC`);
    await flow.choose("Cancel");
    await flow.work();
    await flow.text(`/withdraw ${bob} 1.0000001 USDC`);
  },
  async "the wallet and the settings of a chat"(flow) {
    await flow.text("/evm");
    await flow.press("evm_wallet_refresh");
    await flow.press("evm_wallet_withdraw");
    await flow.press("game_network");
    await flow.press("game_network:evm");
    await flow.text("/balance");
    await flow.text("/balance", { isGroup: true });
    await flow.press("game_network_token");
    await flow.choose("USDC");
    await flow.press("game_network:solana");
  },
  async "a token of two chains"(flow) {
    flow.chain.balances[USDC.address] = 2_000_000n;
    await flow.text("/cf 1 usdc 4");
    await flow.choose("USDC on Anvil", { from: BOB });
    await flow.choose("USDC on Anvil");
    await flow.press("game_choice:9:evm");
    await flow.text("/cf 1 nothing");
    await flow.text("/ga 1 test");
  },
  async "a signature of the oracle that is too old"(flow) {
    const { chain } = flow;
    await flow.text("/ecf 1 TEST 2");
    await flow.transact(() => {
      chain.allowance = 1_000_000n;
      chain.time += 400;
    });
    await flow.work(3);
  },
  async refusals(flow) {
    await flow.text("/ecf 1 other");
    await flow.text("/ecf 0.01");
    await flow.text("/ecf 1 101");
    await flow.text("/ecf $5");
    await flow.text("/ecf 5 usd");
    await flow.text("/ecf 50");
    await flow.text("/egiveaway 1 TEST 5 public");
    await flow.text("/egiveaway 1 TEST 5 public");
    await flow.text("/einvite 0x12 8");
    await flow.press(gameCallback("j", gameOf(0n)));
  },
};

/** The generation of the setup that a flow opened. */
const generationOf = (flow: Flow): number => (flow.known["setups"]![0] as any).body.generation;

const written: Record<string, Step[]> = {};
for (const [name, play] of Object.entries(flows)) {
  const flow = new Flow();
  await play(flow);
  written[name] = flow.steps;
  flow.close();
}

const attempt = <T>(make: () => T) => {
  try {
    return make();
  } catch {
    return null;
  }
};
const files = { oracleTokenFile: "/run/token", database: "/data/evm.sqlite" };
const valid = { ...settings, ...files };
const without = (field: string) =>
  Object.fromEntries(Object.entries(valid).filter(([name]) => name !== field));
const configurations = [
  valid,
  ...Object.keys(valid).map(without),
  { ...valid, confirmations: 1 },
  { ...valid, confirmations: 256 },
  { ...valid, address: bob.toLowerCase() },
  ...[0, 257, 1.5, "2"].map((confirmations) => ({ ...valid, confirmations })),
  ...[0, -1, 1.5, "1", 2 ** 53].map((chainId) => ({ ...valid, chainId })),
  ...["", "Base_1", "a".repeat(41)].map((name) => ({ ...valid, name })),
  { ...valid, name: "a".repeat(40) },
  { ...valid, name: "Base Sepolia-2" },
  ...[[], ["nowhere"], "http://node.invalid", ["http://a.invalid", "https://b.invalid/key"]].map(
    (rpcUrls) => ({ ...valid, rpcUrls }),
  ),
  { ...valid, address: "0x12" },
  { ...valid, version: "0.2.0" },
  { ...valid, oracleUrl: "oracle" },
  { ...valid, webUrl: "" },
  { ...valid, oracleTokenFile: "" },
  { ...valid, database: "" },
  { ...valid, extra: 1 },
];
const commands = [
  "/cf 1",
  "/CF@Timba_Bot  .5 TEST ",
  "/cf@other 1",
  "/coinflip",
  "/ga 1\n2",
  "/GIVEAWAY",
  "/balance",
  "/wallet now",
  "/invite 0x12 34",
  "/withdraw 0x12 1 TEST",
  "/wh 0x12 1",
  "/wh",
  "/start",
  "/start  ",
  "/start buy_1",
  "/start@timba_bot",
  "/evm",
  "/cf1",
  "/cf_1",
  " /cf",
  "cf 1",
  "/",
  "/cf@",
  "/cf@timba_bot5 1",
  "/constructor",
];
const amounts = ["0", "1", "1.5", ".5", "5.", ".", "", " 2 ", "1e3", "-1", "0.000001", "0.0000001"];
const huge = (2n ** 256n - 1n).toString();
const units = [0n, 1n, 10n, 1_000_000n, 1_500_000n, 12_345_678_901n, 2n ** 256n - 1n];
const values = {
  settings: [settings],
  metadata: [await new FakeChain().oracle("/evm/config", undefined)],
  configurations: configurations.map((value) => {
    const { success, data } = evmBotConfigSchema.safeParse(value);
    return [value, success ? data : null];
  }),
  commands: commands.map((text) => {
    const route = routeNetworkCommand(text, "timba_bot", "evm");
    return [text, route && [route.command, route.args]];
  }),
  amounts: [...amounts, huge].flatMap((text) =>
    [0, 6, 18].map((decimals) => {
      return [text, decimals, attempt(() => parseTokenAmount(text, decimals).toString())];
    }),
  ),
  units: units.flatMap((amount) =>
    [0, 1, 6, 18, 80].map((decimals) => [
      amount.toString(),
      decimals,
      formatTokenAmount(amount, decimals),
    ]),
  ),
  buttons: (["00", "ff", "a5"] as const).flatMap((byte) => {
    const game = `0x${byte.repeat(32)}` as Hex;
    return ["j", "r", "c"].map((action) => [action, game, gameCallback(action, game)]);
  }),
};

/** One line for each row, so that a change is easy to find. */
const write = (name: string, value: object) => {
  const sections = Object.entries(value).map(([section, rows]) => {
    const lines = (rows as unknown[]).map((row) => JSON.stringify(row)).join(",\n");
    return `${JSON.stringify(section)}: [\n${lines}\n]`;
  });
  writeFileSync(join(import.meta.dirname, name), `{\n${sections.join(",\n")}\n}\n`);
};
write("flows.json", written);
write("values.json", values);
