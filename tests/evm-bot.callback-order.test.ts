import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  createGameCallbacksModule,
  type GameCallbacksModuleDeps,
} from "../src/handlers/game-callbacks";
import { GAME_SETUP_COPY } from "../src/handlers/game-setup";
import type { Hex } from "viem";
import { gameCallback } from "../src/evm/bot";
import { createEvmHarness, tokenAddress, type EvmHarness } from "./helpers/evm-bot";

// src/bot.ts registers the generic game callback handler before the EVM handlers.
// It must pass the EVM buttons on. Before, it read "game_network" as a game ID
// and answered "Game not found or has expired." to every EVM settings button, and
// to EVM game buttons whose base64url game id has a "_" inside it.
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
    await h.click("game_network:solana", { chat: "group" });
    await h.click("evm_wallet_refresh");

    expect(h.answers()).not.toContain("Game not found or has expired.");
    expect(h.replies()).toEqual([
      "Network: Anvil\nThis applies to new commands. Existing games and pending transactions stay on their original network.",
      "Default token on Anvil: TEST\nChoose a token for new games.",
      "Default token on Anvil: TEST\nChoose a token for new games.",
      "Network: Solana\nThis applies to new commands. Existing games and pending transactions stay on their original network.",
      "To withdraw on Anvil, use /withdraw ADDRESS AMOUNT TOKEN. You will review the destination and amount before confirming.",
      "Network: Solana\nThis applies to new commands. Existing games and pending transactions stay on their original network.",
    ]);
    expect(h.answers()).toContain("Selection unavailable.");
    expect(h.store.network("-100")).toBe("solana");
    // The wallet Refresh button redraws the Anvil wallet in place.
    expect(h.calls.at(-1)).toMatchObject({
      method: "editMessageText",
      payload: { text: expect.stringMatching(/^Anvil address/) },
    });
  });

  // Bytes 57 f5 55 encode as "V_VV": one "_" inside the base64url id, as in about 47% of
  // random game ids. The generic handler split such data on "_" and read a game address.
  const underscoreGame = `0x${"55".repeat(12)}57f555${"55".repeat(17)}` as Hex;
  const plainGame = `0x${"55".repeat(32)}` as Hex;
  type Game = Awaited<ReturnType<EvmHarness["runtime"]["service"]["game"]>>;
  const onChain = (t: EvmHarness, overrides: Partial<Game> = {}): Game => ({
    creator: t.runtime.service.account("2").address,
    token: tokenAddress,
    gameType: 0,
    status: 1,
    isPrivate: false,
    ticketAmount: 10n,
    totalAmount: 10n,
    minPlayers: 2,
    maxPlayers: 2,
    expiresAt: 5_000,
    lastEntryBlock: 1,
    commitment: plainGame,
    participants: [t.runtime.service.account("2").address],
    ...overrides,
  });

  test.each([
    ["with", underscoreGame],
    ["without", plainGame],
  ])("game buttons %s a _ inside the id reach the EVM handler", async (_, game) => {
    h = await createEvmHarness({ before: registerGameCallbacks });
    const t = h;
    expect(gameCallback("j", game).slice(6).includes("_")).toBe(game === underscoreGame);
    const read = spyOn(t.runtime.service, "game").mockResolvedValue(onChain(t));

    await t.click(gameCallback("j", game), { chat: "group" });
    read.mockResolvedValue(
      onChain(t, { expiresAt: 0, participants: [t.runtime.service.account("3").address] }),
    );
    await t.click(gameCallback("r", game), { chat: "group", from: 3 });

    expect(t.answers()).toStrictEqual([undefined, undefined]);
    const actions = t.store.pending();
    expect(
      actions.map((action) => [action.kind, action.user, JSON.parse(action.body).game]),
    ).toEqual([
      ["join", "1", game],
      ["refund", "3", game],
    ]);
  });

  test("a game button still reaches the generic handler", async () => {
    h = await createEvmHarness({ before: registerGameCallbacks });

    await h.click("refund_unknownGame");

    expect(h.answers()).toEqual(["Game not found or has expired."]);
  });
});
