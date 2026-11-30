import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Keypair, PublicKey } from "#solana";
import { GameManager } from "../src/utils/game";
import type { OracleClient } from "../src/utils/oracle";
import type { SwapManager } from "../src/utils/swap-manager";
import { fake, makeTestGameManager, type FakeMembers } from "./helpers/fakes";

const GAME = new PublicKey("BPFLoader1111111111111111111111111111111111");
const ADDRESS = GAME.toBase58();
const MINT = "So11111111111111111111111111111111111111112";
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

type Options = {
  // Each confirm call runs the next step. A step may call the resend callback.
  confirm?: Array<(resend: () => Promise<string>) => Promise<string>>;
  build?: () => Promise<JoinAccounts>;
  alreadyJoined?: () => Promise<boolean>;
  resend?: () => Promise<string | undefined>;
  after?: Record<string, unknown> | (() => Promise<unknown>);
  oracle?: FakeMembers<OracleClient>;
};

type JoinAccounts = Awaited<ReturnType<GameManager["buildJoinAccounts"]>>;

async function join(options: Options = {}) {
  const player = await Keypair.generate();
  const before = {
    isPrivate: false,
    ticketsCount: 0,
    maxTickets: 2,
    gameType: { coinflip: {} },
    ticketAmount: 500_000,
    tokenMint: new PublicKey(MINT),
  };
  let reads = 0;
  const after = options.after ?? { ...before, ticketsCount: 1 };
  const sends: unknown[][] = [];
  const resends: unknown[][] = [];
  const saved: unknown[][] = [];
  const program = {
    programId: GAME,
    account: {
      game: {
        fetchNullable: async () => before,
        fetch: async () => {
          reads += 1;
          return typeof after === "function" ? after() : after;
        },
      },
    },
    methods: { joinGame: () => ({ accounts: () => ({ instruction: async () => JOIN_IX }) }) },
  };
  const wallet = {
    getKeyPair: () => player,
    getTokenMetadata: async () => ({ decimals: 9 }),
    getTokenBalance: async () => 5_000_000_000,
    getBalance: async () => 5_000_000_000,
    sendTransaction: async (...args: unknown[]) => {
      sends.push(args);
      return `SIG${sends.length}`;
    },
    // The resend path. A wallet that answers without a signature is a real case.
    sendAndConfirmWithResubmits: async (...args: unknown[]) => {
      resends.push(args);
      return options.resend ? options.resend() : "RESENT";
    },
  };
  const db = {
    getGame: () => ({ status: "active", token_mint: MINT, token_ticker: "TOK" }),
    savePlayerMapping: () => {},
    saveGameParticipant: (...args: unknown[]) => saved.push(args),
    removeGameParticipant: () => {},
    getGameParticipants: () => [],
    getPlayerTelegramId: () => null,
  };
  // The tests stub private join steps to reach each retry branch. GameManager has no
  // public way to inject them, so typed bracket access sets them.
  const gm = makeTestGameManager({ program, wallet, db });
  gm["swapManager"] = fake<SwapManager>({
    performJustInTimeSolSwap: async () => ({ swapped: false }),
  });
  gm["buildJoinAccounts"] =
    options.build ??
    (async () => fake<JoinAccounts>({ accounts: {}, setupInstructions: [SETUP_IX] }));
  const steps = [...(options.confirm ?? [async () => "CONFIRMED"])];
  let confirmFailed = false;
  const confirms: string[][] = [];
  gm["confirmTransactionWithRecovery"] = async (
    sig: string,
    pda: PublicKey,
    label: string,
    joiner: PublicKey,
    resend: () => Promise<string>,
  ) => {
    confirms.push([sig, pda.toBase58(), label, joiner.toBase58()]);
    const step = steps.shift();
    if (!step) throw new Error("unexpected confirm");
    try {
      return await step(resend);
    } catch (failure) {
      confirmFailed = true;
      throw failure;
    }
  };
  // The checks before the join always see a new player.
  gm["isPlayerInGame"] = async () =>
    confirmFailed && options.alreadyJoined ? options.alreadyJoined() : false;
  const verified: unknown[] = [];
  gm["verifyParticipantJoin"] = async (...args: unknown[]) => {
    verified.push(args[3]);
    return true;
  };
  const completions: string[] = [];
  gm["oracleClient"] = fake<OracleClient>(
    options.oracle ?? {
      requestGameCompletion: async (address: string) => completions.push(address),
    },
  );
  const result = await gm.joinGame(ADDRESS, 7n);
  const pending = (signature: unknown) => [
    ADDRESS,
    "7",
    player.publicKey.toBase58(),
    { status: "pending", joinSignature: signature, lastVerifiedAt: null },
  ];
  return {
    result,
    player,
    sends,
    resends,
    saved,
    verified,
    completions,
    reads,
    pending,
    confirms,
  };
}

const timeout = () => async () => {
  throw new Error("Transaction not confirmed in time");
};

