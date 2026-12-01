import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { PublicKey } from "#solana";
import { GameManager } from "../src/utils/game";
import { fake, makeTestGameManager } from "./helpers/fakes";

const GAME = new PublicKey("BPFLoader1111111111111111111111111111111111");
const PLAYER = new PublicKey("BPFLoader2111111111111111111111111111111111");
const SIGNATURE = "SIG";

type Operation = Parameters<GameManager["confirmTransactionWithRecovery"]>[2];
type InGame = GameManager["isPlayerInGame"];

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

/** A confirmation that times out, so the probes and the error notes run. */
const build = (
  options: { fetch?: () => Promise<unknown>; inGame?: InGame; error?: Error } = {},
) => {
  const gm = makeTestGameManager({
    program: {
      account: { game: { fetchNullable: options.fetch ?? (async () => null) } },
    },
    wallet: {
      confirmTransaction: async () => {
        throw options.error ?? new Error("transaction was not confirmed");
      },
      getConnection: () => ({ getSignatureStatuses: async () => ({ value: [null] }) }),
    },
  });
  const inGame = mock<InGame>(options.inGame ?? (async () => false));
  gm["isPlayerInGame"] = inGame;
  const confirm = (operation: Operation, player?: PublicKey, retryDelays: number[] = [0]) =>
    gm["confirmTransactionWithRecovery"](SIGNATURE, GAME, operation, player, undefined, {
      retryDelays,
    });
  /** Runs the confirmation without retries and returns the error it throws. */
  const failure = async (operation: Operation, player?: PublicKey): Promise<Error> => {
    try {
      await confirm(operation, player, []);
    } catch (error) {
      if (error instanceof Error) return error;
      throw error;
    }
    throw new Error("expected the confirmation to fail");
  };
  return { gm, inGame, confirm, failure };
};

const causeOf = (error: Error) =>
  error.cause instanceof Error ? error.cause.message : error.cause;

describe("confirmTransactionWithRecovery probes", () => {
  test("a close whose account read says the account does not exist is confirmed", async () => {
    const { confirm } = build({
      fetch: async () => {
        throw new Error("Account does not exist or has no data");
      },
    });

    expect(await confirm("Game close")).toBe(SIGNATURE);
  });

  test.each([
    ["Player join", true, "Player is recorded in game"],
    ["Player unjoin", false, "Player removed from game"],
  ] as const)(
    "a %s probe reports its own label when it fails",
    async (operation, _joined, label) => {
      const failure = new Error("rpc down");
      const { confirm, inGame } = build({
        inGame: async () => {
          throw failure;
        },
      });

      await expect(confirm(operation, PLAYER)).rejects.toBe(failure);

      expect(errorSpy).toHaveBeenCalledWith(
        `❌ Probe "${label}" failed during ${operation} retry 1/1`,
        failure,
      );
      expect(inGame).toHaveBeenCalledWith(GAME, PLAYER, undefined, {
        throwOnChainReadError: operation === "Player unjoin",
      });
    },
  );

  test.each([
    ["Player join", true],
    ["Player unjoin", false],
  ] as const)("a %s probe confirms the expected membership", async (operation, joined) => {
    const { confirm } = build({ inGame: async () => joined });

    expect(await confirm(operation, PLAYER)).toBe(SIGNATURE);
  });

  test("a join without a player key has no membership probe", async () => {
    const { confirm, inGame } = build({ inGame: async () => true });

    await expect(confirm("Player join")).rejects.toThrow("transaction was not confirmed");

    expect(inGame).not.toHaveBeenCalled();
  });
});

describe("confirmTransactionWithRecovery error notes", () => {
  test.each([
    [
      "a creation without an account",
      "Game creation",
      null,
      "Game account not found after timeout (attempted recovery).",
    ],
    ["a creation with an account", "Game creation", {}, undefined],
    [
      "a close with an account",
      "Game close",
      {},
      "Game account still exists after timeout (attempted recovery).",
    ],
    ["a close without an account", "Game close", null, undefined],
  ] as const)("%s gives the cause %p", async (_name, operation, account, cause) => {
    const { failure } = build({ fetch: async () => account });

    expect(causeOf(await failure(operation))).toBe(cause);
  });

  test.each([
    ["Game creation", null],
    ["Game close", {}],
  ] as const)("a %s error that has a cause keeps it", async (operation, account) => {
    const original = new Error("earlier");
    const { failure } = build({
      fetch: async () => account,
      error: new Error("boom", { cause: original }),
    });

    expect((await failure(operation)).cause).toBe(original);
  });

  test.each([
    ["a join of a player who is in the game", "Player join", true, undefined],
    [
      "a join of a player who is not in the game",
      "Player join",
      false,
      "Player not recorded in game after timeout (attempted recovery).",
    ],
    [
      "an unjoin of a player who is in the game",
      "Player unjoin",
      true,
      "Player still recorded in game after timeout (attempted recovery).",
    ],
    ["an unjoin of a player who is not in the game", "Player unjoin", false, undefined],
  ] as const)("%s gives the cause %p", async (_name, operation, joined, cause) => {
    const { failure } = build({ inGame: async () => joined });

    expect(causeOf(await failure(operation, PLAYER))).toBe(cause);
  });

  test("a join whose membership read fails counts as not joined", async () => {
    const { failure } = build({
      inGame: async () => {
        throw new Error("rpc down");
      },
    });

    expect(causeOf(await failure("Player join", PLAYER))).toBe(
      "Player not recorded in game after timeout (attempted recovery).",
    );
  });

  test("a join error that has a cause keeps it", async () => {
    const original = new Error("earlier");
    const { failure } = build({ error: new Error("boom", { cause: original }) });

    expect((await failure("Player join", PLAYER)).cause).toBe(original);
  });

  test.each([
    ["an account error without a message", fake<Error>({}), "[object Object]"],
    [
      "an account error with a message that is not text",
      fake<Error>({ message: 5 }),
      "[object Object]",
    ],
    ["a thrown null", null, "null"],
  ])("%s becomes the cause", async (_name, thrown, cause) => {
    const { failure } = build({
      fetch: async () => {
        throw thrown;
      },
    });

    expect(causeOf(await failure("Game creation"))).toBe(cause);
  });

  test("an account error object that says the account does not exist reads as no account", async () => {
    const { failure } = build({
      fetch: async () => {
        throw fake<Error>({ message: "Account does not exist" });
      },
    });

    expect(causeOf(await failure("Game creation"))).toBe(
      "Game account not found after timeout (attempted recovery).",
    );
  });
});
