import type { Context } from "grammy";
import type { Message, User } from "grammy/types";
import { escapeHtml } from "./format-amount";

/**
 * Who a name points at. Someone picked from the mention list comes with their
 * user; anyone else is named by the @username marked or typed, so they always
 * have one.
 */
export type NamedIdentity =
  | {
      /** Sent by Telegram when they were picked from the mention list. */
      user: User;
      /** The picked user's @username, or the marked one. */
      username: string | null;
    }
  | {
      user: null;
      /** The @username marked or typed; it is looked up. */
      username: string;
    };

/** Someone a command names instead of replying to one of their messages. */
export type NamedUser = NamedIdentity & {
  /** The mention's text, or the picked user's first name. */
  label: string | null;
  /** The command's words without the ones that name them. */
  args: string[];
  /** Where each of those words sits among the command's words. */
  positions: number[];
};

/** A username as Telegram compares them: without the "@" and in lower case. */
export const normalizeUsername = (username: string): string =>
  username.trim().replace(/^@/, "").toLowerCase();

/** Looks people up by the usernames the bot has seen. Reading may throw. */
export type UsernameDirectory = {
  findTelegramIdByUsername: (username: string) => string | null | undefined;
  invalidateUsernameMapping?: (username: string, telegramId: string) => void;
};

export const usernameVerificationFailedMessage = (username: string): string =>
  `I couldn't verify <code>${escapeHtml(username)}</code>. Reply to their message or pick them from Telegram's mention list.`;

export type MentionedUser =
  | {
      kind: "user";
      /** The id as picked or stored. */
      id: string;
      telegramId: bigint;
      /** Telegram's details, from the mention or the chat member lookup. */
      user: User | null;
      /** Telegram's chat member details, when it answered. */
      member: User | null;
    }
  | { kind: "unknown"; username: string }
  /** Reading the usernames failed, which says nothing about whether they exist. */
  | { kind: "lookup_failed"; username: string; error: unknown }
  | { kind: "verification_failed"; username: string }
  | { kind: "unusable_id" }
  | { kind: "self" }
  | { kind: "bot" };

/**
 * An entity as it arrives. A field can be missing or have a wrong type, and
 * Number() makes each such offset or length NaN, which covers no text.
 */
type LooseEntity = { type?: unknown; offset?: unknown; length?: unknown; user?: User };

type Span = { start: number; end: number };

const wordSpans = (text: string): Span[] =>
  [...text.matchAll(/\S+/g)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));

/**
 * The command words an entity covers. The command word itself is never removed.
 * An offset that is negative or not a number puts the entity before the text.
 */
const entityPositions = (entity: LooseEntity, text: string): number[] => {
  const offset = Number(entity.offset);
  const start = wordSpans(text.slice(0, Math.max(offset, 0))).length;
  // An entity over no word still covers the word where it starts.
  const covered = wordSpans(text.slice(offset, offset + Number(entity.length))).length || 1;
  return Array.from({ length: start === 0 ? 0 : covered }, (_value, index) => start + index);
};

/** The text an entity covers. It is empty when the entity has no usable place. */
const entityText = (entity: LooseEntity, text: string): string => {
  const offset = Number(entity.offset);
  return text.slice(offset, offset + Number(entity.length));
};

/** Someone a command names, without the command's words. */
type NamedPerson = NamedIdentity & { label: string | null };

/** Who a mention entity names, or null for any other entity. Only a picked user comes with a user. */
const entityPerson = (entity: LooseEntity, text: string): NamedPerson | null => {
  const slice = entityText(entity, text);
  if (entity.user) {
    return {
      user: entity.user,
      username: entity.user.username
        ? `@${entity.user.username}`
        : slice.startsWith("@")
          ? slice
          : null,
      label: slice.trim() ? slice : (entity.user.first_name ?? null),
    };
  }
  return entity.type === "mention" && slice ? { user: null, username: slice, label: slice } : null;
};

