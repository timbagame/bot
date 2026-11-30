import { expect, test } from "bun:test";
import { Bot } from "grammy";
import type { CallbackQuery } from "grammy/types";
import {
  createCallbackPrefixRegistrar,
  type WrapCallbackHandler,
} from "../src/utils/callback-registry";
import { testBotInfo } from "./helpers/grammy";

test("routes only matching callback data and gives the wrapper the right action context", async () => {
  const bot = new Bot("42:test-token", { botInfo: testBotInfo });
  const calls: string[] = [];
  const options: Parameters<WrapCallbackHandler>[1][] = [];
  const wrap: WrapCallbackHandler = (handler, config) => {
    options.push(config);
    return async (ctx, next) => {
      await handler(ctx, next);
    };
  };
  const register = createCallbackPrefixRegistrar({ bot, wrapCallbackHandler: wrap });
  register(
    "pay_",
    async (_ctx, data, next) => {
      calls.push(`pay ${data.raw} ${data.payload}`);
      await next();
    },
    { logLabel: "payment confirmation", errorAck: "Could not confirm" },
  );
  register("cancel_", () => {
    calls.push("cancelled");
  });
  bot.on("callback_query", (ctx) => {
    calls.push(`fallback ${ctx.callbackQuery.id}`);
  });

  const base = {
    from: { id: 23, is_bot: false, first_name: "Tester" },
    inline_message_id: "inline-test-message",
    chat_instance: "chat-test-instance",
  };
  const updates: CallbackQuery[] = [
    { ...base, id: "payment", data: "pay_150" },
    { ...base, id: "unmatched", data: "show_pay_150" },
    { ...base, id: "game", game_short_name: "test-game" },
  ];
  for (const [index, callback_query] of updates.entries()) {
    await bot.handleUpdate({ update_id: index, callback_query });
  }

  expect(calls).toEqual([
    "pay pay_150 150",
    "fallback payment",
    "fallback unmatched",
    "fallback game",
  ]);
  expect(options).toEqual([
    { action: "payment confirmation", errorAck: "Could not confirm" },
    { action: "cancel_ handler", errorAck: undefined },
  ]);
});
