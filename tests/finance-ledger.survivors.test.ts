import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import BN from "bn.js";
import { PublicKey, type VersionedTransactionResponse } from "#solana";
import { referralDeltaFromTransaction } from "../src/services/finance-ledger";
import { contractCapabilities } from "../src/utils/contract-idl";
import * as eventParser from "../src/utils/program-event-parser";
import { __test_resetReferralConfig, __test_setReferralConfig } from "../src/utils/token-registry";
import type { FinanceEventRecord } from "../src/utils/transaction-history";
import {
  GAME,
  MINT,
  PAYER,
  PLAYER,
  PROGRAM,
  REFERRAL,
  REFERRAL_TOKEN,
  createHistory,
  programSource,
  serviceFor,
  type Source,
} from "./helpers/finance-ledger";

const ACCOUNT = new PublicKey("11111111111111111111111111111111");
const MINT_TEXT = MINT.toBase58();

let warnSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  // No build fee account, so no test needs a parsed account lookup.
  __test_setReferralConfig({ referralAccount: REFERRAL.toBase58() });
});
afterEach(() => {
  warnSpy.mockRestore();
  __test_resetReferralConfig();
});

/** A legacy transaction whose second key is ACCOUNT. */
const legacyTransaction = (meta: unknown) =>
  ({
    transaction: { message: { staticAccountKeys: [PAYER, ACCOUNT] } },
    meta,
  }) as unknown as VersionedTransactionResponse;

const balance = (accountIndex: number, mint: string, amount: string) => ({
  accountIndex,
  mint,
  uiTokenAmount: { amount },
});

describe("referralDeltaFromTransaction", () => {
  test("a transaction without metadata or token balances gives no delta", () => {
    expect(referralDeltaFromTransaction(legacyTransaction(null), ACCOUNT.toBase58())).toBeNull();
    expect(referralDeltaFromTransaction(legacyTransaction({}), ACCOUNT.toBase58())).toBeNull();
  });

  test("an account that is not in the transaction gives no delta, even with an index -1 balance", () => {
    const meta = {
      preTokenBalances: [balance(-1, MINT_TEXT, "0")],
      postTokenBalances: [balance(-1, MINT_TEXT, "5")],
    };
    expect(referralDeltaFromTransaction(legacyTransaction(meta), "missing")).toBeNull();
  });

  test("a balance change without a mint is not a fee", () => {
    const meta = {
      preTokenBalances: [balance(1, "", "0")],
      postTokenBalances: [balance(1, "", "5")],
    };
    expect(referralDeltaFromTransaction(legacyTransaction(meta), ACCOUNT.toBase58())).toBeNull();
  });
});

describe("program events from decoded data", () => {
  // An identifier whose toBase58 and toString differ shows which one the ledger reads.
  const gameKey = { toBase58: () => "game-b58", toString: () => "game-string" };
  const decoded = [
    { name: "GameCompleted", data: { gameKey, feeAmount: "not-a-number", timestamp: 50n } },
    { name: "GameCompleted", data: { gameKey: "unknown-game", feeAmount: 7n, timestamp: 50n } },
    { name: "PlayerJoined", data: { gameKey, amount: 5n } },
    { name: "TokenFeeWithdrawn", data: { tokenMint: "claim-mint", amount: 4n } },
  ];
  // A transaction without metadata and without account keys.
  const bare = { blockTime: 200, transaction: { message: { staticAccountKeys: [] } }, meta: null };

  const run = async (payer?: PublicKey) => {
    const parse = spyOn(eventParser, "parseProgramEventsFromTransaction").mockReturnValue(decoded);
    try {
      const history = createHistory(programSource);
      const connection = {
        getSignaturesForAddress: async () => [{ signature: "sig-1", blockTime: 100, slot: 7 }],
        getTransaction: async () => bare,
      };
      await serviceFor(history, connection, {
        payer,
        resolveGameMint: (game) => (game === "game-b58" ? "game-mint" : null),
      }).backfillNextBatch(0);
      return history.events;
    } finally {
      parse.mockRestore();
    }
  };

  const expected: FinanceEventRecord[] = [
    {
      eventId: "program:sig-1:game:game-b58",
      source: "program",
      category: "game_fee",
      kind: "earned",
      signature: "sig-1",
      account: "game-b58",
      mint: "game-mint",
      amountRaw: "0",
      networkFeeLamports: null,
      timestamp: 50_000,
      slot: 7,
    },
    {
      eventId: "program:sig-1:claim:claim-mint",
      source: "program",
      category: "game_fee",
      kind: "claimed",
      signature: "sig-1",
      mint: "claim-mint",
      amountRaw: "4",
      networkFeeLamports: null,
      // The transaction time wins over the time of the signature listing.
      timestamp: 200_000,
      slot: 7,
    },
  ];

  test("records only completed games and fee withdrawals, without a fee for a missing payer", async () => {
    expect(await run(PAYER)).toEqual(expected);
    expect(warnSpy.mock.calls).toEqual([
      ["Skipping game fee for completed game unknown-game in sig-1: unable to resolve token mint"],
    ]);
  });

  test("records no network fee when the transaction has no metadata", async () => {
    expect(await run()).toEqual(expected);
  });
});