const isTypedName = (word: string, position: number): boolean =>
  position > 0 && word.startsWith("@") && word.length > 1;

const commandWords = (message: Pick<Message, "text" | "entities"> | undefined) => {
  const text = message?.text ?? "";
  const spans = wordSpans(text);
  const words = spans.map((span) => text.slice(span.start, span.end));
  // Stryker disable next-line ArrayDeclaration: an entity that is not an object names no one.
  const listed: (LooseEntity | null)[] = Array.isArray(message?.entities) ? message.entities : [];
  // A list of entities that is not well formed can hold an empty entry.
  const entities = listed.filter((entity) => entity != null);
  return { text, words, spans, entities };
};

const remainingWords = (words: string[], removed: ReadonlySet<number>) => {
  const kept = words
    .map((word, position) => ({ word, position }))
    .filter(({ position }) => !removed.has(position));
  return { args: kept.map(({ word }) => word), positions: kept.map(({ position }) => position) };
};

/**
 * Finds who a command names: a user picked from Telegram's mention list, else
 * an @username mention. Without an @username from those, the first typed word
 * starting with "@" is the one.
 */
export const findNamedUser = (
  message: Pick<Message, "text" | "entities"> | undefined,
): NamedUser | null => {
  const { text, words, entities } = commandWords(message);

  for (const entity of entities) {
    const person = entityPerson(entity, text);
    if (person) {
      return { ...person, ...remainingWords(words, new Set(entityPositions(entity, text))) };
    }
  }

  const index = words.findIndex(isTypedName);
  const username = words[index];
  if (username === undefined) {
    return null;
  }
  return { user: null, username, label: null, ...remainingWords(words, new Set([index])) };
};

/** Everyone a command names, in the order they appear, and the words left. */
export type NamedUsers = Pick<NamedUser, "args" | "positions"> & { users: NamedPerson[] };

/**
 * The characters an entity covers, or null when it cannot be placed. Without a
 * usable length it covers the word it starts in.
 */
const entityRange = (entity: LooseEntity, words: readonly Span[]): Span | null => {
  const start = Number(entity.offset);
  // An offset that is negative or not a number has no place in the text.
  if (!(start >= 0)) {
    return null;
  }
  const length = Number(entity.length);
  if (length > 0) {
    return { start, end: start + length };
  }
  // The last word that starts at or before the entity. An entity that starts after the end
  // of that word gets an empty range, which covers no word.
  const word = words.findLast((span) => span.start <= start);
  return word ? { start, end: word.end } : null;
};

/**
 * Finds everyone a command names: users picked from Telegram's mention list,
 * @username mentions and every other typed word starting with "@". A word may
 * hold several names ("@ana,@bob"), so mentions are matched by the characters
 * they cover, and the rest of a word that names someone must be typed names
 * too: anything else ("@ana,usdc") makes the whole word a name no one has,
 * never a word quietly dropped.
 */
export const findNamedUsers = (
  message: Pick<Message, "text" | "entities"> | undefined,
): NamedUsers | null => {
  const { text, words, spans, entities } = commandWords(message);
  const found: { person: NamedPerson; position: number }[] = [];
  // The UTF-16 units that Telegram's entities cover. A range with a fractional or
  // infinite start covers no whole unit, so it is not kept.
  const markedRanges = new Set<Span>();
  const isMarked = (index: number) =>
    markedRanges.values().some((range) => index >= range.start && index < range.end);

  for (const entity of entities) {
    const person = entityPerson(entity, text);
    if (!person) {
      continue;
    }
    const range = entityRange(entity, spans);
    const first = range
      ? spans.findIndex((span) => span.start < range.end && span.end > range.start)
      : -1;
    // Someone who cannot be placed goes last and keeps every word.
    found.push({ person, position: first === -1 ? words.length : first });
    if (range && Number.isInteger(range.start)) {
      markedRanges.add(range);
    }
  }

  const removed = new Set<number>();
  spans.forEach((span, position) => {
    const word = text.slice(span.start, span.end);
    // split("") gives UTF-16 units, the same units as Telegram's offsets.
    const unmarked = word
      .split("")
      .map((unit, offset) => (isMarked(span.start + offset) ? " " : unit))
      .join("");
    const mentioned = unmarked !== word;
    if (position === 0 || (!mentioned && !isTypedName(word, position))) {
      return;
    }
    // Empty pieces between two separators are dropped below.
    const rest = unmarked
      .split(/[^\p{L}\p{N}_@]/u)
      .filter((piece) => piece !== "" && piece !== "@");
    const typed = rest.every((piece) => piece.startsWith("@")) ? rest : [word];
    for (const username of typed) {
      found.push({ person: { user: null, username, label: null }, position });
    }
    removed.add(position);
  });
  if (found.length === 0) {
    return null;
  }

  return {
    users: found.sort((left, right) => left.position - right.position).map(({ person }) => person),
    ...remainingWords(words, removed),
  };
};

