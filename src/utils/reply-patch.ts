import type { AbortSignal } from "abort-controller";
import { GrammyError, type Context } from "grammy";

type ReplyMethod = "reply" | "replyWithVideo";

const wrapReplyMethod = (
  ctx: Context,
  method: ReplyMethod,
  original: ((payload: any, other?: any, signal?: AbortSignal) => Promise<unknown>) | undefined,
  replyId?: number,
): void => {
  if (!original) {
    return;
  }

  (ctx as any)[method] = async (payload: any, other?: any, signal?: AbortSignal) => {
    const base = other ?? {};
    if (replyId && (base.reply_to_message_id === undefined || base.reply_to_message_id === null)) {
      base.reply_to_message_id = replyId;
    }

    try {
      return await original(payload, base, signal);
    } catch (err) {
      if (
        err instanceof GrammyError &&
        err.error_code === 400 &&
        err.description.includes("message to be replied not found")
      ) {
        const retry = { ...base };
        delete retry.reply_to_message_id;
        return await original(payload, retry, signal);
      }
      throw err;
    }
  };
};

/**
 * Patch ctx.reply and ctx.replyWithVideo to:
 * - Default to replying to the triggering message
 * - Retry without reply_to_message_id if Telegram returns "message to be replied not found"
 */
export function patchReplyBehavior(ctx: Context): void {
  const replyId = ctx.message?.message_id ?? ctx.callbackQuery?.message?.message_id;

  wrapReplyMethod(ctx, "reply", (ctx as any).reply?.bind(ctx), replyId);
  wrapReplyMethod(ctx, "replyWithVideo", (ctx as any).replyWithVideo?.bind(ctx), replyId);
}
