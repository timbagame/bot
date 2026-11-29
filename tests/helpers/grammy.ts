import { Api, Context } from "grammy";
import type { Update, UserFromGetMe } from "grammy/types";

export const testBotInfo: UserFromGetMe = {
  id: 42,
  is_bot: true,
  first_name: "Test Bot",
  username: "test_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

export function makeTestTelegramContext(update: Update): Context {
  return new Context(update, new Api("42:test-token"), testBotInfo);
}