/**
 * Resolves who a command names to a Telegram account, refusing the sender and
 * bots. A typed username must still belong to the account Telegram returns.
 */
export const resolveNamedUser = async (
  ctx: Context,
  named: NamedIdentity,
  senderId: bigint,
  directory: UsernameDirectory,
): Promise<MentionedUser> => {
  let resolvedId: string;
  if (named.user) {
    resolvedId = String(named.user.id);
  } else {
    const username = named.username;
    let found: string | null | undefined;
    try {
      found = directory.findTelegramIdByUsername(username);
    } catch (error) {
      return { kind: "lookup_failed", username, error };
    }
    if (!found) {
      return { kind: "unknown", username };
    }
    resolvedId = found;
  }

  // Stored data can hold an id that is not text. The pattern allows no sign, so only zero is not positive.
  if (typeof resolvedId !== "string" || !/^\d+$/.test(resolvedId)) return { kind: "unusable_id" };
  const telegramId = BigInt(resolvedId);
  if (telegramId === 0n) return { kind: "unusable_id" };

  if (telegramId === senderId) {
    return { kind: "self" };
  }

  let isBot = named.user?.is_bot === true;
  let member: User | null = null;
  const chatId = ctx.chat?.id;
  if (!isBot && chatId) {
    const candidate = Number(resolvedId);
    if (Number.isSafeInteger(candidate)) {
      try {
        member = (await ctx.api.getChatMember(chatId, candidate)).user ?? null;
      } catch {
        // A picked user carries a Telegram ID; a typed username must be verified below.
      }
    }
  }
  if (member?.is_bot) {
    isBot = true;
  }
  if (isBot) {
    return { kind: "bot" };
  }

  if (!named.user) {
    const username = named.username;
    if (!member || String(member.id) !== resolvedId) {
      return { kind: "verification_failed", username };
    }
    if (!member.username || normalizeUsername(member.username) !== normalizeUsername(username)) {
      try {
        directory.invalidateUsernameMapping?.(username, resolvedId);
      } catch (error) {
        return { kind: "lookup_failed", username, error };
      }
      return { kind: "verification_failed", username };
    }
  }

  return { kind: "user", id: resolvedId, telegramId, user: named.user ?? member, member };
};

/**
 * Swaps one word of a command's text, moving the entities after it so a
 * mention still covers its words.
 */
export const replaceCommandWord = <T extends Pick<Message, "text" | "entities">>(
  message: T,
  index: number,
  value: string,
): T => {
  // Stryker disable next-line StringLiteral: a message without text has no word to replace, so the next line throws for any text given here.
  const text = message.text ?? "";
  const word = [...text.matchAll(/\S+/g)][index]!;
  const end = word.index + word[0].length;
  const shift = value.length - word[0].length;
  return {
    ...message,
    text: text.slice(0, word.index) + value + text.slice(end),
    entities: message.entities?.map((entity) =>
      entity.offset >= end ? { ...entity, offset: entity.offset + shift } : entity,
    ),
  };
};
