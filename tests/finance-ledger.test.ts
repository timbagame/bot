import { describe, expect, mock, spyOn, test } from "bun:test";
import { PublicKey } from "#solana";
import { FinanceLedgerService, referralDeltaFromTransaction } from "../src/services/finance-ledger";

const ACCOUNT = new PublicKey("11111111111111111111111111111111");
const OTHER = new PublicKey("So11111111111111111111111111111111111111112");
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const transaction = (pre: string, post: string, legacy = false) =>
  ({
    transaction: {
      message: legacy
        ? { staticAccountKeys: [OTHER, ACCOUNT] }
        : { staticAccountKeys: [OTHER], addressTableLookups: [] },
    },
    meta: {
      loadedAddresses: legacy ? undefined : { writable: [ACCOUNT], readonly: [] },
      preTokenBalances: [{ accountIndex: 1, mint: MINT, uiTokenAmount: { amount: pre } }],
      postTokenBalances: [{ accountIndex: 1, mint: MINT, uiTokenAmount: { amount: post } }],
    },
  }) as any;

describe("Jupiter referral ledger", () => {
  test("reads earned fees from versioned-transaction token deltas", () => {
    expect(referralDeltaFromTransaction(transaction("100", "125"), ACCOUNT.toBase58())).toEqual({
      mint: MINT,
      delta: 25n,
    });
  });

  test("reads claims as negative deltas in legacy transactions", () => {
    expect(referralDeltaFromTransaction(transaction("125", "0", true), ACCOUNT.toBase58())).toEqual(
      { mint: MINT, delta: -125n },
    );
  });

  test("ignores missing accounts, absent metadata, and zero deltas", () => {
    expect(referralDeltaFromTransaction(transaction("100", "125"), "other")).toBeNull();
    expect(
      referralDeltaFromTransaction(
        { ...transaction("100", "125"), meta: null },
        ACCOUNT.toBase58(),
      ),
    ).toBeNull();
    expect(referralDeltaFromTransaction(transaction("125", "125"), ACCOUNT.toBase58())).toBeNull();
  });

  test.each([
    ["a newly funded account", false, true, 23n],
    ["a closed account", true, false, -19n],
  ] as const)(
    "reads %s using the read-only lookup table index",
    (_name, hasPre, hasPost, delta) => {
      const data = transaction("19", "23");
      const unrelated = {
        accountIndex: 1,
        mint: OTHER.toBase58(),
        uiTokenAmount: { amount: "400" },
      };
      const funds = (amount: string) => ({
        accountIndex: 2,
        mint: MINT,
        uiTokenAmount: { amount },
      });
      data.meta.loadedAddresses = {
        writable: [new PublicKey(new Uint8Array(32).fill(7))],
        readonly: [ACCOUNT],
      };
      data.meta.preTokenBalances = hasPre ? [unrelated, funds("19")] : [unrelated];
      data.meta.postTokenBalances = hasPost ? [unrelated, funds("23")] : [unrelated];

      expect(referralDeltaFromTransaction(data, ACCOUNT.toBase58())).toEqual({ mint: MINT, delta });
    },
  );
});

