import { describe, test, expect } from "bun:test";
import { GameManager } from "../src/utils/game";
import { PublicKey, Keypair } from "#solana";
import { formatUserFriendlyError } from "../src/utils/errors";
import { useInstantRecoveryBackoff } from "./helpers/timers";

useInstantRecoveryBackoff();

const DEFAULT_GAME_PDA = new PublicKey("BPFLoader1111111111111111111111111111111111");
const DEFAULT_PLAYER_PUBKEY = new PublicKey("BPFLoader2111111111111111111111111111111111");

function resetGM() {
  GameManager.resetForTest();
}

const createDefaultProgram = () =>
  ({
    account: { game: { fetchNullable: async () => ({}) } },
    provider: {},
  }) as any;

const createDefaultGameDb = () =>
  ({
    getGameParticipants: () => [],
  }) as any;

function setupGameManager({
  wallet,
  program,
  gameDb,
}: {
  wallet: any;
  program?: any;
  gameDb?: any;
}) {
  resetGM();
  if (typeof wallet.getConnection !== "function") {
    wallet.getConnection = () => ({
      getSignatureStatuses: async () => ({ value: [null] }),
    });
  }
  const programStub = program ?? createDefaultProgram();
  const gameDbStub = gameDb ?? createDefaultGameDb();
  const gm = GameManager.getInstance(programStub, wallet, gameDbStub);
  return { gm, program: programStub, gameDb: gameDbStub };
}

