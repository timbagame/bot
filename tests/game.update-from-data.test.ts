import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import { GameManager } from "../src/utils/game";
import { fake, makeTestGameManager } from "./helpers/fakes";

const CTX = fake<Context>({});
const GAME_ADDRESS = "GameAddress";
const OPTIONS = { gameAccount: { ticketsCount: 1 } };

let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  GameManager.resetForTest();
  warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  warnSpy.mockRestore();
  errorSpy.mockRestore();
  GameManager.resetForTest();
});

/** Each database read returns the next row. The last row repeats. */
const build = (...rows: Array<Record<string, unknown> | null>) => {
  const queue = [...rows];
  const getGame = () => (queue.length > 1 ? queue.shift() : queue[0]) ?? null;
  const gm = makeTestGameManager({ db: { getGame } });
  spyOn(gm, "getGameCreatorUsername").mockResolvedValue("@creator");
  const update = spyOn(gm, "updateGameMessage").mockResolvedValue(undefined);
  return { gm, update };
};

const row = (overrides: Record<string, unknown> = {}) => ({
  game_type: "coinflip",
  amount: 5,
  token_ticker: "TOK",
  status: "active",
  ...overrides,
});

/** The fields that updateGameMessage got: type, amount, creator, status, ticker, winner, pot, signature, options. */
const sent = (update: ReturnType<typeof build>["update"]) => {
  const call = update.mock.calls[0];
  return call
    ? [call[2], call[3], call[4], call[5], call[6], call[7], call[8], call[9], call[12]]
    : undefined;
};

describe("updateGameMessageFromData", () => {
  test("a game missing from the database warns and sends nothing", async () => {
    const { gm, update } = build(null);

    await gm.updateGameMessageFromData(CTX, GAME_ADDRESS);

    expect(warnSpy).toHaveBeenCalledWith(`No game data found for ${GAME_ADDRESS}`);
    expect(update).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("an active game sends the requested status, winner, pot, signature and options", async () => {
    const { gm, update } = build(row({ total_amount: 9 }));

    await gm.updateGameMessageFromData(CTX, GAME_ADDRESS, "Active", "W", 4, "SIG", OPTIONS);

    expect(sent(update)).toEqual([
      "Coinflip",
      5,
      "@creator",
      "Active",
      "TOK",
      "W",
      4,
      "SIG",
      OPTIONS,
    ]);
    expect(update.mock.calls[0]?.[11]).toEqual({
      status: "Active",
      winnerAddress: "W",
      totalPot: 4,
      winnerSignature: "SIG",
    });
  });

  test("a game without a status is not terminal", async () => {
    const { gm, update } = build(row({ status: undefined }));

    await gm.updateGameMessageFromData(CTX, GAME_ADDRESS, "Active", "W", 4, undefined, OPTIONS);

    expect(sent(update)?.slice(3)).toEqual(["Active", "TOK", "W", 4, undefined, OPTIONS]);
  });

  test("a completed status in any case sends the stored result without options", async () => {
    const { gm, update } = build(row({ status: "COMPLETED", total_amount: 9 }));

    await gm.updateGameMessageFromData(CTX, GAME_ADDRESS, "Active", "W", 4, undefined, OPTIONS);

    expect(sent(update)?.slice(3)).toEqual([
      "Completed",
      "TOK",
      undefined,
      9,
      undefined,
      undefined,
    ]);
  });

  test("a stored winner makes the game terminal", async () => {
    const { gm, update } = build(row({ winner_address: "Stored" }));

    await gm.updateGameMessageFromData(CTX, GAME_ADDRESS, "Active", "W", 4, undefined, OPTIONS);

    expect(sent(update)?.slice(3)).toEqual(["Completed", "TOK", "Stored", 4, undefined, undefined]);
  });

  test("a terminal game with a stored total that is not a number keeps the given pot", async () => {
    const { gm, update } = build(row({ status: "completed", total_amount: "9" }));

    await gm.updateGameMessageFromData(CTX, GAME_ADDRESS, "Active", undefined, 4);

    expect(sent(update)?.[6]).toBe(4);
  });

  test("a completion saved during the name lookup wins over the first read", async () => {
    const { gm, update } = build(row(), row({ status: "completed", total_amount: 9 }));

    await gm.updateGameMessageFromData(CTX, GAME_ADDRESS, "Active", "W", 4);

    expect(sent(update)?.slice(3, 7)).toEqual(["Completed", "TOK", undefined, 9]);
  });

  test("a second read that finds nothing keeps the first read", async () => {
    const { gm, update } = build(row({ status: "completed", total_amount: 9 }), null);

    await gm.updateGameMessageFromData(CTX, GAME_ADDRESS, "Active", "W", 4);

    expect(sent(update)?.slice(3, 7)).toEqual(["Completed", "TOK", undefined, 9]);
  });

  test.each([
    ["the given signature", "SIG", "A", "B", "SIG"],
    ["the signature of the second read", undefined, "A", "B", "B"],
    ["the signature of the first read when the second has none", undefined, "A", null, "A"],
    ["no signature", undefined, null, null, undefined],
  ])("the signature is %s", async (_name, given, first, second, expected) => {
    const { gm, update } = build(
      row({ completion_signature: first }),
      row({ completion_signature: second }),
    );

    await gm.updateGameMessageFromData(CTX, GAME_ADDRESS, "Active", undefined, undefined, given);

    expect(sent(update)?.[7]).toBe(expected);
  });

  test("a game without a type or a ticker sends the fallbacks", async () => {
    const { gm, update } = build(row({ game_type: undefined, token_ticker: undefined }));

    await gm.updateGameMessageFromData(CTX, GAME_ADDRESS);

    expect(sent(update)?.slice(0, 5)).toEqual(["Game", 5, "@creator", "Active", ""]);
  });
});