describe("incremental finance backfill", () => {
  const source = {
    sourceKey: `jupiter:${ACCOUNT.toBase58()}`,
    sourceType: "jupiter" as const,
    address: ACCOUNT.toBase58(),
    beforeSignature: null,
    startTimeMs: 0,
    completed: false,
    processedTransactions: 0,
    lastError: null,
  };

  const createHistory = (
    nextSource: {
      sourceKey: string;
      sourceType: "discovery" | "program" | "jupiter";
      address: string;
      beforeSignature: string | null;
      startTimeMs: number;
      completed: boolean;
      processedTransactions: number;
      lastError: string | null;
    } = source,
  ) => {
    const advances: Array<{
      signature: string | null;
      completed: boolean;
      processed: number;
    }> = [];
    const events: any[] = [];
    const errors: string[] = [];
    return {
      advances,
      events,
      errors,
      store: {
        recordFinanceEvent: (event: any) => events.push(event),
        ensureFinanceBackfillSource: () => undefined,
        getNextFinanceBackfillSource: () => nextSource,
        advanceFinanceBackfillSource: (
          _key: string,
          signature: string | null,
          completed: boolean,
          processed: number,
        ) => advances.push({ signature, completed, processed }),
        recordFinanceBackfillError: (_key: string, error: string) => errors.push(error),
        getFinanceBackfillProgress: () => ({
          totalSources: 1,
          completedSources: 0,
          processedTransactions: advances.reduce((sum, item) => sum + item.processed, 0),
          lastError: errors.at(-1) ?? null,
        }),
      },
    };
  };

  const program = {
    programId: OTHER,
    coder: {},
    account: { gameToken: { all: async () => [] } },
  } as any;
  const referralReader = {
    getReferralTokenAccountsV2: async () => ({ tokenAccounts: [], token2022Accounts: [] }),
  } as any;

  test("requests the default batch limit and transaction commitment, and honors an exact cursor and cutoff", async () => {
    const history = createHistory({
      ...source,
      beforeSignature: "prior-page",
      startTimeMs: 100_000,
    });
    const getSignaturesForAddress = mock(async (_address: PublicKey, _options: unknown) => [
      { signature: "at-cutoff", blockTime: 100, slot: 42 },
      { signature: "older", blockTime: 99, slot: 41 },
    ]);
    const getTransaction = mock(async (_signature: string, _config: unknown) => ({
      ...transaction("125", "100"),
      blockTime: null,
      meta: { ...transaction("125", "100").meta, fee: 99 },
    }));
    const sleep = spyOn(Bun, "sleep").mockResolvedValue(undefined);
    try {
      const service = new FinanceLedgerService(
        { getSignaturesForAddress, getTransaction } as unknown as ConstructorParameters<
          typeof FinanceLedgerService
        >[0],
        program,
        history.store,
        OTHER,
        referralReader,
      );
      expect(await service.backfillNextBatch(100_000)).toMatchObject({
        complete: false,
        processedTransactions: 1,
      });
      expect(getSignaturesForAddress.mock.calls).toEqual([
        [ACCOUNT, { before: "prior-page", limit: 10 }],
      ]);
      expect(getTransaction.mock.calls).toEqual([
        ["at-cutoff", { commitment: "confirmed", maxSupportedTransactionVersion: 0 }],
      ]);
      expect(sleep.mock.calls).toEqual([[250]]);
      expect(history.advances).toEqual([
        { signature: "at-cutoff", completed: false, processed: 1 },
        { signature: "at-cutoff", completed: true, processed: 0 },
      ]);
      expect(history.events).toEqual([
        {
          eventId: `jupiter:at-cutoff:${ACCOUNT.toBase58()}:claimed`,
          source: "jupiter",
          category: "swap_fee",
          kind: "claimed",
          signature: "at-cutoff",
          account: ACCOUNT.toBase58(),
          mint: MINT,
          amountRaw: "25",
          networkFeeLamports: "99",
          timestamp: 100_000,
          slot: 42,
        },
      ]);
    } finally {
      sleep.mockRestore();
    }
  });

  test("uses the injected time and delay only when the transaction has no timestamps", async () => {
    const sleep = mock(async (_ms: number) => {});
    const history = createHistory();
    const connection = {
      getSignaturesForAddress: async () => [
        { signature: "first", blockTime: null, slot: 5 },
        { signature: "zero", blockTime: 99, slot: 6 },
      ],
      getTransaction: async (sig: string) => ({
        ...transaction("9", "12"),
        blockTime: sig === "zero" ? 0 : null,
      }),
    } as unknown as ConstructorParameters<typeof FinanceLedgerService>[0];
    const service = new FinanceLedgerService(
      connection,
      program,
      history.store,
      undefined,
      referralReader,
      { batchSize: 2, requestDelayMs: 12, sleep, now: () => 5_123 },
    );
    await service.backfillNextBatch(0);
    expect(sleep.mock.calls).toEqual([[12], [12]]);
    expect(history.events).toMatchObject([
      {
        kind: "earned",
        signature: "first",
        amountRaw: "3",
        timestamp: 5_000,
        networkFeeLamports: null,
      },
      { kind: "earned", signature: "zero", amountRaw: "3", timestamp: 0, networkFeeLamports: null },
    ]);
  });

  test("persists a cursor after every transaction", async () => {
    const history = createHistory();
    const connection = {
      getSignaturesForAddress: async () => [
        { signature: "signature-1", blockTime: 100, slot: 1 },
        { signature: "signature-2", blockTime: 90, slot: 2 },
      ],
      getTransaction: async (signature: string) => {
        return {
          ...transaction(signature === "signature-1" ? "100" : "125", "150"),
          blockTime: 100,
        };
      },
    };
    const service = new FinanceLedgerService(
      connection as any,
      program,
      history.store as any,
      undefined,
      referralReader,
      { batchSize: 2, requestDelayMs: 0 },
    );

    await service.backfillNextBatch(0);

    expect(history.advances).toEqual([
      { signature: "signature-1", completed: false, processed: 1 },
      { signature: "signature-2", completed: false, processed: 1 },
    ]);
    expect(history.events).toHaveLength(2);
  });

  test("does not recognize referral earnings from a failed transaction", async () => {
    const history = createHistory();
    const connection = {
      getSignaturesForAddress: async () => [{ signature: "failed", blockTime: 100, slot: 1 }],
      getTransaction: async () => {
        const failed = transaction("100", "125");
        failed.meta.err = { InstructionError: [0, { Custom: 1 }] };
        return failed;
      },
    } as unknown as ConstructorParameters<typeof FinanceLedgerService>[0];
    const service = new FinanceLedgerService(
      connection,
      program,
      history.store,
      undefined,
      referralReader,
      {
        requestDelayMs: 0,
      },
    );

    expect((await service.backfillNextBatch(0)).processedTransactions).toBe(1);
    expect(history.events).toEqual([]);
    expect(history.errors).toEqual([]);
    expect(history.advances).toEqual([
      { signature: "failed", completed: false, processed: 1 },
      { signature: "failed", completed: true, processed: 0 },
    ]);
  });

  test("keeps completed transaction progress when a later request is rate-limited", async () => {
    const history = createHistory();
    const connection = {
      getSignaturesForAddress: async () => [
        { signature: "signature-1", blockTime: 100, slot: 1 },
        { signature: "signature-2", blockTime: 90, slot: 2 },
      ],
      getTransaction: async (signature: string) => {
        if (signature === "signature-2") throw new Error("429 Too Many Requests");
        return { ...transaction("100", "125"), blockTime: 100 };
      },
    };
    const service = new FinanceLedgerService(
      connection as any,
      program,
      history.store as any,
      undefined,
      referralReader,
      { batchSize: 2, requestDelayMs: 0 },
    );

    await expect(service.backfillNextBatch(0)).rejects.toThrow("429 Too Many Requests");

    expect(history.advances).toEqual([
      { signature: "signature-1", completed: false, processed: 1 },
    ]);
    expect(history.errors.at(-1)).toContain("429 Too Many Requests");
  });

  test("advances past program txs when current IDL throws on legacy event layouts", async () => {
    const programSource = {
      ...source,
      sourceKey: `program:${OTHER.toBase58()}`,
      sourceType: "program" as const,
      address: OTHER.toBase58(),
    };
    const history = createHistory(programSource);

    const throwingProgram = {
      ...program,
      coder: {
        events: {
          decode: () => {
            throw new Error("Invalid option movedParticipant");
          },
        },
      },
    };
    const connection = {
      getSignaturesForAddress: async () => [
        { signature: "legacy-unjoin", blockTime: 100, slot: 1 },
        { signature: "older-tx", blockTime: 90, slot: 2 },
      ],
      getTransaction: async () => ({
        transaction: { message: { staticAccountKeys: [OTHER] } },
        meta: {
          err: null,
          logMessages: [
            `Program ${OTHER.toBase58()} invoke [1]`,
            "Program data: AAAA",
            `Program ${OTHER.toBase58()} success`,
          ],
        },
        blockTime: 100,
      }),
    };
    const service = new FinanceLedgerService(
      connection as any,
      throwingProgram as any,
      history.store as any,
      undefined,
      referralReader,
      { batchSize: 2, requestDelayMs: 0 },
    );

    const result = await service.backfillNextBatch(0);

    expect(result.processedTransactions).toBe(2);
    expect(history.errors).toEqual([]);
    expect(history.advances).toEqual([
      { signature: "legacy-unjoin", completed: false, processed: 1 },
      { signature: "older-tx", completed: false, processed: 1 },
    ]);
  });
});
