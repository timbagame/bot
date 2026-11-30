// Scripted Telegram updates. Same script for base and head.
export type World = {
  messages: Array<Record<string, any>>;
  nextMessageId: number;
  updateId: number;
  botUser: Record<string, any>;
  callbackSeq: number;
};
export type Step = { name: string; make: (w: World) => any; quietMs?: number };

export const USERS = {
  alice: { id: 1001, is_bot: false, first_name: "Alice", username: "alice", language_code: "en" },
  bob: { id: 1002, is_bot: false, first_name: "Bob", username: "bob", language_code: "en" },
  carol: { id: 1003, is_bot: false, first_name: "Carol", username: "carol", language_code: "en" },
};
type User = (typeof USERS)[keyof typeof USERS];
export const GROUP = { id: -1001234567890, type: "supergroup", title: "Test Group" };
const privateChat = (u: User) => ({ id: u.id, type: "private", first_name: u.first_name, username: u.username });

const now = () => Math.floor(Date.now() / 1000);
let userMsgId = 1;

function text(u: User, body: string, opts: { group?: boolean; replyTo?: Record<string, any> | null } = {}) {
  return (w: World) => {
    if (opts.replyTo === null) return null;
    const chat = opts.group ? GROUP : privateChat(u);
    const message: Record<string, any> = { message_id: userMsgId++ * 1 + 0, from: u, chat, date: now(), text: body };
    // Keep user message ids apart from bot message ids.
    message.message_id = 100000 + message.message_id;
    if (body.startsWith("/")) {
      const cmd = body.split(/\s/)[0]!;
      message.entities = [{ type: "bot_command", offset: 0, length: cmd.length }];
    }
    if (opts.replyTo) message.reply_to_message = opts.replyTo;
    return { message };
  };
}

export function cmd(u: User, body: string, group = false): Step {
  return { name: `${u.username}${group ? "@group" : ""}: ${body}`, make: text(u, body, { group }) };
}

const chatIdOf = (u: User, group: boolean) => (group ? GROUP.id : u.id);

function lastBotMessage(w: World, chatId: number, pred: (m: Record<string, any>) => boolean) {
  for (let i = w.messages.length - 1; i >= 0; i--) {
    const m = w.messages[i]!;
    if (m.from?.id === w.botUser.id && m.chat.id === chatId && pred(m)) return m;
  }
  return undefined;
}

function buttons(m: Record<string, any>) {
  return (m.reply_markup?.inline_keyboard ?? []).flat() as Array<Record<string, any>>;
}

/** Press the first button whose text matches on the newest bot message that has it. */
export function press(u: User, label: RegExp, group = false, name?: string): Step {
  return {
    name: name ?? `${u.username}${group ? "@group" : ""} press ${label}`,
    make: (w) => {
      const m = lastBotMessage(w, chatIdOf(u, group), (x) => buttons(x).some((b) => label.test(b.text) && b.callback_data));
      if (!m) return null;
      const b = buttons(m).find((x) => label.test(x.text) && x.callback_data)!;
      return callback(w, u, m, b.callback_data);
    },
  };
}

/** Press a button on the newest bot message whose text or caption matches `on`. */
export function pressOn(u: User, on: RegExp, label: RegExp, group = false): Step {
  return {
    name: `${u.username}${group ? "@group" : ""} press ${label} on ${on}`,
    make: (w) => {
      const m = lastBotMessage(w, chatIdOf(u, group), (x) => on.test(x.text ?? x.caption ?? ""));
      const b = m && buttons(m).find((x) => label.test(x.text) && x.callback_data);
      return m && b ? callback(w, u, m, b.callback_data) : null;
    },
  };
}

/** Send raw callback data against the newest bot message in the chat. */
export function rawCallback(u: User, data: string, group = false): Step {
  return {
    name: `${u.username}${group ? "@group" : ""} raw callback ${JSON.stringify(data)}`,
    make: (w) => {
      const m = lastBotMessage(w, chatIdOf(u, group), () => true);
      if (!m) return null;
      return callback(w, u, m, data);
    },
  };
}

function callback(w: World, u: User, m: Record<string, any>, data: string) {
  return {
    callback_query: {
      id: `cb${++w.callbackSeq}`,
      from: u,
      message: m,
      chat_instance: `ci${m.chat.id}`,
      data,
    },
  };
}

