/**
 * Writes `settings.json`: what the TypeScript bot shows and answers for a walk over the buttons of
 * `/settings`, for `src/handlers/services/settings/tests.rs`.
 *
 * Run from the repository root: bun crates/timba-bot/fixtures/settings/generate.ts
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bot, Context } from "grammy";
import { createChatDefaultsModule } from "../../../../src/handlers/chat-defaults";
import { ChatDatabase } from "../../../../src/utils/chat-database";
import type { GameDatabase } from "../../../../src/utils/game-database";
import type { TokenManager } from "../../../../src/utils/token-manager";
import type { ChatBuyAlertConfig, ChatGameSettings } from "../../../../src/types";

const CHAT = -100;
const BOT_TOKEN = {
  tokenMint: "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump",
  tokenTicker: "TIMBA",
};

/** Every button that the bot reads, as the router of the Rust bot lists them. */
const router = readFileSync(join(import.meta.dir, "../../src/router/buttons.rs"), "utf8");
const list = /const CHAT_SETTINGS[^[]*\[&str\] = &\[([^\]]*)\]/.exec(router)![1]!;
const choices = [...list.matchAll(/"([a-z0-9_]+)"/g)].map((match) => match[1]!);

let state = 5;
const next = () => {
  state = (state + 0x6d2b79f5) | 0;
  let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
};
const pick = <T>(options: readonly T[]): T => options[Math.floor(next() * options.length)]!;

// The database opens in the current directory.
process.chdir(mkdtempSync(join(tmpdir(), "settings-")));
const chatDb = ChatDatabase.getInstance();
let setterName: string | null = null;
const handlers: Array<[string | RegExp, (ctx: Context) => Promise<void>]> = [];
createChatDefaultsModule({
  bot: {
    callbackQuery: (trigger: string | RegExp, handler: (ctx: Context) => Promise<void>) =>
      handlers.push([trigger, handler]),
  } as unknown as Bot,
  chatDb,
  gameDb: { getPlayerDisplayName: () => setterName } as unknown as GameDatabase,
  getTokenManager: () =>
    ({
      getChatDefaultToken: (chat: number) => chatDb.getChatDefaultToken(chat),
      removeChatDefaultToken: (chat: number) => chatDb.removeChatDefaultToken(chat),
      getDefaultToken: () => BOT_TOKEN,
    }) as unknown as TokenManager,
  wrapCallbackHandler: (handler) => handler as (ctx: Context) => Promise<void>,
  getOracleMaxPlayers: () => 100,
  isUserGroupAdmin: async () => true,
  replyToMessage: async () => {},
  replyErrorToMessage: async () => {},
});

/** Values that no button sets, or that an older version stored. */
const stored = () => {
  const media = () => pick([null, "", "file-id", "__DISABLED__"]);
  const games: Partial<ChatGameSettings> = {
    coinflip_max_players: pick([null, 1, 5, 500]),
    giveaway_max_players: pick([null, 0, 7, 100]),
    timeout_seconds: pick([null, 60, 5400, 86_400, 900_000]),
    coinflip_video_id: media(),
    giveaway_video_id: media(),
    join_notifications_per_minute: pick([null, 0, 3, 30]),
  };
  const alerts: Partial<ChatBuyAlertConfig> = {
    enabled: pick([true, false]),
    token_mint: pick([null, "", "alert-mint"]),
    token_ticker: pick([null, "A<B"]),
    min_sol_lamports: pick([null, 1, 250_000_000, 10_000_000_000_000]),
    media_file_id: media(),
  };
  const token = pick([null, ["mint<1>", "A&B"], ["mint", "ABC"]] as const);
  return { games, alerts, token, setter: pick([null, "@ana", "Ana <b>"]) };
};

const press = async (choice: string) => {
  const data = `chat_defaults_${choice}`;
  let shown: unknown;
  let toast = "";
  const match = (trigger: string | RegExp) =>
    typeof trigger === "string" ? trigger === data : trigger.exec(data);
  const [trigger, handler] = handlers.find(([trigger]) => match(trigger))!;
  const chat = { id: CHAT, type: "supergroup" };
  await handler({
    chat,
    from: { id: 7, is_bot: false, first_name: "Ana" },
    msgId: 5,
    match: match(trigger),
    callbackQuery: { id: "cb1", data, message: { message_id: 5, chat, text: "menu" } },
    editMessageText: async (text: string, options: { reply_markup: unknown }) => {
      const { inline_keyboard: rows } = JSON.parse(JSON.stringify(options.reply_markup));
      shown = {
        text,
        buttons: rows
          .filter((row: unknown[]) => row.length > 0)
          .map((row: Array<{ text: string; callback_data: string }>) =>
            row.map((button) => [button.text, button.callback_data]),
          ),
      };
    },
    answerCallbackQuery: async (answer?: string | { text?: string }) => {
      toast = (typeof answer === "string" ? answer : answer?.text) ?? "";
    },
  } as unknown as Context);
  return { choice, shown, toast };
};

const steps: unknown[] = [];
for (let round = 0; round < 3; round++) {
  const order = choices.map((choice) => [next(), choice] as const).sort(([a], [b]) => a - b);
  for (const [index, [, choice]] of order.entries()) {
    let set;
    if (round > 0 && index % 6 === 0) {
      set = stored();
      chatDb.upsertChatGameSettings(CHAT, set.games);
      chatDb.upsertChatBuyAlerts(CHAT, set.alerts);
      if (set.token) chatDb.setChatDefaultToken(CHAT, set.token[0], set.token[1], "7");
      setterName = set.setter;
    }
    steps.push({ ...(set && { set }), ...(await press(choice)) });
  }
}
await Bun.write(join(import.meta.dir, "settings.json"), JSON.stringify({ steps }) + "\n");
console.log(`${steps.length} steps`);
process.exit(0);
