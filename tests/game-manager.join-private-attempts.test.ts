import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Keypair, PublicKey } from "#solana";
import { GameManager } from "../src/utils/game";
import type { OracleClient } from "../src/utils/oracle";
import { fake, makeTestGameManager } from "./helpers/fakes";

const GAME = new PublicKey("BPFLoader1111111111111111111111111111111111");
const ADDRESS = GAME.toBase58();
const SETUP_IX = { setup: true };
const JOIN_IX = { join: true };

let warn: ReturnType<typeof spyOn>;
let error: ReturnType<typeof spyOn>;
beforeEach(() => {
  GameManager.resetForTest();
  warn = spyOn(console, "warn").mockImplementation(() => undefined);
  error = spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  error.mockRestore();
  GameManager.resetForTest();
});

type JoinAccounts = Awaited<ReturnType<GameManager["buildJoinAccounts"]>>;

type Options = {
  // Each confirm call runs the next step. A step may call the resend callback.
  confirm?: Array<(resend: () => Promise<string>) => Promise<string>>;
  build?: () => Promise<JoinAccounts>;
  alreadyJoined?: () => Promise<boolean>;
};

async function joinPrivate(options: Options = {}) {
  const player = await Keypair.generate();
  const admin = await Keypair.generate();
  const sends: unknown[][] = [];
  const resends: unknown[][] = [];
  const labels: unknown[] = [];
  const friendly: unknown[] = [];
  const program = {
    account: { game: { fetchNullable: async () => ({ ticketsCount: 0 }) } },
    methods: { joinGame: () => ({ accounts: () => ({ instruction: async () => JOIN_IX }) }) },
  };
  const wallet = {
    sendTransaction: async (...args: unknown[]) => {
      sends.push(args);
      return `SIG${sends.length}`;
    },
    getFriendlyErrorMessage: (failure: unknown) => {
      friendly.push(failure);
      return "friendly";
    },
    // The resend path.
    sendAndConfirmWithResubmits: async (...args: unknown[]) => {
      resends.push(args);
      return "RESENT";
    },
  };
  const db = { getGame: () => ({ token_mint: "MINT" }) };
  // The tests stub private join steps to reach each retry branch. GameManager has no
  // public way to inject them, so typed bracket access sets them.
  const gm = makeTestGameManager({ program, wallet, db });
  gm["oracleClient"] = fake<OracleClient>({
    authorizePlayer: async () => ({ authorized: true, operatorKeypair: admin }),
  });
  gm["buildJoinAccounts"] =
    options.build ??
    (async () => fake<JoinAccounts>({ accounts: {}, setupInstructions: [SETUP_IX] }));
  const steps = [...(options.confirm ?? [async () => "CONFIRMED"])];
  gm["confirmTransactionWithRecovery"] = async (
    _sig: string,
    _pda: PublicKey,
    label: string,
    _player: PublicKey,
    resend: () => Promise<string>,
  ) => {
    labels.push(label);
    const step = steps.shift();
    if (!step) throw new Error("unexpected confirm");
    return step(resend);
  };
  gm["isPlayerInGame"] = options.alreadyJoined ?? (async () => false);
  const result = await gm.joinPrivateGame(GAME, player, 99, 7n);
  return { result, player, admin, sends, resends, labels, friendly };
}

const timeout = () => async () => {
  throw new Error("Transaction not confirmed in time");
};
const fails = (failure: unknown) => async () => {
  throw failure;
};

describe("private join attempts", () => {
  test("one confirmed attempt is signed by the player and the operator", async () => {
    const run = await joinPrivate();
    expect(run.result).toEqual({ success: true, tx: "CONFIRMED" });
    expect(run.sends).toEqual([
      [[SETUP_IX, JOIN_IX], [run.player, run.admin], { priorityFee: true }],
    ]);
    // The operation type picks the "player is recorded" probe.
    expect(run.labels).toEqual(["Player join"]);
  });

  test("a resend during confirmation sends the full instruction set", async () => {
    const run = await joinPrivate({ confirm: [async (resend) => resend()] });
    expect(run.result).toEqual({ success: true, tx: "RESENT" });
    expect(run.resends).toEqual([
      [
        [SETUP_IX, JOIN_IX],
        [run.player, run.admin],
        {
          operationLabel: "Player join transaction",
          skipConfirmation: undefined,
          priorityFee: true,
        },
      ],
    ]);
  });

  test("a first timeout retries once with the attempt number in its warning", async () => {
    const run = await joinPrivate({ confirm: [timeout(), async () => "SECOND"] });
    expect(run.result).toEqual({ success: true, tx: "SECOND" });
    expect(run.sends).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith(
      `⚠️ Player join attempt 1 for ${ADDRESS} timed out or expired; retrying with a fresh blockhash.`,
    );
  });

  test.each([
    ["an associated token account error", "Associated token account missing"],
    ["an uninitialized account error", "Error: AccountNotInitialized"],
    ["an uninitialized vault error", "vault is uninitialized"],
  ])("%s with setup instructions gets the token account error", async (_name, text) => {
    const failure = new Error(text);
    const run = await joinPrivate({ confirm: [fails(failure)] });
    expect(run.result).toEqual({ success: false, error: "friendly" });
    const passed = run.friendly[0] as Error;
    expect(passed.message).toBe(
      "Failed to initialize your token account for this game. Please try again or ensure you have enough SOL for fees.",
    );
    expect(passed.cause).toBe(failure);
  });

  test("another error with setup instructions is passed on unchanged", async () => {
    const failure = new Error("custom program error");
    const run = await joinPrivate({ confirm: [fails(failure)] });
    expect(run.friendly).toEqual([failure]);
    expect(run.sends).toHaveLength(1);
  });

  test.each([
    ["no setup instructions", async () => ({ accounts: {}, setupInstructions: [] })],
    ["a failed account build", fails(new Error("uninitialized vault"))],
  ])("a token account error with %s is passed on unchanged", async (_name, build) => {
    const run = await joinPrivate({ build, confirm: [fails(new Error("uninitialized vault"))] });
    expect((run.friendly[0] as Error).message).toBe("uninitialized vault");
  });

  test("a thrown value without a message is passed on unchanged", async () => {
    const run = await joinPrivate({ build: fails(null) });
    expect(run.friendly).toEqual([null]);
    expect(error).toHaveBeenCalledWith("Error joining private game:", null);
  });
});