/** Reply to the newest bot message matching the text pattern (a prompt). */
export function reply(u: User, prompt: RegExp, body: string, group = false, times = 1): Step {
  return {
    name: `${u.username}${group ? "@group" : ""} reply ${JSON.stringify(body)} to ${prompt}${times > 1 ? ` x${times}` : ""}`,
    make: (w) => {
      const m = lastBotMessage(w, chatIdOf(u, group), (x) => prompt.test(x.text ?? x.caption ?? ""));
      if (!m) return null;
      const out = [];
      for (let i = 0; i < times; i++) out.push(text(u, body, { group, replyTo: m })(w));
      return out;
    },
  };
}

/** Press a real button after changing its callback data (malformed payload). */
export function mutate(u: User, label: RegExp, fn: (data: string) => string, group = false, name?: string): Step {
  return {
    name: name ?? `${u.username}${group ? "@group" : ""} mutated ${label}`,
    make: (w) => {
      const m = lastBotMessage(w, chatIdOf(u, group), (x) => buttons(x).some((b) => label.test(b.text) && b.callback_data));
      if (!m) return null;
      const b = buttons(m).find((x) => label.test(x.text) && x.callback_data)!;
      return callback(w, u, m, fn(b.callback_data));
    },
  };
}

/** Reply to a prompt with a fixed old message (expired or unknown prompt). */
export function replyToFake(u: User, body: string, promptText: string, group = false): Step {
  return {
    name: `${u.username}${group ? "@group" : ""} reply ${JSON.stringify(body)} to an unknown old prompt`,
    make: (w) => {
      const chat = group ? GROUP : privateChat(u);
      const old = { message_id: 777, from: w.botUser, chat, date: now() - 3600, text: promptText };
      return text(u, body, { group, replyTo: old })(w);
    },
  };
}

const { alice, bob, carol } = USERS;

/** Reply in the group to the newest message that a given user sent (for /tip by reply). */
export function replyToUser(u: User, target: User, body: string): Step {
  return {
    name: `${u.username}@group reply ${JSON.stringify(body)} to ${target.username}'s message`,
    make: (w) => {
      for (let i = w.messages.length - 1; i >= 0; i--) {
        const m = w.messages[i]!;
        if (m.from?.id === target.id && m.chat.id === GROUP.id) return text(u, body, { group: true, replyTo: m })(w);
      }
      return null;
    },
  };
}
const slow = (s: Step, quietMs = 8000): Step => ({ ...s, quietMs });
const P = (u: User, label: RegExp, group = false) => press(u, label, group);
const PROMPT = /Reply to this message|Please type|Enter a custom|Enter the|Send the|Type the|How much|amount to|address/i;
const R = (u: User, body: string, group = false, times = 1) => reply(u, PROMPT, body, group, times);
/** Retry at a prompt that the bot replaced with an error (the session still waits for input). */
const RETRY = new RegExp(PROMPT.source + "|Invalid number", "i");
const LN = /Deposit via Lightning|Deposit amount/;
const R2 = (u: User, body: string, group = false, times = 1) => reply(u, RETRY, body, group, times);
const amounts = ["1", "0.5", "50%", "abc", "1e2", "0x10", "-1", "99999999999999999999999999"];
const ADDR = "6i5SRs91XgoymGi6FtCFPYNWy41ifbmPXWFusuMvCjAQ";

