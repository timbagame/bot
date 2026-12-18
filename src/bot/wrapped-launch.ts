import { randomUUID } from "node:crypto";
import type { Context, InputFile } from "grammy";

export const groupCaption = [
  "<b>Timba Wrapped 2026</b>",
  "Who in this chat played the most coinflips this year?",
  "<i>Make your pick before anyone posts a card.</i>",
  "Open your Wrapped, reveal your title and drop your card below. Let’s see who called it.",
].join("\n\n");

function launchButton(ctx: Context) {
  return {
    text: "Open my Wrapped",
    url: "https://t.me/" + ctx.me.username + "/wrapped?startapp=wrapped_2026",
  };
}
type Options = {
  admins: () => Set<string>;
  group: () => number | undefined;
  reserve: (group: number) => boolean;
  photo: () => InputFile;
};

export function wrappedLaunch(options: Options) {
  const pending = new Map<number, { key: string; group: number; expires: number; title: string }>();
  function admin(ctx: Context) {
    const id = ctx.from?.id;
    return id &&
      ctx.chat?.type === "private" &&
      ctx.chat.id === id &&
      options.admins().has(String(id))
      ? id
      : undefined;
  }
  async function preview(ctx: Context) {
    const id = admin(ctx);
    if (!id) return;
    pending.delete(id);
    const group = options.group();
    if (!group) {
      await ctx.reply("Wrapped is not configured for group posting.");
      return;
    }
    const chat = await ctx.api.getChat(group);
    if (chat.id !== group || (chat.type !== "group" && chat.type !== "supergroup")) {
      await ctx.reply("The configured destination is not a group.");
      return;
    }
    const key = randomUUID();
    await ctx.replyWithPhoto(options.photo(), {
      caption: groupCaption,
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[launchButton(ctx)]] },
    });
    await ctx.reply(
      "Publish once to " +
        chat.title +
        " (" +
        group +
        ")? No private invitations will be sent. This preview expires in 5 minutes.",
      {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "Publish to group", callback_data: "wrapped:post:" + key },
              { text: "Cancel", callback_data: "wrapped:cancel:" + key },
            ],
          ],
        },
      },
    );
    pending.set(id, { group, key, expires: Date.now() + 300000, title: chat.title });
  }
  async function confirm(ctx: Context) {
    const id = admin(ctx);
    const p = id ? pending.get(id) : undefined;
    const data = ctx.callbackQuery?.data;
    if (
      !id ||
      !p ||
      p.expires <= Date.now() ||
      options.group() !== p.group ||
      (data !== "wrapped:post:" + p.key && data !== "wrapped:cancel:" + p.key)
    ) {
      await ctx.answerCallbackQuery({ text: "Unavailable or expired. Open /wrappedlaunch again." });
      return;
    }
    pending.delete(id);
    await ctx.answerCallbackQuery();
    if (data === "wrapped:cancel:" + p.key) {
      await ctx.editMessageText("Canceled. Nothing was posted.");
      return;
    }
    const chat = await ctx.api.getChat(p.group);
    if (
      chat.id !== p.group ||
      (chat.type !== "group" && chat.type !== "supergroup") ||
      chat.title !== p.title ||
      admin(ctx) !== id ||
      p.expires <= Date.now() ||
      options.group() !== p.group
    ) {
      await ctx.editMessageText("Destination or permissions changed. Nothing was posted.");
      return;
    }
    const button = launchButton(ctx);
    // Reserve before contacting Telegram. Never blindly repeat an ambiguous send.
    if (!options.reserve(p.group)) {
      await ctx.editMessageText("Already submitted. Check the group before taking any action.");
      return;
    }
    try {
      await ctx.api.sendPhoto(p.group, options.photo(), {
        caption: groupCaption,
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [[button]] },
      });
    } catch {
      await ctx.editMessageText(
        "Could not confirm delivery. Check the group. Automatic retries are disabled.",
      );
      return;
    }
    await ctx.editMessageText("Published to " + p.title + ". No private invitations were sent.");
  }
  return { preview, confirm };
}
