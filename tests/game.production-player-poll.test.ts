import { expect, test } from "bun:test";
import { Api, Context } from "grammy";
import { stubInstantTimers, withinTestDeadline } from "./helpers/timers";

// The player retry delay is chosen when the module loads. The mutation
// runner can already have the default import cached from another test.
await import("../src/utils/game");
const { GameManager } = await (async () => {
  const originalEnvironment = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    // A query gives Bun a separate module instance of the same source file.
    const productionModule = "../src/utils/game.ts?production-player-poll";
    return (await import(productionModule)) as typeof import("../src/utils/game");
  } finally {
    if (originalEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalEnvironment;
  }
})();

test("uses four production delays before falling back to the player address", async () => {
  const address = "BPFLoader1111111111111111111111111111111111";
  const reads: string[] = [];
  const db = {
    getPlayerTelegramId(publicKey: string): null {
      reads.push(publicKey);
      if (reads.length > 5) throw new Error("Unexpected sixth player lookup");
      return null;
    },
  };
  const game = Reflect.construct(GameManager, [{}, {}, db]) as ReturnType<
    typeof GameManager.getInstance
  >;
  const ctx = new Context({ update_id: 1 }, new Api("TEST_TOKEN"), {
    id: 1,
    is_bot: true,
    first_name: "Test",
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
  });
  const timers = stubInstantTimers();
  try {
    expect(await withinTestDeadline(game.getPlayerUsername(ctx, address), "player lookup")).toBe(
      "BPFL…1111",
    );
    expect(reads).toEqual(Array<string>(5).fill(address));
    expect(timers.delays).toEqual([40, 40, 40, 40]);
  } finally {
    timers.restore();
  }
});