const allSteps: Step[] = [
  // ---- private: each user registers; wallet menu
  cmd(alice, "/start"),
  cmd(bob, "/start"),
  cmd(carol, "/start"),
  cmd(alice, "/help"),
  cmd(alice, "/balance"),
  P(alice, /Refresh/),
  P(alice, /Positions/),
  P(alice, /Refresh/),
  P(alice, /Back to Wallet/),
  P(alice, /Settings/),
  P(alice, /Wrap SOL/),
  pressOn(alice, /Wrap SOL/, /Custom/),
  R(alice, "abc"),
  // Reopen the Wrap SOL prompt for each input, because an error can close it.
  ...["50%", "1e2", "0.0000000001", "-1", "0.01"].flatMap((v) => [cmd(alice, "/wallet"), P(alice, /Settings/), P(alice, /Wrap SOL/), pressOn(alice, /Wrap SOL/, /Custom/), R(alice, v)]),
  cmd(alice, "/wallet"),
  P(alice, /Settings/),
  P(alice, /Unwrap/),
  cmd(alice, "/wallet"),
  P(alice, /Settings/),
  P(alice, /Private Key/),
  // ---- deposit (Solana and Lightning)
  cmd(alice, "/deposit"),
  P(alice, /Solana/),
  P(alice, /← Deposit/),
  P(alice, /Lightning|⚡/),
  P(alice, /^\$?\d/),
  P(alice, /Back|Deposit/),
  P(alice, /Lightning|⚡/),
  // A valid amount opens a quote; "Change amount" cancels it so the next input starts clean.
  // Buttons are pressed only on the deposit card, so other cards with the same labels are never hit.
  ...["abc", "1e2", "0.99", "8.99", "9", "900.004", "900.01", "899.999", "900", "20.505", "25"].flatMap((v) => [
    pressOn(alice, LN, /Change amount/),
    pressOn(alice, LN, /✏️ Custom Amount/),
    R(alice, v),
  ]),
  ...["ln_usd:900.00", "ln_usd:900.01", "ln_usd:0.5", "ln_usd:8.99", "ln_quote:99999999999999999999"].flatMap((d) => [
    pressOn(alice, LN, /Change amount/),
    rawCallback(alice, d),
  ]),
  pressOn(alice, LN, /Change amount/),
  // ---- withdraw command with good and bad amounts
  cmd(alice, "/withdraw"),
  ...amounts.map((a) => slow(cmd(alice, `/withdraw ${ADDR} ${a} USDC`))),
  slow(cmd(alice, `/withdraw ${ADDR} 0.001 SOL`), 12000),
  cmd(alice, "/withdraw notanaddress 1 USDC"),
  // ---- withdraw button flow
  cmd(alice, "/wallet"),
  P(alice, /Withdraw/),
  P(alice, /USDC/),
  P(alice, /^50%$/),
  R(alice, "notanaddress"),
  R(alice, ADDR),
  P(alice, /Cancel|Back/),
  cmd(alice, "/wallet"),
  P(alice, /Withdraw/),
  P(alice, /USDC/),
  P(alice, /Custom/),
  ...amounts.map((a) => R(alice, a)),
  // ---- swap flow up to the confirm step
  cmd(alice, "/wallet"),
  P(alice, /Swap/),
  P(alice, /^USDC/),
  P(alice, /^SOL$/),
  slow(P(alice, /^50%$/)),
  P(alice, /Cancel|Back/),
  cmd(alice, "/wallet"),
  P(alice, /Swap/),
  P(alice, /^TIMBA/),
  P(alice, /^USDC$|SOL/),
  P(alice, /Custom/),
  // Each bad input closes the prompt with an error card, so reopen it before the next input.
  ...["abc", "150%", "1e2", "5.5.5%", "-5%", "0%"].flatMap((v) => [R(alice, v), P(alice, /Try Again/), P(alice, /Custom/)]),
  slow(R(alice, "25%")),
  P(alice, /Cancel|Back/),
  cmd(alice, "/wallet"),
  P(alice, /Swap/),
  P(alice, /^SOL/),
  P(alice, /TIMBA/),
  slow(P(alice, /MAX/)),
  P(alice, /Cancel|Back/),
  // ---- other commands in private
  cmd(alice, "/active"),
  cmd(alice, "/public"),
  cmd(alice, "/games"),
  cmd(alice, "/globalboard"),
  cmd(alice, "/settings"),
  cmd(alice, "/oracle"),
  cmd(alice, "/tip @bob 1 USDC"),
  cmd(alice, "/faucet 1 USDC 2"),
  cmd(alice, "/coinflip"),
  P(alice, /Custom Amount/),
  R(alice, "abc"),
  R(alice, "1e2"),
  R(alice, "0x10"),
  R(alice, "-1"),
  R(alice, "5"),
  P(alice, /Cancel/),
  cmd(alice, "/giveaway"),
  P(alice, /Cancel/),
  // ---- group: settings with good and bad numbers
  cmd(bob, "hi all", true),
  cmd(alice, "/settings", true),
  P(alice, /Game timeout/, true),
  R(alice, "2.5", true),
  cmd(alice, "/settings", true),
  P(alice, /Game timeout/, true),
  R(alice, "12players", true),
  cmd(alice, "/settings", true),
  P(alice, /Game timeout/, true),
  R(alice, "600", true),
  cmd(alice, "/settings", true),
  P(alice, /Coinflip/, true),
  P(alice, /Players|Custom/i, true),
  R(alice, "12players", true),
  R(alice, "2.5", true),
  R(alice, "3", true),
  cmd(alice, "/settings", true),
  P(alice, /Giveaway/, true),
  P(alice, /Public|Private|Visib/i, true),
  cmd(alice, "/settings", true),
  P(alice, /Default token/, true),
  R(alice, "USDC", true),
  cmd(alice, "/settings", true),
  P(alice, /Public game feed/, true),
  P(alice, /Enable/, true),
  cmd(alice, "/settings", true),
  P(alice, /Join notifications/, true),
  P(alice, /^5$/, true),
  P(alice, /Join notifications/, true),
  P(alice, /✏️ Custom/, true),
  R(alice, "abc", true),
  R(alice, "2.5", true),
  R(alice, "12", true),
  cmd(alice, "/settings", true),
  P(alice, /Buy alerts/, true),
  cmd(bob, "/settings", true),
  P(bob, /Game timeout/, true),
  // ---- group: game creation, each type
  cmd(alice, "/coinflip", true),
  P(alice, /^\d/, true),
  P(alice, /Custom Players/i, true),
  R(alice, "3players", true),
  R2(alice, "1e2", true),
  R2(alice, "0x10", true),
  R2(alice, "4", true, 2),
  // Same start state on both sides for the callback mutations below.
  cmd(alice, "/coinflip", true),
  P(alice, /^\d/, true),
  P(alice, /👥 3$/, true),
  P(alice, /Public|Private/i, true),
  mutate(alice, /Public|Private/i, (d) => d.replace(/\|[01]\|(n|s)/, "|x|$1"), true, "alice@group visibility button with bad flag"),
  mutate(alice, /Public|Private/i, (d) => d.replace(/\|[01]\|(n|s)/, "||$1"), true, "alice@group visibility button with empty flag"),
  mutate(alice, /Public|Private/i, (d) => d.replace(/^(cv\|[cg]\|)[^|]+/, "$1-1:5"), true, "alice@group visibility button with negative amount"),
  mutate(alice, /Public|Private/i, (d) => d.replace(/^(cv\|[cg]\|[^|]+\|)[^|]+/, "$12z!"), true, "alice@group visibility button with junk players"),
  mutate(alice, /Public|Private/i, (d) => d.replace(/^(cv\|[cg]\|)[^|]+/, "$1zz:1"), true, "alice@group visibility button with huge scale"),
  mutate(alice, /Public|Private/i, (d) => d.replace(/^(cv\|[cg]\|)[^|]+/, "$10:"), true, "alice@group visibility button with empty digits"),
  mutate(alice, /Public|Private/i, (d) => d + "x".repeat(70), true, "alice@group overlong callback"),
  mutate(alice, /Create Game/, (d) => d.replace(/\|[01]\|(n|s)/, "|7|$1"), true, "alice@group confirm button with bad visibility"),
  mutate(alice, /Create Game/, (d) => d.replace(/^(cg\|[cg]\|[^|]+\|)[^|]+/, "$1zzzzzzzzzzzz"), true, "alice@group confirm button with unsafe players"),
  mutate(alice, /^\+50%|1h|6h/, (d) => d.replace(/\|(-?[0-9a-z]+)\|(n[0-9a-z]+)$/, "|1.5|$2"), true, "alice@group timeout button with bad delta"),
  P(alice, /^\+50%$/, true),
  slow(P(alice, /Create Game/, true)),
  bob_tip_steps(),
  cmd(alice, "/coinflip 1 USDC 2", true),
  cmd(alice, "/coinflip 0.5 USDC", true),
  cmd(alice, "/coinflip 50% USDC", true),
  cmd(alice, "/coinflip abc", true),
  cmd(alice, "/coinflip 1e2 USDC", true),
  cmd(alice, "/coinflip 0x10 USDC", true),
  cmd(alice, "/coinflip -1 USDC", true),
  cmd(alice, "/coinflip 99999999999999999999999999 USDC", true),
  cmd(alice, "/coinflip 1 USDT", true),
  cmd(alice, "/coinflip $5 SOL", true),
  cmd(alice, "/coinflip 2 USDC 3players", true),
  cmd(alice, "/cf 1 USDC @bob", true),
  cmd(alice, "/giveaway", true),
  P(alice, /^\d/, true),
  P(alice, /Custom Players/i, true),
  R(alice, "3players", true),
  R2(alice, "5", true),
  P(alice, /Public|Private/i, true),
  slow(P(alice, /Create Game/, true)),
  cmd(alice, "/giveaway 1 USDC 5", true),
  cmd(alice, "/ga 0.5 SOL", true),
  slow(cmd(alice, "/faucet 1 USDC 2", true)),
  cmd(alice, "/rain 0.5 USDC 3", true),
  cmd(alice, "/faucet 1 USDC 2players", true),
  cmd(alice, "/faucet 1e2 USDC 2", true),
  cmd(alice, "/faucet 1 USDC 0x10", true),
  // ---- join and leave with no game on chain
  cmd(bob, "/join", true),
  cmd(bob, "/leave", true),
  cmd(bob, "/active", true),
  cmd(bob, "/public", true),
  cmd(bob, "/public coinflip USDC", true),
  cmd(bob, "/public giveaway", true),
  cmd(bob, "/games", true),
  cmd(bob, "/leaderboard", true),
  cmd(bob, "/lb", true),
  cmd(bob, "/globalboard", true),
  cmd(bob, "/gb", true),
  cmd(bob, "/balance", true),
  cmd(bob, "/wallet", true),
  cmd(bob, "/deposit", true),
  cmd(bob, "/withdraw", true),
  cmd(bob, "/tip @alice 1 USDC", true),
  cmd(bob, "/tip @alice 50% USDC", true),
  cmd(bob, "/tip @alice abc", true),
  cmd(bob, "/help", true),
  cmd(bob, "/oracle", true),
  cmd(bob, "/config", true),
  // ---- prompts: duplicate, expired, malformed callbacks
  cmd(carol, "/wallet"),
  P(carol, /Withdraw/),
  P(carol, /USDC/),
  P(carol, /Custom/),
  R(carol, "1", false, 2),
  replyToFake(carol, "1", "✏️ Enter the amount of USDC to send"),
  cmd(carol, "/coinflip"),
  P(carol, /Custom Amount/),
  R(carol, "7", false, 2),
  rawCallback(carol, "cg|c|0:1|2|2s0|2|0|nrv"),
  rawCallback(carol, "cg|c|0:1|2|2s0|2|0|nrt"),
  rawCallback(carol, "wallet_page_x"),
  rawCallback(carol, "wallet_pos_99999999999999999999"),
  rawCallback(carol, "ga|c|-0:1|nrv"),
  rawCallback(carol, "ga|c|1z:1|nrv"),
  rawCallback(carol, "gp|c|0:1|1e2|nrv"),
  rawCallback(carol, "gp|c|0:1|-2|nrv"),
  rawCallback(carol, "send_amount_EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v_150%"),
  rawCallback(carol, "send_amount_EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v_1e2%"),
  rawCallback(carol, "games_tab:all:0:99999999999999999999"),
  rawCallback(carol, "active_page:99999999999999999999"),
  rawCallback(carol, "totally_unknown_callback"),
  rawCallback(carol, ""),
  cmd(carol, "/unknowncommand"),
  cmd(carol, "hello there"),
];

function bob_tip_steps(): Step {
  return replyToUser(alice, bob, "/tip 1 USDC");
}

/** SCRIPT_PART=wallet runs only the private wallet, wrap, and deposit part (a quick check of that part). */
export const steps: Step[] =
  process.env.SCRIPT_PART === "wallet"
    ? allSteps.slice(0, allSteps.findIndex((x) => x.name.includes("/withdraw")))
    : allSteps;
