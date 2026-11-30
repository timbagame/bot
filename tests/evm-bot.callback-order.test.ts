import { afterEach, describe, expect, test } from "bun:test";
import {
  createGameCallbacksModule,
  type GameCallbacksModuleDeps,
} from "../src/handlers/game-callbacks";
import { GAME_SETUP_COPY } from "../src/handlers/game-setup";
import { createEvmHarness, tokenAddress, type EvmHarness } from "./helpers/evm-bot";

// src/bot.ts registers the generic game callback handler before the EVM handlers.
// It must pass the EVM buttons on. Before, it read "game_network" as a game ID
// and answered "Game not found or has expired." to every EVM settings button.
type Deps = GameCallbacksModuleDeps;
const registerGameCallbacks = (bot: Deps["bot"]) => {
  // Only the generic handler runs in these tests. The other handlers stay unused.
  const unused = () => async () => {};
  createGameCallbacksModule({
    bot,
    wallet: {} as Deps["wallet"],
    getGameManager: () => ({}) as ReturnType<Deps["getGameManager"]>,
    gameDb: { getGame: () => null } as Partial<Deps["gameDb"]> as Deps["gameDb"],
    wrapCallbackHandler: (handler) => async (ctx, next) => {
      await handler(ctx, next);
    },
    withCreatorContext: unused,
    withCreatorSessionContext: unused,
    pendingGameCreations: new Set(),
    getOracleMaxPlayers: () => 100,
    getDefaultTokenMetadata: async () => ({ decimals: 6 }),
    getTokenPolicyMinimumAmount: async () => ({ formatted: 1, raw: 1, decimals: 6 }),
    fetchTokenPriceUSD: async () => null,
    getProgram: () => ({}) as ReturnType<Deps["getProgram"]>,
    validateGameTokenData: () => ({ isValid: true }),
    gameSetupCopy: GAME_SETUP_COPY,
  }).registerHandlers();
};

let h: EvmHarness | undefined;
afterEach(() => {
  h?.cleanup();
  h = undefined;
});

describe("EVM buttons behind the generic game callback handler", () => {
  test("the network, token, choice and wallet buttons reach the EVM handlers", async () => {
    h = await createEvmHarness({ before: registerGameCallbacks });
    h.setMemberStatus("administrator");

    await h.click("game_network:evm", { chat: "group" });
    await h.click("game_network_token", { chat: "group" });
    await h.click(`game_token:${tokenAddress}`, { chat: "group" });
    await h.click("game_network");
    await h.click("game_choice:999:evm");
    await h.click("evm_wallet_withdraw");

    expect(h.answers()).not.toContain("Game not found or has expired.");
    expect(h.replies()).toEqual([
      "Network: Anvil\nThis applies to new commands. Existing games and pending transactions stay on their original network.",
      "Default token on Anvil: TEST\nChoose a token for new games.",
      "Default token on Anvil: TEST\nChoose a token for new games.",
      "Network: Solana\nThis applies to new commands. Existing games and pending transactions stay on their original network.",
      "To withdraw on Anvil, use /withdraw ADDRESS AMOUNT TOKEN. You will review the destination and amount before confirming.",
    ]);
    expect(h.answers()).toContain("Selection unavailable.");
    expect(h.store.network("-100")).toBe("evm");
  });

  test("a game button still reaches the generic handler", async () => {
    h = await createEvmHarness({ before: registerGameCallbacks });

    await h.click("refund_unknownGame");

    expect(h.answers()).toEqual(["Game not found or has expired."]);
  });
});
