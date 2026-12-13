import { afterEach, expect, test } from "bun:test";
import type { TokenManager } from "../src/utils/token-manager";
import {
  botModule,
  lastText,
  overrideApiMethod,
  sendText,
  useBotHarness,
} from "./helpers/bot-harness";
import { fake } from "./helpers/fakes";

type EvmRuntime = NonNullable<ReturnType<typeof botModule.createEvmRuntime>>;

useBotHarness();

afterEach(() => {
  botModule.__test_setEvmRuntime(undefined);
});

test("the chat settings show the EVM network that the chat chose", async () => {
  const group = { userId: 61_001, chatId: -61_000 };
  botModule.__test_setTokenManager(
    fake<TokenManager>({
      getChatDefaultToken: () => null,
      getDefaultToken: () => ({ tokenMint: "Mint", tokenTicker: "TIMBA" }),
    }),
  );
  overrideApiMethod("getChatMember", (payload: { user_id: number }) => ({
    status: "administrator",
    user: { id: payload.user_id },
  }));

  botModule.__test_setEvmRuntime(undefined);
  await sendText("/settings", group);
  expect(lastText()).not.toContain("Network:");

  const chats: number[] = [];
  botModule.__test_setEvmRuntime(
    fake<EvmRuntime>({
      network: (chatId: number) => {
        chats.push(chatId);
        return { chain: "evm" as const, name: "Anvil", token: undefined };
      },
    }),
  );
  await sendText("/settings", group);
  expect(lastText()).toContain("Network: Anvil\n🪙 Token: Network default");
  expect(new Set(chats)).toEqual(new Set([group.chatId]));
});