describe("GameManager confirm/reload helpers", () => {
  test("confirmTransactionWithRecovery handles timeout and verifies success", async () => {
    const wallet = {
      confirmTransaction: async (_: string) => {
        throw new Error("transaction was not confirmed");
      },
    } as any;
    const participantDb = {
      ...createDefaultGameDb(),
      getGameParticipants: () => ["123"],
      getPlayerTelegramId: (pubkey: string) =>
        pubkey === DEFAULT_PLAYER_PUBKEY.toBase58() ? "123" : null,
      getPlayerPublicKey: () => DEFAULT_PLAYER_PUBKEY.toBase58(),
    };
    const { gm } = setupGameManager({ wallet, gameDb: participantDb });
    const confirmed = await (gm as any).confirmTransactionWithRecovery(
      "SIG123",
      DEFAULT_GAME_PDA,
      "Player join",
      DEFAULT_PLAYER_PUBKEY,
    );
    expect(confirmed).toBe("SIG123");
  });

  test("confirmTransactionWithRecovery resubmits using the latest failed signature", async () => {
    const confirmationAttempts: string[] = [];
    const wallet = {
      confirmTransaction: async (signature: string) => {
        confirmationAttempts.push(signature);
        if (confirmationAttempts.length <= 2) {
          throw new Error("transaction confirmation timeout");
        }
      },
    } as any;
    const { gm } = setupGameManager({ wallet });

    const resubmitAttempts: Array<{ attempt: number; previousSignature: string }> = [];
    const finalSignature = await (gm as any).confirmTransactionWithRecovery(
      "SIG_ORIGINAL",
      DEFAULT_GAME_PDA,
      "Game creation",
      undefined,
      async (attempt: number, previousSignature: string) => {
        resubmitAttempts.push({ attempt, previousSignature });
        if (attempt === 0) {
          const error = new Error("resubmit failed");
          (error as any).lastSignature = "SIG_FROM_ERROR";
          throw error;
        }
        return "SIG_SUCCESS";
      },
    );

    expect(finalSignature).toBe("SIG_SUCCESS");
    expect(confirmationAttempts).toEqual(["SIG_ORIGINAL", "SIG_SUCCESS"]);
    expect(resubmitAttempts).toEqual([
      { attempt: 0, previousSignature: "SIG_ORIGINAL" },
      { attempt: 1, previousSignature: "SIG_FROM_ERROR" },
    ]);
  });

  test("does not treat a resubmission as successful until its signature confirms", async () => {
    const confirmationAttempts: string[] = [];
    const wallet = {
      confirmTransaction: async (signature: string) => {
        confirmationAttempts.push(signature);
        if (signature !== "SIG_RETRY_2") {
          throw new Error("transaction confirmation timeout");
        }
      },
    } as any;
    const { gm } = setupGameManager({ wallet });
    const resubmittedFrom: Array<[number, string]> = [];

    const finalSignature = await (gm as any).confirmTransactionWithRecovery(
      "SIG_ORIGINAL",
      DEFAULT_GAME_PDA,
      "Game creation",
      undefined,
      async (attempt: number, previousSignature: string) => {
        resubmittedFrom.push([attempt, previousSignature]);
        return resubmittedFrom.length === 1 ? "SIG_RETRY_1" : "SIG_RETRY_2";
      },
    );

    expect(finalSignature).toBe("SIG_RETRY_2");
    expect(confirmationAttempts).toEqual(["SIG_ORIGINAL", "SIG_RETRY_1", "SIG_RETRY_2"]);
    expect(resubmittedFrom).toEqual([
      [0, "SIG_ORIGINAL"],
      [1, "SIG_RETRY_1"],
    ]);
  });

  test("confirmTransactionWithRecovery treats expirations as recoverable", async () => {
    const wallet = {
      confirmTransaction: async () => {
        throw new Error(
          "Transaction abc expired before confirmation (last valid block height 10, current 15)",
        );
      },
    } as any;
    const participantDb = {
      ...createDefaultGameDb(),
      getGameParticipants: () => ["123"],
      getPlayerTelegramId: (pubkey: string) =>
        pubkey === DEFAULT_PLAYER_PUBKEY.toBase58() ? "123" : null,
      getPlayerPublicKey: () => DEFAULT_PLAYER_PUBKEY.toBase58(),
    };
    const { gm } = setupGameManager({ wallet, gameDb: participantDb });
    const confirmed = await (gm as any).confirmTransactionWithRecovery(
      "SIG-EXP",
      DEFAULT_GAME_PDA,
      "Player join",
      DEFAULT_PLAYER_PUBKEY,
    );
    expect(confirmed).toBe("SIG-EXP");
  });

  test("confirmTransactionWithRecovery falls back to signature history status", async () => {
    const statuses = [
      { confirmations: 0, confirmationStatus: "processed" },
      { confirmations: 1, confirmationStatus: "confirmed" },
    ];
    const wallet = {
      confirmTransaction: async () => {
        throw new Error("transaction confirmation timeout");
      },
      getConnection: () => ({
        getSignatureStatuses: async () => ({ value: [statuses.shift() ?? null] }),
      }),
    } as any;
    const program = createDefaultProgram();
    const { gm } = setupGameManager({ wallet, program });

    const confirmed = await (gm as any).confirmTransactionWithRecovery(
      "SIG-HISTORY",
      DEFAULT_GAME_PDA,
      "Game creation",
    );

    expect(confirmed).toBe("SIG-HISTORY");
  });

  test("confirmTransactionWithRecovery honors player unjoin probe", async () => {
    const wallet = {
      confirmTransaction: async () => {
        throw new Error("transaction confirmation timeout");
      },
    } as any;
    const { gm } = setupGameManager({ wallet });
    (gm as any).isPlayerInGame = async () => false;

    const confirmed = await (gm as any).confirmTransactionWithRecovery(
      "SIG-UNJOIN",
      DEFAULT_GAME_PDA,
      "Player unjoin",
      DEFAULT_PLAYER_PUBKEY,
    );

    expect(confirmed).toBe("SIG-UNJOIN");
  });

  test("confirmTransactionWithRecovery honors game close probe", async () => {
    const wallet = {
      confirmTransaction: async () => {
        throw new Error("transaction confirmation timeout");
      },
    } as any;
    const program = {
      account: {
        game: {
          fetchNullable: async () => null,
        },
      },
      provider: {},
    } as any;
    const { gm } = setupGameManager({ wallet, program });

    const confirmed = await (gm as any).confirmTransactionWithRecovery(
      "SIG-CLOSE",
      DEFAULT_GAME_PDA,
      "Game close",
    );

    expect(confirmed).toBe("SIG-CLOSE");
  });

  test("confirmTransactionWithRecovery succeeds with empty retry plan", async () => {
    const statuses = [
      { confirmations: 0, confirmationStatus: "processed" },
      { confirmations: 1, confirmationStatus: "confirmed" },
    ];
    const wallet = {
      confirmTransaction: async () => {
        throw new Error("transaction confirmation timeout");
      },
      getConnection: () => ({
        getSignatureStatuses: async () => ({ value: [statuses.shift() ?? null] }),
      }),
    } as any;
    const { gm } = setupGameManager({ wallet });
    (gm as any).isPlayerInGame = async () => true;

    const confirmed = await (gm as any).confirmTransactionWithRecovery(
      "SIG-EMPTY-RETRY",
      DEFAULT_GAME_PDA,
      "Player join",
      DEFAULT_PLAYER_PUBKEY,
      undefined,
      { retryDelays: [0] },
    );

    expect(confirmed).toBe("SIG-EMPTY-RETRY");
  });

  test("confirmTransactionWithRecovery surfaces probe failures when player lookup throws", async () => {
    const wallet = {
      confirmTransaction: async () => {
        throw new Error("transaction confirmation timeout");
      },
      getConnection: () => ({
        getSignatureStatuses: async () => ({ value: [null] }),
      }),
    } as any;
    const { gm } = setupGameManager({ wallet });
    (gm as any).isPlayerInGame = async () => {
      throw new Error("probe blew up");
    };

    await expect(
      (gm as any).confirmTransactionWithRecovery(
        "SIG-JOIN-PROBE",
        DEFAULT_GAME_PDA,
        "Player join",
        DEFAULT_PLAYER_PUBKEY,
      ),
    ).rejects.toThrow(/probe blew up/);
  });

  test("confirmTransactionWithRecovery can run concurrently for multiple signatures", async () => {
    const statusMap: Record<string, any[]> = {
      SIG_CONC_1: [
        { confirmations: 0, confirmationStatus: "processed" },
        { confirmations: 1, confirmationStatus: "confirmed" },
      ],
      SIG_CONC_2: [
        { confirmations: 0, confirmationStatus: "processed" },
        { confirmations: 1, confirmationStatus: "confirmed" },
      ],
    };

    const wallet = {
      confirmTransaction: async () => {
        throw new Error("transaction confirmation timeout");
      },
      getConnection: () => ({
        getSignatureStatuses: async (signatures: string[]) => ({
          value: signatures.map((sig) => (statusMap[sig]?.shift() as any) ?? null),
        }),
      }),
    } as any;
    const participantDb = {
      ...createDefaultGameDb(),
      getGameParticipants: () => ["123"],
      getPlayerTelegramId: () => "123",
      getPlayerPublicKey: () => DEFAULT_PLAYER_PUBKEY.toBase58(),
    };
    const { gm } = setupGameManager({ wallet, gameDb: participantDb });

    const [sig1, sig2] = await Promise.all(
      ["SIG_CONC_1", "SIG_CONC_2"].map((signature) =>
        (gm as any).confirmTransactionWithRecovery(
          signature,
          DEFAULT_GAME_PDA,
          "Player join",
          DEFAULT_PLAYER_PUBKEY,
        ),
      ),
    );

    expect(sig1).toBe("SIG_CONC_1");
    expect(sig2).toBe("SIG_CONC_2");
  });

  test("confirmTransactionWithRecovery preserves last resubmit error after max attempts", async () => {
    const wallet = {
      confirmTransaction: async (signature: string) => {
        if (signature !== "EXTRA_SIGNATURE") throw new Error("transaction confirmation timeout");
      },
      getConnection: () => ({
        getSignatureStatuses: async () => ({ value: [null] }),
      }),
    } as any;
    const emptyDb = {
      ...createDefaultGameDb(),
      getGameParticipants: () => [],
      getPlayerTelegramId: () => null,
    };
    const { gm } = setupGameManager({ wallet, gameDb: emptyDb });

    let attempts = 0;

    try {
      await (gm as any).confirmTransactionWithRecovery(
        "SIG-RESUBMIT-FAIL",
        DEFAULT_GAME_PDA,
        "Player join",
        DEFAULT_PLAYER_PUBKEY,
        async () => {
          attempts += 1;
          if (attempts > 2) return "EXTRA_SIGNATURE";
          const err = new Error(`resubmit attempt ${attempts}`);
          throw err;
        },
        { retryDelays: [] },
      );
      throw new Error("Expected failure");
    } catch (error: any) {
      expect(error.message).toMatch(/transaction confirmation timeout/);
      expect(error.cause).toBeInstanceOf(Error);
      expect((error.cause as Error).message).toBe("resubmit attempt 2");
    }

    expect(attempts).toBe(2);
  });

  test("confirmTransactionWithRecovery preserves timeout message when recovery fails", async () => {
    const wallet = {
      confirmTransaction: async () => {
        const err = new Error("transaction confirmation timeout: RPC node did not respond");
        return Promise.reject(err);
      },
      getConnection: () => ({
        getSignatureStatuses: async () => ({ value: [null] }),
      }),
    } as any;
    const program = {
      account: { game: { fetchNullable: async () => null } },
      provider: {},
    } as any;
    const { gm } = setupGameManager({ wallet, program });
    const signature = "SIG";

    try {
      await (gm as any).confirmTransactionWithRecovery(
        signature,
        DEFAULT_GAME_PDA,
        "Game creation",
        undefined,
        undefined,
        { retryDelays: [] },
      );
      throw new Error("Expected transaction confirmation to fail");
    } catch (error: any) {
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain("transaction confirmation timeout");
      expect(error.cause).toBeInstanceOf(Error);
      expect((error.cause as Error).message).toContain("Game account not found after timeout");
      const friendly = await formatUserFriendlyError(error);
      expect(friendly).toContain("Still confirming");
    }
  });

  test("confirmTransactionWithRecovery rethrows non-timeout errors", async () => {
    const wallet = {
      confirmTransaction: async () => {
        throw new Error("boom");
      },
    } as any;
    const { gm } = setupGameManager({ wallet, program: {} as any, gameDb: createDefaultGameDb() });
    await expect(
      (gm as any).confirmTransactionWithRecovery("SIG", DEFAULT_GAME_PDA, "Game creation"),
    ).rejects.toThrow(/boom/);
  });

  test("isPlayerInGame falls back to on-chain participant public keys", async () => {
    const player = await Keypair.generate();
    const gamePda = new PublicKey("BPFLoader3111111111111111111111111111111111");

    const gameAccount: any = { participants: [] };
    const program = {
      account: {
        game: {
          fetchNullable: async () => gameAccount,
        },
      },
      provider: {},
    } as any;

    const { gm } = setupGameManager({
      wallet: {} as any,
      program,
      gameDb: {
        getGameParticipants: () => [],
        getPlayerTelegramId: () => null,
      } as any,
    });

    gameAccount.participants = [player.publicKey];

    const inGame = await (gm as any).isPlayerInGame(gamePda, player.publicKey);
    expect(inGame).toBe(true);
  });

  test("reloadGameMessages seeds active map from DB", async () => {
    const db = {
      getAllGames: () => [
        { game_address: "ADDR1", message_id: 10, chat_id: 100 },
        { game_address: "ADDR2", message_id: 20, chat_id: 200 },
      ],
      getGameMessages: () => [],
    } as any;
    const { gm } = setupGameManager({
      wallet: {} as any,
      program: {} as any,
      gameDb: db,
    });
    await gm.reloadGameMessages();
    expect(gm.getActiveGameMessages("ADDR1")?.get(100)?.messageId).toBe(10);
    expect(gm.getActiveGameMessages("ADDR2")?.get(200)?.chatId).toBe(200);
  });
});
