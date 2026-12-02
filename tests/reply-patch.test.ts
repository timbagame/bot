import { AbortController, type AbortSignal } from "abort-controller";
import { test, expect } from "bun:test";
import { patchReplyBehavior } from "../src/utils/reply-patch";

import { GrammyError } from "grammy";

const missingReply = (method: string) =>
  new GrammyError(
    "missing reply",
    {
      ok: false,
      error_code: 400,
      description: "Bad Request: message to be replied not found",
    },
    method,
    {},
  );

function makeCtx(messageId?: number) {
  const calls: any[] = [];
  const ctx: any = {
    message: messageId ? { message_id: messageId } : undefined,
    reply: async (text: string, opts?: any, signal?: AbortSignal) => {
      calls.push(["reply", text, opts, signal]);
      return { ok: true };
    },
    replyWithVideo: async (vid: any, opts?: any, signal?: AbortSignal) => {
      calls.push(["video", vid, opts, signal]);
      return { ok: true };
    },
    __calls: calls,
  };
  return ctx;
}

test("patchReplyBehavior sets reply_to_message_id and retries on not found", async () => {
  const ctx: any = makeCtx(123);
  // Simulate error on first call when reply_to_message_id is set
  const orig = ctx.reply;
  ctx.reply = async (text: string, opts?: any, signal?: AbortSignal) => {
    if (opts && opts.reply_to_message_id) {
      // record the attempt that includes reply_to_message_id, then throw
      await orig(text, opts, signal);
      const err = missingReply("sendMessage");
      throw err;
    }
    return await orig(text, opts, signal);
  };
  patchReplyBehavior(ctx as any);
  const signal = new AbortController().signal;
  await ctx.reply("hello", {}, signal);
  const calls = ctx.__calls;
  // First attempt then retry without reply_to_message_id
  expect(calls[0][2].reply_to_message_id).toBe(123);
  expect(calls[1][2].reply_to_message_id).toBeUndefined();
  expect(calls[0][3]).toBe(signal);
  expect(calls[1][3]).toBe(signal);
});

test("patchReplyBehavior also patches replyWithVideo similarly", async () => {
  const ctx: any = makeCtx(99);
  const orig = ctx.replyWithVideo;
  ctx.replyWithVideo = async (vid: any, opts?: any, signal?: AbortSignal) => {
    if (opts && opts.reply_to_message_id) {
      // record the attempt with reply_to_message_id, then throw
      await orig(vid, opts, signal);
      const err = missingReply("sendVideo");
      throw err;
    }
    return await orig(vid, opts, signal);
  };
  patchReplyBehavior(ctx as any);
  const signal = new AbortController().signal;
  await ctx.replyWithVideo("vid", {}, signal);
  const calls = ctx.__calls;
  expect(calls[0][2].reply_to_message_id).toBe(99);
  expect(calls[1][2].reply_to_message_id).toBeUndefined();
  expect(calls[0][3]).toBe(signal);
  expect(calls[1][3]).toBe(signal);
});

test("retry removes reply_to_message_id before delegating", async () => {
  const attempts: any[] = [];
  const err = missingReply("sendMessage");
  const ctx: any = {
    message: { message_id: 55 },
    reply: async (_text: string, opts?: any) => {
      attempts.push(opts ?? {});
      if (opts?.reply_to_message_id) {
        throw err;
      }
      return { ok: true };
    },
  };

  patchReplyBehavior(ctx);
  await ctx.reply("hi there");
  expect(attempts.length).toBe(2);
  expect(attempts[0]?.reply_to_message_id).toBe(55);
  expect(attempts[1]?.reply_to_message_id).toBeUndefined();
});

test("does not override provided reply_to_message_id", async () => {
  const ctx: any = makeCtx(321);
  patchReplyBehavior(ctx as any);
  await ctx.reply("explicit", { reply_to_message_id: 777 });
  expect(ctx.__calls[0][2].reply_to_message_id).toBe(777);
});

test("treats null reply_to_message_id as needing default", async () => {
  const ctx: any = makeCtx(654);
  patchReplyBehavior(ctx as any);
  await ctx.reply("nullish", { reply_to_message_id: null });
  expect(ctx.__calls[0][2].reply_to_message_id).toBe(654);
});

test("patchReplyBehavior rethrows unrelated reply errors without retrying", async () => {
  const attempts: any[] = [];
  const err: any = new Error("Forbidden: bot was blocked by the user");
  const ctx: any = {
    callbackQuery: { message: { message_id: 77 } },
    reply: async (_text: string, opts?: any) => {
      attempts.push(opts);
      throw err;
    },
  };

  patchReplyBehavior(ctx);
  await expect(ctx.reply("hi", { reply_to_message_id: 5 })).rejects.toBe(err);
  expect(attempts).toEqual([{ reply_to_message_id: 5 }]);
  expect(ctx.replyWithVideo).toBeUndefined();
});