describe("backfill sources", () => {
  test("registers the discovery and program sources under fixed keys", async () => {
    const history = createHistory(null, { total: 2, completed: 2 });
    await serviceFor(history, {}).backfillNextBatch(42);
    expect(history.ensured).toEqual([
      {
        sourceKey: "discovery:jupiter",
        sourceType: "discovery",
        address: REFERRAL.toBase58(),
        startTimeMs: 42,
      },
      {
        sourceKey: `program:${PROGRAM.toBase58()}`,
        sourceType: "program",
        address: PROGRAM.toBase58(),
        startTimeMs: 42,
      },
    ]);
  });

  test("a discovery batch is not complete while other sources remain", async () => {
    const discovery: Source = {
      ...programSource,
      sourceKey: "discovery:jupiter",
      sourceType: "discovery",
    };
    const history = createHistory(discovery, { total: 3, completed: 1 });
    const result = await serviceFor(history, {}).backfillNextBatch(0);
    expect(result.complete).toBe(false);
  });

  test("an invalid source address stops before the signature listing", async () => {
    const history = createHistory({ ...programSource, address: "not-an-address" });
    let listed = 0;
    const connection = {
      getSignaturesForAddress: async () => {
        listed += 1;
        return [];
      },
    };
    await expect(serviceFor(history, connection).backfillNextBatch(0)).rejects.toThrow();
    expect(listed).toBe(0);
    expect(history.advances).toEqual([]);
  });

  test("an empty listing completes the source even with a batch size of zero", async () => {
    const history = createHistory({ ...programSource, beforeSignature: "cursor" });
    const connection = { getSignaturesForAddress: async () => [] };
    await serviceFor(history, connection, { batchSize: 0 }).backfillNextBatch(0);
    expect(history.advances).toEqual([[programSource.sourceKey, "cursor", true, 0]]);
  });

  test("a signature without a block time is read even after a start time", async () => {
    const history = createHistory({ ...programSource, startTimeMs: 1_000 });
    let read = 0;
    const connection = {
      getSignaturesForAddress: async () => [{ signature: "sig-1", blockTime: null, slot: 7 }],
      getTransaction: async () => {
        read += 1;
        return null;
      },
    };
    expect(await serviceFor(history, connection).backfillNextBatch(1_000)).toMatchObject({
      processedTransactions: 1,
    });
    expect(read).toBe(1);
  });
});

describe("finance snapshot", () => {
  const referralReader = {
    getReferralTokenAccountsV2: async () => ({
      tokenAccounts: [{ pubkey: REFERRAL_TOKEN, account: { mint: MINT, amount: 25n } }],
      token2022Accounts: [],
    }),
  };
  const gameTokens = [
    { account: { tokenMint: MINT, feeAmount: new BN(9) } },
    { account: { tokenMint: PLAYER, feeAmount: new BN(0) } },
    { account: { tokenMint: GAME, feeAmount: new BN(-1) } },
  ];

  test("coverage is partial until every source is complete", async () => {
    const history = createHistory(null, { total: 2, completed: 1 });
    const snapshot = await serviceFor(history, {}, { referralReader }).getSnapshot();
    expect(snapshot.coverage).toBe("partial");
  });

  test.each([true, false])(
    "lists positive game fees only when the contract has game token accounts (%p)",
    async (gameTokenAccount) => {
      const original = contractCapabilities.gameTokenAccount;
      contractCapabilities.gameTokenAccount = gameTokenAccount;
      try {
        const history = createHistory(null, { total: 2, completed: 2 });
        const snapshot = await serviceFor(
          history,
          {},
          { referralReader, gameTokens },
        ).getSnapshot();
        expect(snapshot.gameClaimable).toEqual(
          gameTokenAccount ? [{ mint: MINT_TEXT, amountRaw: 9n }] : [],
        );
        expect(snapshot.swapClaimable).toEqual([{ mint: MINT_TEXT, amountRaw: 25n }]);
      } finally {
        contractCapabilities.gameTokenAccount = original;
      }
    },
  );
});
