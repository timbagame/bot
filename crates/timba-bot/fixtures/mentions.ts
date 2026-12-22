// Writes mentions.json: who the TypeScript bot finds in a command. A wrong answer pays the wrong
// person, so the Rust bot is compared with it on many messages.
//
// Run from the repository root: bun crates/timba-bot/fixtures/mentions.ts
import type { MessageEntity } from "grammy/types";
import { findNamedUser, findNamedUsers, replaceCommandWord } from "../../../src/utils/user-mention";

const WORDS = [
  "5",
  "TIMBA",
  "$1",
  "Ana",
  "Paz",
  "@ana",
  "@Bob_1",
  "@",
  "@@x",
  "@ana,@bob",
  "(@ana)",
  "@ana,usdc",
  "🎲@ana",
  "@ñandú",
  "a@ana",
  "@ana\u200b",
];
const SPACES = [" ", " ", " ", "  ", "\n", "\t", "\u00a0", "\u0085", "\ufeff"];

// A fixed sequence, so that the file only changes with the code.
let seed = 20_261_221;
const random = (below: number): number => {
  seed = (seed * 48_271) % 2_147_483_647;
  return seed % below;
};
const pick = <T>(values: readonly T[]): T => values[random(values.length)]!;

const isSpace = (unit: string | undefined): boolean => unit === undefined || /\s/.test(unit);

const randomMessage = () => {
  let text = "/cf";
  const count = random(6);
  for (let index = 0; index < count; index++) text += pick(SPACES) + pick(WORDS);
  const entities: MessageEntity[] = [{ type: "bot_command", offset: 0, length: 3 }];
  let from = 4;
  while (from < text.length && random(4) !== 0) {
    const start = from + random(5);
    const length = 1 + random(9);
    from = start + length;
    // Telegram never starts or ends a mention with a space, or in the middle of an emoji.
    const edges = [text[start], text[from - 1]];
    if (edges.some((unit) => isSpace(unit) || /[\ud800-\udfff]/.test(unit!))) continue;
    const place = { offset: start, length };
    const user = { id: 100 + random(3), is_bot: false, first_name: "Picked" };
    const kind = random(4);
    if (kind === 0) entities.push({ type: "bold", ...place });
    else if (kind === 1) entities.push({ type: "mention", ...place });
    else if (kind === 2) entities.push({ type: "text_mention", ...place, user });
    else
      entities.push({ type: "text_mention", ...place, user: { ...user, username: "picked_one" } });
  }
  return { text, entities };
};

type Person = { user: { id: number } | null; username: string | null; label: string | null };
const person = ({ user, username, label }: Person) => ({ user: user?.id ?? null, username, label });

const cases = Array.from({ length: 500 }, () => {
  const message = randomMessage();
  const one = findNamedUser(message);
  const many = findNamedUsers(message);
  const words = message.text.match(/\S+/g) ?? [];
  const position = random(words.length);
  const replaced = replaceCommandWord(message, position, "replacement");
  // The TypeScript bot removes the wrong word for a mention that starts inside a word, so these
  // answers say nothing about the Rust bot.
  const named = message.entities.find(({ type }) => type === "mention" || type === "text_mention");
  const startsInsideWord = named !== undefined && !isSpace(message.text[named.offset - 1]);
  return {
    message,
    one: one && { ...person(one), args: one.args, positions: one.positions },
    one_is_wrong: startsInsideWord,
    many: many && { ...many, users: many.users.map(person) },
    replaced: {
      position,
      text: replaced.text,
      offsets: replaced.entities.map(({ offset }) => offset),
    },
  };
});
const lines = cases.map((entry) => JSON.stringify(entry));
await Bun.write(new URL("mentions.json", import.meta.url), `[\n${lines.join(",\n")}\n]\n`);