describe("join attempts", () => {
  test("one confirmed attempt sends the setup and join instructions signed by the player", async () => {
    const run = await join();
    expect(run.result.success).toBe(true);
    expect(run.sends).toEqual([[[SETUP_IX, JOIN_IX], [run.player], { priorityFee: true }]]);
    expect(run.saved).toEqual([run.pending("SIG1")]);
    expect(run.verified).toEqual([{ joinSignature: "CONFIRMED" }]);
    // "Player join" makes the recovery check that the player is recorded in the game.
    expect(run.confirms).toEqual([
      ["SIG1", ADDRESS, "Player join", run.player.publicKey.toBase58()],
    ]);
  });

  test("a resend during confirmation saves and confirms the new signature", async () => {
    const run = await join({ confirm: [async (resend) => resend()] });
    expect(run.resends).toEqual([
      [
        [SETUP_IX, JOIN_IX],
        [run.player],
        {
          operationLabel: "Player join transaction",
          skipConfirmation: undefined,
          priorityFee: true,
        },
      ],
    ]);
    expect(run.saved).toEqual([run.pending("SIG1"), run.pending("RESENT")]);
    expect(run.verified).toEqual([{ joinSignature: "RESENT" }]);
  });

  test("a resend without a signature keeps the sent signature", async () => {
    const run = await join({
      confirm: [async (resend) => resend()],
      resend: async () => undefined,
    });
    expect(run.saved).toEqual([run.pending("SIG1"), run.pending(null)]);
    expect(run.verified).toEqual([{ joinSignature: "SIG1" }]);
  });

  test("a first timeout retries once and warns", async () => {
    const run = await join({ confirm: [timeout(), async () => "SECOND"] });
    expect(run.result.success).toBe(true);
    expect(run.sends).toHaveLength(2);
    expect(run.verified).toEqual([{ joinSignature: "SECOND" }]);
    expect(warn).toHaveBeenCalledWith(
      `⚠️ Player join attempt 1 for ${ADDRESS} timed out; retrying with a fresh blockhash.`,
    );
  });

  test.each([
    ["the player is already in the game", async () => true, []],
    ["the membership check fails", async () => Promise.reject(new Error("rpc down")), [1]],
  ])("after a first timeout, %s", async (_name, alreadyJoined, retried) => {
    const run = await join({ confirm: [timeout(), async () => "SECOND"], alreadyJoined });
    expect(run.result.success).toBe(true);
    expect(run.sends.slice(1).map(() => 1)).toEqual(retried);
  });

  test("a second timeout fails the join without a third send", async () => {
    const run = await join({ confirm: [timeout(), timeout()] });
    expect(run.result.success).toBe(false);
    expect(run.sends).toHaveLength(2);
    expect(run.verified).toEqual([]);
  });

  test("an error that is not a timeout fails without a retry", async () => {
    const failure = new Error("custom program error");
    const run = await join({
      confirm: [
        async () => {
          throw failure;
        },
      ],
    });
    expect(run.result.success).toBe(false);
    expect(run.sends).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(`Error joining game ${ADDRESS}:`, failure);
  });

  test("a token account failure with setup instructions gets a token account error", async () => {
    const failure = new Error("AccountNotInitialized");
    const run = await join({
      confirm: [
        async () => {
          throw failure;
        },
      ],
    });
    expect(run.result.success).toBe(false);
    const logged = error.mock.calls.find(
      (call: unknown[]) => call[0] === `Error joining game ${ADDRESS}:`,
    );
    expect((logged?.[1] as Error).message).toBe(
      "Failed to initialize your token account for this game. Please try again or ensure you have enough SOL for fees.",
    );
    expect((logged?.[1] as Error).cause).toBe(failure);
  });

  test.each([
    ["no setup instructions", async () => ({ accounts: {}, setupInstructions: [] })],
    [
      "a failed account build",
      async () => {
        throw new Error("uninitialized vault");
      },
    ],
  ])("a token account failure with %s is passed on unchanged", async (_name, build) => {
    const run = await join({
      build,
      confirm: [
        async () => {
          throw new Error("uninitialized vault");
        },
      ],
    });
    expect(run.result.success).toBe(false);
    const logged = error.mock.calls.find(
      (call: unknown[]) => call[0] === `Error joining game ${ADDRESS}:`,
    );
    expect((logged?.[1] as Error).message).toBe("uninitialized vault");
  });

  test("a thrown value without a message is passed on unchanged", async () => {
    const run = await join({ build: async () => Promise.reject(null) });
    expect(run.result.success).toBe(false);
    expect(error).toHaveBeenCalledWith(`Error joining game ${ADDRESS}:`, null);
  });
});

describe("join completion request", () => {
  test.each<[string, { ticketsCount?: number; maxTickets?: number }, string[]]>([
    ["the last seat", { ticketsCount: 2, maxTickets: 2 }, [ADDRESS]],
    ["more tickets than seats", { ticketsCount: 3, maxTickets: 2 }, [ADDRESS]],
    ["an open seat", { ticketsCount: 1, maxTickets: 2 }, []],
    ["no seat limit", { ticketsCount: 0, maxTickets: 0 }, []],
    ["no counts", {}, []],
  ])("a join that fills %s", async (_name, after, expected) => {
    const run = await join({ after });
    expect(run.completions).toEqual(expected);
    expect(run.result).toEqual({
      success: true,
      gameAccount: after,
      ticketsCount: after.ticketsCount ?? 0,
      maxTickets: after.maxTickets ?? 0,
    });
  });

  test("an oracle without completion requests is skipped without a warning", async () => {
    const run = await join({ after: { ticketsCount: 2, maxTickets: 2 }, oracle: {} });
    expect(run.result.success).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  test("a failed account read after the join is logged and still succeeds", async () => {
    const failure = new Error("synthetic read failure");
    const run = await join({ after: async () => Promise.reject(failure) });
    expect(run.result).toEqual({ success: true });
    expect(warn).toHaveBeenCalledWith(
      `Failed to request oracle completion for ${ADDRESS}:`,
      failure,
    );
  });
});
